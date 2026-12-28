/**
 * A `compute` has no side effects. The compiler rejects a Property that depends on a Method that writes or emits; a State
 * write or an emit that a `compute` reaches some other way, by closure for example, throws.
 */

import { describe, expect, it } from 'vitest'
import { createWidgetPlugin, createWidgetSystem, undocumented } from '../index'
import { getWidgetEventEmitter } from '../integration/index'

const description = undocumented
const isNumber = (input: unknown): input is number => typeof input === 'number'

const target = createWidgetPlugin('target')
	.description(undocumented)
	.interfaces<{
	state: { count: number, copy: number }
	properties: { double: number }
	methods: { setCount: (value: number) => void, readCount: () => number, announce: () => void }
	events: { announced: [] }
	watchers: { mirror: void }
}>()
	.state(state => state
		.count({ description, validate: isNumber, default: () => 1 })
		.copy({ description, validate: isNumber, default: () => 0 }))
	.properties(properties => properties.double({
		description,
		registerDeps: ({ dep }) => ({ count: dep.self.state.get('count') }),
		compute: ({ deps }) => {
			const count = deps.count()
			return count.ok ? (count.value ?? 0) * 2 : 0
		},
	}))
	.methods(methods => methods
		.setCount({
			description,
			params: [description],
			registerDeps: ({ dep }) => ({ set: dep.self.state.set('count') }),
			validateArgs: (args): args is [number] => isNumber(args[0]),
			execute: ({ args, deps }) => void deps.set(args[0]),
		})
		.readCount({
			description,
			returns: description,
			registerDeps: ({ dep }) => ({ count: dep.self.state.get('count') }),
			validateArgs: (args): args is [] => args.length === 0,
			execute: ({ deps }) => {
				const count = deps.count()
				return count.ok ? count.value ?? 0 : 0
			},
		})
		.announce({
			description,
			validateArgs: (args): args is [] => args.length === 0,
			emits: ['announced'],
			execute: ({ emit }) => emit.announced(),
		}))
	.watchers(watchers => watchers.mirror({
		description,
		registerDeps: ({ dep }) => ({ count: dep.self.state.get('count'), set: dep.self.state.set('copy') }),
		on: ({ deps }) => [deps.count],
		immediate: true,
		execute: ({ deps }) => {
			const count = deps.count()
			if (count.ok)
				deps.set(count.value ?? 0)
		},
	}))
	.events({ announced: { description } })
	.done()

function validBlueprint() {
	const blueprint = createWidgetSystem({ plugins: [target] })
		.createBlueprint({ id: 'target', type: 'target' })
	if (blueprint.status !== 'valid')
		throw new Error('Expected a valid Blueprint.')
	return blueprint
}

type TargetRuntime = ReturnType<ReturnType<typeof validBlueprint>['createRuntime']>

/** A widget whose Property `result` runs `compute.run` after it has read the State `input`. */
function createReader(run: () => unknown) {
	const compute = { run }
	const reader = createWidgetPlugin('reader')
		.description(undocumented)
		.interfaces<{ state: { input: number }, properties: { result: unknown } }>()
		.state(state => state.input({ description, validate: isNumber, default: () => 0 }))
		.properties(properties => properties.result({
			description,
			registerDeps: ({ dep }) => ({ input: dep.self.state.get('input') }),
			compute: ({ deps }) => {
				deps.input()
				return compute.run()
			},
		}))
		.done()
	const blueprint = createWidgetSystem({ plugins: [reader] })
		.createBlueprint({ id: 'reader', type: 'reader' })
	if (blueprint.status !== 'valid')
		throw new Error('Expected a valid Blueprint.')
	return { widget: blueprint.createRuntime()
		.getWidget('reader')!, compute }
}

const message = /^State "count" of widget "target" was written while the compute of a Property was running\./

const writes: ReadonlyArray<[string, (runtime: TargetRuntime) => unknown]> = [
	['set()', runtime => runtime.getWidget('target')!.state.count.set(5)],
	['set() with the same value', runtime => runtime.getWidget('target')!.state.count.set(1)],
	['set() with a rejected value', runtime => runtime.getWidget('target')!.state.count.set('x' as never)],
	['a Method', runtime => runtime.getWidget('target')!.methods.setCount(5)],
	['loadState()', runtime => runtime.loadState({ target: { count: 5 } })],
	['loadState() with ignoreWatchers', runtime => runtime.loadState({ target: { count: 5 } }, { ignoreWatchers: true })],
	['resetState()', runtime => runtime.resetState()],
	['resetState() of the widget', runtime => runtime.getWidget('target')!.resetState()],
]

describe('a State write inside a `compute`', () => {
	it.each(writes)('throws and writes nothing: %s', (_name, write) => {
		const runtime = validBlueprint()
			.createRuntime()
		const { state } = runtime.getWidget('target')!
		const { widget } = createReader(() => write(runtime))
		const heard: unknown[] = []
		state.count.subscribe(value => heard.push(value))

		expect(() => widget.properties.result.get())
			.toThrow(TypeError)
		expect(() => widget.properties.result.get())
			.toThrow(message)
		expect([state.count.get(), state.count.getDiagnostics(), heard])
			.toEqual([1, [], []])
		// The host can write it, afterwards.
		state.count.set(7)
		expect([state.count.get(), state.copy.get(), heard])
			.toEqual([7, 7, [7]])
	})

	it.each(writes)('throws for a Runtime that the `compute` created itself: %s', (_name, write) => {
		const blueprint = validBlueprint()
		const { widget } = createReader(() => write(blueprint.createRuntime()))
		expect(() => widget.properties.result.get())
			.toThrow(message)
	})

	it('writes nothing either when the `compute` catches the exception', () => {
		const runtime = validBlueprint()
			.createRuntime()
		const { state } = runtime.getWidget('target')!
		const { widget } = createReader(() => {
			try {
				state.count.set(5)
			}
			catch {}
			return state.count.get()
		})
		expect(widget.properties.result.get())
			.toEqual({ ok: true, value: 1 })
	})
})

describe('an emit inside a `compute`', () => {
	it.each<[string, (runtime: TargetRuntime) => unknown]>([
		['of a Method', runtime => runtime.getWidget('target')!.methods.announce()],
		['of the emitter of a renderer', runtime => getWidgetEventEmitter(runtime, runtime.getWidget('target')!)!.announced!()],
	])('throws and delivers nothing: %s', (_name, emit) => {
		const runtime = validBlueprint()
			.createRuntime()
		let heard = 0
		runtime.getWidget('target')!.events.announced.subscribe(() => heard++)
		const { widget } = createReader(() => emit(runtime))
		expect(() => widget.properties.result.get())
			.toThrow(/^Event "announced" of widget "target" was emitted while the compute of a Property was running\./)
		expect(heard)
			.toBe(0)
		emit(runtime)
		expect(heard)
			.toBe(1)
	})
})

describe('what a `compute` may do', () => {
	it('is to create a Runtime and read it, also one whose watchers write when it is created', () => {
		const blueprint = validBlueprint()
		let runs = 0
		const { widget } = createReader(() => {
			if (++runs > 10)
				throw new Error('The Property is evaluated again and again.')
			const runtime = blueprint.createRuntime()
			const { state, properties, methods } = runtime.getWidget('target')!
			const read = [state.copy.get(), properties.double.get(), methods.readCount()]
			runtime.dispose()
			return read
		})
		const heard: unknown[] = []
		for (let index = 0; index < 2; index++)
			widget.properties.result.subscribe(result => heard.push(result.ok && result.value))
		const expected = [1, { ok: true, value: 2 }, { ok: true, value: 1 }]

		widget.state.input.set(1)
		expect(heard)
			.toEqual([expected, expected])
		expect(runs)
			.toBe(2)
	})
})

describe('a write outside a `compute`', () => {
	it('works after a Property was evaluated, whether its `compute` threw or not', () => {
		const runtime = validBlueprint()
			.createRuntime()
		const { state, properties } = runtime.getWidget('target')!
		const { widget, compute } = createReader(() => {
			throw new Error('failed')
		})
		expect(() => widget.properties.result.get())
			.toThrow('failed')
		expect(state.count.set(2))
			.toEqual({ ok: true, value: 2 })
		compute.run = () => properties.double.get()
		widget.state.input.set(1)
		widget.properties.result.get()
		expect(state.count.set(3))
			.toEqual({ ok: true, value: 3 })
	})

	it('works in a subscriber that the evaluated Property notifies', () => {
		const { state } = validBlueprint()
			.createRuntime()
			.getWidget('target')!
		const { widget, compute } = createReader(() => 1)
		widget.properties.result.subscribe(result => state.count.set(result.ok ? result.value as number : -1))
		compute.run = () => 4
		widget.state.input.set(1)
		expect(state.count.get())
			.toBe(4)
	})
})
