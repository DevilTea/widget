/**
 * Effects, computeds and signals that the host makes with the copy of alien-signals that Core uses. Core sees neither when
 * such an effect ends nor when a write of such a signal begins a flush, so it must leave the nodes in a state in which
 * every later write still arrives, also where an engine stack overflow is evaluated again. `low` overflows for an input
 * above 5, and while `control.deep` is set.
 */

import { computed, effect, getBatchDepth, setActiveSub, signal } from 'alien-signals'
import { describe, expect, it } from 'vitest'
import { createWidgetPlugin, createWidgetSystem, setIsolatedErrorHandler, undocumented } from '../index'
import { inspectRuntime } from '../inspection'
import { runRuntimeOperation } from './adapter'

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

type Read = (name: string, ...args: unknown[]) => any

function createHost(states: readonly string[], properties: Record<string, readonly [reads: readonly string[], compute: (read: Read, addDiagnostic: (input: { message: string }) => void) => unknown]>) {
	const plugin = (createWidgetPlugin('host')
		.description(undocumented)
		.interfaces<any>() as any)
		.state((builder: any) => states.reduce((chain, name) => chain[name](anything), builder))
		.methods((methods: any) => methods
			.three({ description: undocumented, returns: undocumented, validateArgs: () => true, registerDeps: () => ({}), execute: () => 3 })
			.reject({
				description: undocumented,
				params: [undocumented],
				validateArgs: () => true,
				registerDeps: () => ({}),
				execute: ({ args: [isRejected], addDiagnostic }: any) => {
					if (isRejected)
						addDiagnostic({ message: 'rejected' })
				},
			}))
		.properties((builder: any) => Object.entries(properties)
			.reduce((chain, [name, [reads, compute]]) => chain[name]({
				description: undocumented,
				registerDeps: ({ dep }: any) => Object.fromEntries(reads.map(read => [read, read === 'three' || read === 'reject' ? dep.self.methods.invoke(read) : states.includes(read) ? dep.self.state.get(read) : dep.self.properties.get(read)])),
				compute: ({ deps, addDiagnostic }: any) => compute((read, ...args) => deps[read](...args).value, addDiagnostic),
			}), builder))
		.done()
	const blueprint = createWidgetSystem({ plugins: [plugin] })
		.createBlueprint({ id: 'host', type: 'host' })
	if (blueprint.status !== 'valid')
		throw new Error('Expected a valid Blueprint.')
	const createWidget = (): any => blueprint.createRuntime()
		.getWidget('host')
	const runtime = blueprint.createRuntime()
	return { createRuntime: () => blueprint.createRuntime(), createWidget, runtime, widget: runtime.getWidget('host') as any }
}

function low(read: Read) {
	const input = read('input')
	if (control.deep || input > 5)
		throw engineOverflow
	return input
}

function readOr(fallback: unknown, read: () => { value: unknown }) {
	try {
		return read().value
	}
	catch {
		return fallback
	}
}

describe('an effect of the host', () => {
	it.each(['effect', 'computed'])('hears of every write after a deep read left an overflow below what it reads (%s)', (how) => {
		const { widget } = createHost(['input'], {
			low: [['input'], low],
			left: [['low'], read => read('low')],
			right: [['low'], read => read('low')],
			sum: [['left', 'right'], read => read('left') + read('right')],
			top: [['sum'], read => read('sum')],
		})
		control.deep = true
		expect(() => widget.properties.top.get())
			.toThrow(RangeError)
		control.deep = false
		const saw: unknown[] = []
		const read = () => widget.properties.sum.get().value
		const observed = how === 'computed' ? computed(read) : read
		const dispose = effect(() => {
			saw.push(observed())
		})
		for (const input of [1, 2, 3])
			widget.state.input.set(input)
		expect(saw)
			.toEqual([0, 2, 4, 6])
		dispose()
	})

	it.each<[string, (runtime: any, widget: any) => () => void]>([
		['those of a Method', (_runtime, widget) => effect(() => {
			widget.methods.reject.getDiagnostics()
		})],
		['those of the widget', (_runtime, widget) => effect(() => {
			widget.getDiagnostics()
		})],
		['those of the Runtime', runtime => effect(() => {
			runtime.getDiagnostics()
		})],
		['those of a Method, by a listener', (_runtime, widget) => widget.methods.reject.subscribeDiagnostics(() => {})],
		['those of the widget, by a listener', (_runtime, widget) => widget.subscribeDiagnostics(() => {})],
		['those of the Runtime, by a listener', runtime => runtime.subscribeDiagnostics(() => {})],
	])('hears of every write of a State while diagnostics that it changes are observed (%s)', (_name, observe) => {
		const { runtime, widget } = createHost(['input'], {
			checked: [['input', 'reject'], (read, addDiagnostic) => {
				const isOdd = read('input') % 2 === 1
				read('reject', isOdd)
				if (isOdd)
					addDiagnostic({ message: 'odd' })
				return read('input')
			}],
		})
		const stop = observe(runtime, widget)
		const saw: unknown[] = []
		const dispose = [0, 1, 2].map(index => effect(() => {
			const result = widget.properties.checked.get()
			saw[index] = result.ok ? result.value : 'odd'
		}))
		for (const value of [3, 4, 6, 7, 8]) {
			widget.state.input.set(value)
			expect(saw)
				.toEqual(Array.from({ length: 3 })
					.fill(value % 2 === 1 ? 'odd' : value))
		}
		for (const end of [stop, ...dispose])
			end()
	})

	it('hears of every write when its first read, right after the creation, overflows', () => {
		const { widget } = createHost(['input'], {
			low: [['input'], () => {
				throw engineOverflow
			}],
			label: [['input', 'low'], (read) => {
				read('input')
				return read('low')
			}],
			view: [['input', 'label'], (read) => {
				try {
					return read('label')
				}
				catch {
					return `caught ${read('input')}`
				}
			}],
		})
		const saw: unknown[] = []
		const dispose = effect(() => {
			saw.push(widget.properties.view.get().value)
		})
		for (const input of [1, 2, 3])
			widget.state.input.set(input)
		expect(saw)
			.toEqual(['caught 0', 'caught 1', 'caught 2', 'caught 3'])
		dispose()
	})

	it.each([false, true])('hears of every write after it read an overflow a second time, untracked (another Runtime notified before: %s)', (isNotifiedBefore) => {
		const { createWidget, widget } = createHost(['input'], {
			low: [['input'], low],
			middle: [['low'], read => read('low')],
		})
		widget.state.input.set(9)
		if (isNotifiedBefore) {
			const other = createWidget()
			other.state.input.subscribe(() => {})
			other.state.input.set(1)
		}
		const saw: unknown[] = []
		const read = () => readOr('overflow', () => widget.properties.middle.get())
		const observed = computed(read)
		const dispose = effect(() => {
			saw.push(observed())
			const reader = setActiveSub(undefined)
			read()
			setActiveSub(reader)
		})
		for (const input of [1, 2, 8, 3])
			widget.state.input.set(input)
		expect(saw)
			.toEqual(['overflow', 1, 2, 'overflow', 3])
		dispose()
	})

	it.each(['set', 'loadState'])('hears of later writes after it wrote, untracked, below an overflow that it read (%s)', (how) => {
		const { runtime, widget } = createHost(['input', 'other'], {
			low: [['input', 'other'], (read) => {
				read('other')
				if (read('input') === 0)
					throw engineOverflow
				return read('input')
			}],
			top: [['low'], read => read('low')],
		})
		const saw: unknown[] = []
		const dispose = effect(() => {
			saw.push(readOr('overflow', () => widget.properties.top.get()))
			if (saw.length > 1)
				return
			const reader = setActiveSub(undefined)
			if (how === 'set')
				widget.state.input.set(1)
			else
				runtime.loadState({ host: { other: 1, input: 1 } })
			setActiveSub(reader)
		})
		for (const input of [5, 6, 7])
			widget.state.input.set(input)
		expect(saw)
			.toEqual(['overflow', 5, 6, 7])
		dispose()
	})

	it('can bound what it reads, also when that reaches the State by two ways', () => {
		const { widget } = createHost(['input'], {
			left: [['input'], read => read('input')],
			right: [['input'], read => read('input')],
			sum: [['left', 'right'], read => read('left') + read('right')],
		})
		const dispose = effect(() => {
			if (widget.properties.sum.get().value > 10)
				widget.state.input.set(1)
		})
		const kept = [20, 2, 20, 30, 3].map((input) => {
			widget.state.input.set(input)
			return widget.state.input.get()
		})
		expect(kept)
			.toEqual([1, 2, 1, 1, 3])
		dispose()
	})

	it('hears of later writes after it wrote twice what it reads', () => {
		const { widget } = createHost(['input'], {
			low: [['input'], low],
			middle: [['low'], read => read('low')],
		})
		const saw: unknown[] = []
		const dispose = effect(() => {
			saw.push(widget.properties.middle.get().value)
			if (saw.length === 1) {
				widget.state.input.set(1)
				widget.state.input.set(2)
			}
		})
		widget.state.input.set(3)
		widget.state.input.set(4)
		expect(saw)
			.toEqual([0, 3, 4])
		dispose()
	})

	it.each([false, true])('hears of later writes when an effect that only writes ran before it (%s)', (isBefore) => {
		const { widget } = createHost(['input'], { double: [['input'], read => read('input') * 2] })
		const isNegative = computed(() => widget.properties.double.get().value < 0)
		const isLarge = computed(() => widget.properties.double.get().value > 20)
		const label = computed(() => isNegative() ? 'negative' : isLarge() ? 'large' : 'small')
		// Has been read, by nobody that hears of a write. The next check finds it unchanged and does not evaluate it.
		label()
		if (isBefore) {
			effect(() => {
				widget.state.input.set(1)
			})()
		}
		const saw: unknown[] = []
		const dispose = effect(() => {
			saw.push(label())
			if (saw.length === 1) {
				widget.state.input.set(2)
				widget.state.input.set(3)
			}
		})
		for (const input of [15, 4, 30, -1])
			widget.state.input.set(input)
		expect(saw)
			.toEqual(['small', 'large', 'small', 'large', 'negative'])
		dispose()
	})

	it('hears of later writes when what it reads no longer reads the State that an effect wrote before it', () => {
		const { widget } = createHost(['usesOther', 'input', 'other'], {})
		const { usesOther, input, other } = widget.state
		const shown = computed(() => usesOther.get() === 1 ? other.get() : input.get())
		shown()
		effect(() => {
			input.set(1)
		})()
		usesOther.set(1)
		const saw: unknown[] = []
		const dispose = effect(() => {
			saw.push(shown())
			if (saw.length === 1) {
				other.set(1)
				other.set(2)
			}
		})
		for (const value of [3, 4, 5])
			other.set(value)
		expect(saw)
			.toEqual([0, 3, 4, 5])
		dispose()
	})

	it.each(['set', 'loadState'])('hears of later writes after it wrote a State that nothing reads while something overflows (%s)', (how) => {
		const { runtime, widget } = createHost(['input', 'other'], {
			low: [['input'], low],
			caught: [['low'], read => readOr('caught', () => ({ value: read('low') }))],
		})
		widget.state.input.set(9)
		const shown = computed(() => widget.properties.caught.get().value)
		const saw: unknown[] = []
		const dispose = effect(() => {
			saw.push(shown())
			if (saw.length === 1) {
				if (how === 'set')
					widget.state.other.set(1)
				else
					runtime.loadState({ host: { other: 1 } })
			}
		})
		for (const input of [3, 4, 5])
			widget.state.input.set(input)
		expect(saw)
			.toEqual(['caught', 3, 4, 5])
		dispose()
	})
})

describe('an effect of the host that writes a State that a Property above what it reads depends on', () => {
	it('hears of a later write when that Property and what the effect reads catch the same overflow', () => {
		const lowOr = (read: Read, name: string): unknown => readOr(9, () => ({ value: read(name) }))
		const { widget } = createHost(['input', 'other', 'limited', 'copy'], {
			always: [['other'], (read) => {
				read('other')
				throw engineOverflow
			}],
			sum: [['input', 'other'], read => read('input') + read('other')],
			// Overflows for 0.
			some: [['limited'], (read) => {
				if (read('limited') === 0)
					throw engineOverflow
				return 1
			}],
			caught: [['sum', 'some', 'always', 'limited', 'other'], read => [lowOr(read, 'sum'), lowOr(read, 'some'), lowOr(read, 'always'), read('limited'), read('other')].join()],
			top: [['caught', 'copy'], read => `${read('caught')} ${read('copy')}`],
		})
		const { state, properties } = widget
		state.limited.set(1)
		properties.top.get()
		const saw: unknown[] = []
		const dispose = effect(() => {
			saw.push(properties.caught.get().value)
			state.copy.set(saw.length)
		})
		state.limited.set(0)
		state.input.set(1)
		expect(saw)
			.toEqual(['0,1,9,1,0', '0,9,9,0,0', '1,9,9,0,0'])
		expect(properties.top.get().value)
			.toBe('1,9,9,0,0 3')
		dispose()
	})
})

describe('an effect of the host that reads deep in a recursion', () => {
	function readDeep(read: () => unknown): void {
		const reader = setActiveSub(undefined)
		control.deep = true
		try {
			read()
		}
		catch {}
		finally {
			control.deep = false
			setActiveSub(reader)
		}
	}

	it.each([true, false])('leaves no value that a Property made of an overflow to another effect (the one that reads deep first: %s)', (isDeepFirst) => {
		const { widget } = createHost(['input'], {
			first: [['input'], read => read('input')],
			// Both overflow before they read anything.
			low: [['input'], (read) => {
				if (control.deep)
					throw engineOverflow
				return read('input')
			}],
			shown: [['input', 'low'], (read) => {
				if (control.deep)
					throw engineOverflow
				return `${read('input')}:${readOr('caught', () => ({ value: read('low') }))}`
			}],
		})
		const readBothDeep = (): void => {
			widget.properties.first.get()
			readDeep(() => widget.properties.shown.get())
			readDeep(() => widget.properties.low.get())
		}
		const seen: unknown[] = []
		const observe = (): void => void seen.push(readOr('overflow', () => widget.properties.shown.get()))
		for (const run of isDeepFirst ? [readBothDeep, observe] : [observe, readBothDeep])
			effect(run)
		for (const input of [1, 2, 3]) {
			widget.state.input.set(input)
			expect([seen.at(-1), widget.properties.shown.get().value])
				.toEqual([`${input}:${input}`, `${input}:${input}`])
		}
	})

	it('comes to an end when it writes, and nothing but the Property that overflows depends on one that has recovered', () => {
		let computes = 0
		const deepening = (input: number): number => {
			computes += 1
			if (control.deep)
				throw engineOverflow
			return input
		}
		const plugin = createWidgetPlugin('host')
			.description(undocumented)
			.interfaces<{ state: { input: number, log: number }, properties: { below: number, above: number, beside: number }, methods: { write: (input: number) => null } }>()
			.state(state => state.input(anything)
				.log(anything))
			.properties(properties => properties
				.below({ description: undocumented, registerDeps: ({ dep }) => ({ input: dep.self.state.get('input') }), compute: ({ deps }) => {
					const input = deps.input()
					return deepening(input.ok ? input.value ?? -1 : -1)
				} })
				.above({ description: undocumented, registerDeps: ({ dep }) => ({ below: dep.self.properties.get('below') }), compute: ({ deps }) => {
					deepening(0)
					const below = deps.below()
					return below.ok ? below.value : -1
				} })
				.beside({ description: undocumented, registerDeps: ({ dep }) => ({ below: dep.self.properties.get('below') }), compute: ({ deps }) => {
					const below = deps.below()
					return below.ok ? below.value : -1
				} }))
			.methods(methods => methods.write({
				description: undocumented,
				params: [undocumented],
				validateArgs: (args): args is [number] => typeof args[0] === 'number',
				registerDeps: ({ dep }) => ({ set: dep.self.state.set('input'), above: dep.self.properties.get('above') }),
				execute: ({ deps, args: [input] }) => {
					deps.set(input)
					readDeep(deps.above)
					return null
				},
			}))
			.done()
		const blueprint = createWidgetSystem({ plugins: [plugin] })
			.createBlueprint({ id: 'host', type: 'host' })
		if (blueprint.status !== 'valid')
			throw new Error('Expected a valid Blueprint.')
		const { state, properties, methods } = blueprint.createRuntime()
			.getWidget('host')!
		let runs = 0
		let writes = 0
		let seen: unknown
		effect(() => {
			if (++runs > 50)
				throw new Error('The effect runs without an end.')
			readDeep(() => properties.above.get())
			seen = readOr('overflow', () => properties.above.get() as { value: unknown })
			state.log.set(++writes)
		})
		for (const input of [1, 2, 3]) {
			properties.beside.get()
			runs = computes = 0
			methods.write(input)
			expect([seen, runs <= 3, computes <= 8])
				.toEqual([input, true, true])
		}
	})

	it('leaves no overflow for the subscriber that comes after it', () => {
		const reported: unknown[] = []
		const { widget } = createHost(['input'], { low: [['input'], low] })
		const previousHandler = setIsolatedErrorHandler(error => void reported.push(error))
		try {
			effect(() => {
				widget.state.input.get()
				readDeep(() => widget.properties.low.get())
			})
			const heard: unknown[] = []
			widget.properties.low.subscribe(({ value }: { value: unknown }) => void heard.push(value))
			for (const input of [1, 2, 3])
				widget.state.input.set(input)
			expect([heard, reported])
				.toEqual([[1, 2, 3], []])
		}
		finally {
			setIsolatedErrorHandler(previousHandler)
		}
	})
})

describe('a long chain of Properties that pass an overflow on', () => {
	const chainOf = (length: number) => ({
		c0: [['input'], (read: Read) => {
			read('input')
			throw engineOverflow
		}],
		...Object.fromEntries(Array.from({ length }, (_, index) => [`c${index + 1}`, [[`c${index}`], (read: Read) => read(`c${index}`)]] as const)),
		shown: [[`c${length}`], (read: Read) => readOr('caught', () => ({ value: read(`c${length}`) }))],
	}) as Parameters<typeof createHost>[1]

	it.each([5, 12, 13, 40, 200])('does not run an effect that reads it and writes a State, without an end (%i Properties)', (length) => {
		const { widget } = createHost(['input', 'log'], chainOf(length))
		let runs = 0
		const write = (): void => {
			if (++runs > 100)
				throw new Error('The effect runs without an end.')
			widget.state.log.set(runs)
		}
		effect(() => {
			widget.properties.shown.get()
			write()
		})
		effect(() => {
			widget.properties.shown.get()
		})
		for (const input of [1, 2, 3])
			widget.state.input.set(input)
		expect(runs)
			.toBe(1)
	})

	it('does not run an effect that reads several such chains and writes a State, without an end', () => {
		const caught = (read: Read, name: string) => readOr('caught', () => ({ value: read(name) }))
		const other = Object.fromEntries(Object.entries(chainOf(12))
			.slice(1, -1)
			.map(([name]) => {
				const below = name === 'c1' ? 'c0' : `d${Number(name.slice(1)) - 1}`
				return [`d${name.slice(1)}`, [[below], (read: Read) => read(below)]] as const
			}))
		const { widget } = createHost(['input', 'log'], {
			...chainOf(12),
			...other,
			both: [['d12', 'shown'], read => `${caught(read, 'd12')} ${read('shown')}`],
		})
		let runs = 0
		widget.properties.both.subscribe(() => {
			if (++runs <= 100)
				widget.state.log.set(runs)
		})
		effect(() => void readOr(null, () => widget.properties.d12.get()))
		for (const input of [1, 2, 3])
			widget.state.input.set(input)
		expect(runs)
			.toBe(0)
	})

	it('does not run an effect that reads very many such chains and writes a State, without an end', () => {
		const LENGTH = 13
		const chains = Array.from({ length: 300 }, (_, chain) => chain)
		const { widget } = createHost(['input', 'log'], {
			...Object.fromEntries(chains.flatMap(chain => Array.from({ length: LENGTH + 1 }, (_, index) => [
				`c${chain}-${index}`,
				index === 0
					? [['input'], (read: Read) => {
							read('input')
							throw engineOverflow
						}]
					: [['input', `c${chain}-${index - 1}`], (read: Read) => {
							read('input')
							return read(`c${chain}-${index - 1}`)
						}],
			] as const))) as Parameters<typeof createHost>[1],
			shown: [chains.map(chain => `c${chain}-${LENGTH}`), (read) => {
				chains.forEach(chain => readOr('caught', () => ({ value: read(`c${chain}-${LENGTH}`) })))
				// So that one read has to complete all of the chains.
				throw engineOverflow
			}],
			above: [['shown'], read => readOr('caught', () => ({ value: read('shown') }))],
		})
		let runs = 0
		effect(() => {
			widget.properties.above.get()
			if (++runs > 100)
				throw new Error('The effect runs without an end.')
			widget.state.log.set(runs)
		})
		effect(() => void widget.properties.above.get())
		for (const input of [1, 2])
			widget.state.input.set(input)
		expect(runs)
			.toBe(1)
	})

	it.each([11, 12, 13, 24, 25])('lets a subscriber above it hear of the next value (%i Properties)', (length) => {
		const { widget } = createHost(['input'], {
			...chainOf(length),
			c0: [['input'], (read) => {
				if (read('input') === 1)
					throw engineOverflow
				return read('input')
			}],
		})
		const heard: unknown[] = []
		widget.properties.shown.get()
		widget.properties.shown.subscribe(({ value }: { value: unknown }) => void heard.push(value))
		for (const input of [1, 3, 1, 4])
			widget.state.input.set(input)
		expect(heard)
			.toEqual(['caught', 3, 'caught', 4])
	})

	it.each([5, 12, 13, 40, 200])('does not run an effect again that reads it between its writes (%i Properties)', (length) => {
		const { widget } = createHost(['input', 'log', 'other'], chainOf(length))
		let runs = 0
		effect(() => {
			if (++runs > 100)
				throw new Error('The effect runs without an end.')
			for (const value of [1, 2, 3]) {
				widget.properties.shown.get()
				widget.state.log.set(runs * 10 + value)
			}
		})
		effect(() => void readOr(null, () => widget.properties.c0.get()))
		runs = 0
		for (const value of [1, 2, 3])
			widget.state.other.set(value)
		expect(runs)
			.toBe(0)
	})

	it.each([5, 12, 13, 40, 200])('is no change for what caught it when a Property that overflows itself reads that (%i Properties)', (length) => {
		const { widget } = createHost(['input', 'log'], {
			...chainOf(length),
			above: [['shown'], (read) => {
				read('shown')
				throw engineOverflow
			}],
		})
		effect(() => void readOr(null, () => widget.properties.above.get()))
		let notified = 0
		widget.properties.shown.subscribe(() => {
			if (++notified < 100)
				widget.state.log.set(notified)
		})
		for (const input of [1, 2, 3])
			widget.state.input.set(input)
		expect(notified)
			.toBe(0)
	})

	it.each([5, 12, 13, 40, 200])('tells who depends on it when it no longer overflows (%i Properties)', (length) => {
		const { widget } = createHost(['input', 'beside'], {
			...chainOf(length),
			c0: [['input'], low],
			above: [['beside', 'shown'], read => `${read('beside')} ${read('shown')}`],
		})
		const heard: unknown[] = []
		widget.properties.above.subscribe(({ value }: { value: unknown }) => void heard.push(value))
		for (const input of [6, 7, 2, 3, 8, 9, 4])
			widget.state.input.set(input)
		expect(heard)
			.toEqual(['0 caught', '0 2', '0 3', '0 caught', '0 4'])
	})

	it.each([5, 12, 13, 40, 200])('is no change for the subscribers of what caught it (%i Properties)', (length) => {
		const { widget } = createHost(['input', 'log'], chainOf(length))
		const heard: unknown[] = []
		const reported: unknown[] = []
		const previousHandler = setIsolatedErrorHandler(error => void reported.push(error))
		try {
			widget.properties.shown.subscribe(() => void heard.push('first'))
			widget.properties.shown.subscribe(() => {
				heard.push('second')
				widget.state.log.set(heard.length)
			})
			for (const input of [1, 2, 3])
				widget.state.input.set(input)
			expect(heard)
				.toEqual([])
			widget.properties[`c${length}`].subscribe(() => {})
			expect(reported)
				.toEqual([engineOverflow])
			for (const input of [4, 5, 6])
				widget.state.input.set(input)
			expect([heard, reported])
				.toEqual([[], [engineOverflow]])
		}
		finally {
			setIsolatedErrorHandler(previousHandler)
		}
	})
})

describe('a Property that an effect of the host reads deep in a recursion through a computed', () => {
	it('notifies whoever else reads it of each write', () => {
		const { widget } = createHost(['input'], { low: [['input'], low] })
		const shown = computed(() => readOr('overflow', () => widget.properties.low.get()))
		widget.state.input.set(6)
		const deep: unknown[] = []
		effect(() => {
			widget.state.input.get()
			control.deep = true
			deep.push(shown())
			control.deep = false
		})
		const heard: unknown[] = []
		widget.properties.low.subscribe(({ value }: { value: unknown }) => void heard.push(value))
		const saw: unknown[] = []
		effect(() => {
			saw.push(readOr('overflow', () => widget.properties.low.get()))
		})
		for (const input of [2, 3, 4])
			widget.state.input.set(input)
		expect([heard, saw])
			.toEqual([[2, 3, 4], ['overflow', 2, 3, 4]])
		expect(deep)
			.toContain('overflow')
	})
})

describe('a Property that caught an overflow', () => {
	it('notifies its subscriber once for a write when a listener read it deep first', () => {
		const { widget } = createHost(['input'], {
			low: [['input'], low],
			above: [['input', 'low'], (read) => {
				const input = read('input')
				if (control.deep)
					throw engineOverflow
				return { input, low: readOr('overflow', () => ({ value: read('low') })) }
			}],
		})
		widget.state.input.subscribe(() => {
			control.deep = true
			readOr(null, () => widget.properties.above.get())
			control.deep = false
		})
		const heard: unknown[] = []
		widget.properties.above.subscribe(({ value }: { value: unknown }) => void heard.push(value))
		for (const input of [2, 6, 3, 6])
			widget.state.input.set(input)
		expect(heard)
			.toEqual([{ input: 2, low: 2 }, { input: 6, low: 'overflow' }, { input: 3, low: 3 }, { input: 6, low: 'overflow' }])
	})
})

describe('an effect of the host that writes a State that nothing reads', () => {
	const overflow = (read: Read) => {
		read('input')
		throw engineOverflow
	}

	it.each([1, 2])('ends when what it reads always overflows (by %i ways)', (ways) => {
		const between = ['first', 'second'].slice(0, ways)
		const { widget } = createHost(['input', 'log'], {
			always: [['input'], overflow],
			...Object.fromEntries(between.map(name => [name, [['always'], (read: Read) => readOr('caught', () => ({ value: read('always') }))]] as const)),
			high: [between, (read) => {
				between.forEach(name => read(name))
				throw engineOverflow
			}],
		})
		const runs = { writer: 0, reader: 0 }
		const stopWriter = effect(() => {
			const saw = [readOr('high', () => widget.properties.high.get()), readOr('always', () => widget.properties.always.get())]
			if (++runs.writer < 1000)
				widget.state.log.set(saw)
		})
		const stopReader = effect(() => {
			runs.reader++
			readOr(null, () => widget.properties.high.get())
		})
		for (const input of [1, 2])
			widget.state.input.set(input)
		widget.state.log.set(null)
		expect(runs)
			.toEqual({ writer: 1, reader: 1 })
		stopWriter()
		stopReader()
	})

	it.each(['writes, untracked', 'evaluates an overflow again, untracked'])('hears of what another one writes, untracked, after it in the same call when it %s', (what) => {
		const { widget } = createHost(['input', 'round'], { low: [['input'], low] })
		const untracked = (run: () => void) => {
			const reader = setActiveSub(undefined)
			run()
			setActiveSub(reader)
		}
		const read = () => readOr('too deep', () => widget.properties.low.get())
		const shown = computed(read)
		let saw: unknown
		let last = -1
		const stopReader = effect(() => {
			const round = widget.state.round.get()
			saw = shown()
			untracked(() => {
				if (what !== 'writes, untracked')
					read()
				else if (round !== last)
					widget.state.input.set(4 + round)
				last = round
			})
		})
		const stopWriter = effect(() => {
			const round = widget.state.round.get()
			untracked(() => widget.state.input.set([7, 2, 8, 3][round]))
		})
		for (const [round, expected] of ['too deep', 2, 'too deep', 3].entries()) {
			widget.state.round.set(round)
			expect(shown())
				.toBe(expected)
			expect(saw)
				.toBe(expected)
		}
		stopReader()
		stopWriter()
	})

	it.each(['effect', 'subscriber'])('hears of what another one writes after it in the same call (%s)', (how) => {
		const { widget } = createHost(['input', 'other', 'log'], {
			always: [['input'], overflow],
			left: [['always'], read => readOr('caught', () => ({ value: read('always') }))],
			right: [['always'], read => readOr('caught', () => ({ value: read('always') }))],
			shown: [['input', 'other', 'left', 'right'], read => [read('input'), read('other'), read('left'), read('right')].join()],
		})
		let saw: unknown
		const stopReader = effect(() => {
			saw = widget.properties.shown.get().value
			widget.state.log.set(saw)
		})
		const write = () => {
			widget.state.other.set(widget.state.input.get() * 10)
		}
		const stopWriter = how === 'effect' ? effect(write) : widget.state.input.subscribe(write)
		for (const input of [1, 2, 3]) {
			widget.state.input.set(input)
			expect(saw)
				.toBe(`${input},${input * 10},caught,caught`)
		}
		stopReader()
		stopWriter()
	})
})

describe('a computed of the host', () => {
	it('leaves no subscriber waiting when a Property that it reads no longer overflows', () => {
		const { widget } = createHost(['input'], {
			low: [['input'], low],
			caught: [['low'], read => readOr('too deep', () => ({ value: read('low') }))],
		})
		const heard: unknown[] = []
		widget.properties.caught.subscribe(({ value }: { value: unknown }) => heard.push(value))
		control.deep = true
		widget.state.input.set(1)
		control.deep = false
		expect(computed(() => widget.properties.low.get().value)())
			.toBe(1)
		expect(heard)
			.toEqual(['too deep', 1])
	})

	it('has no old value when an effect writes a State while the one below it evaluates an overflow again', () => {
		const { widget } = createHost(['input'], { low: [['input'], low] })
		const shown = computed(() => readOr('too deep', () => widget.properties.low.get()))
		const label = computed(() => `low: ${shown()}`)
		widget.state.input.set(9)
		const stop = effect(() => {
			if (label()
				.includes('too deep')) {
				widget.state.input.set(3)
			}
		})
		expect([shown(), label()])
			.toEqual([3, 'low: 3'])
		widget.state.input.set(4)
		expect([shown(), label()])
			.toEqual([4, 'low: 4'])
		stop()
	})

	it('has no old value when one that it reads, read on its own, evaluates an overflow again that it reads, too', () => {
		const { widget } = createHost(['input'], { low: [['input'], low] })
		const read = () => readOr(9, () => widget.properties.low.get()) as number
		const shown = computed(read)
		const total = computed(() => shown() + read())
		total()
		let isWritten = false
		const stop = effect(() => {
			total()
			if (!isWritten) {
				isWritten = true
				widget.state.input.set(7)
			}
		})
		expect([shown(), total()])
			.toEqual([9, 18])
		stop()
	})

	it.each([false, true])('passes a write on when it was only checked since an overflow below it was evaluated again (through another one: %s)', (isAbove) => {
		const { runtime, widget } = createHost(['input'], { low: [['input'], low] })
		const read = () => readOr('too deep', () => widget.properties.low.get())
		const direct = computed(read)
		const shown = isAbove ? computed(() => direct()) : direct
		const other = computed(read)
		runtime.loadState({ host: { input: 9 } })
		read()
		shown()
		other()
		const saw: unknown[] = []
		const stop = effect(() => {
			saw.push(shown())
			if (saw.length === 1) {
				for (const input of [1, 2, 7])
					widget.state.input.set(input)
			}
		})
		for (const input of [3, 4])
			widget.state.input.set(input)
		expect(saw)
			.toEqual(['too deep', 3, 4])
		stop()
	})

	it('passes a write on when the one below it was marked during its evaluation', () => {
		const { widget } = createHost(['input'], {
			half: [['input'], read => read('input') > 0 ? 1 : 0],
			low: [['input', 'half'], (read) => {
				read('half')
				return low(read)
			}],
		})
		const both = computed(() => {
			const half = widget.properties.half.get().value
			return readOr(half - 1, () => widget.properties.low.get())
		})
		const shown = computed(() => both())
		shown()
		effect(() => {
			widget.state.input.set(7)
			widget.state.input.set(8)
		})()
		const saw: unknown[] = []
		const stop = effect(() => {
			saw.push(shown())
			if (saw.length === 1) {
				for (const input of [9, 7, 9])
					widget.state.input.set(input)
			}
		})
		for (const input of [3, 4])
			widget.state.input.set(input)
		expect(saw)
			.toEqual([0, 3, 4])
		stop()
	})
})

describe('a write of a signal of the host', () => {
	it.each([true, false])('comes to an end when a Property below the subscribed one overflows (that one reads the signal: %s)', (isReadBelow) => {
		const host = signal(0)
		let runs = 0
		const { widget } = createHost(['input'], {
			low: [['input'], (read) => {
				if (++runs > 1000)
					throw new Error('Evaluated for ever.')
				const input = read('input')
				if (isReadBelow ? host() > 5 : input > 5)
					throw engineOverflow
				return input
			}],
			middle: [['low'], read => read('low')],
			top: [['middle'], (read) => {
				const unit = isReadBelow ? '' : host()
				return `${unit} ${read('middle')}`
			}],
		})
		const heard: unknown[] = []
		widget.properties.top.subscribe((result: any) => heard.push(result.value))
		if (!isReadBelow)
			widget.state.input.set(9)
		host(9)
		expect(runs)
			.toBeLessThan(10)
		host(1)
		widget.state.input.set(3)
		expect(heard.at(-1))
			.toBe(isReadBelow ? ' 3' : '1 3')
	})

	function createChain() {
		const host = signal(0)
		const { widget } = createHost([], {
			low: [[], () => {
				if (host() > 5)
					throw engineOverflow
				return host()
			}],
			middle: [['low'], read => read('low')],
			top: [['middle'], read => read('middle')],
		})
		return { host, widget }
	}

	it.each(['effect', 'subscriber'])('reaches one that saw an overflow which the reads after it found again (%s)', (how) => {
		const { widget } = createHost(['input'], {
			base: [['input'], (read) => {
				const input = read('input')
				if (input === 0)
					throw engineOverflow
				return input
			}],
			caught: [['base'], read => readOr('caught', () => ({ value: read('base') }))],
			top: [['input', 'base', 'caught'], (read) => {
				const input = read('input')
				const seen = input === 0 ? read('caught') : readOr('caught', () => ({ value: read('base') }))
				if (input < 2)
					throw engineOverflow
				return `${input},${seen}`
			}],
		})
		const names = ['base', 'caught', 'top']
		const read = (name: string) => readOr('too deep', () => widget.properties[name].get())
		const source = signal(0)
		const stopWriter = effect(() => {
			const value = source()
			if (value > 0)
				widget.state.input.set(value)
		})
		names.forEach(read)
		source(1)
		let saw: unknown
		const stopReader = how === 'effect'
			? effect(() => {
					saw = read('top')
				})
			: widget.properties.top.subscribe(({ value }: { value: unknown }) => {
					saw = value
				})
		names.forEach(read)
		source(5)
		expect(saw)
			.toBe('5,5')
		stopReader()
		stopWriter()
	})

	it('leaves no Property with the value from before when effects at two levels observe an overflow', () => {
		const { host, widget } = createChain()
		const saw: unknown[] = []
		const heard: unknown[] = []
		const dispose = effect(() => {
			saw.push(readOr('overflow', () => widget.properties.middle.get()))
		})
		widget.properties.top.subscribe((result: any) => heard.push(result.value))
		host(9)
		expect(() => widget.properties.top.get())
			.toThrow(RangeError)
		host(1)
		host(2)
		expect({ saw, heard, top: widget.properties.top.get().value, batches: getBatchDepth() })
			.toEqual({ saw: [0, 'overflow', 1, 2], heard: [1, 2], top: 2, batches: 0 })
		dispose()
	})

	it('reaches every effect of a Property when one below it gets a diagnostic', () => {
		const host = signal(0)
		const { widget } = createHost([], {
			checked: [[], (_read, addDiagnostic) => {
				if (host() % 2 === 1)
					addDiagnostic({ message: 'odd' })
				return host()
			}],
			total: [['checked'], read => `${host()} ${read('checked')}`],
		})
		const saw: unknown[] = []
		const dispose = [0, 1, 2].map(index => effect(() => {
			saw[index] = widget.properties.total.get().value
		}))
		for (const value of [1, 2, 3]) {
			host(value)
			expect(saw)
				.toEqual(Array.from({ length: 3 })
					.fill(value % 2 === 1 ? undefined : `${value} ${value}`))
		}
		for (const stop of dispose)
			stop()
	})

	it.each<[string, (runtime: any, widget: any) => () => void]>([
		['a listener of the Runtime that has unsubscribed', runtime => runtime.subscribeDiagnostics(() => {})],
		['a listener of the Property that has unsubscribed', (_runtime, widget) => widget.properties.checked.subscribeDiagnostics(() => {})],
		['an effect that has stopped', runtime => effect(() => {
			runtime.getDiagnostics()
		})],
	])('reaches every effect of such a Property after its diagnostics were observed by %s', (_name, observe) => {
		const host = signal(0)
		const { runtime, widget } = createHost([], {
			checked: [[], (_read, addDiagnostic) => {
				if (host() % 2 === 1)
					addDiagnostic({ message: 'odd' })
				return host()
			}],
			total: [['checked'], read => `${host()} ${read('checked')}`],
		})
		observe(runtime, widget)()
		const saw: unknown[] = []
		const dispose = [0, 1, 2].map(index => effect(() => {
			saw[index] = widget.properties.total.get().ok
		}))
		for (const value of [1, 2, 3]) {
			host(value)
			expect(saw)
				.toEqual([value % 2 === 0, value % 2 === 0, value % 2 === 0])
		}
		for (const stop of dispose)
			stop()
	})

	it('reaches every effect of such a Property while the diagnostics of another member are observed', () => {
		const host = signal(0)
		const { widget } = createHost([], {
			checked: [[], (_read, addDiagnostic) => {
				if (host() % 2 === 1)
					addDiagnostic({ message: 'odd' })
				return host()
			}],
			total: [['checked'], read => `${host()} ${read('checked')}`],
		})
		const unsubscribe = widget.methods.three.subscribeDiagnostics(() => {})
		const saw: unknown[] = []
		const dispose = [0, 1, 2].map(index => effect(() => {
			saw[index] = widget.properties.total.get().ok
		}))
		for (const value of [1, 2, 3]) {
			host(value)
			expect(saw)
				.toEqual([value % 2 === 0, value % 2 === 0, value % 2 === 0])
		}
		for (const stop of [...dispose, unsubscribe])
			stop()
	})

	it.each<[string, (inner: any, runtime: any) => void]>([
		['reads', () => {}],
		['writes a State of', inner => inner.state.input.set(5)],
		['loads the State of', (_inner, runtime) => runtime.loadState({ host: { input: 5 } })],
		['resets', (inner, runtime) => {
			inner.state.input.set(5)
			runtime.resetState()
		}],
		['only resets', (_inner, runtime) => runtime.resetState()],
		['invokes a Method of', inner => inner.methods.three()],
	])('reaches every effect when a Property that reads it creates a Runtime and %s it', (_name, use) => {
		const host = signal(0)
		const inner = createHost(['input'], { double: [['input'], read => read('input') * 2] })
		const { widget } = createHost([], {
			preview: [[], () => {
				const value = host()
				const runtime = inner.createRuntime()
				const innerWidget = runtime.getWidget('host') as any
				use(innerWidget, runtime)
				return value + innerWidget.properties.double.get().value
			}],
			title: [['preview'], read => read('preview')],
		})
		const saw: unknown[] = []
		const dispose = [0, 1, 2].map(index => effect(() => {
			saw[index] = widget.properties.title.get().value
		}))
		for (const value of [1, 2, 3]) {
			host(value)
			const { value: title } = widget.properties.title.get()
			expect([title % 10, saw, getBatchDepth()])
				.toEqual([value, [title, title, title], 0])
		}
		for (const stop of dispose)
			stop()
	})

	it('reaches every effect of a computed that creates a Runtime', () => {
		const host = signal(0)
		const { createRuntime } = createHost(['input'], {})
		const created = computed(() => {
			const value = host()
			createRuntime()
			return value
		})
		const above = computed(() => created())
		const saw: unknown[] = []
		const dispose = [0, 1, 2].map(index => effect(() => {
			saw[index] = above()
		}))
		for (const value of [1, 2, 3]) {
			host(value)
			expect(saw)
				.toEqual([value, value, value])
		}
		for (const stop of dispose)
			stop()
	})

	it.each(['subscriber', 'effect'])('evaluates an overflow of an earlier call again (%s)', (how) => {
		const host = signal(0)
		const { widget } = createHost(['input'], {
			low: [['input'], low],
			caught: [['low'], read => readOr('caught', () => ({ value: read('low') }))],
			above: [['caught'], read => read('caught')],
			// It has read `above` already when it reads `low`.
			total: [['above', 'low'], read => `${host()} ${read('above')} ${readOr('caught', () => ({ value: read('low') }))}`],
		})
		const saw: unknown[] = []
		const dispose = how === 'effect'
			? effect(() => {
					saw.push(widget.properties.total.get().value)
				})
			: widget.properties.total.subscribe((result: any) => saw.push(result.value))
		control.deep = true
		try {
			widget.state.input.set(1)
		}
		finally {
			control.deep = false
		}
		expect(saw.at(-1))
			.toBe('0 caught caught')
		for (const value of [1, 2, 3]) {
			host(value)
			expect([saw.at(-1), widget.properties.total.get().value, widget.properties.caught.get().value])
				.toEqual([`${value} 1 1`, `${value} 1 1`, 1])
		}
		widget.state.input.set(2)
		expect(saw.at(-1))
			.toBe('3 2 2')
		dispose()
	})

	it('reaches every effect of a Property that creates a Runtime with watchers and works with it', () => {
		const plugin = (createWidgetPlugin('inner')
			.description(undocumented)
			.interfaces<any>() as any)
			.state((builder: any) => builder.x(anything)
				.y(anything))
			.watchers((builder: any) => builder.copy({
				description: undocumented,
				registerDeps: ({ dep }: any) => ({ x: dep.self.state.get('x'), y: dep.self.state.set('y') }),
				on: ({ deps }: any) => [deps.x],
				execute: ({ deps }: any) => { deps.y(deps.x().value) },
			}))
			.done()
		const inner = createWidgetSystem({ plugins: [plugin] })
			.createBlueprint({ id: 'inner', type: 'inner' })
		if (inner.status !== 'valid')
			throw new Error('Expected a valid Blueprint.')
		const uses: Record<string, (runtime: any, widget: any) => void> = {
			'create': () => {},
			'set': (_runtime, widget) => { widget.state.x.set(5) },
			'resetState': runtime => runtime.resetState(),
			'resetState of a widget': (_runtime, widget) => widget.resetState(),
			'loadState': runtime => runtime.loadState({ inner: { x: 5 } }),
		}
		for (const [name, use] of Object.entries(uses)) {
			const source = signal(0)
			const { widget } = createHost(['s'], {
				made: [[], () => {
					const value = source()
					const runtime: any = inner.createRuntime()
					use(runtime, runtime.getWidget('inner'))
					return value
				}],
				top: [['made'], read => read('made')],
			})
			const seen: unknown[] = []
			const stops = [0, 1, 2].map(index => effect(() => {
				seen[index] = widget.properties.top.get().value
			}))
			for (const value of [1, 2]) {
				source(value)
				expect([name, seen, getBatchDepth()])
					.toEqual([name, [value, value, value], 0])
			}
			stops.forEach(stop => stop())
		}
	})

	it('evaluates an overflow of an earlier call again for whoever else depends on it, too', () => {
		const host = signal(0)
		const { widget } = createHost(['input'], {
			low: [['input'], low],
			caught: [['low'], read => readOr('caught', () => ({ value: read('low') }))],
			total: [['low'], read => `${host()} ${readOr('caught', () => ({ value: read('low') }))}`],
		})
		const heard: Record<string, unknown[]> = { caught: [], total: [] }
		for (const name of ['caught', 'total'])
			widget.properties[name].subscribe((result: any) => heard[name]!.push(result.value))
		control.deep = true
		try {
			widget.state.input.set(1)
		}
		finally {
			control.deep = false
		}
		host(1)
		expect(heard)
			.toEqual({ caught: ['caught', 1], total: ['0 caught', '1 1'] })
	})

	it('is an operation that has ended when the next read evaluates an overflow again', () => {
		const host = signal(0)
		const { widget } = createHost(['input'], {
			hosted: [[], () => host()],
			low: [['input'], (read) => {
				if (control.deep)
					throw engineOverflow
				return read('input')
			}],
		})
		const dispose = effect(() => {
			widget.properties.hosted.get()
		})
		host(1)
		control.deep = true
		try {
			expect(() => widget.properties.low.get())
				.toThrow(RangeError)
		}
		finally {
			control.deep = false
		}
		// Within one operation, so that the end of the next one decides.
		const heard: unknown[] = []
		const above = createHost(['input'], { low: [['input'], low] })
		const unsubscribe = above.widget.properties.low.subscribe((result: any) => heard.push(result.value))
		above.widget.state.input.set(1)
		expect([widget.properties.low.get().value, heard])
			.toEqual([0, [1]])
		unsubscribe()
		dispose()
	})

	it('reaches every effect when a Property that reads it invokes a Method', () => {
		const [host, saved] = [signal(0), signal(0)]
		const { widget } = createHost(['last'], {
			page: [['three'], read => host() + read('three')],
			title: [['last'], read => read('last')],
		})
		const page = computed(() => widget.properties.page.get().value)
		const saw: unknown[] = []
		const dispose = [
			effect(() => {
				page()
			}),
			effect(() => {
				saw.push([page(), widget.properties.title.get().value, saved()])
			}),
			effect(() => {
				const value = host()
				widget.state.last.set(value)
				saved(value)
			}),
		]
		for (const value of [1, 2, 3]) {
			host(value)
			expect([saw.at(-1), getBatchDepth()])
				.toEqual([[value + 3, value, value], 0])
		}
		for (const stop of dispose)
			stop()
	})

	it('returns when an inspection listener writes another one', () => {
		const [host, panel] = [signal(0), signal<unknown>(null)]
		const { runtime, widget } = createHost(['input'], {
			price: [['input'], read => read('input') + host()],
			checked: [['input'], (read, addDiagnostic) => {
				if (read('input') + host() > 5)
					addDiagnostic({ message: 'too high' })
			}],
		})
		const inspection = inspectRuntime(runtime)
		inspection.getWidget(inspection.blueprint.nodes[0]!.nodeId)!
			.getProperty('price')!
			.subscribe(snapshot => panel(snapshot))
		const [price, isValid] = [computed(() => widget.properties.price.get().value), computed(() => widget.properties.checked.get().ok)]
		const saw: Record<string, unknown> = {}
		let shown = 0
		const dispose = [
			effect(() => {
				panel()
				if (++shown > 100)
					throw new Error('Notified for ever.')
			}),
			effect(() => {
				saw.price = price()
			}),
			effect(() => {
				saw.isValid = isValid()
			}),
		]
		host(9)
		expect([saw, getBatchDepth()])
			.toEqual([{ price: 9, isValid: false }, 0])
		for (const stop of dispose)
			stop()
	})

	it('leaves nothing suspended when another effect of the flush throws', () => {
		const { host, widget } = createChain()
		const heard: unknown[] = []
		const observed = computed(() => readOr('overflow', () => widget.properties.middle.get()))
		host(8)
		const dispose = [
			effect(() => {
				observed()
			}),
			effect(() => {
				if (host() === 9)
					throw new Error('An effect of the host.')
			}),
		]
		widget.properties.top.subscribe((result: any) => heard.push(result.value))
		expect(() => host(9))
			.toThrow('An effect of the host.')
		expect(getBatchDepth())
			.toBe(0)
		host(1)
		host(2)
		expect(heard.at(-1))
			.toBe(2)
		for (const stop of dispose)
			stop()
	})
})

it.each([
	['a subscriber', false],
	['another effect', false],
	['a subscriber', true],
	['another effect', true],
] as const)('is told of later writes when %s wrote another State during its own first run (after costly writes: %s)', (kind, isCostly) => {
	if (isCostly) {
		// Writes of an effect above a long chain use up what Core goes through while an effect still runs (`MAX_WALK_CREDIT`).
		const { widget } = createHost(['input'], Object.fromEntries(Array.from({ length: 3_000 }, (_, index) => {
			const below = index === 0 ? 'input' : `p${index - 1}`
			return [`p${index}`, [[below], (read: Read) => read(below)]] as const
		})))
		effect(() => {
			widget.properties.p2999.get()
			for (let value = 1; value <= 200; value++)
				widget.state.input.set(value)
		})
	}
	const { widget } = createHost(['item', 'note'], { view: [['item', 'note'], read => `${read('item')}/${read('note')}`] })
	const { item, note } = widget.state
	if (kind === 'a subscriber')
		item.subscribe((value: unknown) => void note.set(value))
	else
		effect(() => void note.set(item.get()))
	const seen: unknown[] = []
	effect(() => {
		seen.push(widget.properties.view.get().value)
		if (seen.length === 1)
			item.set(1)
	})
	for (const value of [2, 3, 4]) {
		item.set(value)
		expect(seen.at(-1))
			.toBe(`${value}/${value}`)
	}
})

setIsolatedErrorHandler(() => {})

/** Work that grew with the square of the size took minutes at these sizes, so the time limit of the test finds it. */
describe('the cost for effects and computeds of the host', () => {
	const COUNT = 30_000

	it('grows with the number of States that an effect writes, not with that times what it reads', () => {
		const host = signal(0)
		const { createWidget } = createHost(['input', 'output'], { double: [['input'], read => read('input') * 2] })
		const widgets = Array.from({ length: COUNT }, createWidget)
		const dispose = effect(() => {
			const added = host()
			const values = widgets.map(widget => widget.properties.double.get().value)
			widgets.forEach((widget, index) => widget.state.output.set(values[index] + added))
		})
		for (let value = 1; value <= 3; value++)
			host(value)
		expect(widgets.every(widget => widget.state.output.get() === 3))
			.toBe(true)
		dispose()
	})

	it('grows with the number of States that an effect writes, not with that times what is above them', () => {
		const host = signal(0)
		const states = Array.from({ length: 10_000 }, (_, index) => `s${index}`)
		const { widget } = createHost(states, {
			sum: [states, read => states.reduce((sum, name) => sum + read(name), 0)],
			...Object.fromEntries(states.map(name => [`above-${name}`, [['sum'], (read: Read) => read('sum')]] as const)),
		})
		const dispose = effect(() => {
			const value = host()
			for (const name of states)
				widget.state[name].set(value)
		})
		for (let value = 1; value <= 3; value++) {
			for (const name of states)
				widget.properties[`above-${name}`].get()
			host(value)
		}
		expect(widget.properties['above-s0'].get().value)
			.toBe(3 * states.length)
		dispose()
	})

	it('grows with the number of States that are written after an effect has written, not with that times what the effect reads', () => {
		const length = 10_000
		const states = Array.from({ length: 20_000 }, (_, index) => `s${index}`)
		const { runtime, widget } = createHost(['input', 'log', ...states], Object.fromEntries(Array.from({ length }, (_, index) => {
			const below = index === 0 ? 'input' : `p${index - 1}`
			return [`p${index}`, [[below, states[index]!], (read: Read) => read(below) + read(states[index]!)]] as const
		})))
		const last = widget.properties[`p${length - 1}`]
		last.get()
		let writes = 0
		effect(() => {
			last.get()
			widget.state.log.set(++writes)
		})
		const stop = widget.state.log.subscribe(() => {
			stop()
			for (let value = 1; value <= 8; value++)
				runtime.loadState({ host: Object.fromEntries(states.map(name => [name, value])) })
		})
		widget.state.input.set(1)
		expect([last.get().value, writes])
			.toEqual([1 + 8 * length, 3])
	})

	it('grows with the number of such writes also when a Property is read after each', () => {
		const length = 20_000
		const { widget } = createHost(['input', 'log', 'tick'], {
			small: [['tick'], read => read('tick')],
			...Object.fromEntries(Array.from({ length }, (_, index) => {
				const below = index === 0 ? 'input' : `p${index - 1}`
				return [`p${index}`, [[below], (read: Read) => read(below)]] as const
			})),
		})
		const last = widget.properties[`p${length - 1}`]
		last.get()
		const reads: number[] = []
		widget.state.log.subscribe(() => {
			for (let value = 1; value <= length; value++) {
				widget.state.tick.set(value)
				reads.push(widget.properties.small.get().value)
			}
		})
		const seen: number[] = []
		effect(() => {
			seen.push(last.get().value)
			if (seen.length === 1) {
				widget.state.input.set(1)
				widget.state.log.set(1)
			}
		})
		widget.state.input.set(7)
		expect([seen, reads.length, reads.at(-1)])
			.toEqual([[0, 7], length, length])
	})

	it('grows with the number of States that an effect writes, not with that times what is above an overflow', () => {
		const states = Array.from({ length: 10_000 }, (_, index) => `s${index}`)
		const { widget } = createHost(states, {
			low: [[], () => {
				throw engineOverflow
			}],
			caught: [['low'], read => readOr('caught', () => ({ value: read('low') }))],
			...Object.fromEntries(states.map(name => [`above-${name}`, [['caught'], (read: Read) => read('caught')]] as const)),
		})
		for (const name of states)
			widget.properties[`above-${name}`].get()
		effect(() => {
			for (const name of states)
				widget.state[name].set(1)
		})()
		expect(widget.properties['above-s0'].get().value)
			.toBe('caught')
	})

	it('grows with the number of States that an effect writes, not with that times the length of a chain that is stale', () => {
		const length = 25_000
		const states = Array.from({ length: 10 }, (_, index) => `s${index}`)
		const { widget } = createHost(['first', ...states], Object.fromEntries(Array.from({ length }, (_, index) => [
			`p${index}`,
			[[index === 0 ? 'first' : `p${index - 1}`, ...states], (read: Read) => states.reduce((sum, name) => sum + read(name), read(index === 0 ? 'first' : `p${index - 1}`))],
		] as const)))
		widget.properties[`p${length - 1}`].get()
		effect(() => {
			for (const name of ['first', ...states])
				widget.state[name].set(1)
		})()
		expect(widget.properties[`p${length - 1}`].get().value)
			.toBe(1 + length * states.length)
	})

	it('grows with the number of Properties that overflow, not with that times what is above them', () => {
		const count = 10_000
		const names = Array.from({ length: count }, (_, index) => `p${index}`)
		const { widget } = createHost(['input'], {
			...Object.fromEntries(names.map(name => [name, [['input'], (read: Read) => {
				read('input')
				throw engineOverflow
			}]] as const)),
			hub: [names, read => names.filter(name => readOr(null, () => ({ value: read(name) })) === null).length],
			...Object.fromEntries(names.map(name => [`above-${name}`, [['hub'], (read: Read) => read('hub')]] as const)),
		})
		for (const name of names)
			widget.properties[name].subscribe(() => {})
		for (let input = 1; input <= 6; input++) {
			for (const name of names)
				widget.properties[`above-${name}`].get()
			widget.state.input.set(input)
		}
		expect(widget.properties.hub.get().value)
			.toBe(count)
	})

	it('grows with the number of computeds in a chain that each read a Property whose diagnostics change', () => {
		// alien-signals disposes a chain with one call within the other, so it is shorter, and not disposed.
		const length = 8_000
		const host = signal(0)
		const { createWidget } = createHost([], {
			even: [[], (_read, addDiagnostic) => {
				if (host() % 2 === 1)
					addDiagnostic({ message: 'odd' })
			}],
		})
		const chain: (() => number)[] = []
		for (let index = 0; index < length; index++) {
			const { even } = createWidget().properties
			chain.push(computed(() => (index === 0 ? 0 : chain[index - 1]!()) + (even.get().ok ? 0 : 1)))
			chain[index]!()
		}
		const saw: number[] = []
		effect(() => {
			saw.push(chain.at(-1)!())
		})
		for (let value = 1; value <= 3; value++)
			host(value)
		expect(saw)
			.toEqual([0, length, 0, length])
	})
})

describe('a subscription whose first evaluation makes a listener change something', () => {
	const inspectProperty = (runtime: Parameters<typeof inspectRuntime>[0], name: string) => {
		const inspection = inspectRuntime(runtime)
		return inspection.getWidget(inspection.blueprint.nodes[0]!.nodeId)!.getProperty(name)!
	}

	it('is told of a signal of the host that an inspection listener or the handler sets', () => {
		const language = signal('')
		const { runtime, widget } = createHost([], {
			label: [[], () => {
				if (language() === '')
					throw new Error('No language yet.')
				return language()
			}],
			title: [['label'], read => `Title: ${read('label')}`],
		})
		const previous = setIsolatedErrorHandler(() => language('en'))
		try {
			const heard: unknown[] = []
			widget.properties.title.subscribe((result: any) => heard.push(result.value))
			expect(heard)
				.toEqual(['Title: en'])
		}
		finally {
			setIsolatedErrorHandler(previous)
		}
		// A diagnostics listener runs before those two.
		const { widget: diagnosed } = createHost([], {
			label: [[], (_read, addDiagnostic) => {
				if (language() === '')
					addDiagnostic({ message: 'No language yet.' })
				return language()
			}],
			title: [['label'], read => `Title: ${read('label')}`],
		})
		for (const name of ['label', 'title']) {
			language('')
			const unsubscribe = diagnosed.properties.label.subscribeDiagnostics(() => language('en'))
			const heard: unknown[] = []
			diagnosed.properties[name].subscribe((result: any) => heard.push(result.value))
			unsubscribe()
			expect([name, heard.at(-1)])
				.toEqual([name, diagnosed.properties[name].get().value])
		}
		// It can also set a State.
		const { widget: noted } = createHost(['name', 'note'], {
			check: [['name'], (read, addDiagnostic) => {
				if (read('name') === 0)
					addDiagnostic({ message: 'No name yet.' })
				return read('name')
			}],
			card: [['check', 'note'], read => `${read('check')} ${read('note')}`],
		})
		noted.properties.card.get()
		noted.state.name.set(1)
		noted.properties.check.subscribeDiagnostics((diagnostics: unknown[]) => diagnostics.length === 0 && noted.state.note.set(2))
		const cards: unknown[] = []
		noted.properties.card.subscribe((result: any) => cards.push(result.value))
		expect(cards)
			.toEqual(['1 2'])
		const { runtime: other } = createHost([], { label: [[], () => `label ${language()}`] })
		const heard: unknown[] = []
		inspectProperty(other, 'label')
			.subscribe(() => language('fr'))
		;(other.getWidget('host') as any).properties.label.subscribe((result: any) => heard.push(result.value))
		expect(heard)
			.toEqual(['label fr'])
		runtime.dispose()
	})

	it('is told after an overflow was evaluated again, in an earlier call or in the listener that writes', () => {
		const { createWidget: createOverflowed } = createHost(['input'], { low: [['input'], low] })
		const overflowed = createOverflowed()
		const overflow = (): void => {
			control.deep = true
			overflowed.state.input.set(overflowed.state.input.get().value + 1)
			try {
				overflowed.properties.low.get()
			}
			catch {}
			finally {
				control.deep = false
			}
		}
		overflow()
		overflowed.properties.low.get()
		const language = signal('')
		const { widget } = createHost(['name'], {
			label: [[], (_read, addDiagnostic) => {
				if (language() === '')
					addDiagnostic({ message: 'No language yet.' })
				return language()
			}],
			title: [['label'], (read) => {
				if (read('label') === '' || read('label') === undefined)
					throw new Error('No label yet.')
				return `Title: ${read('label')}`
			}],
			named: [['name'], (read, addDiagnostic) => {
				if (read('name') === 0)
					addDiagnostic({ message: 'No name yet.' })
				return read('name')
			}],
		})
		widget.properties.label.subscribeDiagnostics(() => language('en'))
		const heard: unknown[] = []
		// Its first evaluation throws.
		widget.properties.title.subscribe((result: any) => heard.push(result.value))
		expect(heard)
			.toEqual(['Title: en'])
		overflow()
		widget.properties.named.subscribeDiagnostics(() => {
			overflowed.properties.low.get()
			widget.state.name.set(1)
		})
		const names: unknown[] = []
		widget.properties.named.subscribe((result: any) => names.push(result.value))
		expect(names)
			.toEqual([1])
	})

	it('is told of the right value after one that an overflow made', () => {
		const { runtime, widget } = createHost(['input'], {
			low: [['input'], low],
			shown: [['low'], read => readOr('too deep', () => ({ value: read('low') }))],
		})
		let isFirst = true
		inspectProperty(runtime, 'shown')
			.subscribe(() => {
				if (!isFirst)
					return
				isFirst = false
				runRuntimeOperation(() => {
					control.deep = true
					widget.state.input.set(3)
					widget.properties.shown.get()
					control.deep = false
				})
			})
		const heard: unknown[] = []
		widget.properties.shown.subscribe((result: any) => heard.push(result.value))
		expect([heard.at(-1), widget.properties.shown.get().value])
			.toEqual([3, 3])
	})

	it('is told of the right value when another subscription evaluates the overflow that it heard of again', () => {
		const { widget } = createHost(['input'], {
			low: [['input'], low],
			safe: [['low'], read => readOr('too deep', () => ({ value: read('low') }))],
		})
		const heard: unknown[] = []
		widget.properties.safe.subscribe((result: any) => heard.push(result.value))
		control.deep = true
		widget.state.input.set(5)
		control.deep = false
		expect(heard)
			.toEqual(['too deep'])
		widget.properties.low.subscribe(() => {})
		expect(heard)
			.toEqual(['too deep', 5])
	})

	it('is told of nothing before it returns, also where another subscriber is, when only an overflow was evaluated again', () => {
		const { widget } = createHost(['input'], {
			low: [['input'], low],
			safe: [['low'], (read, addDiagnostic) => readOr('too deep', () => {
				const value = read('low')
				addDiagnostic({ message: `It is ${value}.` })
				return { value }
			})],
			card: [['low', 'safe'], read => `${readOr('none', () => ({ value: read('low') }))} ${read('safe')}`],
		})
		control.deep = true
		widget.state.input.set(5)
		widget.properties.safe.get()
		const diagnostics: unknown[] = []
		widget.properties.safe.subscribeDiagnostics((list: any) => {
			diagnostics.push(list.length)
		})
		control.deep = false
		const heard: unknown[] = []
		widget.properties.card.subscribe((result: any) => heard.push(result.value))
		expect([diagnostics, heard])
			.toEqual([[1], []])
	})

	it('is told of the right value after one that an overflow made in the listener that also changed a State', () => {
		const { widget } = createHost(['name', 'input'], {
			low: [['input'], low],
			safe: [['low'], read => readOr('too deep', () => ({ value: read('low') }))],
			named: [['name'], (read, addDiagnostic) => {
				if (read('name') === 0)
					addDiagnostic({ message: 'No name yet.' })
				return read('name')
			}],
			card: [['named', 'input', 'safe'], read => `${read('named')} ${read('input')} ${read('safe')}`],
		})
		widget.properties.card.get()
		widget.state.name.set(1)
		let isFirst = true
		widget.properties.named.subscribeDiagnostics(() => {
			if (!isFirst)
				return
			isFirst = false
			control.deep = true
			widget.state.input.set(3)
			widget.properties.safe.get()
			control.deep = false
		})
		const heard: unknown[] = []
		widget.properties.card.subscribe((result: any) => heard.push(result.value))
		expect(heard)
			.toEqual(['1 3 too deep', '1 3 3'])
	})
})
