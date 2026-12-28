/**
 * Core compares what it writes with the current value. That read is its own: whoever writes a State, or creates a
 * Runtime, does not depend on it. A `compute` that created a Runtime depended on the States it had just written, so it
 * was stale as soon as it had completed, and with a subscriber it never came to an end. (`resetState()` does make its
 * caller depend on the States, see `reset-state-reentrancy.unit.test.ts`.)
 */

import { effect } from 'alien-signals'
import { describe, expect, it } from 'vitest'
import { createWidgetPlugin, createWidgetSystem, undocumented } from '../index'
import { inspectRuntime } from '../inspection'

const count = { description: undocumented, validate: (input: unknown): input is number => typeof input === 'number', default: () => 0 }

function createInner() {
	const inner = createWidgetPlugin('inner')
		.description(undocumented)
		.interfaces<{ state: { count: number } }>()
		.state(state => state.count(count))
		.done()
	const blueprint = createWidgetSystem({ plugins: [inner] })
		.createBlueprint({ id: 'inner', type: 'inner' })
	if (blueprint.status !== 'valid')
		throw new Error('Expected a valid Blueprint.')
	return blueprint
}

describe('a write', () => {
	it.each(['set', 'loadState', 'createRuntime'] as const)('does not make the effect that makes it with %s depend on what it writes', (write) => {
		const blueprint = createInner()
		const runtime = blueprint.createRuntime()
		const state = runtime.getWidget('inner')!.state.count
		state.set(1)
		let runs = 0
		const dispose = effect(() => {
			if (++runs > 5)
				throw new Error('The effect runs again for its own write.')
			if (write === 'set')
				state.set(runs)
			else if (write === 'loadState')
				runtime.loadState({ inner: { count: runs } })
			else
				blueprint.createRuntime()
		})
		state.set(10)
		state.set(20)
		expect(runs)
			.toBe(1)
		expect(state.get())
			.toBe(20)
		dispose()
	})

	it('of `loadState()` that ignores the watchers does not make its effect depend on their triggers', () => {
		const watched = createWidgetPlugin('watched')
			.description(undocumented)
			.interfaces<{ state: { count: number, other: number }, watchers: { follow: void } }>()
			.state(state => state.count(count)
				.other(count))
			.watchers(watchers => watchers.follow({
				description: undocumented,
				registerDeps: ({ dep }) => ({ count: dep.self.state.get('count'), other: dep.self.state.get('other') }),
				on: ({ deps }) => [deps.count, deps.other],
				execute: () => {},
			}))
			.done()
		const blueprint = createWidgetSystem({ plugins: [watched] })
			.createBlueprint({ id: 'watched', type: 'watched' })
		if (blueprint.status !== 'valid')
			throw new Error('Expected a valid Blueprint.')
		const runtime = blueprint.createRuntime()
		const { count: state, other } = runtime.getWidget('watched')!.state
		for (const isInOperation of [false, true]) {
			let runs = 0
			let dispose = (): void => {}
			const load = (): void => {
				dispose = effect(() => {
					if (++runs <= 5)
						runtime.loadState({ watched: { count: 100 + runs } }, { ignoreWatchers: true })
				})
			}
			if (isInOperation) {
				// The triggers are read before the load, too: the `set()` has changed one.
				const inspection = inspectRuntime(runtime)
				const stop = inspection.getWidget(inspection.blueprint.rootNodeId)!.getState('other')!.subscribe(() => {
					stop()
					load()
				})
				other.set(1)
			}
			else {
				load()
			}
			state.set(10)
			other.set(20)
			expect([isInOperation, runs])
				.toEqual([isInOperation, 1])
			dispose()
		}
	})

	it('lets a subscribed Property create a Runtime before it reads its dependency', () => {
		const blueprint = createInner()
		let runs = 0
		const host = createWidgetPlugin('host')
			.description(undocumented)
			.interfaces<{ state: { count: number }, properties: { total: number } }>()
			.state(state => state.count(count))
			.properties(properties => properties.total({
				description: undocumented,
				registerDeps: ({ dep }) => ({ count: dep.self.state.get('count') }),
				compute: ({ deps }) => {
					if (++runs > 10)
						throw new Error('The Property is evaluated again and again.')
					const runtime = blueprint.createRuntime()
					const inner = runtime.getWidget('inner')!
					inner.state.count.set(1)
					const result = deps.count()
					runtime.dispose()
					return (result.ok ? result.value ?? 0 : 0) + 1
				},
			}))
			.done()
		const created = createWidgetSystem({ plugins: [host] })
			.createBlueprint({ id: 'host', type: 'host' })
		if (created.status !== 'valid')
			throw new Error('Expected a valid Blueprint.')
		const widget = created.createRuntime()
			.getWidget('host')!
		const heard: unknown[] = []
		widget.properties.total.subscribe(result => heard.push(result.ok && result.value))
		widget.state.count.set(1)
		widget.state.count.set(2)
		expect(heard)
			.toEqual([2, 3])
		expect(runs)
			.toBe(3)
	})
})
