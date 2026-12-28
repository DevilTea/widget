/**
 * Core compares what it writes with the current value. When it initializes the States of a new Runtime, that read is its
 * own: whoever creates the Runtime does not depend on them. (An effect of the host does depend on a State that it sets.)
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

describe('the creation of a Runtime', () => {
	it('does not make the effect that creates it depend on the States there', () => {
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
})
