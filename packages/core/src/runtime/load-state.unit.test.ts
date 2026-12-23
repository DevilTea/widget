/**
 * Conformance coverage for `runtime.loadState()` — DevilTea/widget Discussion #12, "Watchers, and
 * `loadState()` in place of `overrideStateDefaults`", decision 9: `set()` for several States as one
 * operation, and a diagnostic for each part of the values that names no State of this Runtime.
 */

import type { LoadStateDiagnostic, WidgetSystemRuntime } from '../index'
import type { WidgetChild } from '../types'
import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest'
import { createWidgetPlugin, createWidgetSystem, EMPTY_DIAGNOSTICS, setIsolatedErrorHandler, undocumented, WidgetSystemRuntimeDisposedError } from '../index'
import { inspectRuntime } from '../inspection'

interface FieldInterfaces {
	slots: { children: WidgetChild }
	state: { answer: number | null, plain: string }
	properties: { double: number, siblings: number }
	methods: { load: () => number }
}

let validated: unknown[] = []
let computes = 0
let onLoad: () => number = () => 0
let onValidate: (input: unknown) => void = () => {}

const field = createWidgetPlugin('field')
	.description(undocumented)
	.interfaces<FieldInterfaces>()
	.slots({ children: { description: undocumented } })
	.state(state => state
		.answer({
			description: undocumented,
			validate: (input, { addDiagnostic }): input is number | null => {
				validated.push(input)
				onValidate(input)
				if (input === 'throw')
					throw new Error('validate threw')
				if (input === 'reason')
					addDiagnostic({ message: 'because' })
				return input === null || typeof input === 'number'
			},
			default: () => 1,
		})
		.plain({ description: undocumented, validate: (input): input is string => typeof input === 'string' }))
	.properties(properties => properties
		.double({
			description: undocumented,
			registerDeps: ({ dep }) => ({ answer: dep.self.state.get('answer') }),
			compute: ({ deps }) => {
				computes++
				const answer = deps.answer()
				return answer.ok ? (answer.value ?? 0) * 2 : -1
			},
		})
		.siblings({
			description: undocumented,
			registerDeps: ({ dep }) => ({ a: dep.widget('a').state.get('answer'), b: dep.widget('b').state.get('answer') }),
			compute: ({ deps }) => {
				const [a, b] = [deps.a(), deps.b()]
				return Number(a.ok && a.value) + Number(b.ok && b.value)
			},
		}))
	.methods(methods => methods.load({
		description: undocumented,
		returns: undocumented,
		validateArgs: (args): args is [] => args.length === 0,
		execute: () => onLoad(),
	}))
	.done()

const stateless = createWidgetPlugin('stateless')
	.description(undocumented)
	.interfaces<Record<never, never>>()
	.done()

const system = createWidgetSystem({ plugins: [field, stateless] })

function create() {
	const blueprint = system.createBlueprint({
		id: 'root',
		type: 'field',
		slots: { children: [{ id: 'a', type: 'field' }, { id: 'b', type: 'field' }, { id: 'bare', type: 'stateless' }] },
	})
	if (blueprint.status !== 'valid')
		throw new Error('expected a valid Blueprint')
	const runtime = blueprint.createRuntime()
	const widget = (id: string) => {
		const found = runtime.getWidget(id)
		if (found?.type !== 'field')
			throw new Error('expected a field')
		return found
	}
	validated = []
	computes = 0
	return { runtime, widget }
}

const loose = (runtime: Pick<WidgetSystemRuntime, 'loadState'>, values: unknown) => runtime.loadState(values as Record<string, Record<string, unknown>>)

afterEach(() => {
	onLoad = () => 0
	onValidate = () => {}
	setIsolatedErrorHandler(null)
})

describe('loadState() is set() for several States', () => {
	it('sets the listed States, leaves the others alone and returns the shared empty snapshot', () => {
		const { runtime, widget } = create()
		widget('b').state.answer.set(7)

		const diagnostics = runtime.loadState({ a: { answer: 5, plain: 'x' } })

		expectTypeOf(diagnostics)
			.toEqualTypeOf<readonly LoadStateDiagnostic[]>()
		expect(diagnostics)
			.toBe(EMPTY_DIAGNOSTICS)
		expect([widget('a').state.answer.get(), widget('a').state.plain.get(), widget('b').state.answer.get(), widget('root').state.answer.get()])
			.toEqual([5, 'x', 7, 1])
	})

	it('every value goes through validate, an explicit undefined or null included', () => {
		const { runtime, widget } = create()

		expect(runtime.loadState({ a: { answer: null }, b: { answer: undefined } }))
			.toEqual([])

		expect(validated)
			.toEqual([null, undefined])
		expect(widget('a').state.answer.get())
			.toBe(null)
		// Rejected: the value it had stays, as after a rejected set().
		expect(widget('b').state.answer.get())
			.toBe(1)
		expect(widget('b').state.answer.getDiagnostics())
			.toMatchObject([{ code: 'invalid-state-value', location: { type: 'state', widgetId: 'b', key: 'answer' }, candidate: undefined }])
	})

	it('leaves the same values and diagnostics as the same set() calls', () => {
		const loaded = create()
		const written = create()
		for (const candidate of [3, 'no', 'reason', null, 4]) {
			loose(loaded.runtime, { a: { answer: candidate } })
			written.widget('a').state.answer.set(candidate as number)

			expect(loaded.widget('a').state.answer.get())
				.toBe(written.widget('a').state.answer.get())
			expect(loaded.runtime.getDiagnostics())
				.toEqual(written.runtime.getDiagnostics())
		}
	})

	it('notifies once, after all of the writes', () => {
		const { runtime, widget } = create()
		const sums: unknown[] = []
		const seen: unknown[] = []
		widget('root').properties.siblings.subscribe(result => sums.push(result.ok && result.value))
		widget('a').state.answer.subscribe(value => seen.push([value, widget('b').state.answer.get()]))
		const aggregate = vi.fn()
		runtime.subscribeDiagnostics(aggregate)

		loose(runtime, { a: { answer: 10, plain: 1 }, b: { answer: 20, plain: 2 } })

		expect(sums)
			.toEqual([30])
		expect(seen)
			.toEqual([[10, 20]])
		expect(aggregate)
			.toHaveBeenCalledTimes(1)
		expect(runtime.getDiagnostics())
			.toHaveLength(2)
	})

	it('writing the same value notifies nobody', () => {
		const { runtime, widget } = create()
		widget('a').properties.double.get()
		const listener = vi.fn()
		widget('a').state.answer.subscribe(listener)
		computes = 0

		runtime.loadState(runtime.snapshotState())

		expect(listener).not.toHaveBeenCalled()
		widget('a').properties.double.get()
		expect(computes)
			.toBe(0)
	})

	it('publishes State inspection facts like set()', () => {
		const { runtime } = create()
		const inspection = inspectRuntime(runtime)
		const node = inspection.blueprint.nodes.find(node => node.resolved && node.node.id === 'a')!
		const member = inspection.getWidget(node.nodeId)!.getState('answer')!

		runtime.loadState({ a: { answer: 8 } })

		expect(member.getSnapshot())
			.toMatchObject({ value: 8 })
	})

	it('an exception from validate reaches the caller; the values before it are set, the ones after it are not', () => {
		const { runtime, widget } = create()
		const listener = vi.fn()
		widget('root').state.answer.subscribe(listener)

		expect(() => loose(runtime, { root: { answer: 2 }, a: { answer: 'throw' }, b: { answer: 3 } }))
			.toThrow('validate threw')

		expect(['root', 'a', 'b'].map(id => widget(id).state.answer.get()))
			.toEqual([2, 1, 1])
		expect(listener.mock.calls)
			.toEqual([[2]])
		// The Runtime is not left inside the operation.
		widget('root').state.answer.set(4)
		expect(listener)
			.toHaveBeenLastCalledWith(4)
	})

	it('called by a listener or while a Method runs, it settles when the enclosing operation ends', () => {
		const { runtime, widget } = create()
		const sums: unknown[] = []
		widget('root').properties.siblings.subscribe(result => sums.push(result.ok && result.value))

		onLoad = () => {
			runtime.loadState({ a: { answer: 10 }, b: { answer: 20 } })
			return sums.length
		}
		expect(widget('root').methods.load())
			.toEqual({ ok: true, value: 0 })
		expect(sums)
			.toEqual([30])

		const unsubscribe = widget('root').state.answer.subscribe(() => void runtime.loadState({ a: { answer: 1 }, b: { answer: 1 } }))
		widget('root').state.answer.set(99)
		unsubscribe()
		expect(sums)
			.toEqual([30, 2])
	})

	it('reads everything the caller passed before the first write', () => {
		const { runtime, widget } = create()
		const values = {
			a: { answer: 5 },
			b: {
				get answer() {
					return (widget('a').state.answer.get() ?? 0) + 100
				},
			},
		}

		runtime.loadState(values)

		expect(widget('b').state.answer.get())
			.toBe(101)
	})

	it('handles special property names as ordinary ids and keys', () => {
		const { runtime } = create()

		expect(loose(runtime, JSON.parse('{ "__proto__": { "answer": 2 }, "a": { "__proto__": 1, "constructor": 2 } }')))
			.toMatchObject([
				{ code: 'unknown-state-widget', path: ['__proto__'] },
				{ code: 'unknown-state-member', path: ['a', '__proto__'] },
				{ code: 'unknown-state-member', path: ['a', 'constructor'] },
			])
	})

	it('resetState() goes back to creation, and loading again after it gives the loaded values', () => {
		const { runtime, widget } = create()
		const start = { a: { answer: 5 } }
		runtime.loadState(start)
		widget('a').state.answer.set(6)

		runtime.resetState()
		expect(widget('a').state.answer.get())
			.toBe(1)

		runtime.loadState(start)
		expect(widget('a').state.answer.get())
			.toBe(5)
	})

	it('stops with the disposed error when a validate disposes the Runtime, like the next set()', () => {
		const { runtime } = create()
		onValidate = (input) => {
			if (input === 2)
				runtime.dispose()
		}

		expect(() => runtime.loadState({ root: { answer: 2 }, a: { answer: 3 }, b: { answer: 4 } }))
			.toThrow(WidgetSystemRuntimeDisposedError)
		expect(validated)
			.toEqual([2])
	})

	it('throws after dispose, before it looks at the values', () => {
		const { runtime } = create()
		runtime.dispose()

		expect(() => loose(runtime, null))
			.toThrow(WidgetSystemRuntimeDisposedError)
	})
})

describe('loadState() skips what this Runtime does not have, one diagnostic per part', () => {
	it.each<[string, unknown, readonly { code: string, path?: readonly string[] }[]]>([
		['an argument that is not a record', 'text', [{ code: 'invalid-state-values' }]],
		['an array', [], [{ code: 'invalid-state-values' }]],
		['null', null, [{ code: 'invalid-state-values' }]],
		['no argument at all', undefined, [{ code: 'invalid-state-values' }]],
		['an unknown widget, whatever it lists', { ghost: { x: 1, y: 2 } }, [{ code: 'unknown-state-widget', path: ['ghost'] }]],
		['a widget without State', { bare: { x: 1 } }, [{ code: 'unsupported-state-target', path: ['bare'] }]],
		['a fragment that is not a record', { a: 'text' }, [{ code: 'invalid-state-fragment', path: ['a'] }]],
		['unknown members', { a: { x: 1, y: 2 } }, [{ code: 'unknown-state-member', path: ['a', 'x'] }, { code: 'unknown-state-member', path: ['a', 'y'] }]],
	])('%s', (_name, values, expected) => {
		const { runtime } = create()

		const diagnostics = loose(runtime, values)

		expect(diagnostics.map(({ message, ...rest }) => rest))
			.toEqual(expected.map(diagnostic => ({ ...diagnostic, location: { type: 'runtime' } })))
		// Returned only: they are no state of the Runtime.
		expect(runtime.getDiagnostics())
			.toEqual([])
	})

	it('the rest is still set', () => {
		const { runtime, widget } = create()

		const diagnostics = loose(runtime, { ghost: { answer: 1 }, a: { gone: 1, answer: 5 }, bare: {}, b: { answer: 6 } })

		expect(diagnostics.map(diagnostic => diagnostic.code))
			.toEqual(['unknown-state-widget', 'unknown-state-member', 'unsupported-state-target'])
		expect([widget('a').state.answer.get(), widget('b').state.answer.get()])
			.toEqual([5, 6])
	})
})
