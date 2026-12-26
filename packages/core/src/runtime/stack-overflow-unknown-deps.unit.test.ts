/**
 * Conformance: a Property whose evaluation overflowed the engine stack keeps up with every later write. Such an
 * evaluation may end before `compute` has read what it depends on, so any changed State of its Runtime makes it stale,
 * and each reader that is notified evaluates it again from its own frame ("Runtime Properties" and "Call-stack depth"
 * in the `@deviltea/widget-core` guide).
 */

import { signal } from 'alien-signals'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createWidgetPlugin, createWidgetSystem, setIsolatedErrorHandler, undocumented } from '../index'

/** A genuine engine stack overflow, captured once at a shallow stack so a compute can rethrow it. */
const engineOverflow = (() => {
	const exhaust = (): number => 1 + exhaust()
	try {
		return exhaust()
	}
	catch (error) {
		return error
	}
})()

const number = { description: undocumented, validate: (input: unknown): input is number => typeof input === 'number', default: () => 0 }
const TOO_DEEP = 100

/**
 * - `total` is `n * 10`. While `dive` runs, which stands for a read at the bottom of a recursion, it overflows before it
 *   has read anything; and with `n` at `TOO_DEEP` it overflows wherever it is read.
 * - `safe` catches what `total` throws.
 * - `mixed` reads `safe`, and whether `other` is odd.
 * - `constant` reads `total` and catches what it throws, for the same value either way.
 * - `outer` reads `total` that deep too, whoever reads `outer`.
 */
function createHost(options: { on?: readonly string[], broken?: number } = {}) {
	const control = { deep: false, runs: 0 }
	const nested = <Result>(read: () => Result): Result => {
		const { deep } = control
		control.deep = true
		try {
			return read()
		}
		finally {
			control.deep = deep
		}
	}
	const dive = (read: () => unknown): void => {
		try {
			nested(read)
		}
		catch {}
	}
	let builder = (createWidgetPlugin('host')
		.description(undocumented)
		.interfaces<any>() as any)
		.slots({ rows: { description: undocumented } })
		.state((state: any) => state.n(number)
			.other(number)
			.third(number))
		.properties((properties: any) => properties
			.total({
				description: undocumented,
				registerDeps: ({ dep }: any) => ({ n: dep.self.state.get('n') }),
				compute: ({ deps }: any) => {
					control.runs++
					if (control.deep)
						throw engineOverflow
					const { value } = deps.n()
					if (value === TOO_DEEP)
						throw engineOverflow
					return value * 10
				},
			})
			.safe({
				description: undocumented,
				registerDeps: ({ dep }: any) => ({ total: dep.self.properties.get('total') }),
				compute: ({ deps }: any) => {
					try {
						return deps.total().value
					}
					catch {
						return 'fallback'
					}
				},
			})
			.mixed({
				description: undocumented,
				registerDeps: ({ dep }: any) => ({ other: dep.self.state.get('other'), safe: dep.self.properties.get('safe') }),
				compute: ({ deps }: any) => `${deps.other().value % 2} ${deps.safe().value}`,
			})
			.constant({
				description: undocumented,
				registerDeps: ({ dep }: any) => ({ total: dep.self.properties.get('total') }),
				compute: ({ deps }: any) => {
					try {
						deps.total()
					}
					catch {}
					return 'same'
				},
			})
			.outer({
				description: undocumented,
				registerDeps: ({ dep }: any) => ({ n: dep.self.state.get('n'), total: dep.self.properties.get('total') }),
				compute: ({ deps }: any) => {
					deps.n()
					return nested(() => deps.total().value)
				},
			}))
		.methods((methods: any) => methods.run({
			description: undocumented,
			params: [undocumented],
			validateArgs: () => true,
			registerDeps: ({ dep }: any) => ({
				n: dep.self.state.set('n'),
				other: dep.self.state.set('other'),
				third: dep.self.state.set('third'),
				total: dep.self.properties.get('total'),
				safe: dep.self.properties.get('safe'),
			}),
			execute: ({ deps, args }: any) => args[0](deps),
		}))
	const seen: unknown[] = []
	if (options.on !== undefined) {
		builder = builder.watchers((watchers: any) => watchers.follow({
			description: undocumented,
			registerDeps: ({ dep }: any) => ({ total: dep.self.properties.get('total'), outer: dep.self.properties.get('outer') }),
			on: ({ deps }: any) => options.on!.map(name => deps[name]),
			execute: ({ deps }: any) => seen.push(deps.total().value),
		}))
	}
	// A watcher whose trigger throws an ordinary exception.
	const row = (createWidgetPlugin('row')
		.description(undocumented)
		.interfaces<any>() as any)
		.properties((properties: any) => properties.broken({
			description: undocumented,
			registerDeps: ({ dep }: any) => ({ n: dep.widget('host').state.get('n') }),
			compute: ({ deps }: any) => {
				if (deps.n().value > 0)
					throw new TypeError('broken')
				return 0
			},
		}))
		.watchers((watchers: any) => watchers.idle({
			description: undocumented,
			registerDeps: ({ dep }: any) => ({ broken: dep.self.properties.get('broken') }),
			on: ({ deps }: any) => [deps.broken],
			execute: () => {},
		}))
		.done()
	const blueprint = (createWidgetSystem({ plugins: [builder.done(), row] } as never) as any).createBlueprint({
		id: 'host',
		type: 'host',
		slots: { rows: Array.from({ length: options.broken ?? 0 }, (_, index) => ({ id: `row${index}`, type: 'row' })) },
	})
	const runtime = blueprint.createRuntime()
	const { state, properties, methods } = runtime.getWidget('host')
	const hear = (name: 'total' | 'safe' | 'mixed' | 'constant' | 'outer'): unknown[] => {
		const heard: unknown[] = []
		properties[name].subscribe((result: any) => heard.push(result.value))
		return heard
	}
	return { runtime, control, dive, hear, state, properties, methods, seen }
}

let previousHandler: ReturnType<typeof setIsolatedErrorHandler>
let isolated: unknown[] = []
beforeEach(() => {
	isolated = []
	previousHandler = setIsolatedErrorHandler(error => isolated.push(error))
})
afterEach(() => {
	setIsolatedErrorHandler(previousHandler)
})

describe('a Property that overflowed before it read what it depends on', () => {
	it.each(['a Method', 'a listener', 'the host'])('notifies its subscriber of later writes when %s read it deep in a recursion', (reader) => {
		const { dive, hear, state, properties, methods } = createHost()
		const heard = hear('total')
		if (reader === 'a listener')
			state.other.subscribe(() => dive(() => properties.total.get()))
		state.n.set(1)
		state.n.set(TOO_DEEP)
		if (reader === 'a Method') {
			methods.run((deps: any) => {
				dive(deps.total)
				deps.n(4)
			})
		}
		else {
			if (reader === 'a listener')
				state.other.set(1)
			else
				dive(() => properties.total.get())
			state.n.set(4)
		}
		for (const value of [5, 6])
			state.n.set(value)
		expect(heard)
			.toEqual([10, 40, 50, 60])
	})

	it('notifies its subscriber when a listener that reads it that deep runs first on every write', () => {
		const { dive, hear, state, properties } = createHost()
		state.n.set(TOO_DEEP)
		state.n.subscribe(() => dive(() => properties.total.get()))
		const heard = hear('total')
		dive(() => properties.total.get())
		for (const value of [4, 5])
			state.n.set(value)
		expect(heard)
			.toEqual([40, 50])
	})

	it('links a subscription made in the same call to what it depends on', () => {
		const { dive, hear, state, properties } = createHost()
		let heard: unknown[] = []
		const stop = state.other.subscribe(() => {
			stop()
			dive(() => properties.total.get())
			heard = hear('total')
		})
		state.other.set(1)
		for (const value of [2, 3])
			state.n.set(value)
		expect(heard)
			.toEqual([20, 30])
		expect(isolated)
			.toEqual([])
	})

	it('is evaluated again for a Method that writes and reads it once more', () => {
		const { dive, methods } = createHost()
		const read: unknown[] = []
		methods.run((deps: any) => {
			dive(deps.total)
			read.push(deps.safe().value)
			deps.n(5)
			read.push(deps.total().value, deps.safe().value)
		})
		expect(read)
			.toEqual(['fallback', 50, 50])
	})

	it('leaves a Property that caught the overflow in step with every later write', () => {
		const { dive, properties, state, methods } = createHost()
		const read: unknown[] = []
		for (const first of [1, 5]) {
			methods.run((deps: any) => {
				deps.n(first)
				dive(deps.total)
				deps.safe()
			})
			for (const value of [first + 1, first + 2]) {
				state.n.set(value)
				read.push(properties.safe.get().value)
			}
		}
		expect(read)
			.toEqual([20, 30, 60, 70])
	})

	it('notifies its subscriber of the second write of one call', () => {
		const { dive, hear, state, methods, properties } = createHost()
		state.n.set(TOO_DEEP)
		const heard = hear('total')
		// Runs before the subscriber, and evaluates `total` from too deep.
		state.other.subscribe(() => dive(() => properties.total.get()))
		methods.run((deps: any) => {
			deps.other(1)
			deps.n(5)
		})
		expect(heard)
			.toEqual([50])
	})

	it('notifies its subscriber after each of several overflows', () => {
		const { dive, hear, state, properties } = createHost()
		const heard = hear('total')
		for (const value of [1, 2, 3]) {
			state.n.set(TOO_DEEP)
			dive(() => properties.total.get())
			state.n.set(value)
		}
		expect(heard)
			.toEqual([10, 20, 30])
	})

	it('is no change for a Property that caught it while the overflow persists', () => {
		const { control, hear, state } = createHost()
		const heard = hear('safe')
		state.n.set(TOO_DEEP)
		control.runs = 0
		for (const value of [1, 2, 3])
			state.other.set(value)
		expect(heard)
			.toEqual(['fallback'])
		// Each changed State makes it stale once, and when the call ends it gets another chance: who read it may have been deep.
		expect(control.runs)
			.toBe(6)
		// A write that changes nothing does not.
		state.other.set(3)
		expect(control.runs)
			.toBe(6)
	})
})

describe('an overflow under a reader', () => {
	it('is evaluated again for the next subscriber when the reader before it only got the exception', () => {
		const { hear, state } = createHost()
		hear('outer')
		const total = hear('total')
		// `total` is evaluated by `outer` first, too deep, in every write.
		for (const value of [1, 2, 3])
			state.n.set(value)
		expect(total)
			.toEqual([10, 20, 30])
	})

	it.each([[['outer', 'total']], [['total', 'outer']]])('is evaluated again for the next trigger of a watcher on %j', (on) => {
		const { seen, state } = createHost({ on })
		for (const value of [1, 2, 3])
			state.n.set(value)
		expect(seen)
			.toEqual([10, 20, 30])
	})

	it('is evaluated again for each of many subscribers that each overflow it in turn', () => {
		const { dive, hear, state, properties } = createHost()
		for (let listener = 0; listener < 90; listener++)
			state.n.subscribe(() => dive(() => properties.total.get()))
		const heard = hear('total')
		state.n.set(1)
		expect(heard)
			.toEqual([10])
	})

	it('is evaluated again however many Properties threw an ordinary exception in the call', () => {
		const { dive, hear, state, properties } = createHost({ broken: 150 })
		state.n.subscribe(() => dive(() => properties.total.get()))
		const heard = hear('total')
		for (const value of [1, 2])
			state.n.set(value)
		expect(heard)
			.toEqual([10, 20])
	})

	it('is the outcome within the call for a `compute` that creates a Runtime with watchers', () => {
		const plugin = (createWidgetPlugin('part')
			.description(undocumented)
			.interfaces<any>() as any)
			.state((state: any) => state.n(number))
			.watchers((watchers: any) => watchers.idle({
				description: undocumented,
				registerDeps: ({ dep }: any) => ({ n: dep.self.state.get('n') }),
				on: ({ deps }: any) => [deps.n],
				execute: () => {},
			}))
			.done()
		const part = (createWidgetSystem({ plugins: [plugin] } as never) as any).createBlueprint({ id: 'part', type: 'part' })
		let runs = 0
		const host = (createWidgetPlugin('host')
			.description(undocumented)
			.interfaces<any>() as any)
			.properties((properties: any) => properties
				.heavy({
					description: undocumented,
					compute: () => {
						throw engineOverflow
					},
				})
				.forecast({
					description: undocumented,
					registerDeps: ({ dep }: any) => ({ heavy: dep.self.properties.get('heavy') }),
					compute: ({ deps }: any) => {
						// Ends the test if nothing else does.
						if (++runs > 1000)
							return 'never ends'
						const runtime = part.createRuntime()
						runtime.getWidget('part').state.n.set(runs)
						return deps.heavy().value
					},
				}))
			.done()
		const { properties } = (createWidgetSystem({ plugins: [host] } as never) as any).createBlueprint({ id: 'host', type: 'host' })
			.createRuntime()
			.getWidget('host')
		for (let call = 0; call < 3; call++) {
			expect(() => properties.forecast.get())
				.toThrow(engineOverflow as Error)
		}
		expect(runs)
			.toBeLessThan(10)
	})
})

describe('a read that evaluates a persisting overflow again', () => {
	it('notifies nobody of a value that it had before, also above a long chain that branches and joins', () => {
		const from = (...names: string[]) => ({ dep }: any) => Object.fromEntries(names.map(name => [name, dep.self.properties.get(name)]))
		const caught = (read: () => any, fallback: unknown): unknown => {
			try {
				return read().value
			}
			catch {
				return fallback
			}
		}
		for (let above = 1; above <= 9; above++) {
			const plugin = (createWidgetPlugin('host')
				.description(undocumented)
				.interfaces<any>() as any)
				.properties((properties: any) => {
					let builder = properties.total({
						description: undocumented,
						compute: () => {
							throw engineOverflow
						},
					})
					const link = (name: string, below: string): void => {
						builder = builder[name]({ description: undocumented, registerDeps: from(below), compute: ({ deps }: any) => deps[below]().value })
					}
					link('a1', 'total')
					for (let index = 2; index <= 7; index++)
						link(`a${index}`, `a${index - 1}`)
					builder = builder.b({ description: undocumented, registerDeps: from('a3', 'a7'), compute: ({ deps }: any) => [caught(deps.a3, 0), deps.a7().value] })
					link('b1', 'b')
					link('b2', 'b1')
					builder = builder.safe({ description: undocumented, registerDeps: from('b2'), compute: ({ deps }: any) => caught(deps.b2, 'too deep') })
						.c0({ description: undocumented, registerDeps: from('safe', 'b2'), compute: ({ deps }: any) => [deps.safe().value, deps.b2().value] })
					for (let index = 1; index <= above; index++)
						link(`c${index}`, `c${index - 1}`)
					return builder
				})
				.done()
			const { properties } = (createWidgetSystem({ plugins: [plugin] } as never) as any).createBlueprint({ id: 'host', type: 'host' })
				.createRuntime()
				.getWidget('host')
			const heard: unknown[] = []
			properties.safe.subscribe((result: any) => heard.push(result.value))
			for (let read = 0; read < 5; read++) {
				expect(() => properties[`c${above}`].get())
					.toThrow(engineOverflow as Error)
				expect(properties.safe.get().value)
					.toBe('too deep')
			}
			expect(heard)
				.toEqual([])
		}
	})

	it('notifies nobody when a call writes two other States', () => {
		const { hear, state, methods, control } = createHost()
		state.n.set(TOO_DEEP)
		const heard = hear('constant')
		const fallbacks = hear('safe')
		for (const value of [1, 2]) {
			control.runs = 0
			methods.run((deps: any) => {
				deps.other(value)
				deps.third(value)
			})
			expect(control.runs)
				.toBeLessThanOrEqual(3)
		}
		expect([heard, fallbacks])
			.toEqual([[], []])
	})

	it('comes to an end when a listener writes two States each time', () => {
		const { hear, state, properties } = createHost()
		hear('safe')
		let calls = 0
		properties.safe.subscribe(() => {
			calls++
			state.other.set(calls)
			state.third.set(calls)
		})
		state.n.set(TOO_DEEP)
		expect([calls, isolated])
			.toEqual([1, []])
	})

	it('still notifies of a write that leaves the value as it was', () => {
		const { hear, state } = createHost()
		const heard = hear('safe')
		state.n.set(TOO_DEEP)
		state.n.set(1)
		state.n.set(TOO_DEEP)
		expect(heard)
			.toEqual(['fallback', 10, 'fallback'])
	})

	it('still notifies of such a write after the overflow was evaluated again', () => {
		const { hear, state, properties } = createHost()
		const heard = hear('mixed')
		state.n.set(TOO_DEEP)
		state.other.set(1)
		expect(() => properties.total.get())
			.toThrow(RangeError)
		state.other.set(3)
		expect(heard)
			.toEqual(['0 fallback', '1 fallback', '1 fallback'])
	})

	it('notifies nobody of an equal value after a write that everybody heard of', () => {
		const { control, hear, state, properties } = createHost()
		const heard = hear('constant')
		control.deep = true
		state.n.set(1)
		control.deep = false
		expect(heard)
			.toEqual(['same'])
		properties.total.get()
		properties.constant.get()
		expect(heard)
			.toEqual(['same'])
	})

	it('notifies of the value when it no longer overflows, without a write', () => {
		const { control, hear, state, properties } = createHost()
		const heard = hear('safe')
		control.deep = true
		state.n.set(1)
		control.deep = false
		properties.total.get()
		expect(heard)
			.toEqual(['fallback', 10])
	})

	it.each(['another Runtime', 'a signal'])('leaves what %s changes news, also with an equal value', (source) => {
		const other = createHost()
		const outside = signal(1)
		const write = source === 'a signal' ? outside : other.state.n.set
		const reader = (createWidgetPlugin('reader')
			.description(undocumented)
			.interfaces<any>() as any)
			.properties((properties: any) => properties.parity({
				description: undocumented,
				compute: () => (source === 'a signal' ? outside() : other.state.n.get()) % 2,
			}))
			.done()
		const runtime = (createWidgetSystem({ plugins: [reader] })
			.createBlueprint({ id: 'reader', type: 'reader' } as never) as any)
			.createRuntime()
		const heard: unknown[] = []
		runtime.getWidget('reader').properties.parity.subscribe((result: any) => heard.push(result.value))
		write(1)
		heard.length = 0
		write(3)
		write(5)
		write(6)
		expect(heard)
			.toEqual([1, 1, 0])
	})
})

describe('a write that a read deep in a recursion saw first', () => {
	it('reaches a subscriber whose own evaluation overflowed before', () => {
		const { dive, hear, state, properties, methods } = createHost()
		const heard = hear('total')
		for (const value of [2, 4]) {
			dive(() => state.n.set(value - 1))
			methods.run((deps: any) => {
				deps.n(value)
				dive(deps.total)
			})
			expect(heard.at(-1))
				.toBe(value * 10)
			expect(properties.total.get().value)
				.toBe(value * 10)
		}
		expect(heard)
			.toEqual([20, 40])
	})

	it.each(['total', 'safe'])('reaches it on every write when a listener reads %s first', (read) => {
		const { dive, hear, state, properties } = createHost()
		state.n.subscribe(() => dive(() => properties[read].get()))
		const heard = hear('total')
		dive(() => state.n.set(1))
		for (const value of [2, 3, 4])
			state.n.set(value)
		expect(heard)
			.toEqual([20, 30, 40])
	})

	it('is evaluated once more for all who wait, who hear nothing when it overflows for them too', () => {
		const { control, dive, hear, state, properties } = createHost()
		state.other.subscribe(() => dive(() => properties.total.get()))
		hear('total')
		const heard = Array.from({ length: 20 }, () => hear('mixed'))
		state.n.set(TOO_DEEP)
		control.runs = 0
		isolated.length = 0
		state.other.set(1)
		expect(control.runs)
			.toBeLessThanOrEqual(4)
		expect(isolated)
			.toEqual([])
		expect(heard)
			.toEqual(Array.from({ length: 20 })
				.fill(['0 fallback', '1 fallback']))
	})

	it('lets no other overflow recover unnoticed when it reaches them', () => {
		const control = { deep: false, isLowDeep: false }
		let builder: any = createWidgetPlugin('chain')
			.description(undocumented)
			.interfaces<any>()
		builder = builder.state((state: any) => state.n(number))
			.properties((properties: any) => properties
				.low({
					description: undocumented,
					registerDeps: ({ dep }: any) => ({ n: dep.self.state.get('n') }),
					compute: ({ deps }: any) => {
						if (control.isLowDeep)
							throw engineOverflow
						return deps.n().value
					},
				})
				.caught({
					description: undocumented,
					registerDeps: ({ dep }: any) => ({ low: dep.self.properties.get('low') }),
					compute: ({ deps }: any) => {
						try {
							return deps.low().value
						}
						catch {
							return 'fallback'
						}
					},
				})
				.broken({
					description: undocumented,
					registerDeps: ({ dep }: any) => ({ low: dep.self.properties.get('low') }),
					compute: ({ deps }: any) => {
						if (!control.deep)
							deps.low()
						throw engineOverflow
					},
				})
				.top({
					description: undocumented,
					registerDeps: ({ dep }: any) => ({ caught: dep.self.properties.get('caught'), broken: dep.self.properties.get('broken') }),
					compute: ({ deps }: any) => {
						const { value } = deps.caught()
						try {
							deps.broken()
						}
						catch {}
						return value
					},
				})
				.shown({
					description: undocumented,
					registerDeps: ({ dep }: any) => ({ top: dep.self.properties.get('top') }),
					compute: ({ deps }: any) => deps.top().value,
				}))
			.methods((methods: any) => methods.run({
				description: undocumented,
				params: [undocumented],
				validateArgs: () => true,
				registerDeps: ({ dep }: any) => ({ n: dep.self.state.set('n'), top: dep.self.properties.get('top') }),
				execute: ({ deps, args }: any) => {
					deps.n(args[0])
					control.deep = true
					control.isLowDeep = args[0] === 2
					deps.top()
					control.deep = false
					control.isLowDeep = false
				},
			}))
		const blueprint = createWidgetSystem({ plugins: [builder.done()] })
			.createBlueprint({ id: 'chain', type: 'chain' } as any) as any
		const { properties, methods } = blueprint.createRuntime()
			.getWidget('chain')
		methods.run(1)
		const heard: unknown[] = []
		properties.shown.subscribe((result: any) => heard.push(result.value))
		methods.run(2)
		expect(heard)
			.toEqual(['fallback', 2])
		expect(properties.shown.get().value)
			.toBe(2)
	})

	it('is heard by a subscriber whose own listener evaluated the overflow again', () => {
		const { dive, state, properties, methods } = createHost()
		const heard: unknown[] = []
		properties.safe.subscribe((result: any) => {
			heard.push(result.value)
			properties.total.get()
		})
		methods.run((deps: any) => {
			deps.n(1)
			dive(deps.safe)
		})
		expect(heard)
			.toEqual(['fallback', 10])
		state.n.set(2)
		expect(heard)
			.toEqual(['fallback', 10, 20])
	})

	it('is heard above a Property that overflowed on what it made of the overflow, and beside one that always does', () => {
		// `base` overflows while deep, `pivot` when the `last` link above `base` did, and `always` wherever it is read.
		const control = { deep: false }
		const caught = (read: () => any) => {
			try {
				return read().value
			}
			catch {
				return 'caught'
			}
		}
		const property = (names: readonly string[], compute: (...deps: any[]) => unknown) => ({
			description: undocumented,
			registerDeps: ({ dep }: any) => names.map(name => dep.self.properties.get(name)),
			compute: ({ deps }: any) => compute(...deps),
		})
		const throwIf = (overflows: boolean, value: unknown) => {
			if (overflows)
				throw engineOverflow
			return value
		}
		const plugin = (createWidgetPlugin('graph')
			.description(undocumented)
			.interfaces<any>() as any)
			.state((state: any) => state.other(number))
			.properties((properties: any) => properties
				.base(property([], () => throwIf(control.deep, 1)))
				.link(property(['base'], base => base().value))
				.last(property(['link'], link => link().value))
				.pivot(property(['last'], (last) => {
					const value = caught(last)
					return throwIf(value === 'caught', value)
				}))
				.above(property(['pivot'], pivot => pivot().value))
				.always(property(['above'], (above) => {
					above()
					return throwIf(true, 0)
				}))
				.higher(property(['always'], always => always().value))
				.highest(property(['higher'], higher => higher().value))
				.top(property(['pivot', 'highest'], (pivot, highest) => `${caught(pivot)} ${caught(highest)}`)))
			.methods((methods: any) => methods.write({
				description: undocumented,
				validateArgs: () => true,
				registerDeps: ({ dep }: any) => ({ other: dep.self.state.set('other'), pivot: dep.self.properties.get('pivot') }),
				execute: ({ deps, args: [value, readsDeep] }: any) => {
					deps.other(value)
					control.deep = readsDeep
					if (readsDeep)
						caught(deps.pivot)
					control.deep = false
				},
			}))
			.done()
		const { properties, methods } = (createWidgetSystem({ plugins: [plugin] } as never) as any)
			.createBlueprint({ id: 'graph', type: 'graph' })
			.createRuntime()
			.getWidget('graph')
		const heard: unknown[] = []
		control.deep = true
		properties.top.subscribe((result: any) => heard.push(result.value))
		control.deep = false
		methods.write(1, true)
		methods.write(2, false)
		expect([heard, properties.top.get().value])
			.toEqual([['1 caught'], '1 caught'])
	})

	it.each(['before', 'after'])('is heard by such a subscriber too when its listener writes another State %s that', (when) => {
		const { dive, hear, state, properties, methods } = createHost()
		const heard: unknown[] = []
		let log = 0
		properties.safe.subscribe((result: any) => {
			heard.push(result.value)
			if (when === 'before')
				state.other.set(++log)
			properties.total.get()
			if (when === 'after')
				state.other.set(++log)
		})
		methods.run((deps: any) => {
			deps.n(1)
			dive(deps.safe)
		})
		expect(heard)
			.toEqual(['fallback', 10])
		const later = hear('safe')
		state.n.set(2)
		expect([heard.at(-1), later])
			.toEqual([20, [20]])
	})

	it('is heard in every Runtime that the call wrote', () => {
		const hosts = [createHost(), createHost(), createHost()]
		const heard = hosts.map(({ hear }) => hear('safe'))
		const run = (index: number): void => hosts[index]?.methods.run((deps: any) => {
			deps.n(1)
			hosts[index]!.dive(deps.safe)
			deps.n(2)
			hosts[index]!.dive(deps.total)
			run(index + 1)
		})
		for (const { dive, state } of hosts)
			dive(() => state.n.set(1))
		run(0)
		expect([heard.map(values => values.at(-1)), hosts.map(({ properties }) => properties.safe.get().value)])
			.toEqual([[20, 20, 20], [20, 20, 20]])
	})

	it.each(['the Runtime', 'the widget'])('is a reset of %s too', (reset) => {
		const { runtime, dive, properties, methods } = createHost()
		methods.run((deps: any) => {
			deps.n(1)
			dive(deps.total)
			expect(deps.safe().value)
				.toBe('fallback')
		})
		const target = reset === 'the Runtime' ? runtime : runtime.getWidget('host')
		target.resetState()
		expect(properties.safe.get().value)
			.toBe(0)
	})
})

describe('a Property that caught an overflow before it overflowed itself', () => {
	/** `inner` always overflows. `outer` catches that, and reads `n` only where the stack still has room. */
	function createCatcher() {
		const control = { deep: false }
		const plugin = (createWidgetPlugin('catcher')
			.description(undocumented)
			.interfaces<any>() as any)
			.state((state: any) => state.n(number)
				.other(number))
			.properties((properties: any) => properties
				.inner({
					description: undocumented,
					compute: () => {
						throw engineOverflow
					},
				})
				.outer({
					description: undocumented,
					registerDeps: ({ dep }: any) => ({ inner: dep.self.properties.get('inner'), n: dep.self.state.get('n') }),
					compute: ({ deps }: any) => {
						try {
							deps.inner()
						}
						catch {}
						if (control.deep)
							throw engineOverflow
						return deps.n().value
					},
				}))
			.methods((methods: any) => methods.readAndWrite({
				description: undocumented,
				validateArgs: () => true,
				registerDeps: ({ dep }: any) => ({ inner: dep.self.properties.get('inner'), other: dep.self.state.set('other') }),
				execute: ({ deps }: any) => {
					try {
						deps.inner()
					}
					catch {}
					deps.other(1)
				},
			}))
			.done()
		const { state, properties, methods } = (createWidgetSystem({ plugins: [plugin] } as never) as any)
			.createBlueprint({ id: 'catcher', type: 'catcher' })
			.createRuntime()
			.getWidget('catcher')
		const heard: unknown[] = []
		properties.outer.subscribe((result: any) => heard.push(result.value))
		const writeDeep = (value: number): void => {
			control.deep = true
			state.n.set(value)
			control.deep = false
		}
		return { state, methods, heard, writeDeep }
	}

	it.each([1, 2, 3])('notifies its subscriber of later writes after %d that overflowed', (deepWrites) => {
		const { state, heard, writeDeep } = createCatcher()
		for (let write = 1; write <= deepWrites; write++)
			writeDeep(write)
		state.n.set(10)
		state.n.set(11)
		expect(heard)
			.toEqual([10, 11])
	})

	it('is evaluated again after a write that only follows a read of what it caught', () => {
		const { methods, heard, writeDeep } = createCatcher()
		writeDeep(1)
		methods.readAndWrite()
		expect(heard)
			.toEqual([1])
	})
})

describe('a Property that overflowed on the value another one made of an overflow', () => {
	/**
	 * `q` is `n`, and overflows while `deep`. `c` catches that, for a value that is too deep for `x`, which reads `c` and
	 * then `q`. `y` catches what `x` throws.
	 */
	function createChain() {
		const control = { deep: false, broken: false }
		const caught = (read: () => any, fallback: unknown) => {
			try {
				return read().value
			}
			catch (error) {
				return error instanceof TypeError ? 'broken' : fallback
			}
		}
		const plugin = (createWidgetPlugin('chain')
			.description(undocumented)
			.interfaces<any>() as any)
			.state((state: any) => state.n(number)
				.other(number))
			.properties((properties: any) => properties
				.q({
					description: undocumented,
					registerDeps: ({ dep }: any) => dep.self.state.get('n'),
					compute: ({ deps }: any) => {
						if (control.deep)
							throw engineOverflow
						return deps().value
					},
				})
				.c({
					description: undocumented,
					registerDeps: ({ dep }: any) => dep.self.properties.get('q'),
					compute: ({ deps }: any) => caught(deps, TOO_DEEP),
				})
				.x({
					description: undocumented,
					registerDeps: ({ dep }: any) => [dep.self.properties.get('c'), dep.self.properties.get('q')],
					compute: ({ deps: [c, q] }: any) => {
						const { value } = c()
						q()
						if (value === TOO_DEEP)
							throw engineOverflow
						if (control.broken)
							throw new TypeError('broken')
						return value
					},
				})
				.y({
					description: undocumented,
					registerDeps: ({ dep }: any) => dep.self.properties.get('x'),
					compute: ({ deps }: any) => caught(deps, 'fallback'),
				}))
			.methods((methods: any) => methods.apply({
				description: undocumented,
				validateArgs: () => true,
				registerDeps: ({ dep }: any) => ({ n: dep.self.state.set('n'), other: dep.self.state.set('other'), y: dep.self.properties.get('y'), q: dep.self.properties.get('q') }),
				execute: ({ deps, args: [n] }: any) => {
					control.deep = true
					deps.n(n)
					deps.y()
					deps.other(n)
					caught(deps.q, 0)
					control.deep = false
				},
			}))
			.done()
		return {
			control,
			...(createWidgetSystem({ plugins: [plugin] } as never) as any)
				.createBlueprint({ id: 'chain', type: 'chain' })
				.createRuntime()
				.getWidget('chain'),
		}
	}

	it.each([[false, 5], [true, 'broken']])('is evaluated again for what caught it, once it completes (throwing: %s)', (broken, value) => {
		const { control, state, properties } = createChain()
		state.n.set(5)
		control.deep = true
		expect(properties.y.get().value)
			.toBe('fallback')
		state.other.set(1)
		properties.c.get()
		control.deep = false
		control.broken = broken
		properties.y.get()
		properties.c.get()
		if (broken) {
			expect(() => properties.x.get())
				.toThrow(TypeError)
		}
		else {
			properties.x.get()
		}
		expect(properties.y.get().value)
			.toBe(value)
	})

	it.each([['y'], ['x', 'y'], ['y', 'x']])('tells the subscribers of %s %s', (...names) => {
		const { state, properties, methods } = createChain()
		state.n.set(5)
		const heard: Record<string, unknown> = {}
		for (const name of names) {
			properties[name].subscribe((result: any) => {
				heard[name] = result.value
			})
		}
		methods.apply(7)
		expect([heard.y, properties.y.get().value])
			.toEqual([7, 7])
		state.n.set(8)
		expect(heard.y)
			.toBe(8)
	})
})

describe('an ordinary exception', () => {
	it('stays the outcome when a State changes that the Property does not depend on', () => {
		let runs = 0
		const plugin = (createWidgetPlugin('thrower')
			.description(undocumented)
			.interfaces<any>() as any)
			.state((state: any) => state.n(number)
				.other(number))
			.properties((properties: any) => properties.broken({
				description: undocumented,
				registerDeps: ({ dep }: any) => ({ n: dep.self.state.get('n') }),
				compute: ({ deps }: any) => {
					runs++
					throw new TypeError(`broken ${deps.n().value}`)
				},
			}))
			.done()
		const { state, properties } = (createWidgetSystem({ plugins: [plugin] } as never) as any)
			.createBlueprint({ id: 'thrower', type: 'thrower' })
			.createRuntime()
			.getWidget('thrower')
		const read = (): number => {
			expect(() => properties.broken.get())
				.toThrow(TypeError)
			return runs
		}
		expect(read())
			.toBe(1)
		state.other.set(1)
		expect(read())
			.toBe(1)
		state.n.set(1)
		expect(read())
			.toBe(2)
	})
})

describe('a Property that overflows again before it reads what it depends on', () => {
	it('leaves the outcome of that cached, for a read that can use it but not evaluate it', () => {
		const control = { depth: 0 }
		const plugin = createWidgetPlugin('host')
			.description(undocumented)
			.interfaces<{ properties: { base: number, top: number } }>()
			.properties(properties => properties
				.base({
					description: undocumented,
					compute: () => {
						if (control.depth > 0)
							throw engineOverflow
						return 1
					},
				})
				.top({
					description: undocumented,
					registerDeps: ({ dep }) => ({ base: dep.self.properties.get('base') }),
					compute: ({ deps }) => {
						if (control.depth > 0)
							throw engineOverflow
						control.depth++
						try {
							const base = deps.base()
							return base.ok ? base.value + 1 : 0
						}
						finally {
							control.depth--
						}
					},
				}))
			.done()
		const blueprint = createWidgetSystem({ plugins: [plugin] })
			.createBlueprint({ id: 'host', type: 'host' })
		if (blueprint.status !== 'valid')
			throw new Error('Expected a valid Blueprint.')
		const { properties } = blueprint.createRuntime()
			.getWidget('host')!
		expect(() => properties.top.get())
			.toThrow(RangeError)
		properties.base.get()
		control.depth = 1
		expect(() => properties.top.get())
			.toThrow(RangeError)
		control.depth = 0
		expect(properties.top.get())
			.toEqual({ ok: true, value: 2 })
	})
})

describe('an overflow of a Property that catches a persisting one', () => {
	it('is no news when a write of what another reader depends on evaluates both again', () => {
		const plugin = createWidgetPlugin('host')
			.description(undocumented)
			.interfaces<{ state: { n: number }, properties: { always: number, catching: number, above: string, reader: number } }>()
			.state(state => state.n(number))
			.properties(properties => properties
				.always({
					description: undocumented,
					compute: () => {
						throw engineOverflow
					},
				})
				.catching({
					description: undocumented,
					registerDeps: ({ dep }) => ({ always: dep.self.properties.get('always') }),
					compute: ({ deps }) => {
						try {
							deps.always()
						}
						catch {}
						throw engineOverflow
					},
				})
				.above({
					description: undocumented,
					registerDeps: ({ dep }) => ({ catching: dep.self.properties.get('catching') }),
					compute: ({ deps }) => {
						try {
							deps.catching()
							return 'completed'
						}
						catch {
							return 'caught'
						}
					},
				})
				.reader({
					description: undocumented,
					registerDeps: ({ dep }) => ({ always: dep.self.properties.get('always'), n: dep.self.state.get('n') }),
					compute: ({ deps }) => {
						try {
							deps.always()
						}
						catch {}
						const n = deps.n()
						return n.ok ? n.value ?? 0 : -1
					},
				}))
			.done()
		const blueprint = createWidgetSystem({ plugins: [plugin] })
			.createBlueprint({ id: 'host', type: 'host' })
		if (blueprint.status !== 'valid')
			throw new Error('Expected a valid Blueprint.')
		const { state, properties } = blueprint.createRuntime()
			.getWidget('host')!
		const heard: unknown[] = []
		properties.above.subscribe(result => heard.push(result))
		properties.reader.subscribe(result => heard.push(result.ok && result.value))
		state.n.set(1)
		state.n.set(2)
		expect(heard)
			.toEqual([1, 2])
	})
})
