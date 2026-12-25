/**
 * What every kind of member owes its Runtime: its functions throw once the Runtime is disposed, each for itself and not
 * through a dependency; its diagnostics reach the Runtime aggregate; a read leaves the caller's batch open; and a Method
 * that invokes itself reports what belongs to each invocation.
 */
import { endBatch, getBatchDepth, startBatch } from 'alien-signals'
import { describe, expect, it } from 'vitest'
import { createWidgetPlugin, createWidgetSystem, undocumented, WidgetSystemRuntimeDisposedError } from '../index'

const description = undocumented
const number = { description, validate: (input: unknown) => typeof input === 'number', default: () => 0 }
function plugin() {
	return createWidgetPlugin('w')
		.description(description)
		.interfaces<any>() as any
}
function runtimeOf(built: unknown) {
	return (createWidgetSystem({ plugins: [built] } as never) as any).createBlueprint({ id: 'x', type: 'w' })
		.createRuntime()
}

describe('after disposal', () => {
	it('every member function throws, a warm Property read and a Method without dependencies included', () => {
		const runtime = runtimeOf(plugin()
			.state((s: any) => s.v(number))
			.properties((p: any) => p.p({ description, registerDeps: ({ dep }: any) => ({ v: dep.self.state.get('v') }), compute: ({ deps }: any) => deps.v().value }))
			.methods((m: any) => m.m({ description, validateArgs: () => true, execute: () => 1 }))
			.done())
		const { state: { v }, properties: { p }, methods: { m } } = runtime.getWidget('x')
		p.get()
		m()
		runtime.dispose()
		const noop = (): void => {}
		const calls = { 'v.get': () => v.get(), 'v.set': () => v.set(1), 'v.subscribe': () => v.subscribe(noop), 'v.getDiagnostics': () => v.getDiagnostics(), 'v.subscribeDiagnostics': () => v.subscribeDiagnostics(noop), 'p.get': () => p.get(), 'p.subscribe': () => p.subscribe(noop), 'p.getDiagnostics': () => p.getDiagnostics(), 'p.subscribeDiagnostics': () => p.subscribeDiagnostics(noop), 'm': () => m(), 'm.getDiagnostics': () => m.getDiagnostics(), 'm.subscribeDiagnostics': () => m.subscribeDiagnostics(noop) }
		for (const [name, call] of Object.entries(calls)) {
			expect(call, name)
				.toThrow(WidgetSystemRuntimeDisposedError)
		}
	})
})

describe('the diagnostics of the Runtime, once read', () => {
	const reporting = plugin()
		.state((s: any) => s.v(number)
			.w(number))
		.properties((p: any) => p.p({ description, registerDeps: ({ dep }: any) => ({ v: dep.self.state.get('v') }), compute: ({ deps, addDiagnostic }: any) => {
			if (deps.v().value > 0)
				addDiagnostic({ message: 'p' })
		} }))
		.methods((m: any) => m.m({ description, validateArgs: () => true, execute: ({ addDiagnostic }: any) => addDiagnostic({ message: 'm' }) }))
		.watchers((w: any) => w.w({ description, registerDeps: ({ dep }: any) => ({ w: dep.self.state.get('w') }), on: ({ deps }: any) => [deps.w], execute: ({ addDiagnostic }: any) => addDiagnostic({ message: 'w' }) }))
		.done()
	it.each([
		['state', (widget: any) => widget.state.v.set('no number')],
		['property', (widget: any) => {
			widget.state.v.set(1)
			widget.properties.p.get()
		}],
		['method', (widget: any) => widget.methods.m()],
		['watcher', (widget: any) => widget.state.w.set(1)],
	])('follow a %s', (kind, act) => {
		const runtime = runtimeOf(reporting)
		const seen: number[] = []
		expect(runtime.getDiagnostics())
			.toEqual([])
		runtime.subscribeDiagnostics((all: readonly unknown[]) => seen.push(all.length))
		act(runtime.getWidget('x'))
		expect(runtime.getDiagnostics()
			.map((diagnostic: any) => diagnostic.location.type))
			.toEqual([kind])
		expect(seen)
			.toEqual([1])
	})
})

describe('a Method that invokes itself', () => {
	it('keeps what the outer invocation reports after the inner one returned', () => {
		const { recurse } = runtimeOf(plugin()
			.state((s: any) => s.v(number))
			.methods((m: any) => m.recurse({
				description,
				validateArgs: () => true,
				registerDeps: ({ dep }: any) => ({ self: dep.self.methods.invoke('recurse'), set: dep.self.state.set('v') }),
				execute: ({ deps, args: [depth] }: any) => {
					if (depth === 0)
						return
					deps.self(depth - 1)
					deps.set('no number')
				},
			}))
			.done())
			.getWidget('x').methods
		expect(recurse(0))
			.toEqual({ ok: true, value: undefined })
		const outer = recurse(1)
		expect(outer.ok)
			.toBe(false)
		expect(outer.failure.diagnostics.map((diagnostic: any) => diagnostic.code))
			.toEqual(['dependency-target-failed'])
		expect(recurse.getDiagnostics())
			.toEqual(outer.failure.diagnostics)
	})
})

describe('a Property read inside a batch of the caller', () => {
	it('leaves the batch open', () => {
		const widget = runtimeOf(plugin()
			.properties((p: any) => p.p({ description, compute: () => 1 }))
			.done())
			.getWidget('x')
		startBatch()
		try {
			widget.properties.p.get()
			expect(getBatchDepth())
				.toBe(1)
		}
		finally {
			endBatch()
		}
	})
})
