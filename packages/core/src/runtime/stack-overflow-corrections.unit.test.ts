/**
 * Who hears of an outcome that an engine stack overflow left behind, and how often, where more than Properties and
 * subscribers take part: listeners that make watchers run, watchers that read deep, and alien-signals nodes of the host.
 * `low` overflows while `control.deep` is set, `caught` depends on it and catches that.
 */

import { effect, getActiveSub } from 'alien-signals'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createWidgetPlugin, createWidgetSystem, setIsolatedErrorHandler, undocumented } from '../index'
import { inspectRuntime } from '../inspection'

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

const control = { deep: false }
const anything = { description: undocumented, validate: (_input: unknown): _input is number => true, default: () => 0 }

function deeply<Result>(read: () => Result): Result | null {
	control.deep = true
	try {
		return read()
	}
	catch {
		return null
	}
	finally {
		control.deep = false
	}
}

/** A Property that reads the members `reads` names (`state.x` or `x`), with its `compute`. */
function property(reads: readonly string[], compute: (read: (name: string) => any) => unknown) {
	return {
		description: undocumented,
		registerDeps: ({ dep }: any) => Object.fromEntries(reads.map(name => [name, name.startsWith('state.') ? dep.self.state.get(name.slice(6)) : dep.self.properties.get(name)])),
		compute: ({ deps }: any) => compute(name => deps[name]().value),
	}
}

const low = property(['state.input'], (read) => {
	if (control.deep)
		throw engineOverflow
	return `low ${read('state.input')}`
})
const caught = property(['low'], (read) => {
	try {
		return read('low')
	}
	catch {
		return 'caught'
	}
})

interface Members {
	states: readonly string[]
	properties: Record<string, ReturnType<typeof property>>
	/** The States that the Method `run` can write. It takes a function that gets the setters. */
	watchers?: Record<string, object>
}

function createHost({ states, properties, watchers = {} }: Members) {
	const add = (members: Record<string, object>) => (builder: any): any => Object.entries(members)
		.reduce((chain, [name, definition]) => chain[name](definition), builder)
	const builder = (createWidgetPlugin('host')
		.description(undocumented)
		.interfaces<any>() as any)
		.state(add(Object.fromEntries(states.map(name => [name, anything]))))
		.properties(add(properties))
		.methods(add({
			run: {
				description: undocumented,
				params: [undocumented],
				validateArgs: () => true,
				registerDeps: ({ dep }: any) => Object.fromEntries(states.map(name => [name, dep.self.state.set(name)])),
				execute: ({ deps, args: [body] }: any) => void body(deps),
			},
		}))
	const plugin = (Object.keys(watchers).length === 0 ? builder : builder.watchers(add(watchers))).done()
	const runtime = (createWidgetSystem({ plugins: [plugin] } as never) as any).createBlueprint({ id: 'host', type: 'host' })
		.createRuntime()
	return { runtime, widget: runtime.getWidget('host') }
}

describe('an overflow that a deep read left behind', () => {
	let previous: ReturnType<typeof setIsolatedErrorHandler>
	beforeEach(() => {
		previous = setIsolatedErrorHandler(() => {})
	})
	afterEach(() => {
		setIsolatedErrorHandler(previous)
	})

	it('is corrected for the subscriber whose own listener made a watcher run', () => {
		const { widget } = createHost({
			states: ['input', 'log'],
			properties: { low, caught },
			watchers: {
				watch: {
					description: undocumented,
					registerDeps: ({ dep }: any) => ({ log: dep.self.state.get('log') }),
					on: ({ deps }: any) => [deps.log],
					execute: () => {},
				},
			},
		})
		const heard: unknown[] = []
		widget.properties.caught.subscribe((result: any) => {
			heard.push(result.value)
			widget.state.log.set(heard.length)
		})
		for (const value of [1, 2]) {
			widget.methods.run((set: any) => {
				set.input(value)
				deeply(() => widget.properties.caught.get())
			})
			expect(heard.at(-1))
				.toBe(`low ${value}`)
		}
	})

	it.each([[1, false], [1, true], [2, false], [3, false]])('is corrected before the next watcher runs after %i that read deep, also when another overflow was before (%s)', (count, hasOther) => {
		const copied: unknown[] = []
		const { widget } = createHost({
			states: ['input'],
			properties: { low, caught, other: property(['state.input'], read => control.deep ? (() => { throw engineOverflow })() : read('state.input')) },
			watchers: {
				...Object.fromEntries(Array.from({ length: count }, (_, index) => [`deep${index}`, {
					description: undocumented,
					registerDeps: ({ dep }: any) => ({ input: dep.self.state.get('input'), caught: dep.self.properties.get('caught') }),
					on: ({ deps }: any) => [deps.input],
					execute: ({ deps }: any) => void deeply(() => deps.caught()),
				}])),
				last: {
					description: undocumented,
					registerDeps: ({ dep }: any) => ({ caught: dep.self.properties.get('caught') }),
					on: ({ deps }: any) => [deps.caught],
					execute: ({ deps }: any) => void copied.push(deps.caught().value),
				},
			},
		})
		for (const value of [1, 2]) {
			widget.methods.run((set: any) => {
				set.input(value)
				if (hasOther)
					deeply(() => widget.properties.other.get())
			})
			expect(copied.at(-1))
				.toBe(`low ${value}`)
		}
	})

	it('is corrected for the subscriber when a watcher that ran for the write read deep, too', () => {
		const { widget } = createHost({
			states: ['input'],
			properties: { low, caught },
			watchers: {
				watch: {
					description: undocumented,
					registerDeps: ({ dep }: any) => ({ input: dep.self.state.get('input'), caught: dep.self.properties.get('caught') }),
					on: ({ deps }: any) => [deps.input],
					execute: ({ deps }: any) => void deeply(() => deps.caught()),
				},
			},
		})
		const heard: unknown[] = []
		widget.properties.caught.subscribe((result: any) => heard.push(result.value))
		for (const value of [1, 2]) {
			widget.methods.run((set: any) => {
				set.input(value)
				deeply(() => widget.properties.caught.get())
			})
			expect(heard.at(-1))
				.toBe(`low ${value}`)
			expect(widget.properties.caught.get().value)
				.toBe(`low ${value}`)
		}
	})

	it('does not run an effect of the host again that only subscribes', () => {
		const { widget } = createHost({ states: ['input'], properties: { low, caught } })
		let runs = 0
		const dispose = effect(() => {
			runs++
			widget.properties.caught.subscribe(() => {})
		})
		for (const value of [1, 2, 3]) {
			widget.methods.run((set: any) => {
				set.input(value)
				deeply(() => widget.properties.caught.get())
			})
		}
		expect(runs)
			.toBe(1)
		dispose()
	})

	it('is corrected before each of many watchers runs that read deep themselves', () => {
		const count = 150
		const indices = Array.from({ length: count }, (_, index) => index)
		const ran: unknown[][] = []
		const { widget } = createHost({
			states: ['input'],
			properties: Object.assign({}, ...indices.map(index => ({
				[`low${index}`]: low,
				[`caught${index}`]: property([`low${index}`], (read) => {
					try {
						return read(`low${index}`)
					}
					catch {
						return 'caught'
					}
				}),
			}))),
			watchers: Object.fromEntries(indices.map(index => [`watch${index}`, {
				description: undocumented,
				registerDeps: ({ dep }: any) => ({ before: dep.self.properties.get(`caught${Math.max(0, index - 1)}`), own: dep.self.properties.get(`caught${index}`) }),
				on: ({ deps }: any) => [deps.before],
				execute: ({ deps }: any) => {
					ran.push([index, deps.before().value])
					deeply(() => deps.own())
				},
			}])),
		})
		for (const index of indices)
			widget.properties[`caught${index}`].subscribe(() => {})
		for (const value of [1, 2]) {
			ran.length = 0
			widget.state.input.set(value)
			expect(ran)
				.toEqual(indices.map(index => [index, `low ${value}`]))
		}
	})

	it('is corrected before a watcher runs when the `compute` that an earlier trigger evaluated read deep', () => {
		const ran: unknown[] = []
		const watch = (name: string) => ({
			description: undocumented,
			registerDeps: ({ dep }: any) => ({ own: dep.self.properties.get(name) }),
			on: ({ deps }: any) => [deps.own],
			execute: ({ deps }: any) => {
				ran.push([name, deps.own().value])
			},
		})
		const { widget } = createHost({
			states: ['input'],
			properties: {
				low,
				caught: property(['low'], (read) => {
					try {
						return read('low')
					}
					catch {
						return 'caught'
					}
				}),
				diving: property(['state.input', 'caught'], read => `${read('state.input')} ${deeply(() => read('caught'))}`),
			},
			watchers: { first: watch('diving'), second: watch('caught') },
		})
		for (const input of [1, 2, 3]) {
			ran.length = 0
			widget.state.input.set(input)
			expect(ran)
				.toEqual([['diving', `${input} caught`], ['caught', `low ${input}`]])
		}
	})

	it('costs a watcher no more when many others read a Property that overflows', () => {
		const names = Array.from({ length: 12_000 }, (_, index) => `p${index}`)
		let runs = 0
		const { widget } = createHost({
			states: ['input'],
			properties: Object.fromEntries(names.map(name => [name, property(['state.input'], (read) => {
				read('state.input')
				throw engineOverflow
			})])),
			watchers: Object.fromEntries(names.map(name => [`watch-${name}`, {
				description: undocumented,
				registerDeps: ({ dep }: any) => ({ input: dep.self.state.get('input'), own: dep.self.properties.get(name) }),
				on: ({ deps }: any) => [deps.input],
				execute: ({ deps }: any) => {
					runs++
					try {
						deps.own()
					}
					catch {}
				},
			}])),
		})
		for (const input of [1, 2, 3])
			widget.state.input.set(input)
		expect(runs)
			.toBe(names.length * 3)
	})

	it.each(['caught', 'thrown'])('is corrected before `subscribe()` returns without a notification, and later writes arrive (%s)', (how) => {
		const { widget } = createHost({
			states: ['input'],
			properties: {
				low,
				caught: property(['low'], (read) => {
					let result: unknown = null
					let error: unknown = null
					deeply(() => {
						try {
							result = read('low')
						}
						catch (caughtError) {
							error = caughtError
						}
					})
					if (error !== null && how === 'thrown')
						throw error
					return result ?? 'caught'
				}),
			},
		})
		const heard: unknown[] = []
		const dispose = widget.properties.caught.subscribe((result: any) => {
			heard.push(result.value)
			dispose()
		})
		expect(heard)
			.toEqual([])
		expect(widget.properties.caught.get().value)
			.toBe('low 0')
		widget.state.input.set(1)
		widget.state.input.set(2)
		expect(heard)
			.toHaveLength(1)
	})

	it('is corrected once for a Property that read it again within one evaluation', () => {
		const { widget } = createHost({
			states: ['input'],
			properties: {
				low,
				middle: property(['low'], read => read('low')),
				side: property(['low'], read => read('low')),
				top: property(['state.input', 'middle'], read => `${read('state.input')} ${read('middle')}`),
			},
		})
		const heard: unknown[] = []
		widget.properties.top.subscribe((result: any) => heard.push(result.value))
		widget.methods.run((set: any) => {
			set.input(1)
			deeply(() => widget.properties.side.get())
		})
		expect(heard)
			.toEqual(['1 low 1'])
	})

	it('is corrected when the Property throws something else instead', () => {
		const attempt = (read: () => unknown): string => {
			try {
				return String(read())
			}
			catch (error) {
				return error === engineOverflow ? 'overflowed' : 'broken'
			}
		}
		const always = (name: string) => property([name], (read) => {
			attempt(() => read(name))
			throw engineOverflow
		})
		const { widget } = createHost({
			states: ['input'],
			properties: {
				low: property([], () => {
					throw control.deep ? engineOverflow : new Error('broken')
				}),
				first: always('low'),
				second: always('first'),
				caught: property(['low', 'second'], read => `${attempt(() => read('low'))} ${attempt(() => read('second'))}`),
			},
		})
		let heard: unknown
		deeply(() => widget.properties.caught.subscribe((result: any) => {
			heard = result.value
		}))
		widget.methods.run((set: any) => {
			for (const value of [1, 2]) {
				set.input(value)
				deeply(() => widget.properties.low.get())
			}
		})
		expect(heard)
			.toBe('broken overflowed')
	})

	it('is no news to the subscriber of a Property that catches one that always overflows, after a deep first read', () => {
		const { widget } = createHost({
			states: ['input'],
			properties: {
				low: property([], () => control.deep ? (() => { throw engineOverflow })() : 'completed'),
				always: property(['low'], (read) => {
					read('low')
					throw engineOverflow
				}),
				above: property(['always'], (read) => {
					try {
						return read('always')
					}
					catch {
						return 'caught'
					}
				}),
			},
		})
		const heard: unknown[] = []
		deeply(() => widget.properties.above.subscribe((result: any) => heard.push(result.value)))
		widget.methods.run((set: any) => set.input(1))
		expect(heard)
			.toEqual([])
	})

	it.each(['loadState', 'resetState'])('is corrected by `%s()`, also for a State inspection listener that reads meanwhile', (name) => {
		for (const isInspected of [false, true]) {
			const { runtime, widget } = createHost({ states: ['first', 'input', 'last'], properties: { low, caught } })
			widget.state.input.set(1)
			widget.state.last.set(1)
			const heard: unknown[] = []
			const read: unknown[] = []
			deeply(() => widget.properties.caught.subscribe((result: any) => heard.push(result.value)))
			if (isInspected) {
				const inspection = inspectRuntime(runtime)
				inspection.getWidget(inspection.blueprint.nodes[0]!.nodeId)!.getState('last')!.subscribe(() => read.push(widget.properties.caught.get().value))
			}
			if (name === 'loadState')
				runtime.loadState({ host: { first: 2, input: 0, last: 2 } })
			else
				runtime.resetState()
			expect([heard, read])
				.toEqual([['low 0'], isInspected ? ['low 0'] : []])
		}
	})

	it.each(['subscriber', 'effect'])('reaches the subscriber of a Property that an earlier one always reads too deep (%s)', (first) => {
		const { widget } = createHost({
			states: ['input'],
			properties: {
				low,
				heavy: property(['state.input', 'low'], (read) => {
					read('state.input')
					const wasDeep = control.deep
					control.deep = true
					try {
						return read('low')
					}
					finally {
						control.deep = wasDeep
					}
				}),
			},
		})
		const heavy: unknown[] = []
		const read = (): void => {
			try {
				heavy.push(widget.properties.heavy.get().value)
			}
			catch {
				heavy.push('overflow')
			}
		}
		const stop = first === 'effect' ? effect(read) : widget.properties.heavy.subscribe(read)
		const heard: unknown[] = []
		deeply(() => widget.properties.low.subscribe((result: any) => heard.push(result.value)))
		for (const input of [1, 2, 3])
			widget.state.input.set(input)
		expect([heard, heavy.at(-1)])
			.toEqual([['low 1', 'low 2', 'low 3'], 'low 3'])
		stop()
	})

	it('is no news to an inspection listener that writes another State each time', () => {
		const { runtime, widget } = createHost({
			states: ['input', 'log'],
			properties: {
				low: property(['state.input'], () => {
					throw engineOverflow
				}),
				middle: property(['low'], read => read('low')),
				caught: property(['middle'], (read) => {
					try {
						return read('middle')
					}
					catch {
						return 'caught'
					}
				}),
			},
		})
		const inspection = inspectRuntime(runtime)
		const { nodeId } = inspection.blueprint.nodes.find(node => node.resolved)!
		let heard = 0
		inspection.getWidget(nodeId)!
			.getProperty('caught')!
			.subscribe(() => {
				widget.state.log.set(++heard)
				widget.properties.caught.get()
			})
		widget.properties.caught.get()
		expect(heard)
			.toBe(1)
	})

	it('evaluates only what is observed once more', () => {
		let runs = 0
		const { widget } = createHost({
			states: ['input', 'other'],
			properties: {
				always: property(['state.input'], () => {
					runs++
					throw engineOverflow
				}),
				reader: property(['always'], read => read('always')),
			},
		})
		widget.state.other.set(1)
		expect(() => widget.properties.reader.get())
			.toThrow(RangeError)
		expect(runs)
			.toBe(1)
	})

	it('reaches the subscriber when the `validate` of a later State loads nothing meanwhile', () => {
		const inner: { load: (() => void) | null } = { load: null }
		const plugin = (createWidgetPlugin('host')
			.description(undocumented)
			.interfaces<any>() as any)
			.state((state: any) => state.input(anything)
				.other({
					...anything,
					validate: () => {
						inner.load?.()
						return true
					},
				}))
			.properties((properties: any) => properties.low(low)
				.caught(caught))
			.done()
		const blueprint = createWidgetSystem({ plugins: [plugin] })
			.createBlueprint({ id: 'host', type: 'host' })
		if (blueprint.status !== 'valid')
			throw new Error('Expected a valid Blueprint.')
		const runtime = blueprint.createRuntime()
		const heard: unknown[] = []
		const widget = runtime.getWidget('host') as any
		// `low` overflows before it reads its State.
		deeply(() => widget.properties.caught.subscribe((result: any) => heard.push(result.value)))
		inner.load = () => {
			inner.load = null
			runtime.loadState({})
		}
		runtime.loadState({ host: { input: 7, other: 0 } })
		expect(heard)
			.toEqual(['low 7'])
	})

	it.each(['a value', 'a diagnostic', 'a dependency that failed'])('is no news to a subscriber when the result is the one it has (%s)', (kind) => {
		let isFirst = true
		const plugin = (createWidgetPlugin('host')
			.description(undocumented)
			.interfaces<any>() as any)
			.state((state: any) => state.input(anything))
			.properties((properties: any) => properties.low({
				...low,
				compute: ({ deps }: any) => {
					if (deps['state.input']().value > 5)
						throw engineOverflow
					return 0
				},
			})
				.caught({
					description: undocumented,
					registerDeps: ({ dep }: any) => ({ low: dep.self.properties.get('low'), input: dep.self.state.get('input') }),
					compute: ({ deps, addDiagnostic }: any) => {
						if (isFirst)
							throw engineOverflow
						try {
							return deps.low().value
						}
						catch {
							if (kind !== 'a value')
								addDiagnostic({ reason: 'too-deep', message: 'Too deep.', details: { above: [5] } })
							return -1
						}
					},
				})
				.top({
					description: undocumented,
					registerDeps: ({ dep }: any) => ({ caught: dep.self.properties.get('caught') }),
					compute: ({ deps, addDiagnostic }: any) => {
						if (isFirst)
							throw engineOverflow
						const result = deps.caught()
						return result.ok ? result.value : addDiagnostic({ reason: 'below', message: 'Below.' })
					},
				}))
			.done()
		const blueprint = createWidgetSystem({ plugins: [plugin] })
			.createBlueprint({ id: 'host', type: 'host' })
		if (blueprint.status !== 'valid')
			throw new Error('Expected a valid Blueprint.')
		const widget = blueprint.createRuntime()
			.getWidget('host') as any
		let heard = 0
		widget.properties[kind === 'a dependency that failed' ? 'top' : 'caught'].subscribe(() => heard++)
		isFirst = false
		widget.state.input.set(9)
		expect(heard)
			.toBe(1)
	})

	it('keeps no more dependency links than there are dependencies, in whatever order they are read', () => {
		let links = 0
		let flips = 0
		const { widget } = createHost({
			states: ['a', 'b', 'c'],
			properties: {
				always: property(['state.a', 'state.b', 'state.c'], (read) => {
					links = 0
					for (let link = (getActiveSub() as any).deps; link !== undefined; link = link.nextDep)
						links++
					for (const name of flips % 2 === 0 ? ['a', 'b', 'c'] : ['c', 'b', 'a'])
						read(`state.${name}`)
					throw engineOverflow
				}),
			},
		})
		widget.properties.always.subscribe(() => {})
		for (; flips < 500; flips++)
			widget.state.a.set(flips + 1)
		expect(links)
			.toBeLessThan(50)
	})
})
