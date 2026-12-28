/**
 * Watchers against a reference model (core AGENTS.md, "Watchers"; Discussion #12, "Watchers, and `loadState()` in
 * place of `overrideStateDefaults`"): after every host operation, a watcher whose trigger changed (`!==`) since it
 * last ran has run, once, and in an order where a watcher that writes a State runs before one that reads it; a
 * State that a host wrote keeps its value until a trigger of its writer changes; `runtime.resetState()` runs no
 * watcher and records the triggers again; so does `loadState()` with `ignoreWatchers`, except for the triggers that an
 * operation it is called in had changed before it.
 *
 * The Runtime is a forest of generated chains: widget `wi` has the States `a` (the host's) and `b`, and one watcher
 * that writes `b = source + 1`, where the source is its own `a` or the `b` of a widget with a smaller number. The widgets
 * stand in the document in any order, so a scheduler that ran the watchers as declared would run readers first.
 *
 * What the generators leave out (known limits, each covered by an example test in `watchers.unit.test.ts` or
 * `watchers-scheduler.unit.test.ts`): host code that runs in the middle of a pass (an inspection listener that writes
 * or resets State, so no second pass, no mark behind the cursor and no `MAX_PASSES`; a listener that loads State does so only
 * at the write of the host), a watcher or Property that
 * throws, a pass cut off, disposal, an operation that writes several States or nests another (other than a load with `ignoreWatchers`), a watcher with more than
 * one trigger, and Events. The model would have to state where in a pass such code runs.
 */
import type { WidgetChild, WidgetInterfaces } from '../types'
import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { createWidgetPlugin, createWidgetSystem, undocumented } from '../index'
import { inspectRuntime } from '../inspection'

const description = undocumented
/** The widgets whose watcher ran, in order, since the log was last cleared. */
const ran: string[] = []
const isNumber = (input: unknown): input is number => typeof input === 'number'

interface NodeInterfaces extends WidgetInterfaces {
	config: { raw: { source: string | null }, resolved: { source: string | null } }
	state: { a: number, b: number }
	watchers: { follow: void }
}

const node = createWidgetPlugin('node')
	.description(undocumented)
	.interfaces<NodeInterfaces>()
	.config({ description, validate: (raw): raw is { source: string | null } => typeof raw === 'object' && raw !== null, resolve: raw => ({ source: raw?.source ?? null }) })
	.state(state => state
		.a({ description, validate: isNumber, default: () => 0 })
		.b({ description, validate: isNumber, default: () => 0 }))
	.watchers(watchers => watchers.follow({
		description,
		registerDeps: ({ dep, config }) => ({
			source: config.source === null ? dep.self.state.get('a') : dep.widget(config.source).state.get('b'),
			setB: dep.self.state.set('b'),
		}),
		on: ({ deps }) => [deps.source],
		execute: ({ deps, widget }) => {
			ran.push(widget.id)
			const source = deps.source()
			if (source.ok)
				deps.setB((source.value as number) + 1)
		},
	}))
	.done()

const group = createWidgetPlugin('group')
	.description(undocumented)
	.interfaces<{ slots: { items: WidgetChild } }>()
	.slots({ items: { description } })
	.done()

const system = createWidgetSystem({ plugins: [group, node] })

/** `sources[i]`: the index of the widget whose `b` the watcher of `wi` reads, or `null` for its own `a`. */
type Sources = readonly (number | null)[]

interface Model {
	readonly sources: Sources
	a: number[]
	b: number[]
	/** By watcher, the trigger value it saw last. */
	recorded: number[]
}

type Runtime = ReturnType<ReturnType<typeof createRuntimeOf>['createRuntime']>

function createRuntimeOf(sources: Sources, order: readonly number[]) {
	const items = order.map(index => ({ id: `w${index}`, type: 'node', config: { source: sources[index] === null ? null : `w${sources[index]}` } }))
	const blueprint = system.createBlueprint({ id: 'root', type: 'group', slots: { items } })
	if (blueprint.status !== 'valid')
		throw new Error(`invalid fixture: ${JSON.stringify(blueprint.diagnostics)}`)
	return blueprint
}

function triggerOf(model: Model, index: number): number {
	const source = model.sources[index]!
	return source === null ? model.a[index]! : model.b[source]!
}

/** What the end of a host operation does: every watcher whose trigger changed runs, writers before readers. */
function settle(model: Model): number[] {
	const runs: number[] = []
	// Sources have smaller numbers, so index order is an order where writers come first.
	for (let index = 0; index < model.sources.length; index++) {
		const trigger = triggerOf(model, index)
		if (trigger !== model.recorded[index]) {
			model.recorded[index] = trigger
			model.b[index] = trigger + 1
			runs.push(index)
		}
	}
	return runs
}

/** Runs one host operation and checks the State and which watchers ran: each once, a writer before its readers. */
function step(model: Model, runtime: Runtime, operate: () => void, apply: () => void): void {
	ran.length = 0
	operate()
	apply()
	const expected = settle(model)
	const order = ran.map(id => Number(id.slice(1)))
	expect([...order].sort((x, y) => x - y))
		.toEqual(expected)
	for (const [position, index] of order.entries()) {
		const source = model.sources[index]!
		if (source !== null && order.includes(source)) {
			expect(order.indexOf(source))
				.toBeLessThan(position)
		}
	}
	expectSame(model, runtime)
}

function expectSame(model: Model, runtime: Runtime): void {
	const actual = model.sources.map((_, index) => {
		const widget = runtime.getWidget(`w${index}`) as any
		return [widget.state.a.get(), widget.state.b.get()]
	})
	expect(actual)
		.toEqual(model.sources.map((_, index) => [model.a[index], model.b[index]]))
}

const value = fc.integer({ min: -3, max: 3 })

/** What the State inspection listener of every `a` calls, once: host code in the middle of the operation that writes it. */
let duringWrite: (() => void) | null = null

function listenToWrites(runtime: Runtime): void {
	const inspection = inspectRuntime(runtime)
	for (const { nodeId } of inspection.blueprint.nodes) {
		inspection.getWidget(nodeId)
			?.getState('a')
			?.subscribe(() => {
				const listener = duringWrite
				duringWrite = null
				listener?.()
			})
	}
}

type Loaded = readonly (readonly [at: number, key: 'a' | 'b', value: number])[]

function load(runtime: Runtime, loaded: Loaded): void {
	const values: Record<string, Record<string, number>> = {}
	for (const [at, key, next] of loaded)
		(values[`w${at}`] ??= {})[key] = next
	expect(runtime.loadState(values, { ignoreWatchers: true }))
		.toEqual([])
}

/** The triggers that had not changed before the load are what it leaves. */
function applyLoad(model: Model, loaded: Loaded): void {
	const changed = model.sources.map((_, at) => triggerOf(model, at) !== model.recorded[at])
	for (const [at, key, next] of loaded)
		model[key][at] = next
	model.recorded = model.recorded.map((recorded, at) => changed[at] ? recorded : triggerOf(model, at))
}

function commandsFor(size: number): fc.Arbitrary<fc.Command<Model, Runtime>>[] {
	const index = fc.nat({ max: size - 1 })
	return [
		fc.tuple(index, value)
			.map(([at, next]) => ({
				check: () => true,
				run(model: Model, runtime: Runtime) {
					step(model, runtime, () => (runtime.getWidget(`w${at}`) as any).state.a.set(next), () => {
						model.a[at] = next
					})
				},
				toString: () => `w${at}.a.set(${next})`,
			})),
		fc.tuple(index, value)
			.map(([at, next]) => ({
				check: () => true,
				run(model: Model, runtime: Runtime) {
					step(model, runtime, () => (runtime.getWidget(`w${at}`) as any).state.b.set(next), () => {
						model.b[at] = next
					})
				},
				toString: () => `w${at}.b.set(${next})`,
			})),
		fc.tuple(index, value)
			.map(([at, next]) => ({
				check: () => true,
				run(model: Model, runtime: Runtime) {
					step(model, runtime, () => runtime.loadState({ [`w${at}`]: { a: next } }), () => {
						model.a[at] = next
					})
				},
				toString: () => `loadState({ w${at}: { a: ${next} } })`,
			})),
		fc.array(fc.tuple(index, fc.constantFrom('a', 'b'), value), { maxLength: 6 })
			.map(loaded => ({
				check: () => true,
				run(model: Model, runtime: Runtime) {
					step(model, runtime, () => load(runtime, loaded), () => applyLoad(model, loaded))
				},
				toString: () => `loadState(${JSON.stringify(loaded)}, { ignoreWatchers: true })`,
			})),
		fc.tuple(index, value, fc.array(fc.tuple(index, fc.constantFrom('a', 'b'), value), { maxLength: 6 }))
			.map(([at, next, loaded]) => ({
				check: () => true,
				run(model: Model, runtime: Runtime) {
					let isLoaded = false
					step(model, runtime, () => {
						duringWrite = () => {
							isLoaded = true
							load(runtime, loaded)
						}
						const { a } = (runtime.getWidget(`w${at}`) as any).state
						a.set(next)
						duringWrite = null
					}, () => {
						model.a[at] = next
						if (isLoaded)
							applyLoad(model, loaded)
					})
				},
				toString: () => `w${at}.a.set(${next}), and in it loadState(${JSON.stringify(loaded)}, { ignoreWatchers: true })`,
			})),
		index.map(at => ({
			check: () => true,
			run(model: Model, runtime: Runtime) {
				step(model, runtime, () => (runtime.getWidget(`w${at}`) as any).resetState(), () => {
					model.a[at] = 0
					model.b[at] = 0
				})
			},
			toString: () => `w${at}.resetState()`,
		})),
		fc.constant({
			check: () => true,
			run(model: Model, runtime: Runtime) {
				ran.length = 0
				runtime.resetState()
				model.a.fill(0)
				model.b.fill(0)
				model.recorded = model.sources.map((_, at) => triggerOf(model, at))
				expect(ran)
					.toEqual([])
				expectSame(model, runtime)
			},
			toString: () => 'runtime.resetState()',
		}),
	]
}

/** A forest: each widget reads its own `a`, or the `b` of a widget with a smaller number. */
const sourcesArbitrary: fc.Arbitrary<Sources> = fc.integer({ min: 1, max: 40 })
	.chain(size => fc.tuple(...Array.from({ length: size }, (_, index) => index === 0
		? fc.constant(null)
		: fc.option(fc.nat({ max: index - 1 }), { nil: null, freq: 3 }))))

describe('watchers against a reference model', () => {
	it('settle every host operation as the model does', async () => {
		await fc.assert(fc.property(
			sourcesArbitrary.chain(sources => fc.tuple(fc.constant(sources), fc.shuffledSubarray(sources.map((_, index) => index), { minLength: sources.length }), fc.commands(commandsFor(sources.length), { size: '+1' }))),
			([sources, order, commands]) => {
				const runtime = createRuntimeOf(sources, order)
					.createRuntime()
				listenToWrites(runtime)
				const model: Model = { sources, a: sources.map(() => 0), b: sources.map(() => 0), recorded: sources.map(() => 0) }
				fc.modelRun(() => ({ model, real: runtime }), commands)
				runtime.dispose()
			},
		))
	})
})
