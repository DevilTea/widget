/**
 * Conformance: a stack overflow is not a Property's cached outcome.
 *
 * A throwing `compute` is cached until a dependency changes, so every read in between rethrows it without
 * re-running `compute`. An engine stack overflow depends on how deep the stack was when the evaluation ran,
 * not on the compute's inputs, so it is the exception: a read of a later host call re-evaluates, so a read that ran
 * out of stack (for example because the host called from an already deep stack) can succeed from a shallower one. Within
 * the call that overflowed it is an outcome like any other.
 *
 * A long dependency chain no longer needs that: Core bounds how deeply Property evaluations nest and
 * completes deep chains iteratively (DevilTea/widget Discussion #12,
 * https://github.com/DevilTea/widget/discussions/12#discussioncomment-19593596), so its first read succeeds;
 * see `deep-dependency-chain.unit.test.ts`.
 */

import type { ExecutionResult } from '../index'
import type { WidgetChild } from '../types'
import { computed, effect } from 'alien-signals'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createWidgetPlugin, createWidgetSystem, setIsolatedErrorHandler, undocumented } from '../index'
import { hostCall, runRuntimeOperation } from './adapter'

/** A genuine engine stack overflow, captured once at a shallow stack so a compute can rethrow it. */
function captureEngineStackOverflow(): unknown {
	const exhaust = (): number => 1 + exhaust()
	try {
		exhaust()
	}
	catch (error) {
		return error
	}
	throw new Error('expected the engine to report stack exhaustion')
}

const engineOverflow = captureEngineStackOverflow()

interface HostInterfaces {
	state: {
		n: number
	}
	properties: {
		flaky: number
		dependent: number
	}
}

function numberOf(result: ExecutionResult<number | null, unknown>): number {
	return result.ok ? result.value ?? 0 : 0
}

function createHarness() {
	const control = { throwing: null as unknown, computeRuns: 0 }
	const plugin = createWidgetPlugin('host')
		.description(undocumented)
		.interfaces<HostInterfaces>()
		.state(state => state.n({ description: undocumented, validate: (input): input is number => typeof input === 'number', default: () => 1 }))
		.properties(properties => properties
			.flaky({
				description: undocumented,
				registerDeps: ({ dep }) => ({ n: dep.self.state.get('n') }),
				compute: ({ deps }) => {
					control.computeRuns++
					// Read first, so the outcome depends on `n` like any evaluation that got this far.
					const n = numberOf(deps.n())
					if (control.throwing !== null)
						throw control.throwing
					return n * 10
				},
			})
			.dependent({
				description: undocumented,
				registerDeps: ({ dep }) => ({ flaky: dep.self.properties.get('flaky') }),
				compute: ({ deps }) => numberOf(deps.flaky()) + 1,
			}))
		.done()
	const blueprint = createWidgetSystem({ plugins: [plugin] })
		.createBlueprint({ id: 'host', type: 'host' })
	if (blueprint.status !== 'valid')
		throw new Error('expected a valid Blueprint')
	const widget = blueprint.createRuntime()
		.getWidget('host')!
	return { blueprint, widget, control }
}

const reported: unknown[] = []
function onUncaughtException(error: unknown): void {
	reported.push(error)
}

beforeEach(() => {
	reported.length = 0
	process.on('uncaughtException', onUncaughtException)
})

afterEach(async () => {
	await new Promise<void>(resolve => setTimeout(resolve, 0))
	await new Promise<void>(resolve => setTimeout(resolve, 0))
	process.off('uncaughtException', onUncaughtException)
})

describe('a stack overflow outcome', () => {
	it('is re-evaluated by the next read instead of being rethrown from the cache', () => {
		const { widget, control } = createHarness()
		control.throwing = engineOverflow

		expect(() => widget.properties.flaky.get())
			.toThrow(engineOverflow as Error)

		control.throwing = null

		expect(widget.properties.flaky.get())
			.toEqual({ ok: true, value: 10 })
		expect(control.computeRuns)
			.toBe(2)
		// Completed outcomes stay cached as usual.
		expect(widget.properties.flaky.get())
			.toEqual({ ok: true, value: 10 })
		expect(control.computeRuns)
			.toBe(2)
	})

	it('lets a dependent Property that cached the same overflow recover too', () => {
		const { widget, control } = createHarness()
		control.throwing = engineOverflow

		expect(() => widget.properties.dependent.get())
			.toThrow(engineOverflow as Error)

		control.throwing = null

		expect(widget.properties.dependent.get())
			.toEqual({ ok: true, value: 11 })
	})

	it('is retried on every read while the overflow persists', () => {
		const { widget, control } = createHarness()
		control.throwing = engineOverflow

		expect(() => widget.properties.flaky.get())
			.toThrow(engineOverflow as Error)
		expect(() => widget.properties.flaky.get())
			.toThrow(engineOverflow as Error)
		expect(control.computeRuns)
			.toBe(2)
	})

	it('leaves no evaluation counted as in progress after the call, also when one had no stack left at its end', () => {
		const { widget, control } = createHarness()
		control.throwing = engineOverflow

		runRuntimeOperation(() => {
			expect(() => widget.properties.flaky.get())
				.toThrow(engineOverflow as Error)
			// What such an evaluation leaves behind.
			hostCall.evaluating = 1
		})

		expect(hostCall.evaluating)
			.toBe(0)
	})

	it('stays the outcome within the call that produced it, and not in the next', () => {
		const { widget, control } = createHarness()
		control.throwing = engineOverflow
		runRuntimeOperation(() => {
			for (let read = 0; read < 3; read++) {
				expect(() => widget.properties.flaky.get())
					.toThrow(engineOverflow as Error)
			}
			control.throwing = null
			expect(() => widget.properties.dependent.get())
				.toThrow(engineOverflow as Error)
		})
		expect(control.computeRuns)
			.toBe(1)
		// A later call evaluates it once too, however often it reads it.
		control.throwing = engineOverflow
		runRuntimeOperation(() => {
			for (let read = 0; read < 3; read++) {
				expect(() => widget.properties.flaky.get())
					.toThrow(engineOverflow as Error)
			}
		})
		expect(control.computeRuns)
			.toBe(2)
		control.throwing = null
		expect(widget.properties.dependent.get())
			.toEqual({ ok: true, value: 11 })
	})

	it('is replaced by an ordinary exception of the evaluation again, which is kept', () => {
		let failure: unknown = engineOverflow
		let runs = 0
		const plugin = (createWidgetPlugin('host')
			.description(undocumented)
			.interfaces<any>() as any)
			.properties((properties: any) => properties.failing({
				description: undocumented,
				registerDeps: () => ({}),
				compute: () => {
					runs++
					throw failure
				},
			}))
			.done()
		const { properties } = (createWidgetSystem({ plugins: [plugin] } as never) as any).createBlueprint({ id: 'host', type: 'host' })
			.createRuntime()
			.getWidget('host')
		expect(() => properties.failing.get())
			.toThrow(engineOverflow as Error)
		failure = new TypeError('ordinary')
		for (let read = 0; read < 3; read++) {
			expect(() => properties.failing.get())
				.toThrow(failure as Error)
		}
		expect(runs)
			.toBe(2)
	})

	it('leaves nothing behind in a long chain that recovered', () => {
		let sick = true
		const length = 40
		const plugin = (createWidgetPlugin('host')
			.description(undocumented)
			.interfaces<any>() as any)
			.state((state: any) => state.n({ description: undocumented, validate: (input: unknown): input is number => typeof input === 'number', default: () => 0 }))
			.properties((properties: any) => {
				let builder = properties
				for (let index = 0; index < length; index++) {
					builder = builder[`link${index}`]({
						description: undocumented,
						// Every link reads the State itself, so that a write makes each of them evaluate again.
						registerDeps: ({ dep }: any) => ({ n: dep.self.state.get('n'), ...(index > 0 && { previous: dep.self.properties.get(`link${index - 1}`) }) }),
						compute: ({ deps }: any) => {
							const { value } = deps.n()
							if (index === 0 && sick)
								throw engineOverflow
							return index === 0 ? value : deps.previous().value + value
						},
					})
				}
				return builder
			})
			.done()
		const { state, properties } = (createWidgetSystem({ plugins: [plugin] } as never) as any).createBlueprint({ id: 'host', type: 'host' })
			.createRuntime()
			.getWidget('host')
		const last = properties[`link${length - 1}`]
		expect(() => last.get())
			.toThrow(engineOverflow)
		sick = false
		expect(last.get().value)
			.toBe(0)
		for (const n of [1, 2]) {
			state.n.set(n)
			expect(last.get().value)
				.toBe(n * length)
		}
	})

	it('is not evaluated again for ever by listeners that no write notifies', () => {
		let runs = 0
		const plugin = (createWidgetPlugin('host')
			.description(undocumented)
			.interfaces<any>() as any)
			.state((state: any) => state.n({ description: undocumented, validate: (input: unknown): input is number => typeof input === 'number', default: () => 0 }))
			.properties((properties: any) => properties.total({
				description: undocumented,
				registerDeps: ({ dep }: any) => ({ n: dep.self.state.get('n'), check: dep.self.methods.invoke('check') }),
				compute: ({ deps }: any) => {
					// Ends the test if nothing else does.
					if (++runs > 5000)
						return -1
					const { value } = deps.n()
					deps.check()
					if (value > 0)
						throw engineOverflow
					return value
				},
			}))
			// Every run commits a diagnostic, which notifies the listeners below.
			.methods((methods: any) => methods.check({
				description: undocumented,
				validateArgs: () => true,
				registerDeps: () => ({}),
				execute: ({ addDiagnostic }: any) => addDiagnostic({ code: 'checked', message: `Run ${runs}.` }),
			}))
			.done()
		const widget = (createWidgetSystem({ plugins: [plugin] } as never) as any).createBlueprint({ id: 'host', type: 'host' })
			.createRuntime()
			.getWidget('host')
		for (let listener = 0; listener < 2; listener++) {
			widget.methods.check.subscribeDiagnostics(() => {
				try {
					widget.properties.total.get()
				}
				catch {}
			})
		}
		widget.properties.total.subscribe(() => {})
		runs = 0
		const errors: unknown[] = []
		const previous = setIsolatedErrorHandler(error => errors.push(error))
		try {
			widget.state.n.set(1)
		}
		finally {
			setIsolatedErrorHandler(previous)
		}
		expect(errors)
			.toEqual([engineOverflow])
		expect(runs)
			.toBeLessThan(200)
	})

	it('notifies a subscriber once the retried evaluation completes', () => {
		const { widget, control } = createHarness()
		const seen: unknown[] = []
		widget.properties.flaky.subscribe(result => seen.push(result.ok ? result.value : 'failed'))
		control.throwing = engineOverflow
		widget.state.n.set(2)

		expect(seen)
			.toEqual([])

		control.throwing = null

		expect(widget.properties.flaky.get())
			.toEqual({ ok: true, value: 20 })
		expect(seen)
			.toEqual([20])
	})
})

describe('code that creates a Runtime and overflows a Property of it, each time it runs', () => {
	it.each([
		['reads it', []],
		['reads it, then writes and reads it again', ['write', 'read']],
	] as const)('comes to an end in a `compute` with a subscriber when it %s', (_, steps) => {
		const { blueprint: inner, control } = createHarness()
		let runs = 0
		const outer = createWidgetPlugin('outer')
			.description(undocumented)
			.interfaces<{ state: { n: number }, properties: { result: unknown, above: unknown } }>()
			.state(state => state.n({ description: undocumented, validate: (input): input is number => typeof input === 'number', default: () => 0 }))
			.properties(properties => properties
				.result({
					description: undocumented,
					registerDeps: ({ dep }) => ({ n: dep.self.state.get('n') }),
					compute: ({ deps }) => {
						if (++runs > 1000)
							throw new Error('The Property is evaluated again and again.')
						const n = numberOf(deps.n())
						const widget = inner.createRuntime()
							.getWidget('host')!
						let result: unknown = 'none'
						control.throwing = engineOverflow
						try {
							widget.properties.flaky.get()
						}
						catch {
							result = `overflow ${n}`
						}
						finally {
							control.throwing = null
						}
						for (const step of steps) {
							if (step === 'write')
								widget.state.n.set(n + 2)
							else
								result = numberOf(widget.properties.flaky.get())
						}
						return result
					},
				})
				.above({ description: undocumented, registerDeps: ({ dep }) => ({ result: dep.self.properties.get('result') }), compute: ({ deps }) => (deps.result() as any).value }))
			.done()
		const blueprint = createWidgetSystem({ plugins: [outer] })
			.createBlueprint({ id: 'outer', type: 'outer' })
		if (blueprint.status !== 'valid')
			throw new Error('Expected a valid Blueprint.')
		for (const observed of ['result', 'above'] as const) {
			const widget = blueprint.createRuntime()
				.getWidget('outer')!
			const heard: unknown[] = []
			widget.properties[observed].subscribe((result: any) => heard.push(result.value))
			runs = 0
			widget.state.n.set(1)
			expect(heard.at(-1))
				.toBe(steps.length === 0 ? 'overflow 1' : 30)
			expect(runs)
				.toBeLessThan(500)
		}
	})
})

describe('a stack overflow that persists, with several subscriptions', () => {
	type Harness = ReturnType<typeof createHarness>
	const { flaky, dependent } = { flaky: (h: Harness) => h.widget.properties.flaky, dependent: (h: Harness) => h.widget.properties.dependent }

	/** Ends a call that would never return: the exception cannot be mistaken for the overflow under test. */
	function boundRuns(control: Harness['control']): void {
		let runs = 0
		Object.defineProperty(control, 'throwing', {
			configurable: true,
			get: () => {
				if (++runs > 1000) {
					// `compute` reads it, and its exceptions are cached, which ends the loop.
					throw new Error('compute ran more than 1000 times in one call')
				}
				return engineOverflow
			},
		})
	}

	it.each([
		['of the Property', [flaky, flaky]],
		['of the Property and of one that depends on it', [flaky, dependent]],
		['of the dependent Property and then of the Property', [dependent, flaky]],
	] as const)('ends the write that notifies two subscriptions %s, and recovers later', (_name, observed) => {
		const harness = createHarness()
		const { widget, control } = harness
		const seen: unknown[] = []
		for (const [index, property] of observed.entries()) {
			property(harness)
				.subscribe(result => seen.push([index, result.ok ? result.value : 'failed']))
		}
		boundRuns(control)
		expect(widget.state.n.set(2))
			.toEqual({ ok: true, value: 2 })
		expect(control.computeRuns)
			.toBeLessThan(50)
		expect(seen)
			.toEqual([])
		expect(() => widget.properties.flaky.get())
			.toThrow(engineOverflow as Error)

		Object.defineProperty(control, 'throwing', { value: null })
		expect(widget.properties.flaky.get())
			.toEqual({ ok: true, value: 20 })
		expect(seen.map(entry => (entry as unknown[])[0])
			.sort())
			.toEqual([0, 1])
	})

	it('ends a subscribe() to a Property that already overflowed under another subscription', () => {
		const { widget, control } = createHarness()
		widget.properties.flaky.subscribe(() => {})
		boundRuns(control)
		widget.state.n.set(2)
		widget.properties.flaky.subscribe(() => {})
		expect(control.computeRuns)
			.toBeLessThan(50)
	})
})

describe('a stack overflow that never goes away', () => {
	const count = { description: undocumented, validate: (input: unknown): input is number => typeof input === 'number', default: () => 0 }
	const forever = (): number => forever() + 1

	it.each([1, 12, 13, 40])('ends what reads it and writes, or renders again for each notification, above a chain of %i', (length) => {
		const plugin = (createWidgetPlugin('host')
			.description(undocumented) as any)
			.interfaces()
			.state((state: any) => state.input(count)
				.output(count))
			.properties((properties: any) => {
				let chain = properties
				for (let index = 0; index < length; index++) {
					chain = chain[`p${index}`]({
						description: undocumented,
						registerDeps: ({ dep }: any) => ({ below: index === 0 ? dep.self.state.get('input') : dep.self.properties.get(`p${index - 1}`) }),
						compute: ({ deps }: any) => {
							deps.below()
							return index === 0 ? forever() : index
						},
					})
				}
				return chain
			})
			.done()
		const blueprint = createWidgetSystem({ plugins: [plugin] })
			.createBlueprint({ id: 'host', type: 'host' })
		if (blueprint.status !== 'valid')
			throw new Error('Expected a valid Blueprint.')
		const { state, properties } = blueprint.createRuntime()
			.getWidget('host') as any
		const read = (): void => {
			try {
				properties[`p${length - 1}`].get()
			}
			catch {
				// It overflows each time.
			}
		}
		let runs = 0
		const dispose = effect(() => {
			if (++runs > 20)
				throw new Error('The effect runs again and again.')
			read()
			state.output.set(runs)
		})
		state.input.set(1)
		dispose()

		let renders = 0
		let isStale = true
		const unsubscribe = properties[`p${length - 1}`].subscribe(() => {
			isStale = true
		})
		while (isStale && renders < 20) {
			isStale = false
			++renders
			read()
		}
		unsubscribe()
		expect([runs, renders])
			.toEqual([2, 1])
	})
})

describe('a semantic compute exception', () => {
	it('stays cached until a dependency changes', () => {
		const { widget, control } = createHarness()
		const semantic = new RangeError('Invalid time value')
		control.throwing = semantic

		expect(() => widget.properties.flaky.get())
			.toThrow(semantic)

		control.throwing = null

		expect(() => widget.properties.flaky.get())
			.toThrow(semantic)
		expect(control.computeRuns)
			.toBe(1)

		widget.state.n.set(3)

		expect(widget.properties.flaky.get())
			.toEqual({ ok: true, value: 30 })
	})
})

describe('a chain of Properties far longer than the engine could nest', () => {
	interface RowInterfaces {
		config: {
			raw: { prev: string | null }
			resolved: { prev: string | null }
		}
		properties: {
			total: number
		}
	}

	const rowPlugin = createWidgetPlugin('row')
		.description(undocumented)
		.interfaces<RowInterfaces>()
		.config({
			description: undocumented,
			validate: (input): input is { prev: string | null } => typeof input === 'object' && input !== null,
			resolve: raw => raw ?? { prev: null },
		})
		.properties(properties => properties.total({
			description: undocumented,
			// The first row's previous row is absent.
			registerDeps: ({ dep, config }) => ({
				prev: dep.widget(config.prev ?? 'none')
					.optional()
					.properties
					.get('total'),
			}),
			compute: ({ deps }) => {
				const prev = deps.prev()
				return (prev.ok && typeof prev.value === 'number' ? prev.value : 0) + 1
			},
		}))
		.done()
	const tablePlugin = createWidgetPlugin('table')
		.description(undocumented)
		.interfaces<{ slots: { rows: WidgetChild } }>()
		.slots({ rows: { description: undocumented } })
		.done()
	const chainSystem = createWidgetSystem({ plugins: [rowPlugin, tablePlugin] })

	it('is read cold from its head, and reading it bottom-up afterwards gives the same values', () => {
		const length = 20_000
		const rows = Array.from({ length }, (_, index) => ({ id: `r${index}`, type: 'row', config: { prev: index === 0 ? null : `r${index - 1}` } }))
		const blueprint = chainSystem.createBlueprint({ id: 'table', type: 'table', slots: { rows } })
		if (blueprint.status !== 'valid')
			throw new Error('expected a valid Blueprint')
		const runtime = blueprint.createRuntime()
		const read = (index: number) => {
			const widget = runtime.getWidget(`r${index}`)
			if (widget?.type !== 'row')
				throw new Error('expected a row widget')
			return widget.properties.total.get()
		}

		expect(read(length - 1))
			.toEqual({ ok: true, value: length })

		for (let index = 0; index < length; index += 100) {
			expect(read(index))
				.toEqual({ ok: true, value: index + 1 })
		}

		expect(read(length - 1))
			.toEqual({ ok: true, value: length })
	})
})

describe('a subscription above a `compute` that overflows once', () => {
	interface LinkInterfaces {
		config: { raw: { prev: string | null }, resolved: { prev: string | null } }
		state: { n: number }
		properties: { total: number }
	}
	const linkPlugin = createWidgetPlugin('link')
		.description(undocumented)
		.interfaces<LinkInterfaces>()
		.config({
			description: undocumented,
			validate: (input): input is { prev: string | null } => typeof input === 'object' && input !== null,
			resolve: raw => raw ?? { prev: null },
		})
		.state(state => state.n({ description: undocumented, validate: (input): input is number => typeof input === 'number', default: () => 1 }))
		.properties(properties => properties.total({
			description: undocumented,
			registerDeps: ({ dep, config }) => ({
				n: dep.self.state.get('n'),
				prev: dep.widget(config.prev ?? 'none')
					.optional()
					.properties
					.get('total'),
			}),
			compute: ({ deps, config }) => {
				const n = numberOf(deps.n())
				if (config.prev !== null)
					return numberOf(deps.prev() as ExecutionResult<number, unknown>) + n
				if (n < 0)
					throw engineOverflow
				return n
			},
		}))
		.done()
	const listPlugin = createWidgetPlugin('list')
		.description(undocumented)
		.interfaces<{ slots: { links: WidgetChild } }>()
		.slots({ links: { description: undocumented } })
		.done()

	// Longer than one, two and several segments of nested evaluations: the driver completes the rest of the chain.
	it.each([1, 12, 13, 14, 25, 26, 300])('is notified of the next writes at the head of a chain of %i Properties', (length) => {
		const blueprint = createWidgetSystem({ plugins: [linkPlugin, listPlugin] })
			.createBlueprint({ id: 'list', type: 'list', slots: { links: Array.from({ length }, (_, index) => ({ id: `l${index}`, type: 'link', config: { prev: index === 0 ? null : `l${index - 1}` } })) } })
		if (blueprint.status !== 'valid')
			throw new Error('expected a valid Blueprint')
		const runtime = blueprint.createRuntime()
		const link = (index: number) => {
			const widget = runtime.getWidget(`l${index}`)
			if (widget?.type !== 'link')
				throw new Error('expected a link')
			return widget
		}
		const received: number[] = []
		link(length - 1).properties.total.subscribe(result => received.push(numberOf(result)))

		for (const value of [2, -1, 3, 4, -1, 5])
			link(0).state.n.set(value)

		expect(received)
			.toEqual([2, 3, 4, 5].map(value => value + length - 1))
	})
})

describe('properties that catch the overflow of one they share', () => {
	const number = { description: undocumented, validate: (input: unknown): input is number => typeof input === 'number' }

	/** `p0` overflows while `head` is below zero; `safe` and `join` catch that; `tail` ends a chain of `length` above `join`. */
	function createDiamond(length: number) {
		const reading = (read: () => ExecutionResult<any, unknown>): string => {
			try {
				const result = read()
				return result.ok ? String(result.value) : 'failed'
			}
			catch (error) {
				// Only the overflow: Core's internal exceptions have to pass.
				if (error !== engineOverflow)
					throw error
				return 'fallback'
			}
		}
		const plugin = (createWidgetPlugin('diamond')
			.description(undocumented)
			.interfaces<any>() as any)
			.state((state: any) => state.head({ ...number, default: () => -1 })
				.n({ ...number, default: () => 0 }))
			.properties((properties: any) => {
				let builder = properties
					.deep({
						description: undocumented,
						registerDeps: ({ dep }: any) => ({ head: dep.self.state.get('head') }),
						compute: ({ deps }: any) => {
							if (deps.head().value < 0)
								throw engineOverflow
							return 'fine'
						},
					})
					.safe({
						description: undocumented,
						registerDeps: ({ dep }: any) => ({ deep: dep.self.properties.get('deep'), n: dep.self.state.get('n') }),
						compute: ({ deps }: any) => `${reading(deps.deep)}/${deps.n().value}`,
					})
					.join({
						description: undocumented,
						registerDeps: ({ dep }: any) => ({ safe: dep.self.properties.get('safe'), deep: dep.self.properties.get('deep') }),
						compute: ({ deps }: any) => `${reading(deps.safe)} + ${reading(deps.deep)}`,
					})
				for (let index = 0; index < length; index++) {
					const previous = index === 0 ? 'join' : `link${index - 1}`
					builder = builder[`link${index}`]({
						description: undocumented,
						registerDeps: ({ dep }: any) => ({ previous: dep.self.properties.get(previous) }),
						compute: ({ deps }: any) => deps.previous().value,
					})
				}
				return builder
			})
			.done()
		return (createWidgetSystem({ plugins: [plugin] } as never) as any).createBlueprint({ id: 'diamond', type: 'diamond' })
			.createRuntime()
			.getWidget('diamond')
	}

	it('are not evaluated again, and notify nobody, when a read of the shared one overflows again', () => {
		const { state, properties } = createDiamond(1)
		const received: string[] = []
		properties.link0.subscribe((result: any) => received.push(result.value))
		for (let read = 0; read < 3; read++) {
			expect(() => properties.deep.get())
				.toThrow(engineOverflow)
		}
		expect(received)
			.toEqual([])
		state.head.set(1)
		expect(received)
			.toEqual(['fine/0 + fine'])
	})

	it.each([1, 11])('notify nobody when the overflow passes through a chain of %i again, until it recovers', (length) => {
		let compute = 0
		const number = { description: undocumented, validate: (input: unknown): input is number => typeof input === 'number', default: () => 0 }
		const plugin = (createWidgetPlugin('host')
			.description(undocumented)
			.interfaces<any>() as any)
			.state((state: any) => state.head(number))
			.properties((properties: any) => {
				let builder = properties
				for (let index = 0; index < length; index++) {
					builder = builder[`link${index}`]({
						description: undocumented,
						registerDeps: ({ dep }: any) => index === 0 ? { head: dep.self.state.get('head') } : { previous: dep.self.properties.get(`link${index - 1}`) },
						compute: ({ deps }: any) => {
							compute++
							if (index > 0)
								return deps.previous().value
							if (deps.head().value === 0)
								throw engineOverflow
							return deps.head().value
						},
					})
				}
				// One beside each link, since any of them can be where a read of the end goes on from a shallower stack.
				for (let index = 0; index < length; index++) {
					builder = builder[`safe${index}`]({
						description: undocumented,
						registerDeps: ({ dep }: any) => ({ link: dep.self.properties.get(`link${index}`) }),
						compute: ({ deps }: any) => {
							try {
								return deps.link().value
							}
							catch (error) {
								if (error !== engineOverflow)
									throw error
								return 'fallback'
							}
						},
					})
				}
				return builder
			})
			.done()
		const { state, properties } = (createWidgetSystem({ plugins: [plugin] } as never) as any).createBlueprint({ id: 'host', type: 'host' })
			.createRuntime()
			.getWidget('host')
		const heard: unknown[][] = Array.from({ length }, () => [])
		heard.forEach((values, index) => properties[`safe${index}`].subscribe((result: any) => values.push(result.value)))
		for (let read = 0; read < 5; read++) {
			compute = 0
			expect(() => properties[`link${length - 1}`].get())
				.toThrow(engineOverflow)
			expect(compute)
				.toBeGreaterThanOrEqual(length)
		}
		expect(heard.flat())
			.toEqual([])
		for (const head of [1, 0, 2])
			state.head.set(head)
		for (const values of heard) {
			expect(values)
				.toEqual([1, 'fallback', 2])
		}
	})

	it.each([5, 7])('notify nobody when a chain of %i above the overflow joins a Property that catches it', (length) => {
		const on = (...names: string[]) => ({ dep }: any) => Object.fromEntries(names.map(name => [name, dep.self.properties.get(name)]))
		const plugin = (createWidgetPlugin('host')
			.description(undocumented)
			.interfaces<any>() as any)
			.properties((properties: any) => {
				let builder = properties
					.deep({ description: undocumented, compute: () => { throw engineOverflow } })
					.first({ description: undocumented, registerDeps: on('deep'), compute: ({ deps }: any) => deps.deep().value })
					.link0({ description: undocumented, registerDeps: on('first'), compute: ({ deps }: any) => deps.first().value })
					.safe({
						description: undocumented,
						registerDeps: on('link0'),
						compute: ({ deps }: any) => {
							try {
								return deps.link0().value
							}
							catch {
								return 'fallback'
							}
						},
					})
				for (let index = 1; index <= length; index++) {
					builder = builder[`link${index}`]({
						description: undocumented,
						registerDeps: on(`link${index - 1}`),
						compute: ({ deps }: any) => deps[`link${index - 1}`]().value,
					})
				}
				return builder
					.join({ description: undocumented, registerDeps: on('safe', `link${length}`), compute: ({ deps }: any) => [deps.safe().value, deps[`link${length}`]().value] })
					.end({ description: undocumented, registerDeps: on('join'), compute: ({ deps }: any) => deps.join().value })
			})
			.done()
		const { properties } = (createWidgetSystem({ plugins: [plugin] } as never) as any).createBlueprint({ id: 'host', type: 'host' })
			.createRuntime()
			.getWidget('host')
		const heard: unknown[] = []
		properties.safe.subscribe((result: any) => heard.push(result.value))
		for (let read = 0; read < 5; read++) {
			expect(() => properties.end.get())
				.toThrow(engineOverflow)
		}
		expect(heard)
			.toEqual([])
	})

	// Longer than one and two segments of nested evaluations, too.
	it.each([1, 5, 11, 12, 13, 30])('keep up with later writes, read or subscribed at the end of a chain of %i', (length) => {
		const read = createDiamond(length)
		const observed = createDiamond(length)
		const tail = `link${length - 1}`
		const received: string[] = []
		expect(read.properties[tail].get().value)
			.toBe('fallback/0 + fallback')
		observed.properties[tail].subscribe((result: any) => received.push(result.value))
		const expected: string[] = []
		for (const [member, value, text] of [['n', 1, 'fallback/1 + fallback'], ['n', 2, 'fallback/2 + fallback'], ['head', 1, 'fine/2 + fine'], ['n', 3, 'fine/3 + fine'], ['head', -1, 'fallback/3 + fallback'], ['n', 4, 'fallback/4 + fallback']] as const) {
			read.state[member].set(value)
			observed.state[member].set(value)
			expected.push(text)
			expect(read.properties[tail].get().value)
				.toBe(text)
			expect(received)
				.toEqual(expected)
		}
	})
})

describe('a Property that a host read with almost no stack left', () => {
	it.each([1, 20])('is evaluated again by the next call, also beside a chain of %i that overflows by itself', (length) => {
		const link = (createWidgetPlugin('link')
			.description(undocumented)
			.interfaces<any>() as any)
			.config({ description: undocumented, validate: () => true, resolve: (raw: any) => raw })
			.properties((properties: any) => properties.value({
				description: undocumented,
				registerDeps: ({ dep, config }: any) => config.previous === null ? {} : { previous: dep.widget(config.previous).properties.get('value') },
				compute: ({ deps }: any) => {
					if (deps.previous === undefined)
						throw engineOverflow
					return deps.previous().value
				},
			}))
			.done()
		const side = (createWidgetPlugin('side')
			.description(undocumented)
			.interfaces<any>() as any)
			.state((state: any) => state.n({ description: undocumented, validate: () => true, default: () => 0 }))
			.properties((properties: any) => properties.value({
				description: undocumented,
				registerDeps: ({ dep }: any) => ({ n: dep.self.state.get('n') }),
				compute: ({ deps }: any) => {
					const recurse = (depth: number): number => depth === 0 ? deps.n().value : recurse(depth - 1)
					return recurse(30)
				},
			}))
			.done()
		const top = (createWidgetPlugin('top')
			.description(undocumented)
			.interfaces<any>() as any)
			.slots({ items: { description: undocumented } })
			.properties((properties: any) => properties.report({
				description: undocumented,
				registerDeps: ({ dep }: any) => ({ chain: dep.widget(`l${length - 1}`).properties.get('value'), side: dep.widget('side').properties.get('value') }),
				compute: ({ deps }: any) => [deps.chain, deps.side].map((read) => {
					try {
						return read().value
					}
					catch (error) {
						if (!(error instanceof RangeError))
							throw error
						return 'unavailable'
					}
				}),
			}))
			.done()
		const items = [...Array.from({ length }, (_, index) => ({ id: `l${index}`, type: 'link', config: { previous: index === 0 ? null : `l${index - 1}` } })), { id: 'side', type: 'side' }]
		const system = createWidgetSystem({ plugins: [link, side, top] } as never) as any
		const runtime = system.createBlueprint({ id: 'top', type: 'top', slots: { items } })
			.createRuntime()
		const { properties: { value }, state: { n } } = runtime.getWidget('side')
		// The host reads it from deeper and deeper in its own recursion, until it overflows.
		const dive = (depth: number): unknown => depth === 0 ? value.get() : dive(depth - 1)
		expect(() => {
			for (let depth = 4000; ; depth += 5) {
				dive(depth)
				n.set(depth)
				n.set(1)
			}
		})
			.toThrow(RangeError)
		expect(runtime.getWidget('top').properties.report.get().value)
			.toEqual(['unavailable', 1])
	})
})

describe('a computed of the host above a Property that recovers from an overflow', () => {
	it('hears of every later write', () => {
		let sign: () => number = () => 1
		const number = { description: undocumented, validate: (_input: unknown): _input is number => true, default: () => 0 }
		const plugin = (createWidgetPlugin('host')
			.description(undocumented)
			.interfaces<any>() as any)
			.state((state: any) => state.size(number)
				.factor(number))
			.properties((property: any) => property
				.depth({
					description: undocumented,
					registerDeps: ({ dep }: any) => ({ size: dep.self.state.get('size') }),
					compute: ({ deps }: any) => {
						const size = deps.size().value
						if (size > 1000)
							throw engineOverflow
						return size
					},
				})
				.shown({
					description: undocumented,
					registerDeps: ({ dep }: any) => ({ depth: dep.self.properties.get('depth') }),
					compute: ({ deps }: any) => {
						try {
							return deps.depth().value
						}
						catch {
							return -1
						}
					},
				})
				.scaled({
					description: undocumented,
					registerDeps: ({ dep }: any) => ({ factor: dep.self.state.get('factor') }),
					compute: ({ deps }: any) => deps.factor().value * sign(),
				}))
			.done()
		const system: any = createWidgetSystem({ plugins: [plugin] })
		const widget = system.createBlueprint({ id: 'root', type: 'host' })
			.createRuntime()
			.getWidget('root')
		sign = computed(() => widget.properties.shown.get().value === 0 ? 0 : 1)
		const label = computed(() => widget.properties.scaled.get().value)
		widget.state.size.set(5000)
		widget.state.factor.set(1)
		const seen = [label()]
		widget.state.size.set(10)
		seen.push(label())
		for (const factor of [2, 3, 4]) {
			widget.state.factor.set(factor)
			seen.push(label())
		}
		expect(seen)
			.toEqual([1, 1, 2, 3, 4])
	})

	it.each(['directly', 'through a computed'] as const)('comes to an end where an effect of the host reads it (%s)', (kind) => {
		const { blueprint: inner, control } = createHarness()
		const { widget } = createHarness()
		let runs = 0
		const readInNewRuntime = (): unknown => {
			widget.state.n.get()
			if (++runs > 1000)
				throw new Error('It runs again and again.')
			const { flaky } = inner.createRuntime()
				.getWidget('host')!.properties
			control.throwing = engineOverflow
			try {
				return flaky.get()
			}
			catch {
				return 'overflow'
			}
			finally {
				control.throwing = null
			}
		}
		const source = kind === 'through a computed' ? computed(readInNewRuntime) : readInNewRuntime
		const stop = effect(() => {
			source()
		})
		runs = 0
		widget.state.n.set(5)
		expect(runs)
			.toBeGreaterThan(0)
		expect(runs)
			.toBeLessThan(200)
		stop()
	})

	it('comes to an end where an effect of the host writes twice into a Runtime that exists already', () => {
		const { widget: source } = createHarness()
		const { widget, control } = createHarness()
		let runs = 0
		const stop = effect(() => {
			const n = source.state.n.get() ?? 0
			if (++runs > 1000)
				throw new Error('It runs again and again.')
			widget.state.n.set(0)
			widget.state.n.set(n)
			control.throwing = engineOverflow
			try {
				widget.properties.flaky.get()
			}
			catch {}
			finally {
				control.throwing = null
			}
		})
		source.state.n.set(5)
		expect(runs)
			.toBeLessThan(500)
		expect(numberOf(widget.properties.flaky.get()))
			.toBe(numberOf(source.properties.flaky.get()))
		stop()
	})
})
