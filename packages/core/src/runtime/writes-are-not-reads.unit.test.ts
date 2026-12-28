/**
 * Core compares what it writes with the current value. That read is its own: a `compute` that creates a Runtime does not
 * depend on the States it writes there. Else it was stale as soon as it had completed, and with a subscriber it never
 * came to an end. (An effect of the host does depend on what it writes, as before.)
 */

import { effect } from 'alien-signals'
import { describe, expect, it } from 'vitest'
import { createWidgetPlugin, createWidgetSystem, undocumented } from '../index'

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
	it('of an effect that creates a Runtime does not make it depend on the States there', () => {
		const blueprint = createInner()
		const runtime = blueprint.createRuntime()
		const state = runtime.getWidget('inner')!.state.count
		state.set(1)
		let runs = 0
		const dispose = effect(() => {
			if (++runs > 5)
				throw new Error('The effect runs again for its own write.')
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
