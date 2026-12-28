/**
 * Conformance regressions (issue #199): a Property that depends on a write-free Method must not perturb value
 * propagation to the other Properties downstream of it.
 *
 * A Property may invoke a transitively read-only Method. When alien-signals' own flush re-evaluates such a
 * Property (a subscription effect's dirty check), the flush runs at batch depth `0`, so the invocation's own
 * batch was the outermost one, and closing it re-entered alien-signals' flush while the Property's computed was
 * still mid-evaluation. That nested flush marked the Property's other pending dependents clean with their old
 * values: their subscribers were not notified and `get()` kept returning the old value. It needed a Method
 * whose diagnostic snapshot did not change (a changed snapshot held the flush back) and at least two
 * subscribed Properties at or downstream of the Method's reader. Every test therefore asserts every
 * subscriber and re-pulls every Property with `get()`.
 */

import type { ExecutionResult } from '../index'
import type { WidgetChild } from '../types'
import { describe, expect, it } from 'vitest'
import { createWidgetPlugin, createWidgetSystem, undocumented } from '../index'

interface NodeConfig {
	/** A Property dependency on the `out` of this widget. */
	readonly prev?: string
	/** A Method dependency on the `peek` (or `peekState`) of this widget. */
	readonly method?: string
	readonly viaState?: boolean
	/** `peek` throws when it would return this value; the reading compute catches it and adds 100. */
	readonly throwAt?: number
	/** The State the `setBoth` Method also writes. */
	readonly partner?: string
}

interface NodeInterfaces {
	config: { raw: NodeConfig, resolved: NodeConfig }
	state: { s: number }
	properties: { out: number }
	methods: {
		peek: () => number
		peekState: () => number
		setBoth: (value: number) => number
	}
}

const isNumber = (input: unknown): input is number => typeof input === 'number'

function numberOf(result: ExecutionResult<unknown, unknown> | null): number {
	return result !== null && result.ok && typeof result.value === 'number' ? result.value : 0
}

/** How often a Property that depends on a Method (`config.method`) has run its `compute`. */
const readerComputes = { count: 0 }

const nodePlugin = createWidgetPlugin('node')
	.description(undocumented)
	.interfaces<NodeInterfaces>()
	.config({
		description: undocumented,
		validate: (input): input is NodeConfig => typeof input === 'object' && input !== null,
		resolve: raw => raw!,
	})
	.state(state => state.s({ description: undocumented, validate: isNumber, default: () => 1 }))
	.properties(properties => properties.out({
		description: undocumented,
		registerDeps: ({ dep, config }) => ({
			s: dep.self.state.get('s'),
			prev: dep.widget(config.prev ?? 'absent')
				.optional()
				.properties
				.get('out'),
			peek: dep.widget(config.method ?? 'absent')
				.optional()
				.methods
				.invoke(config.viaState ? 'peekState' : 'peek'),
		}),
		compute: ({ deps, config }) => {
			if (config.method !== undefined)
				readerComputes.count++
			let sum = numberOf(deps.s()) + numberOf(deps.prev())
			if (config.method !== undefined) {
				try {
					sum += numberOf(deps.peek())
				}
				catch {
					sum += 100
				}
			}
			return sum
		},
	}))
	.methods(methods => methods
		.peek({
			description: undocumented,
			registerDeps: ({ dep }) => ({ out: dep.self.properties.get('out') }),
			validateArgs: (args): args is [] => args.length === 0,
			execute: ({ deps, config }) => {
				const value = numberOf(deps.out())
				if (value === config.throwAt)
					throw new Error('peek failed')
				return value
			},
		})
		.peekState({
			description: undocumented,
			registerDeps: ({ dep }) => ({ s: dep.self.state.get('s') }),
			validateArgs: (args): args is [] => args.length === 0,
			execute: ({ deps }) => numberOf(deps.s()),
		})
		.setBoth({
			description: undocumented,
			registerDeps: ({ dep, config }) => ({
				own: dep.self.state.set('s'),
				partner: dep.widget(config.partner ?? 'absent')
					.optional()
					.state
					.set('s'),
			}),
			validateArgs: (args): args is [number] => isNumber(args[0]),
			execute: ({ args, deps }) => {
				deps.own(args[0])
				deps.partner(args[0] + 1)
				return args[0]
			},
		}))
	.done()

const graphPlugin = createWidgetPlugin('graph')
	.description(undocumented)
	.interfaces<{ slots: { nodes: WidgetChild } }>()
	.slots({ nodes: { description: undocumented } })
	.done()

const system = createWidgetSystem({ plugins: [nodePlugin, graphPlugin] })

/**
 * `a`, `m` reading `a` through `a.peek()` (or `a.peekState()`), `t0` reading `m`, `t1` reading `t0`. Every
 * `out` is the widget's own State (1) plus what it reads: initially `a = 1, m = 2, t0 = 3, t1 = 4`.
 */
function createChain(m: NodeConfig = { method: 'a' }, a: NodeConfig = {}, extra: Array<{ id: string, config: NodeConfig }> = []) {
	const blueprint = system.createBlueprint({
		id: 'g',
		type: 'graph',
		slots: {
			nodes: [
				{ id: 'a', type: 'node', config: a },
				{ id: 'm', type: 'node', config: m },
				{ id: 't0', type: 'node', config: { prev: 'm' } },
				{ id: 't1', type: 'node', config: { prev: 't0' } },
				...extra.map(({ id, config }) => ({ id, type: 'node', config })),
			],
		},
	})
	if (blueprint.status !== 'valid')
		throw new Error('fixture setup error: the Blueprint is invalid')
	const runtime = blueprint.createRuntime()
	const widget = (id: string) => {
		const found = runtime.getWidget(id)
		if (found?.type !== 'node')
			throw new Error(`missing node ${id}`)
		return found
	}
	const notified: string[] = []
	const subscribe = (ids: readonly string[]) => {
		for (const id of ids) {
			widget(id).properties.out.subscribe(result => notified.push(`${id}=${numberOf(result)}`))
		}
	}
	const values = (ids: readonly string[] = ['m', 't0', 't1']) => Object.fromEntries(ids.map(id => [id, numberOf(widget(id).properties.out.get())]))
	return { runtime, widget, notified, subscribe, values }
}

const SUBSCRIPTION_ORDERS: ReadonlyArray<readonly string[]> = [
	['m', 't0', 't1'],
	['t0', 't1'],
	['t1', 't0'],
	['t0'],
	['t1'],
]

describe('a Property depending on a write-free Method', () => {
	for (const order of SUBSCRIPTION_ORDERS) {
		it(`notifies every subscriber and keeps every value fresh when ${order.join(', ')} are subscribed`, () => {
			const { widget, notified, subscribe, values } = createChain()
			subscribe(order)

			widget('a').state.s.set(5)

			const expected: Record<string, number> = { m: 6, t0: 7, t1: 8 }
			expect([...notified].sort())
				.toEqual(order.map(id => `${id}=${expected[id]}`)
					.sort())
			expect(values())
				.toEqual(expected)
		})
	}

	it('keeps the values fresh when nothing is subscribed', () => {
		const { widget, values } = createChain()
		expect(values())
			.toEqual({ m: 2, t0: 3, t1: 4 })

		widget('a').state.s.set(5)

		expect(values())
			.toEqual({ m: 6, t0: 7, t1: 8 })
	})

	it('does the same when the Method reads State directly', () => {
		const { widget, notified, subscribe, values } = createChain({ method: 'a', viaState: true })
		subscribe(['m', 't0', 't1'])

		widget('a').state.s.set(5)

		expect([...notified].sort())
			.toEqual(['m=6', 't0=7', 't1=8'])
		expect(values())
			.toEqual({ m: 6, t0: 7, t1: 8 })
	})

	it('does the same for sibling dependents of the Method\'s reader', () => {
		const { widget, notified, subscribe, values } = createChain({ method: 'a' }, {}, [{ id: 'u0', config: { prev: 'm' } }])
		subscribe(['t0', 'u0'])

		widget('a').state.s.set(5)

		expect([...notified].sort())
			.toEqual(['t0=7', 'u0=7'])
		expect(values(['m', 't0', 'u0']))
			.toEqual({ m: 6, t0: 7, u0: 7 })
	})

	it('does the same when the Method throws and the reading compute catches it', () => {
		const { widget, notified, subscribe, values } = createChain({ method: 'a' }, { throwAt: 5 })
		subscribe(['m', 't0', 't1'])

		widget('a').state.s.set(5)

		expect([...notified].sort())
			.toEqual(['m=101', 't0=102', 't1=103'])
		expect(values())
			.toEqual({ m: 101, t0: 102, t1: 103 })
	})

	it('does the same for the writes of one Method invocation', () => {
		const { widget, notified, subscribe, values } = createChain({ method: 'a' }, { partner: 'z' }, [{ id: 'z', config: {} }])
		subscribe(['m', 't0', 't1'])

		widget('a').methods.setBoth(5)

		expect([...notified].sort())
			.toEqual(['m=6', 't0=7', 't1=8'])
		expect(values())
			.toEqual({ m: 6, t0: 7, t1: 8 })
	})

	it('does the same for resetState()', () => {
		const { runtime, widget, notified, subscribe, values } = createChain()
		widget('a').state.s.set(5)
		subscribe(['m', 't0', 't1'])
		expect(values())
			.toEqual({ m: 6, t0: 7, t1: 8 })

		runtime.resetState()

		expect([...notified].sort())
			.toEqual(['m=2', 't0=3', 't1=4'])
		expect(values())
			.toEqual({ m: 2, t0: 3, t1: 4 })
	})
})

describe('a Method invoked from a listener during another operation', () => {
	it('has its subscribers notified after it returns, within the same outer operation', () => {
		const { widget } = createChain({ method: 'a' }, {}, [{ id: 'y', config: {} }])
		const order: string[] = []
		widget('a').state.s.subscribe(() => {
			order.push('x subscriber')
			widget('y').methods.setBoth(50)
			order.push('y.setBoth returned')
		})
		widget('y').state.s.subscribe(() => order.push('y subscriber'))

		widget('a').state.s.set(5)
		order.push('x.set returned')

		expect(order)
			.toEqual(['x subscriber', 'y.setBoth returned', 'y subscriber', 'x.set returned'])
	})

	it('notifies a Property reader of the Method before and after the write of a listener, computing it twice', () => {
		const { widget, notified, subscribe } = createChain({ method: 'a', prev: 'b' }, {}, [{ id: 'b', config: {} }])
		subscribe(['m'])
		widget('a').properties.out.subscribe((result) => {
			notified.push(`a=${numberOf(result)}`)
			widget('b').methods.setBoth(10)
		})
		expect(notified)
			.toEqual([])
		readerComputes.count = 0
		widget('m').properties.out.get()
		readerComputes.count = 0

		widget('a').state.s.set(5)

		expect(notified)
			.toEqual(['m=7', 'a=5', 'm=16'])
		expect(readerComputes.count)
			.toBe(2)
	})
})

describe('a Property that reads a State after invoking a Method that reads another Property', () => {
	interface Interfaces {
		state: { a: number, b: number }
		properties: { base: number, top: string }
		methods: { read: () => number }
	}

	const plugin = createWidgetPlugin('reader')
		.description(undocumented)
		.interfaces<Interfaces>()
		.state(state => state
			.a({ description: undocumented, validate: isNumber, default: () => 1 })
			.b({ description: undocumented, validate: isNumber, default: () => 1 }))
		.properties(properties => properties
			.base({
				description: undocumented,
				registerDeps: ({ dep }) => ({ a: dep.self.state.get('a') }),
				compute: ({ deps }) => numberOf(deps.a()),
			})
			.top({
				description: undocumented,
				registerDeps: ({ dep }) => ({ read: dep.self.methods.invoke('read'), b: dep.self.state.get('b') }),
				compute: ({ deps }) => `${numberOf(deps.read())}/${numberOf(deps.b())}`,
			}))
		.methods(methods => methods.read({
			description: undocumented,
			returns: undocumented,
			validateArgs: (args): args is [] => args.length === 0,
			registerDeps: ({ dep }) => ({ base: dep.self.properties.get('base') }),
			execute: ({ deps }) => numberOf(deps.base()),
		}))
		.done()

	it('still depends on that State: the Method\'s read gives the tracking back', () => {
		const blueprint = createWidgetSystem({ plugins: [plugin] })
			.createBlueprint({ id: 'x', type: 'reader' })
		if (blueprint.status !== 'valid')
			throw new Error('expected a valid Blueprint')
		const widget = blueprint.createRuntime()
			.getWidget('x')!
		expect(widget.properties.top.get())
			.toEqual({ ok: true, value: '1/1' })
		widget.state.b.set(2)
		expect(widget.properties.top.get())
			.toEqual({ ok: true, value: '1/2' })
		widget.state.a.set(3)
		expect(widget.properties.top.get())
			.toEqual({ ok: true, value: '3/2' })
	})
})
