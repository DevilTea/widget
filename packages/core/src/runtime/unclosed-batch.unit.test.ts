/**
 * A call with next to no stack left can overflow where it should close its alien-signals batch. Where that happens depends
 * on the engine, so here `getBatchDepth()`, the first call of that release, throws what the engine would.
 */

import * as alien from 'alien-signals'
import { describe, expect, it, vi } from 'vitest'
import { createWidgetPlugin, createWidgetSystem, undocumented } from '../index'

const control = vi.hoisted(() => ({ overflowIn: -1 }))
vi.mock('alien-signals', async (importOriginal) => {
	const original = await importOriginal<typeof import('alien-signals')>()
	return {
		...original,
		getBatchDepth: () => {
			if (control.overflowIn-- === 0)
				throw new RangeError('Maximum call stack size exceeded')
			return original.getBatchDepth()
		},
	}
})

const count = { description: undocumented, validate: (input: unknown): input is number => typeof input === 'number', default: () => 0 }

function createWidget() {
	const plugin = createWidgetPlugin('host')
		.description(undocumented)
		.interfaces<{ state: { count: number }, methods: { write: (value: number) => void } }>()
		.state(state => state.count(count))
		.methods(methods => methods.write({
			description: undocumented,
			params: [undocumented],
			validateArgs: (args): args is [value: number] => args.length === 1,
			registerDeps: ({ dep }) => ({ count: dep.self.state.set('count') }),
			execute: ({ deps, args, addDiagnostic }) => {
				deps.count(args[0])
				addDiagnostic({ reason: 'written', message: 'Written.' })
			},
		}))
		.done()
	const blueprint = createWidgetSystem({ plugins: [plugin] })
		.createBlueprint({ id: 'host', type: 'host' })
	if (blueprint.status !== 'valid')
		throw new Error('Expected a valid Blueprint.')
	return blueprint.createRuntime()
		.getWidget('host')!
}

describe('a batch that a call could not close', () => {
	it('is closed by the next call, so that no Runtime stays silent', () => {
		let leaks = 0
		// Whatever the number of calls of `getBatchDepth()` before the one that fails.
		for (let calls = 0; calls < 12; calls++) {
			const [first, second] = [createWidget(), createWidget()]
			const heard: unknown[] = []
			second.state.count.subscribe(value => heard.push(value))
			first.state.count.subscribe(() => {})
			// With a subscriber, new diagnostics open a level that only the end of the call closes.
			first.methods.write.subscribeDiagnostics(() => {})
			control.overflowIn = calls
			try {
				first.methods.write(1)
			}
			catch {}
			control.overflowIn = -1
			if (alien.getBatchDepth() > 0)
				leaks++
			second.state.count.set(1)
			second.state.count.set(2)
			expect([alien.getBatchDepth(), heard])
				.toEqual([0, [1, 2]])
		}
		expect(leaks)
			.toBeGreaterThan(0)
	})
})
