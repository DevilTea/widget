/**
 * Conformance coverage for Runtime initialization: every State starts with its `default`, validated, else
 * `null`. `createRuntime()` takes no State values; loading them is covered by `load-state.unit.test.ts`.
 */

import type { ValidWidgetSystemBlueprint } from '../index'
import { describe, expect, it, vi } from 'vitest'
import { createWidgetPlugin, createWidgetSystem, undocumented } from '../index'

interface CounterInterfaces {
	state: {
		count: number
	}
}

interface ConfiguredInterfaces {
	config: {
		raw: { multiplier: number }
		resolved: { multiplier: number }
	}
	state: {
		count: number
	}
}

function createCounterBlueprint(params: {
	validate: (input: unknown) => boolean
	default?: (ctx: unknown) => unknown
}): ValidWidgetSystemBlueprint {
	const plugin = createWidgetPlugin('counter')
		.description(undocumented)
		.interfaces<CounterInterfaces>()
		.state(section => section.count({
			description: undocumented,
			validate: (input): input is number => params.validate(input),
			...(params.default === undefined ? {} : { default: params.default as (ctx: unknown) => number }),
		}))
		.done()

	const system = createWidgetSystem({ plugins: [plugin] })
	const blueprint = system.createBlueprint({ id: 'root', type: 'counter' })

	if (blueprint.status !== 'valid')
		throw new Error('expected a valid blueprint')

	return blueprint as unknown as ValidWidgetSystemBlueprint
}

function isFiniteNumber(input: unknown): input is number {
	return typeof input === 'number'
}

describe('runtime initialization — initial State', () => {
	it('uses the plugin default', () => {
		const defaultFn = vi.fn(() => 7)
		const blueprint = createCounterBlueprint({ validate: isFiniteNumber, default: defaultFn })

		const runtime = blueprint.createRuntime()
		const widget = runtime.getWidget('root') as any

		expect(widget.state.count.get())
			.toBe(7)
		expect(defaultFn)
			.toHaveBeenCalledTimes(1)
	})

	it('initializes to null without a default', () => {
		const blueprint = createCounterBlueprint({ validate: isFiniteNumber })

		const runtime = blueprint.createRuntime()
		const widget = runtime.getWidget('root') as any

		expect(widget.state.count.get())
			.toBeNull()
		expect(widget.state.count.getDiagnostics())
			.toHaveLength(0)
	})

	it('an invalid default initializes to null with a state-validation diagnostic', () => {
		const validatePositive = (input: unknown): input is number => typeof input === 'number' && input > 0
		const blueprint = createCounterBlueprint({ validate: validatePositive, default: () => -1 })

		const runtime = blueprint.createRuntime()
		const widget = runtime.getWidget('root') as any

		expect(widget.state.count.get())
			.toBeNull()

		const diagnostics = widget.state.count.getDiagnostics()
		expect(diagnostics)
			.toHaveLength(1)
		expect(diagnostics[0])
			.toMatchObject({ code: 'invalid-state-value', location: { type: 'state', widgetId: 'root', key: 'count' }, candidate: -1 })
	})

	it('the default callback receives the resolved config, not the raw config', () => {
		let capturedConfig: unknown
		const plugin = createWidgetPlugin('configured')
			.description(undocumented)
			.interfaces<ConfiguredInterfaces>()
			.config({
				description: undocumented,
				validate: (input): input is { multiplier: number } => typeof input === 'object' && input !== null && typeof (input as any).multiplier === 'number',
				resolve: raw => raw === null ? { multiplier: 1 } : raw,
			})
			.state(section => section.count({
				description: undocumented,
				validate: (input): input is number => typeof input === 'number',
				default: (ctx: any) => {
					capturedConfig = ctx.config
					return ctx.config.multiplier * 10
				},
			}))
			.done()

		const system = createWidgetSystem({ plugins: [plugin] })
		const blueprint = system.createBlueprint({ id: 'root', type: 'configured', config: { multiplier: 7 } })

		if (blueprint.status !== 'valid')
			throw new Error('expected a valid blueprint')

		const node = blueprint.getWidget('root')!
		const runtime = blueprint.createRuntime()
		const widget = runtime.getWidget('root') as any

		expect(capturedConfig)
			.toBe(node.config)
		expect(capturedConfig)
			.toStrictEqual({ multiplier: 7 })
		expect(widget.state.count.get())
			.toBe(70)
	})
})
