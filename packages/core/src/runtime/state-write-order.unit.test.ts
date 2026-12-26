/**
 * What an outermost `set()` has committed when it calls the first listener, and what a listener that writes the State again
 * leaves behind: inspection, the diagnostics of the widget and the Runtime, and a notification that is still waiting.
 */

import { effect, signal } from 'alien-signals'
import { describe, expect, it } from 'vitest'
import { createWidgetPlugin, createWidgetSystem, undocumented } from '../index'
import { inspectRuntime } from '../inspection'

function valueOf(result: { ok: boolean, value?: number | null }): number {
	return result.value ?? 0
}

const plugin = createWidgetPlugin('counter')
	.description(undocumented)
	.interfaces<{ state: { count: number, other: number }, properties: { double: number } }>()
	.state((state) => {
		const definition = { description: undocumented, validate: (input: unknown): input is number => typeof input === 'number' && input < 100, default: () => 0 }
		return state.count(definition)
			.other(definition)
	})
	.properties(properties => properties.double({
		description: undocumented,
		registerDeps: ({ dep }) => ({ count: dep.self.state.get('count') }),
		compute: ({ deps }) => valueOf(deps.count()) * 2,
	}))
	.done()
const system = createWidgetSystem({ plugins: [plugin] })

function createCounter() {
	const blueprint = system.createBlueprint({ id: 'a', type: 'counter' })
	if (blueprint.status !== 'valid')
		throw new Error('Expected a valid Blueprint.')
	const runtime = blueprint.createRuntime()
	const widget = runtime.getWidget('a')!
	const inspected = inspectRuntime(runtime)
	const inspection = inspected.getWidget(inspected.blueprint.nodes[0]!.nodeId)!
		.getState('count')!
	return { runtime, widget, inspection }
}

type Counter = ReturnType<typeof createCounter>

const observers: [string, (counter: Counter, listener: () => void) => () => void][] = [
	['the State', ({ widget }, listener) => widget.state.count.subscribe(listener)],
	['a Property above it', ({ widget }, listener) => widget.properties.double.subscribe(listener)],
	['its diagnostics', ({ widget }, listener) => widget.state.count.subscribeDiagnostics(listener)],
	['its diagnostics, in an effect', ({ widget }, listener) => effect(() => {
		widget.state.count.getDiagnostics()
		listener()
	})],
	['the diagnostics of the widget', ({ widget }, listener) => widget.subscribeDiagnostics(listener)],
	['the diagnostics of the Runtime', ({ runtime }, listener) => runtime.subscribeDiagnostics(listener)],
]

describe('a `set()` by the host', () => {
	it.each(observers)('leaves inspection with the value that a listener wrote instead (%s)', (_name, observe) => {
		const counter = createCounter()
		const { widget, inspection } = counter
		const inspected: unknown[] = []
		inspection.subscribe(({ value }) => inspected.push(value))
		widget.state.count.set(100)
		const dispose = observe(counter, () => {
			if (widget.state.count.get() === 5)
				widget.state.count.set(6)
		})
		widget.state.count.set(5)
		expect([widget.state.count.get(), inspection.getSnapshot().value, inspected.at(-1)])
			.toEqual([6, 6, 6])
		dispose()
	})

	it('leaves inspection with the last value when two listeners write', () => {
		const { widget, inspection } = createCounter()
		const heard: unknown[] = []
		inspection.subscribe(() => heard.push(inspection.getSnapshot().value))
		widget.state.count.subscribe((value) => {
			if (value === 5)
				widget.state.count.set(6)
		})
		widget.state.count.subscribe((value) => {
			if (value === 6)
				widget.state.count.set(7)
		})
		widget.state.count.set(5)
		expect([widget.state.count.get(), inspection.getSnapshot().value, heard.at(-1)])
			.toEqual([7, 7, 7])
	})

	it('leaves the diagnostics of the value that a listener tried last', () => {
		const { widget } = createCounter()
		const answers = new Map([[5, 100], [6, 7]])
		const heard: number[] = []
		widget.state.count.subscribeDiagnostics(() => heard.push(widget.state.count.getDiagnostics().length))
		widget.state.count.subscribe((value) => {
			const answer = answers.get(value ?? 0)
			if (answer !== undefined)
				widget.state.count.set(answer)
		})
		widget.state.count.set(5)
		expect([widget.state.count.get(), widget.state.count.getDiagnostics().length, heard])
			.toEqual([5, 1, [1]])
		widget.state.count.set(6)
		expect([widget.state.count.get(), widget.state.count.getDiagnostics().length, heard])
			.toEqual([7, 0, [1, 0]])
	})

	it('takes the diagnostics away when a listener tries a rejected value first and then a valid one', () => {
		const { widget } = createCounter()
		const heard: number[] = []
		widget.state.count.subscribeDiagnostics(() => heard.push(widget.state.count.getDiagnostics().length))
		widget.state.count.subscribe((value) => {
			if (value === 5) {
				for (const answer of [100, 6])
					widget.state.count.set(answer)
			}
		})
		widget.state.count.set(5)
		expect([widget.state.count.get(), widget.state.count.getDiagnostics().length, heard])
			.toEqual([6, 0, []])
	})

	it.each(['the Runtime', 'the widget'])('leaves the initial diagnostics when a listener resets %s', (what) => {
		const invalid = createWidgetPlugin('invalid')
			.description(undocumented)
			.interfaces<{ state: { count: number } }>()
			.state(state => state.count({ description: undocumented, validate: (input): input is number => typeof input === 'number' && input < 100, default: () => 100 }))
			.done()
		const blueprint = createWidgetSystem({ plugins: [invalid] })
			.createBlueprint({ id: 'a', type: 'invalid' })
		if (blueprint.status !== 'valid')
			throw new Error('Expected a valid Blueprint.')
		const runtime = blueprint.createRuntime()
		const { state: { count }, ...widget } = runtime.getWidget('a')!
		const initial = count.getDiagnostics()
		count.subscribe((value) => {
			if (value === 5)
				(what === 'the Runtime' ? runtime : widget).resetState()
		})
		count.set(5)
		expect([count.get(), count.getDiagnostics()])
			.toEqual([null, initial])
		expect(initial)
			.toHaveLength(1)
		count.set(6)
		expect([count.get(), count.getDiagnostics()])
			.toEqual([6, []])
	})

	it('leaves inspection with the value of a listener that writes another State after it', () => {
		const { widget, inspection } = createCounter()
		widget.state.count.subscribe((value) => {
			if (value === 5) {
				widget.state.count.set(6)
				widget.state.other.set(1)
			}
		})
		widget.state.count.set(5)
		expect([widget.state.count.get(), inspection.getSnapshot().value])
			.toEqual([6, 6])
	})

	it('publishes its value when the write of a listener is rejected or changes nothing', () => {
		for (const written of [100, 5]) {
			const { widget, inspection } = createCounter()
			widget.state.count.subscribe(() => void widget.state.count.set(written))
			widget.state.count.set(5)
			expect(inspection.getSnapshot().value)
				.toBe(5)
		}
	})

	it.each(observers.slice(2, 4))('has marked the diagnostics of the widget and the Runtime when a listener of %s runs', (_name, observe) => {
		const counter = createCounter()
		const { widget, runtime } = counter
		const lengths = () => [widget.state.count, widget, runtime].map(from => from.getDiagnostics().length)
		lengths()
		const heard: number[][] = []
		const dispose = observe(counter, () => heard.push(lengths()))
		heard.length = 0
		widget.state.count.set(100)
		widget.state.count.set(1)
		expect(heard)
			.toEqual([[1, 1, 1], [0, 0, 0]])
		dispose()
	})

	it.each<[string, (counter: Counter) => void]>([
		['is rejected', ({ widget }) => void widget.state.other.set(100)],
		['clears diagnostics', ({ widget }) => {
			widget.state.other.set(0)
		}],
	])('delivers what still waits when it %s, also when nothing observes that', (name, write) => {
		const counter = createCounter()
		const { widget } = counter
		if (name === 'clears diagnostics')
			widget.state.other.set(100)
		const heard: unknown[] = []
		widget.state.count.subscribe((value) => {
			heard.push(value)
			if (value === 5)
				widget.state.count.set(6)
		})
		widget.state.count.set(5)
		// A read by the host after the call: the listener has not heard of its own write yet.
		widget.state.count.get()
		expect(heard)
			.toEqual([5])
		write(counter)
		expect(heard)
			.toEqual([5, 6])
	})
})

describe('a `compute` that creates a Runtime and writes a State there', () => {
	it.each(['a subscriber of its diagnostics', 'an effect that reads its diagnostics', 'a subscriber', 'a signal of the host'])('leaves no other subscriber behind (%s)', (how) => {
		const host = signal(0)
		const inner = system.createBlueprint({ id: 'a', type: 'counter' })
		if (inner.status !== 'valid')
			throw new Error('Expected a valid Blueprint.')
		const outer = createWidgetPlugin('outer')
			.description(undocumented)
			.interfaces<{ state: { input: number }, properties: { created: number, above: number } }>()
			.state(state => state.input({ description: undocumented, validate: (input): input is number => typeof input === 'number', default: () => 0 }))
			.properties(properties => properties
				.created({
					description: undocumented,
					registerDeps: ({ dep }) => ({ input: dep.self.state.get('input') }),
					compute: ({ deps }) => {
						const { count } = inner.createRuntime()
							.getWidget('a')!
							.state
						if (how === 'a subscriber of its diagnostics') {
							count.subscribeDiagnostics(() => {})
						}
						else if (how === 'a subscriber') {
							count.subscribe(() => {})
							count.set(5)
						}
						else if (how !== 'a signal of the host') {
							effect(() => {
								count.getDiagnostics()
							})
						}
						count.set(100)
						return valueOf(deps.input()) + host()
					},
				})
				.above({
					description: undocumented,
					registerDeps: ({ dep }) => ({ created: dep.self.properties.get('created') }),
					compute: ({ deps }) => valueOf(deps.created()),
				}))
			.done()
		const blueprint = createWidgetSystem({ plugins: [outer] })
			.createBlueprint({ id: 'o', type: 'outer' })
		if (blueprint.status !== 'valid')
			throw new Error('Expected a valid Blueprint.')
		const widget = blueprint.createRuntime()
			.getWidget('o')!
		const heard: unknown[] = []
		for (const index of [0, 1, 2])
			widget.properties.above.subscribe(result => heard[index] = result.ok && result.value)
		for (const input of [1, 2, 3]) {
			if (how === 'a signal of the host')
				host(input)
			else
				widget.state.input.set(input)
			expect(heard)
				.toEqual([input, input, input])
		}
	})
})
