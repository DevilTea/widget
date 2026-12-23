/**
 * Conformance coverage for `WidgetSystemRuntime.snapshotState()`: the current value of every State
 * member in exactly the shape `loadState()` accepts, so a host can carry State over to a new
 * Runtime (for example after a structural edit produced a new Blueprint) without Core migrating it.
 */

import type { WidgetId } from '../index'
import type { WidgetChild } from '../types'
import { describe, expect, expectTypeOf, it } from 'vitest'
import { createWidgetPlugin, createWidgetSystem, undocumented, WidgetSystemRuntimeDisposedError } from '../index'

interface FormInterfaces {
	slots: { children: WidgetChild }
	state: {
		label: string
		count: number
		payload: { readonly items: readonly number[] }
		/** Never defaulted: stays `null` until written. */
		draft: string
	}
}

interface NoteInterfaces {
	properties: {
		text: string
	}
}

const form = createWidgetPlugin('form')
	.description(undocumented)
	.interfaces<FormInterfaces>()
	.slots({ children: { description: undocumented } })
	.state(state => state
		.label({ description: undocumented, validate: (input): input is string => typeof input === 'string', default: () => 'initial' })
		.count({ description: undocumented, validate: (input): input is number => typeof input === 'number', default: () => 0 })
		.payload({
			description: undocumented,
			validate: (input): input is { readonly items: readonly number[] } => typeof input === 'object' && input !== null,
			default: () => ({ items: [1] }),
		})
		.draft({ description: undocumented, validate: (input): input is string => typeof input === 'string' }))
	.done()

const note = createWidgetPlugin('note')
	.description(undocumented)
	.interfaces<NoteInterfaces>()
	.properties(properties => properties.text({ description: undocumented, compute: () => 'note' }))
	.done()

const system = createWidgetSystem({ plugins: [form, note] })
const compiled = system.createBlueprint({
	id: 'root',
	type: 'form',
	slots: {
		children: [
			{ id: '__proto__', type: 'form' },
			{ id: 'empty', type: 'form' },
			{ id: 'note', type: 'note' },
		],
	},
})
if (compiled.status !== 'valid')
	throw new Error('fixture setup error: expected a valid Blueprint')
const blueprint = compiled

function formWidget(runtime: ReturnType<typeof blueprint.createRuntime>, id: string) {
	const widget = runtime.getWidget(id)
	if (widget === null || widget.type !== 'form')
		throw new Error('expected a form widget')
	return widget
}

function mutate(runtime: ReturnType<typeof blueprint.createRuntime>) {
	const root = formWidget(runtime, 'root')
	root.state.label.set('edited')
	root.state.count.set(3)
	root.state.draft.set('typed')
	formWidget(runtime, '__proto__').state.count.set(9)
}

/** Two widgets whose one State has a default and accepts `null`; the second one is cleared. */
function clearedForm() {
	const clearable = createWidgetPlugin('clearable')
		.description(undocumented)
		.interfaces<{ slots: { children: WidgetChild }, state: { label: string | null } }>()
		.slots({ children: { description: undocumented } })
		.state(state => state.label({
			description: undocumented,
			validate: (input): input is string | null => input === null || typeof input === 'string',
			default: () => 'initial',
		}))
		.done()
	const clearableBlueprint = createWidgetSystem({ plugins: [clearable, note] })
		.createBlueprint({ id: 'root', type: 'clearable', slots: { children: [{ id: 'empty', type: 'clearable' }, { id: 'note', type: 'note' }] } })
	if (clearableBlueprint.status !== 'valid')
		throw new Error('fixture setup error: expected a valid Blueprint')
	const runtime = clearableBlueprint.createRuntime()
	runtime.loadState({ root: { label: 'kept' }, empty: { label: null } })
	return { runtime, blueprint: { createRuntime: () => clearableBlueprint.createRuntime() as any } }
}

describe('snapshotState', () => {
	it('returns every non-null State value keyed by widget id and member key', () => {
		const runtime = blueprint.createRuntime()
		mutate(runtime)
		const root = formWidget(runtime, 'root')

		const snapshot = runtime.snapshotState()

		expectTypeOf(snapshot)
			.toEqualTypeOf<Record<WidgetId, Record<string, unknown>>>()
		expect(Object.keys(snapshot))
			.toEqual(['root', '__proto__', 'empty'])
		expect(snapshot.root)
			.toEqual({ label: 'edited', count: 3, payload: { items: [1] }, draft: 'typed' })
		// `draft` was never written on these widgets: a `null` member is omitted.
		const protoEntry = Object.getOwnPropertyDescriptor(snapshot, '__proto__')?.value as Record<string, unknown>
		expect(Object.keys(protoEntry))
			.toEqual(['label', 'count', 'payload'])
		expect(protoEntry.count)
			.toBe(9)
		expect(snapshot.empty)
			.toEqual({ label: 'initial', count: 0, payload: { items: [1] } })
		// Values are passed by reference, not cloned.
		expect(snapshot.root!.payload)
			.toBe(root.state.payload.get())
	})

	it('omits widgets with no non-null State value and widgets without the state capability', () => {
		const { runtime } = clearedForm()

		const snapshot = runtime.snapshotState()

		expect(Object.hasOwn(snapshot, 'empty'))
			.toBe(false)
		expect(Object.hasOwn(snapshot, 'note'))
			.toBe(false)
	})

	it('includeNull also lists null values, so that a cleared State with a default is restored as cleared', () => {
		const { runtime, blueprint: clearable } = clearedForm()

		expect(runtime.snapshotState({ includeNull: true }))
			.toEqual({ root: { label: 'kept' }, empty: { label: null } })
		expect(runtime.snapshotState({ includeNull: false }))
			.toEqual(runtime.snapshotState())

		const restored = (snapshot: Record<string, Record<string, unknown>>) => {
			const next = clearable.createRuntime()
			expect(next.loadState(snapshot))
				.toEqual([])
			return next.getWidget('empty')!.state.label.get()
		}
		expect(restored(runtime.snapshotState({ includeNull: true })))
			.toBe(null)
		expect(restored(runtime.snapshotState()))
			.toBe('initial')
	})

	it('returns a fresh object owned by the caller', () => {
		const runtime = blueprint.createRuntime()
		const first = runtime.snapshotState()
		first.root!.count = 100
		delete first.empty

		const second = runtime.snapshotState()

		expect(second).not.toBe(first)
		expect(second.root).not.toBe(first.root)
		expect(second.root!.count)
			.toBe(0)
		expect(formWidget(runtime, 'root').state.count.get())
			.toBe(0)
		expect(Object.hasOwn(second, 'empty'))
			.toBe(true)
	})

	it('round-trips through loadState() with no diagnostics', () => {
		const old = blueprint.createRuntime()
		mutate(old)

		const next = blueprint.createRuntime()

		expect(next.loadState(old.snapshotState()))
			.toEqual([])
		expect(next.getDiagnostics())
			.toEqual([])
		for (const id of ['root', '__proto__', 'empty']) {
			const before = formWidget(old, id)
			const after = formWidget(next, id)
			for (const key of ['label', 'count', 'payload', 'draft'] as const) {
				expect(after.state[key].get())
					.toBe(before.state[key].get())
			}
		}
	})

	it('throws WidgetSystemRuntimeDisposedError after dispose', () => {
		const runtime = blueprint.createRuntime()
		runtime.dispose()

		expect(() => runtime.snapshotState())
			.toThrow(WidgetSystemRuntimeDisposedError)
	})
})
