/**
 * Conformance: a stack overflow is not a Property's cached outcome.
 *
 * A throwing `compute` is cached until a dependency changes, so every read in between rethrows it without
 * re-running `compute`. An engine stack overflow depends on how deep the stack was when the evaluation ran,
 * not on the compute's inputs, so it is the exception: the next read re-evaluates, so a read that ran out of
 * stack (for example because the host called from an already deep stack) can succeed from a shallower one.
 *
 * A long dependency chain no longer needs that: Core bounds how deeply Property evaluations nest and
 * completes deep chains iteratively (DevilTea/widget Discussion #12,
 * https://github.com/DevilTea/widget/discussions/12#discussioncomment-19593596), so its first read succeeds;
 * see `deep-dependency-chain.unit.test.ts`.
 */

import type { ExecutionResult } from '../index'
import type { WidgetChild } from '../types'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createWidgetPlugin, createWidgetSystem, undocumented } from '../index'
import { runRuntimeOperation } from './adapter'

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
	return { widget, control }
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

	it('is retried more than once within one call, which may read again from a shallower frame each time', () => {
		const { widget, control } = createHarness()
		control.throwing = engineOverflow
		runRuntimeOperation(() => {
			for (let read = 0; read < 5; read++) {
				expect(() => widget.properties.flaky.get())
					.toThrow(engineOverflow as Error)
			}
			control.throwing = null
			expect(widget.properties.flaky.get())
				.toEqual({ ok: true, value: 10 })
		})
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
