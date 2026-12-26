/**
 * Property test of what an engine stack overflow leaves behind. A read deep in a recursion can overflow where a later one
 * does not, and a Property that caught the overflow keeps what it made of it until the overflowed one is evaluated again
 * and completes ("Runtime Properties" in the guide). So, for any graph of Properties that overflow and catch:
 *
 * - after a call that changes a State and reads nothing deep, every read, every subscriber and every watcher has what
 *   evaluating everything afresh gives;
 * - so has every read and every subscriber once the host has read each Property, those that it depends on first.
 *
 * A Property that throws notifies nobody, so what its subscribers heard last is not checked.
 *
 * The overflow is thrown by a `compute` that is read while `deep` is set. It is a real one, made once, so a run does not
 * depend on the stack of the machine. Left out: listeners that write what they observe (see "Writing from a listener"
 * in the guide), and what holds between a deep read and the next call, where the guide states the limits.
 */

import { computed, effect } from 'alien-signals'
import * as fc from 'fast-check'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createWidgetPlugin, createWidgetSystem, setIsolatedErrorHandler, undocumented } from '../index'

const engineOverflow = (() => {
	const recurse = (): number => 1 + recurse()
	try {
		recurse()
	}
	catch (error) {
		return error
	}
	throw new Error('Expected a stack overflow.')
})()

/**
 * `deep` overflows when read deep in a recursion, `late` too, but after its reads. `always` overflows wherever it is read,
 * `picky` when it caught an overflow.
 */
type Kind = 'plain' | 'deep' | 'late' | 'always' | 'picky'
interface Node {
	kind: Kind
	/** The Properties before this one that it reads, and whether it catches what they throw. */
	reads: { index: number, catches: boolean }[]
}
/** A step of the Method `run`: a write of a State that no Property reads, or that the first one does, or a read. */
type Action = { type: 'write', state: 'other' | 'input' } | { type: 'read', index: number, deep: boolean }
type Step = { type: 'run', actions: Action[] } | { type: 'subscribe', index: number, deep: boolean, listenerReads: number | null }

const FAILED = 'failed'

const graph: fc.Arbitrary<Node[]> = fc.array(fc.record({
	kind: fc.oneof({ weight: 5, arbitrary: fc.constant<Kind>('plain') }, { weight: 3, arbitrary: fc.constantFrom<Kind>('deep', 'late') }, { weight: 2, arbitrary: fc.constant<Kind>('always') }, { weight: 2, arbitrary: fc.constant<Kind>('picky') }),
	reads: fc.array(fc.record({ index: fc.nat(8), catches: fc.boolean() }), { minLength: 1, maxLength: 3 }),
}), { minLength: 2, maxLength: 9 })
	.map(nodes => nodes.map(({ kind, reads }, position) => ({
		kind,
		// Nearer ones are likelier, which makes chains.
		reads: position === 0 ? [] : reads.map(({ index, catches }) => ({ index: Math.max(0, position - 1 - index % position), catches })),
	})))

const steps: fc.Arbitrary<Step[]> = fc.array(fc.oneof(
	{
		weight: 2,
		arbitrary: fc.record({
			type: fc.constant('run' as const),
			actions: fc.array(fc.oneof(
				fc.record({ type: fc.constant('write' as const), state: fc.constantFrom('other' as const, 'other' as const, 'input' as const) }),
				fc.record({ type: fc.constant('read' as const), index: fc.nat(8), deep: fc.boolean() }),
			), { minLength: 1, maxLength: 4 }),
		}),
	},
	{
		weight: 1,
		arbitrary: fc.record({ type: fc.constant('subscribe' as const), index: fc.nat(8), deep: fc.boolean(), listenerReads: fc.option(fc.nat(8)) }),
	},
), { minLength: 1, maxLength: 7 })

/** What the Property at `index` makes of what it reads. */
function evaluate(nodes: readonly Node[], index: number, input: number, read: (index: number) => string, isDeep: boolean): string {
	const { kind, reads } = nodes[index]!
	if (kind === 'deep' && isDeep)
		throw engineOverflow
	let caught = false
	const values = reads.map((dependency) => {
		if (!dependency.catches)
			return read(dependency.index)
		try {
			return read(dependency.index)
		}
		catch {
			caught = true
			return 'caught'
		}
	})
	if (kind === 'always' || (kind === 'late' && isDeep) || (kind === 'picky' && caught))
		throw engineOverflow
	return `${index}(${[...index === 0 ? [input] : [], ...values].join(' ')})`
}

/** The value of every Property when nothing is read deep. */
function evaluateAll(nodes: readonly Node[], input: number): string[] {
	const values: string[] = []
	for (let index = 0; index < nodes.length; index++) {
		try {
			values.push(evaluate(nodes, index, input, (dependency) => {
				if (values[dependency] === FAILED)
					throw engineOverflow
				return values[dependency]!
			}, false))
		}
		catch {
			values.push(FAILED)
		}
	}
	return values
}

/** The watcher `copy` copies the last Property to the State `seen`, at creation too, unless not `isWatched`. */
function createHost(nodes: readonly Node[], isWatched = true) {
	const number = { description: undocumented, validate: (_input: unknown): _input is number => true, default: () => 0 }
	const control = { deep: false }
	const attempt = (read: () => { value: string }): string => {
		try {
			return read().value
		}
		catch {
			return FAILED
		}
	}
	const builder = (createWidgetPlugin('host')
		.description(undocumented)
		.interfaces<any>() as any)
		.state((state: any) => state.input(number)
			.other(number)
			.seen({ ...number, default: () => '' }))
		.properties((properties: any) => nodes.reduce((builder, { reads }, index) => builder[`p${index}`]({
			description: undocumented,
			registerDeps: ({ dep }: any) => ({ ...index === 0 && { input: dep.self.state.get('input') }, reads: reads.map(({ index: read }) => dep.self.properties.get(`p${read}`)) }),
			compute: ({ deps }: any) => evaluate(nodes, index, index === 0 ? deps.input().value : 0, dependency => deps.reads[reads.findIndex(({ index: read }) => read === dependency)]().value, control.deep),
		}), properties))
		.methods((methods: any) => methods.run({
			description: undocumented,
			params: [undocumented],
			validateArgs: () => true,
			registerDeps: ({ dep }: any) => ({ input: dep.self.state.set('input'), other: dep.self.state.set('other'), reads: nodes.map((_, index) => dep.self.properties.get(`p${index}`)) }),
			execute: ({ deps, args: [actions, next] }: any) => {
				for (const action of actions as Action[]) {
					if (action.type === 'write') {
						deps[action.state](next())
						continue
					}
					control.deep = action.deep
					attempt(deps.reads[action.index % nodes.length])
					control.deep = false
				}
			},
		}))
	const plugin = (isWatched
		? builder.watchers((watchers: any) => watchers.copy({
				description: undocumented,
				registerDeps: ({ dep }: any) => ({ last: dep.self.properties.get(`p${nodes.length - 1}`), seen: dep.self.state.set('seen') }),
				on: ({ deps }: any) => [deps.last],
				execute: ({ deps }: any) => void deps.seen(attempt(deps.last)),
				immediate: true,
			}))
		: builder).done()
	const widget = (createWidgetSystem({ plugins: [plugin] } as never) as any).createBlueprint({ id: 'host', type: 'host' })
		.createRuntime()
		.getWidget('host')
	return { widget, control, read: (index: number) => attempt(() => widget.properties[`p${index}`].get()) }
}

describe('what an overflow within a call leaves behind', () => {
	// The overflows of the effects are reported.
	let previous: ReturnType<typeof setIsolatedErrorHandler>
	beforeEach(() => {
		previous = setIsolatedErrorHandler(() => {})
	})
	afterEach(() => {
		setIsolatedErrorHandler(previous)
	})

	it('is what evaluating everything afresh gives, after a write or a read of all', async () => {
		await fc.assert(fc.property(graph, steps, (nodes, script) => {
			const { widget, control, read } = createHost(nodes)
			const subscriptions: { index: number, heard: string }[] = []
			let written = 0
			let hasDeepListener = false
			const expectHeard = (expected: readonly string[]): void => {
				for (const { index, heard } of subscriptions) {
					if (expected[index] !== FAILED) {
						expect(heard)
							.toBe(expected[index])
					}
				}
			}
			for (const step of script) {
				if (step.type === 'subscribe') {
					const index = step.index % nodes.length
					const subscription = { index, heard: read(index) }
					hasDeepListener ||= step.listenerReads !== null
					control.deep = step.deep
					widget.properties[`p${index}`].subscribe((result: { value: string }) => {
						subscription.heard = result.value
						if (step.listenerReads === null)
							return
						control.deep = true
						read(step.listenerReads % nodes.length)
						control.deep = false
					})
					control.deep = false
					subscriptions.push(subscription)
					continue
				}
				widget.methods.run(step.actions, () => ++written)
				if (hasDeepListener || !step.actions.some(({ type }) => type === 'write') || step.actions.some(action => action.type === 'read' && action.deep))
					continue
				const expected = evaluateAll(nodes, widget.state.input.get())
				expectHeard(expected)
				expect(widget.state.seen.get())
					.toBe(expected.at(-1))
				expect(nodes.map((_, index) => read(index)))
					.toEqual(expected)
			}
			const expected = evaluateAll(nodes, widget.state.input.get())
			nodes.forEach((_, index) => read(index))
			expect(nodes.map((_, index) => read(index)))
				.toEqual(expected)
			expectHeard(expected)
		}))
	})

	/**
	 * What the subscriber of the last Property heard last, the watcher saw last, and a read gives after `script`. Without the
	 * watcher the first evaluation is one of a deep read.
	 */
	function follow(nodes: readonly Node[], script: readonly Action[][], isWatched: boolean, observe: (widget: any) => void = () => {}): string[] {
		const { widget, control, read } = createHost(nodes, isWatched)
		const last = nodes.length - 1
		let heard = ''
		let written = 0
		control.deep = !isWatched
		widget.properties[`p${last}`].subscribe((result: { value: string }) => {
			heard = result.value
		})
		observe(widget)
		control.deep = false
		for (const actions of script)
			widget.methods.run(actions, () => ++written)
		return [heard, isWatched ? widget.state.seen.get() : heard, read(last)]
	}
	const plain = (...reads: Node['reads']): Node => ({ kind: 'plain', reads })
	const from = (index: number, catches = false): Node['reads'][number] => ({ index, catches })
	const write = (state: 'other' | 'input'): Action => ({ type: 'write', state })
	const deepRead = (index: number): Action => ({ type: 'read', index, deep: true })

	it('is corrected in the call that wrote, for a Property that caught it, its subscriber and a watcher', () => {
		const nodes: Node[] = [{ kind: 'deep', reads: [] }, plain(from(0, true))]
		expect(follow(nodes, [[write('input'), deepRead(1)]], true))
			.toEqual(['1(0(1))', '1(0(1))', '1(0(1))'])
	})

	// The computed of the host reads the first Property, which then has a dependent that Core did not make.
	it.each([undefined, 1, null, 'text', {}])('is noticed when it goes while alien-signals checks what caught it, by the read of another Property (host computed: %s)', (value) => {
		const nodes: Node[] = [
			{ kind: 'deep', reads: [] },
			plain(from(0)),
			{ kind: 'always', reads: [from(1, true)] },
			plain(from(0, true), from(2, true)),
			{ kind: 'picky', reads: [from(3), from(0, true)] },
			plain(from(4), from(1, true)),
		]
		const expected = evaluateAll(nodes, 0)
			.at(-1)
		expect(expected).not.toBe(FAILED)
		let dispose = (): void => {}
		const heard = follow(nodes, [[write('other'), deepRead(0)], [write('other')]], false, (widget) => {
			if (value === undefined)
				return
			const hostComputed = computed(() => {
				try {
					widget.properties.p0.get()
				}
				catch {}
				return value
			})
			dispose = effect(() => void hostComputed())
		})
		dispose()
		expect(heard)
			.toEqual([expected, expected, expected])
	})

	it('is noticed above what is stale already', () => {
		const nodes: Node[] = [
			{ kind: 'deep', reads: [] },
			{ kind: 'deep', reads: [from(0)] },
			plain(from(1)),
			{ kind: 'always', reads: [from(2, true), from(0, true)] },
			plain(),
			plain(from(4, true)),
			plain(from(1, true), from(3, true)),
		]
		const expected = evaluateAll(nodes, 0)
			.at(-1)
		expect(follow(nodes, [[write('other'), deepRead(4), deepRead(1), { type: 'read', index: 5, deep: false }], [write('other')]], false, widget => widget.properties.p6.subscribe(() => {})))
			.toEqual([expected, expected, expected])
	})

	it.each([1, 2, 3])('is no news while it persists, however many States that nothing reads a call writes (%d)', (writes) => {
		const { widget } = createHost([{ kind: 'always', reads: [] }, plain(from(0)), plain(from(1, true))], false)
		let notified = 0
		let written = 0
		widget.properties.p2.subscribe(() => notified++)
		const actions = Array.from({ length: writes }, () => write('other'))
		widget.methods.run(actions, () => ++written)
		widget.methods.run(actions, () => ++written)
		expect(notified)
			.toBe(0)
	})

	it('leaves cached what a call that only read evaluated, also above a Property that always overflows', () => {
		// The last one can be read only while the one below it is cached, like the end of a chain that is read in parts.
		const { control, read } = createHost([{ kind: 'always', reads: [] }, { kind: 'late', reads: [from(0, true)] }, plain(from(1))], false)
		const readDeep = (index: number): string => {
			control.deep = true
			const value = read(index)
			control.deep = false
			return value
		}
		expect([readDeep(2), read(0), read(1), readDeep(2), read(0), readDeep(2)])
			.toEqual([FAILED, FAILED, '1(caught)', '2(1(caught))', FAILED, '2(1(caught))'])
	})
})
