/**
 * Conformance coverage for `WidgetSystemRuntime.resetState()`.
 *
 * Normative source: Discussion #12, "Runtime reuse: `resetState()`, callback-context lifetime, and
 * `createBlueprintFromJson`" (https://github.com/DevilTea/widget/discussions/12#discussioncomment-19092985).
 * After a reset, every State member carries the same value and diagnostic snapshot as in a Runtime freshly
 * created from the same Blueprint and options, `validate` is not re-run, and the writes form one batch.
 */

import type { WidgetInterfaces } from '../index'
import type { WidgetChild } from '../types'
import { describe, expect, it } from 'vitest'
import { createWidgetPlugin, createWidgetSystem, undocumented, WidgetSystemRuntimeDisposedError } from '../index'

interface ResetInterfaces extends WidgetInterfaces {
	state: {
		plain: string
		withDefault: number
		badDefault: number
	}
	properties: {
		summary: string
	}
	methods: {
		fail: () => null
	}
}

let validateCalls = 0
let summaryComputes = 0

const resetPlugin = createWidgetPlugin('reset')
	.description(undocumented)
	.interfaces<ResetInterfaces>()
	.state(state => state
		.plain({
			description: undocumented,
			validate: (input): input is string => {
				validateCalls++
				return typeof input === 'string'
			},
		})
		.withDefault({
			description: undocumented,
			validate: (input): input is number => {
				validateCalls++
				return typeof input === 'number'
			},
			default: () => 1,
		})
		.badDefault({
			description: undocumented,
			validate: (input, ctx): input is number => {
				validateCalls++
				if (typeof input !== 'number' || input < 0) {
					ctx.addDiagnostic({ message: 'must be a non-negative number' })
					return false
				}
				return true
			},
			default: () => -1,
		}))
	.properties(properties => properties.summary({
		description: undocumented,
		registerDeps: ({ dep }) => ({
			plain: dep.self.state.get('plain'),
			withDefault: dep.self.state.get('withDefault'),
		}),
		compute: ({ deps }) => {
			summaryComputes++
			const plain = deps.plain()
			const withDefault = deps.withDefault()
			return `${plain.ok ? plain.value ?? '-' : '!'}:${withDefault.ok ? withDefault.value ?? '-' : '!'}`
		},
	}))
	.methods(methods => methods.fail({
		description: undocumented,
		validateArgs: (_args, ctx): _args is [] => {
			ctx.addDiagnostic({ message: 'always fails' })
			return false
		},
		execute: () => null,
	}))
	.done()

const system = createWidgetSystem({ plugins: [resetPlugin] })
const compiled = system.createBlueprint({ id: 'root', type: 'reset' })
if (compiled.status !== 'valid')
	throw new Error('fixture setup error: expected a valid Blueprint')
const blueprint = compiled

function snapshot(runtime: ReturnType<typeof blueprint.createRuntime>) {
	const widget = runtime.getWidget('root')!
	return {
		values: [widget.state.plain.get(), widget.state.withDefault.get(), widget.state.badDefault.get()],
		diagnostics: [widget.state.plain.getDiagnostics(), widget.state.withDefault.getDiagnostics(), widget.state.badDefault.getDiagnostics()],
		summary: widget.properties.summary.get(),
	}
}

function mutate(runtime: ReturnType<typeof blueprint.createRuntime>) {
	const widget = runtime.getWidget('root')!
	widget.state.plain.set('changed')
	widget.state.withDefault.set(42)
	widget.state.badDefault.set(7)
	// A rejected write leaves its own diagnostic snapshot behind.
	widget.state.plain.set(123 as unknown as string)
	widget.properties.summary.get()
}

describe('resetState', () => {
	it('restores every State member to the same value and diagnostic snapshot as a fresh Runtime', () => {
		const fresh = blueprint.createRuntime()
		const reused = blueprint.createRuntime()
		mutate(reused)
		expect(snapshot(reused).values)
			.toEqual(['changed', 42, 7])

		reused.resetState()

		expect(snapshot(reused))
			.toEqual(snapshot(fresh))
		// The failed default stays `null` with its initialization diagnostic, exactly like creation.
		expect(snapshot(reused).values)
			.toEqual([null, 1, null])
		expect(snapshot(reused).diagnostics[2]!.map(diagnostic => diagnostic.code))
			.toEqual(['invalid-state-value'])
		expect(snapshot(reused).diagnostics[0])
			.toEqual([])
	})

	it('restores the overridden initial value, not the plugin default', () => {
		const options = { overrideStateDefaults: { root: { withDefault: 5, plain: 'seed' } } }
		const fresh = blueprint.createRuntime(options)
		const reused = blueprint.createRuntime(options)
		mutate(reused)

		reused.resetState()

		expect(snapshot(reused))
			.toEqual(snapshot(fresh))
		expect(snapshot(reused).values.slice(0, 2))
			.toEqual(['seed', 5])
	})

	it('does not run validate', () => {
		const runtime = blueprint.createRuntime()
		mutate(runtime)
		validateCalls = 0

		runtime.resetState()

		expect(validateCalls)
			.toBe(0)
	})

	it('batches the writes: a dependent Property subscriber is notified once', () => {
		const runtime = blueprint.createRuntime()
		const widget = runtime.getWidget('root')!
		mutate(runtime)

		const notified: unknown[] = []
		widget.properties.summary.subscribe(result => notified.push(result.ok ? result.value : null))
		summaryComputes = 0

		runtime.resetState()

		expect(notified)
			.toEqual(['-:1'])
		expect(summaryComputes)
			.toBe(1)
	})

	it('notifies only State subscribers whose value changed', () => {
		const runtime = blueprint.createRuntime()
		const widget = runtime.getWidget('root')!
		widget.state.plain.set('changed')

		const plainValues: unknown[] = []
		const withDefaultValues: unknown[] = []
		widget.state.plain.subscribe(value => plainValues.push(value))
		widget.state.withDefault.subscribe(value => withDefaultValues.push(value))

		runtime.resetState()

		expect(plainValues)
			.toEqual([null])
		expect(withDefaultValues)
			.toEqual([])
	})

	it('keeps Method diagnostic snapshots', () => {
		const runtime = blueprint.createRuntime()
		const widget = runtime.getWidget('root')!
		widget.methods.fail()
		const before = widget.methods.fail.getDiagnostics()
		expect(before)
			.toHaveLength(1)

		runtime.resetState()

		expect(widget.methods.fail.getDiagnostics())
			.toBe(before)
	})

	it('throws WidgetSystemRuntimeDisposedError after dispose', () => {
		const runtime = blueprint.createRuntime()
		runtime.dispose()

		expect(() => runtime.resetState())
			.toThrow(WidgetSystemRuntimeDisposedError)
	})
})

describe('runtimeWidget.resetState', () => {
	const group = createWidgetPlugin('group')
		.description(undocumented)
		.interfaces<{ slots: { children: WidgetChild } }>()
		.slots({ children: { description: undocumented } })
		.done()
	const groupSystem = createWidgetSystem({ plugins: [resetPlugin, group] })
	const compiledGroup = groupSystem.createBlueprint({
		id: 'group',
		type: 'group',
		slots: { children: [{ id: 'first', type: 'reset' }, { id: 'second', type: 'reset' }] },
	})
	if (compiledGroup.status !== 'valid')
		throw new Error('fixture setup error: expected a valid Blueprint')
	const groupBlueprint = compiledGroup

	function resetWidget(runtime: ReturnType<typeof groupBlueprint.createRuntime>, id: string) {
		const widget = runtime.getWidget(id)
		if (widget === null || widget.type !== 'reset')
			throw new Error('expected a reset widget')
		return widget
	}

	function snapshotOf(runtime: ReturnType<typeof groupBlueprint.createRuntime>, id: string) {
		const widget = resetWidget(runtime, id)
		return {
			values: [widget.state.plain.get(), widget.state.withDefault.get(), widget.state.badDefault.get()],
			diagnostics: [widget.state.plain.getDiagnostics(), widget.state.withDefault.getDiagnostics(), widget.state.badDefault.getDiagnostics()],
		}
	}

	function mutateWidget(runtime: ReturnType<typeof groupBlueprint.createRuntime>, id: string) {
		const widget = resetWidget(runtime, id)
		widget.state.plain.set('changed')
		widget.state.withDefault.set(42)
		widget.state.badDefault.set(7)
		widget.state.plain.set(123 as unknown as string)
	}

	it('restores only that widget\'s State members to their initialization outcome', () => {
		const options = { overrideStateDefaults: { first: { withDefault: 5 } } }
		const fresh = groupBlueprint.createRuntime(options)
		const reused = groupBlueprint.createRuntime(options)
		mutateWidget(reused, 'first')
		mutateWidget(reused, 'second')
		const secondBefore = snapshotOf(reused, 'second')

		resetWidget(reused, 'first')
			.resetState()

		expect(snapshotOf(reused, 'first'))
			.toEqual(snapshotOf(fresh, 'first'))
		expect(snapshotOf(reused, 'first').values)
			.toEqual([null, 5, null])
		expect(snapshotOf(reused, 'second'))
			.toEqual(secondBefore)
		expect(snapshotOf(reused, 'second').values)
			.toEqual(['changed', 42, 7])
	})

	it('does not run validate and batches the writes', () => {
		const runtime = groupBlueprint.createRuntime()
		mutateWidget(runtime, 'first')
		const widget = resetWidget(runtime, 'first')
		const notified: unknown[] = []
		widget.properties.summary.subscribe(result => notified.push(result.ok ? result.value : null))
		validateCalls = 0
		summaryComputes = 0

		widget.resetState()

		expect(validateCalls)
			.toBe(0)
		expect(notified)
			.toEqual(['-:1'])
		expect(summaryComputes)
			.toBe(1)
	})

	it('keeps Property and Method diagnostic snapshots', () => {
		const runtime = groupBlueprint.createRuntime()
		const widget = resetWidget(runtime, 'first')
		widget.methods.fail()
		const before = widget.methods.fail.getDiagnostics()

		widget.resetState()

		expect(widget.methods.fail.getDiagnostics())
			.toBe(before)
	})

	it('exists only on widgets with the state capability', () => {
		const runtime = groupBlueprint.createRuntime()
		const groupWidget = runtime.getWidget('group')!

		expect('resetState' in groupWidget)
			.toBe(false)
		expect(typeof resetWidget(runtime, 'first').resetState)
			.toBe('function')
	})

	it('throws WidgetSystemRuntimeDisposedError after dispose', () => {
		const runtime = groupBlueprint.createRuntime()
		const widget = resetWidget(runtime, 'first')
		runtime.dispose()

		expect(() => widget.resetState())
			.toThrow(WidgetSystemRuntimeDisposedError)
	})
})
