/** When watchers run, in which order, and what the host and its subscribers see. */
import type { LoadStateOptions } from '../index'
import type { AnyWidgetPlugin } from '../plugin'
import type { WidgetChild, WidgetInterfaces } from '../types'
import * as fc from 'fast-check'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createWidgetPlugin, createWidgetSystem, setIsolatedErrorHandler, undocumented, WidgetSystemRuntimeReentrancyError } from '../index'
import { inspectRuntime } from '../inspection'

const description = undocumented
const accept = (_input: unknown): _input is any => true
const isText = (input: unknown): input is string => typeof input === 'string'

/** What Core isolated. */
let reported: unknown[]
beforeEach(() => {
	reported = []
	setIsolatedErrorHandler(error => reported.push(error))
})
afterEach(() => {
	setIsolatedErrorHandler(null)
})

const group = createWidgetPlugin('group')
	.description(undocumented)
	.interfaces<{ slots: { items: WidgetChild } }>()
	.slots({ items: { description } })
	.done()

// -------------------------------------------------------------------------------------------------
// A form field: back to its default answer when hidden, filled in from another field's answer
// -------------------------------------------------------------------------------------------------

interface FieldInterfaces extends WidgetInterfaces {
	config: { raw: { source?: string, default?: string } | null, resolved: { source: string | null, default: string | null } }
	state: { answer: string, hidden: boolean, note: string }
	properties: { visible: boolean, matchedRule: string | null }
	methods: { fill: (value: string | null) => void, hideAndShow: () => void, hideAndThrow: () => void }
	watchers: { sync: void }
	events: { autoFilled: readonly [value: string | null], announced: readonly [] }
}

/** The ids of the fields whose watcher ran. */
let runs: string[] = []

function field(type: string, immediate: boolean): AnyWidgetPlugin {
	return createWidgetPlugin(type)
		.description(undocumented)
		.interfaces<FieldInterfaces>()
		.config({ description, validate: accept, resolve: raw => ({ source: raw?.source ?? null, default: raw?.default ?? null }) })
		.state(state => state
			.answer({ description, validate: (value): value is string => value === null || isText(value), default: ({ config }) => config.default as string })
			.hidden({ description, validate: accept, default: () => false })
			.note({ description, validate: isText }))
		.properties(properties => properties
			.visible({
				description,
				registerDeps: ({ dep }) => ({ hidden: dep.self.state.get('hidden') }),
				compute: ({ deps }) => {
					const hidden = deps.hidden()
					return !(hidden.ok && hidden.value)
				},
			})
			.matchedRule({
				description,
				registerDeps: ({ dep, config }) => ({ source: config.source === null ? [] : [dep.widget(config.source).state.get('answer')] }),
				compute: ({ deps }) => {
					const answer = deps.source[0]?.()
					return answer?.ok && typeof answer.value === 'string' ? `rule:${answer.value}` : null
				},
			}))
		.methods(methods => methods
			.fill({
				description,
				params: [undocumented],
				registerDeps: ({ dep }) => ({ setAnswer: dep.self.state.set('answer') }),
				validateArgs: accept,
				execute: ({ args, deps }) => {
					if (args[0] !== null)
						deps.setAnswer(args[0])
				},
			})
			.hideAndShow({
				description,
				registerDeps: ({ dep }) => ({ setHidden: dep.self.state.set('hidden') }),
				validateArgs: accept,
				execute: ({ deps }) => {
					deps.setHidden(true)
					deps.setHidden(false)
				},
			})
			.hideAndThrow({
				description,
				emits: ['announced'],
				registerDeps: ({ dep }) => ({ setHidden: dep.self.state.set('hidden') }),
				validateArgs: accept,
				execute: ({ deps, emit }) => {
					deps.setHidden(true)
					emit.announced()
					throw new Error('half way')
				},
			}))
		.watchers(watchers => watchers.sync({
			description,
			registerDeps: ({ dep }) => ({
				visible: dep.self.properties.get('visible'),
				rule: dep.self.properties.get('matchedRule'),
				note: dep.self.state.get('note'),
				fill: dep.self.methods.invoke('fill'),
				setAnswer: dep.self.state.set('answer'),
			}),
			on: ({ deps }) => [deps.visible, deps.rule],
			immediate,
			emits: ['autoFilled'],
			execute: ({ deps, emit, widget, config }) => {
				runs.push(widget.id)
				const visible = deps.visible()
				if (!visible.ok || !visible.value) {
					deps.setAnswer(config.default as string)
					return
				}
				const rule = deps.rule()
				const value = rule.ok ? rule.value : null
				deps.fill(value)
				emit.autoFilled(value)
			},
		}))
		.events({ autoFilled: { description, payload: [undocumented] }, announced: undocumented })
		.done()
}

const form = createWidgetSystem({ plugins: [group, field('field', false), field('field-now', true)] as never })

interface FieldSource { readonly id: string, readonly type?: string, readonly config?: { readonly source?: string, readonly default?: string } }

function createForm(items: readonly FieldSource[]): any {
	runs = []
	const blueprint = form.createBlueprint({ id: 'root', type: 'group', slots: { items: items.map(item => ({ type: 'field', ...item })) } } as never) as any
	expect(blueprint.diagnostics)
		.toEqual([])
	return blueprint.createRuntime()
}

/** `a` <- `b` <- `c`, declared in the opposite order. */
function chain(type = 'field', first: FieldSource['config'] = {}): FieldSource[] {
	return [
		{ id: 'c', type, config: { source: 'b' } },
		{ id: 'b', type, config: { source: 'a' } },
		{ id: 'a', type, config: first },
	]
}
const linkedFields = (count: number): FieldSource[] => Array.from({ length: count }, (_, index) => ({ id: `f${index}`, config: index === 0 ? {} : { source: `f${index - 1}` } }))
const answer = (runtime: any, id: string) => runtime.getWidget(id).state.answer

// -------------------------------------------------------------------------------------------------
// A bench: two watchers whose bodies, and one Property whose `compute`, each test replaces
// -------------------------------------------------------------------------------------------------

interface BenchInterfaces extends WidgetInterfaces {
	state: { input: any, a: any, b: any, unrelated: any }
	properties: { derived: any, other: any, looked: any }
	methods: { writeAndEmit: () => void, writeAndThrow: () => void, look: () => any }
	watchers: { first: void, second: void }
	events: { ran: readonly [name: string], undeclared: readonly [] }
}

let first: (ctx: any) => unknown
let second: (ctx: any) => unknown
let compute: (input: any) => unknown
let computeOther: (input: any) => unknown
beforeEach(() => {
	first = ({ deps, emit }) => {
		deps.setA(['a', deps.input().value])
		emit.ran('first')
	}
	second = ({ deps, emit }) => {
		deps.setB(['b', deps.a().value])
		emit.ran('second')
	}
	compute = input => input
	computeOther = () => 0
})

const bench = createWidgetPlugin('bench')
	.description(undocumented)
	.interfaces<BenchInterfaces>()
	.state(state => state
		.input({ description, validate: accept })
		.a({ description, validate: accept })
		.b({ description, validate: accept })
		.unrelated({ description, validate: accept }))
	.properties(properties => properties
		.derived({ description, registerDeps: ({ dep }) => ({ input: dep.self.state.get('input') }), compute: ({ deps }) => compute((deps.input() as any).value) })
		.other({ description, registerDeps: ({ dep }) => ({ input: dep.self.state.get('input') }), compute: ({ deps }) => computeOther((deps.input() as any).value) })
		.looked({ description, registerDeps: ({ dep }) => ({ look: dep.self.methods.invoke('look') }), compute: ({ deps }) => (deps.look() as any).value }))
	.methods(methods => methods
		.writeAndEmit({
			description,
			emits: ['ran'],
			registerDeps: ({ dep }) => ({ setInput: dep.self.state.set('input') }),
			validateArgs: accept,
			execute: ({ deps, emit }) => {
				deps.setInput('from the Method')
				emit.ran('method')
			},
		})
		.writeAndThrow({
			description,
			registerDeps: ({ dep }) => ({ setInput: dep.self.state.set('input') }),
			validateArgs: accept,
			execute: ({ deps }) => {
				deps.setInput(0)
				throw new Error('half way')
			},
		})
		.look({
			description,
			returns: undocumented,
			registerDeps: ({ dep }) => ({ unrelated: dep.self.state.get('unrelated') }),
			validateArgs: accept,
			execute: ({ deps }) => deps.unrelated(),
		}))
	.watchers(watchers => watchers
		// Declared after the watcher whose writes it reads would run: the order comes from the dependencies.
		.second({
			description,
			registerDeps: ({ dep }) => ({ a: dep.self.state.get('a'), input: dep.self.state.get('input'), setB: dep.self.state.set('b') }),
			on: ({ deps }) => [deps.a, deps.input],
			emits: ['ran'],
			execute: ctx => second(ctx),
		})
		.first({
			description,
			registerDeps: ({ dep }) => ({ input: dep.self.properties.get('derived'), other: dep.self.properties.get('other'), setA: dep.self.state.set('a') }),
			on: ({ deps }) => [deps.input, deps.other],
			emits: ['ran'],
			execute: ctx => first(ctx),
		}))
	.events({ ran: { description, payload: [undocumented] }, undeclared: undocumented })
	.done()

function createBench(): { runtime: any, widget: any, onWriteOfA: (listener: () => void) => void } {
	const runtime = (createWidgetSystem({ plugins: [bench] })
		.createBlueprint({ id: 'bench', type: 'bench' }) as any).createRuntime()
	return {
		runtime,
		widget: runtime.getWidget('bench'),
		/** An inspection listener runs synchronously at the write, that is, in the middle of a pass. */
		onWriteOfA(listener) {
			const inspection = inspectRuntime(runtime)
			inspection.getWidget(inspection.blueprint.rootNodeId)!.getState('a')!.subscribe(listener)
		},
	}
}

describe('what triggers a watcher', () => {
	it('a change of what `on` picks, not of what it only registers', () => {
		const runtime = createForm([{ id: 'a' }, { id: 'b', config: { source: 'a' } }])
		expect(runs)
			.toEqual([])
		runtime.getWidget('b').state.note.set('x')
		expect(runs)
			.toEqual([])
		answer(runtime, 'a')
			.set('1')
		expect(runs)
			.toEqual(['b'])
		expect(answer(runtime, 'b')
			.get())
			.toBe('rule:1')
	})

	it('an edit stays until the trigger changes, and a trigger that changes back runs it again', () => {
		const runtime = createForm([{ id: 'a' }, { id: 'b', config: { source: 'a' } }])
		const [a, b] = [answer(runtime, 'a'), answer(runtime, 'b')]
		a.set('A')
		b.set('mine')
		a.set('A')
		expect(b.get())
			.toBe('mine')
		a.set('B')
		a.set('A')
		expect(b.get())
			.toBe('rule:A')
	})

	it('one Method that writes a value and writes it back does not', () => {
		const runtime = createForm([{ id: 'a' }])
		runtime.getWidget('a').methods.hideAndShow()
		expect(runs)
			.toEqual([])
	})

	it('naN written over NaN does not', () => {
		const { widget } = createBench()
		const body = vi.fn()
		first = body
		widget.state.input.set(Number.NaN)
		widget.state.input.set(Number.NaN)
		widget.state.unrelated.set(1)
		expect(body)
			.toHaveBeenCalledTimes(1)
	})

	it('a rejected value does not', () => {
		const runtime = createForm([{ id: 'a' }, { id: 'b', config: { source: 'a' } }])
		expect(answer(runtime, 'a')
			.set(1).ok)
			.toBe(false)
		expect(runs)
			.toEqual([])
	})
})

describe('one pass at the end of an operation', () => {
	it('runs each watcher once, in dependency order, before any subscriber', () => {
		const runtime = createForm(chain())
		const seen: unknown[] = []
		for (const id of ['a', 'b', 'c']) {
			answer(runtime, id)
				.subscribe(() => seen.push([answer(runtime, 'b')
					.get(), answer(runtime, 'c')
					.get()]))
		}
		answer(runtime, 'a')
			.set('1')
		expect(runs)
			.toEqual(['b', 'c'])
		expect(seen)
			.toEqual(Array.from({ length: 3 })
				.fill(['rule:1', 'rule:rule:1']))
	})

	it('reaches the end of a chain of 400 fields', () => {
		const runtime = createForm(linkedFields(400))
		answer(runtime, 'f0')
			.set('z')
		expect(runs)
			.toHaveLength(399)
		expect(answer(runtime, 'f399')
			.get())
			.toBe(`${'rule:'.repeat(399)}z`)
	})

	it('reads a trigger behind 5000 Properties in a row', () => {
		const link = createWidgetPlugin('link')
			.description(undocumented)
			.interfaces<{ config: { raw: { readonly from?: string }, resolved: { readonly from?: string } }, state: { base: number, copy: number }, properties: { value: number }, watchers: { follow: void } }>()
			.config({ description, validate: accept, resolve: raw => raw ?? {} })
			.state(state => state
				.base({ description, validate: accept, default: () => 0 })
				.copy({ description, validate: accept, default: () => 0 }))
			.properties(properties => properties.value({
				description,
				registerDeps: ({ dep, config }) => ({ from: config.from === undefined ? dep.self.state.get('base') : dep.widget(config.from).properties.get('value') }),
				compute: ({ deps }) => {
					const from = deps.from()
					return from.ok ? from.value as number + 1 : -1
				},
			}))
			.watchers(watchers => watchers.follow({
				description,
				registerDeps: ({ dep }) => ({ value: dep.self.properties.get('value'), setCopy: dep.self.state.set('copy') }),
				on: ({ deps }) => [deps.value],
				execute: ({ deps }) => {
					const value = deps.value()
					deps.setCopy(value.ok ? value.value : -1)
				},
			}))
			.done()
		const items = Array.from({ length: 5000 }, (_, index) => ({ id: `p${index}`, type: 'link', config: index === 0 ? {} : { from: `p${index - 1}` } }))
			.reverse()
		const runtime = (createWidgetSystem({ plugins: [group, link] })
			.createBlueprint({ id: 'root', type: 'group', slots: { items } } as never) as any).createRuntime()
		runtime.getWidget('p0').state.base.set(10)
		expect(runtime.getWidget('p4999').state.copy.get())
			.toBe(5010)
		expect(reported)
			.toEqual([])
	})

	it('a write by a State subscriber settles before it returns', () => {
		const { widget } = createBench()
		let inside: unknown
		widget.state.unrelated.subscribe(() => {
			widget.state.input.set(5)
			inside = widget.state.b.get()
		})
		widget.state.unrelated.set(1)
		expect(inside)
			.toEqual(['b', ['a', 5]])
	})

	it('a write by an Event listener while a Method still executes settles when the Method ends', () => {
		const runtime = createForm([{ id: 'a' }, { id: 'b', config: { source: 'a' } }, { id: 'd' }])
		let inside: unknown = 'unset'
		runtime.getWidget('d').events.announced.subscribe(() => {
			answer(runtime, 'a')
				.set('q')
			inside = answer(runtime, 'b')
				.get()
		})
		expect(() => runtime.getWidget('d').methods.hideAndThrow())
			.toThrow('half way')
		expect(inside)
			.toBeNull()
		expect(answer(runtime, 'b')
			.get())
			.toBe('rule:q')
	})

	it('a write by a State inspection listener during the pass starts another pass', () => {
		const { widget, onWriteOfA } = createBench()
		const during: unknown[] = []
		onWriteOfA(() => {
			during.push(widget.state.b.get())
			if (during.length === 1)
				widget.state.input.set(2)
		})
		widget.state.input.set(1)
		expect(during[0])
			.toBeNull()
		expect(widget.state.b.get())
			.toEqual(['b', ['a', 2]])
	})

	it('an inspection listener that writes at every pass ends in an isolated RangeError, and the next operation goes on', () => {
		const { widget, onWriteOfA } = createBench()
		let count = 0
		let keepWriting = true
		onWriteOfA(() => {
			if (keepWriting)
				widget.state.input.set(++count)
		})
		widget.state.input.set('go')
		expect(reported)
			.toEqual([expect.any(RangeError)])
		expect(count)
			.toBe(100)
		keepWriting = false
		// Reading a Property, also one that invokes a Method, does not continue the passes: a read never writes.
		widget.properties.looked.get()
		expect(widget.state.b.get())
			.not
			.toEqual(['b', ['a', 100]])
		widget.state.unrelated.set(1)
		expect(widget.state.b.get())
			.toEqual(['b', ['a', 100]])
	})

	it('happens in a Runtime that the `compute` of another one works with', () => {
		const inner = createWidgetPlugin('inner')
			.description(undocumented)
			.interfaces<{ state: { from: number, to: number }, methods: { write: (value: number) => void }, watchers: { double: void } }>()
			.state(state => state
				.from({ description, validate: accept, default: () => 1 })
				.to({ description, validate: accept, default: () => 0 }))
			.methods(methods => methods.write({
				description,
				params: [description],
				registerDeps: ({ dep }) => ({ set: dep.self.state.set('from') }),
				validateArgs: accept,
				execute: ({ args, deps }) => void deps.set(args[0]),
			}))
			.watchers(watchers => watchers.double({
				description,
				registerDeps: ({ dep }) => ({ from: dep.self.state.get('from'), set: dep.self.state.set('to') }),
				on: ({ deps }) => [deps.from],
				immediate: true,
				execute: ({ deps }) => {
					const from = deps.from()
					if (from.ok)
						deps.set(from.value! * 2)
				},
			}))
			.done()
		const scratch = createWidgetSystem({ plugins: [inner] as const })
			.createBlueprint({ id: 'inner', type: 'inner' })
		if (scratch.status !== 'valid')
			throw new Error('invalid')
		const outer = createWidgetPlugin('outer')
			.description(undocumented)
			.interfaces<{ state: { own: number }, properties: { seen: unknown } }>()
			.state(state => state.own({ description, validate: accept, default: () => 1 }))
			.properties(properties => properties.seen({
				description,
				registerDeps: ({ dep }) => ({ own: dep.self.state.get('own') }),
				compute: ({ deps }) => {
					const runtime = scratch.createRuntime()
					const { state, methods } = runtime.getWidget('inner')!
					const seen = [state.to.get()]
					state.from.set(5)
					seen.push(state.to.get())
					methods.write(6)
					seen.push(state.to.get())
					runtime.loadState({ inner: { from: 7 } })
					seen.push(state.to.get())
					runtime.dispose()
					// Its own dependencies are usable, and tracked, after the passes of the other Runtime.
					const own = deps.own()
					seen.push(own.ok ? own.value! : -1)
					return seen
				},
			}))
			.done()
		const blueprint = createWidgetSystem({ plugins: [outer] as const })
			.createBlueprint({ id: 'outer', type: 'outer' })
		if (blueprint.status !== 'valid')
			throw new Error('invalid')
		const widget = blueprint.createRuntime()
			.getWidget('outer')!
		expect(widget.properties.seen.get())
			.toEqual({ ok: true, value: [2, 10, 12, 14, 1] })
		widget.state.own.set(2)
		expect(widget.properties.seen.get())
			.toEqual({ ok: true, value: [2, 10, 12, 14, 2] })
	})

	it('disposing in the middle ends the pass', () => {
		const { runtime, widget, onWriteOfA } = createBench()
		const body = vi.fn()
		first = ({ deps }) => void deps.setA(1)
		second = body
		onWriteOfA(() => runtime.dispose())
		expect(() => widget.state.input.set(1))
			.not
			.toThrow()
		expect(body)
			.not
			.toHaveBeenCalled()
		expect(reported)
			.toEqual([])
	})

	it('a listener that keeps triggering ends in the existing guards', () => {
		const events = createBench().widget
		let count = 0
		events.events.ran.subscribe(() => events.state.input.set(++count))
		expect(() => events.state.input.set('go'))
			.toThrow(/nested deeper/)

		const states = createBench().widget
		states.state.b.subscribe(() => states.state.unrelated.set({}))
		states.state.unrelated.subscribe(() => states.state.input.set({}))
		states.state.input.set({})
		expect(reported.map(String))
			.toContainEqual(expect.stringMatching(/was notified 10000 times/))
	})
})

describe('events of watchers', () => {
	it('arrive in order when the pass is over, before State subscribers', () => {
		const { widget } = createBench()
		const seen: unknown[] = []
		widget.events.ran.subscribe((name: string) => seen.push([name, widget.state.b.get()]))
		widget.state.input.subscribe(() => seen.push('state'))
		widget.state.input.set(1)
		expect(seen)
			.toEqual([['first', ['b', ['a', 1]]], ['second', ['b', ['a', 1]]], 'state'])
	})

	it('come after the Event a host-called Method emits itself', () => {
		const { widget } = createBench()
		const seen: unknown[] = []
		widget.events.ran.subscribe((name: string) => seen.push([name, widget.state.b.get() === null]))
		widget.methods.writeAndEmit()
		expect(seen)
			.toEqual([['method', true], ['first', false], ['second', false]])
	})

	it('are not delivered after a listener disposed the Runtime', () => {
		const { runtime, widget } = createBench()
		const seen: string[] = []
		widget.events.ran.subscribe((name: string) => {
			seen.push(name)
			runtime.dispose()
		})
		widget.state.input.set(1)
		expect(seen)
			.toEqual(['first'])
	})
})

describe('exceptions', () => {
	it('of a watcher are isolated: its writes stay, the others run, the write succeeds and notifies', () => {
		const { widget } = createBench()
		first = ({ deps }) => {
			deps.setA('kept')
			throw new Error('boom')
		}
		const notified = vi.fn()
		widget.state.input.subscribe(notified)
		expect(widget.state.input.set(1).ok)
			.toBe(true)
		expect(widget.state.b.get())
			.toEqual(['b', 'kept'])
		expect(notified)
			.toHaveBeenCalledTimes(1)
		expect(reported)
			.toEqual([new Error('boom')])
	})

	it('of a watcher that returns a Promise: the contract violation is isolated too', () => {
		const { widget } = createBench()
		first = async () => {}
		widget.state.input.set(1)
		expect(reported.map(String))
			.toEqual([expect.stringMatching(/Watcher "first"'s execute returned a thenable/)])
	})

	it('of a host-called Method still settle what it wrote, and reach the host', () => {
		const runtime = createForm([{ id: 'a', config: { default: 'own' } }])
		answer(runtime, 'a')
			.set('edited')
		expect(() => runtime.getWidget('a').methods.hideAndThrow())
			.toThrow('half way')
		expect(answer(runtime, 'a')
			.get())
			.toBe('own')
	})

	it('of a `compute` that `on` reads count as one failed value, and each is reported once', () => {
		const { widget } = createBench()
		const body = vi.fn()
		first = body
		const errors = new Map(['bad', 'worse'].map(name => [name, new Error(name)]))
		const throwing = (input: unknown) => {
			if (errors.has(input as string))
				throw errors.get(input as string)
			return input
		}
		compute = throwing
		widget.state.input.set('bad')
		expect(body)
			.toHaveBeenCalledTimes(1)
		widget.state.input.set('worse')
		expect(body)
			.toHaveBeenCalledTimes(1)
		expect(reported)
			.toEqual([errors.get('bad'), errors.get('worse')])
		widget.state.input.set(1)
		expect(body)
			.toHaveBeenCalledTimes(2)
	})

	it('of a `compute` that throws the same value again after it worked is reported again', () => {
		const { widget } = createBench()
		first = () => {}
		compute = (input) => {
			if (input % 2 === 1)
				// eslint-disable-next-line no-throw-literal
				throw 'odd'
			return input
		}
		for (const input of [1, 2, 3])
			widget.state.input.set(input)
		expect(reported)
			.toEqual(['odd', 'odd'])
	})

	it('of a host-called Method reach the host even when the Events of the watchers never end', () => {
		const { widget } = createBench()
		widget.events.ran.subscribe(() => widget.state.input.set(widget.state.input.get() + 1))
		expect(() => widget.methods.writeAndThrow())
			.toThrow('half way')
		expect(reported)
			.toContainEqual(expect.any(WidgetSystemRuntimeReentrancyError))
	})

	it('of an Event the watcher did not declare names the watcher', () => {
		const { widget } = createBench()
		first = ({ emit }) => emit.undeclared()
		widget.state.input.set(1)
		expect(reported)
			.toEqual([expect.objectContaining({ message: expect.stringContaining('Watcher "first"') })])
	})

	it('of two `compute`s that `on` reads are reported once each, however often the watcher looks', () => {
		const { runtime, widget } = createBench()
		first = () => {}
		const [one, two] = [new Error('one'), new Error('two')]
		compute = () => {
			throw one
		}
		computeOther = () => {
			throw two
		}
		widget.state.input.set(1)
		widget.state.input.set(2)
		runtime.resetState()
		expect(reported)
			.toEqual([one, two])
	})
})

describe('creation', () => {
	it('runs the `immediate` watchers in order, and nobody hears their Events later', () => {
		const runtime = createForm(chain('field-now', { default: 'x' }))
		expect(runs)
			.toEqual(['a', 'b', 'c'])
		expect(answer(runtime, 'c')
			.get())
			.toBe('rule:rule:x')
		const heard = vi.fn()
		runtime.getWidget('b').events.autoFilled.subscribe(heard)
		runtime.getWidget('a').state.note.set('n')
		expect(heard)
			.not
			.toHaveBeenCalled()
	})

	it('throws what an `immediate` watcher throws, and leaves other Runtimes working', () => {
		const throwing = createWidgetPlugin('throwing')
			.description(undocumented)
			.interfaces<{ state: { a: number }, watchers: { w: void } }>()
			.state(state => state.a({ description, validate: accept }))
			.watchers(watchers => watchers.w({
				description,
				registerDeps: ({ dep }) => ({ a: dep.self.state.get('a') }),
				on: ({ deps }) => [deps.a],
				immediate: true,
				execute: () => {
					throw new Error('at creation')
				},
			}))
			.done()
		const blueprint = createWidgetSystem({ plugins: [throwing] })
			.createBlueprint({ id: 'x', type: 'throwing' }) as any
		expect(() => blueprint.createRuntime())
			.toThrow('at creation')
		expect(reported)
			.toEqual([])

		const { widget } = createBench()
		const notified = vi.fn()
		widget.state.input.subscribe(notified)
		widget.state.input.set(1)
		expect(notified)
			.toHaveBeenCalledTimes(1)
	})
})

describe('resetState()', () => {
	it('of the Runtime goes back to what creation left, runs no watcher, and compares with that afterwards', () => {
		const runtime = createForm(chain('field-now', { default: 'x' }))
		const fresh = runtime.snapshotState({ includeNull: true })
		answer(runtime, 'a')
			.set('1')
		runtime.getWidget('c').state.hidden.set(true)
		runs = []
		runtime.resetState()
		expect(runs)
			.toEqual([])
		expect(runtime.snapshotState({ includeNull: true }))
			.toEqual(fresh)
		runtime.getWidget('a').state.note.set('n')
		answer(runtime, 'a')
			.set('x')
		expect(runs)
			.toEqual([])
		answer(runtime, 'a')
			.set('2')
		expect(runs)
			.toEqual(['b', 'c'])
	})

	it('of a widget is an ordinary operation: watchers of other widgets follow', () => {
		const runtime = createForm([{ id: 'a', config: { default: 'x' } }, { id: 'b', config: { source: 'a' } }])
		answer(runtime, 'a')
			.set('1')
		runtime.getWidget('a')
			.resetState()
		expect(answer(runtime, 'b')
			.get())
			.toBe('rule:x')
	})

	it('restores each written State once and leaves the others alone', () => {
		const { runtime, widget } = createBench()
		const notified = vi.fn()
		widget.state.unrelated.subscribe(notified)
		widget.state.input.set(1)
		runtime.resetState()
		expect(widget.state.input.get())
			.toBeNull()
		expect(widget.state.b.get())
			.toBeNull()
		expect(notified)
			.not
			.toHaveBeenCalled()
	})

	it('from an inspection listener in the middle of a pass leaves no watcher behind', () => {
		// `two` reads `input` and the `a` that `one` writes, so a write of `input` marks both and `two` runs second.
		const ran: string[] = []
		const restorer = createWidgetPlugin('restorer')
			.description(undocumented)
			.interfaces<{ state: { input: unknown, a: unknown, b: unknown }, watchers: { one: void, two: void } }>()
			.state(state => state
				.input({ description, validate: accept })
				.a({ description, validate: accept })
				.b({ description, validate: accept }))
			.watchers(watchers => watchers
				.one({
					description,
					registerDeps: ({ dep }) => ({ input: dep.self.state.get('input'), setA: dep.self.state.set('a') }),
					on: ({ deps }) => [deps.input],
					execute: ({ deps }) => {
						ran.push('one')
						const input = deps.input()
						deps.setA(['a', input.ok ? input.value : null])
					},
				})
				.two({
					description,
					registerDeps: ({ dep }) => ({ input: dep.self.state.get('input'), a: dep.self.state.get('a'), setB: dep.self.state.set('b') }),
					on: ({ deps }) => [deps.input, deps.a],
					execute: ({ deps }) => {
						ran.push('two')
						const a = deps.a()
						deps.setB(['b', a.ok ? a.value : null])
					},
				}))
			.done()
		const runtime = (createWidgetSystem({ plugins: [restorer] })
			.createBlueprint({ id: 'x', type: 'restorer' }) as any).createRuntime()
		const widget = runtime.getWidget('x')
		widget.state.input.set(1)
		let armed = true
		const inspection = inspectRuntime(runtime)
		inspection.getWidget(inspection.blueprint.rootNodeId)!.getState('a')!.subscribe(() => {
			if (armed) {
				armed = false
				runtime.resetState()
			}
		})
		// Back to the value creation left: `one` writes `a`, whose listener resets the Runtime while `two` is still
		// marked, ahead in the pass.
		widget.state.input.set(null)
		expect(ran)
			.toEqual(['one', 'two', 'one'])
		ran.length = 0
		widget.state.input.set(5)
		expect(ran)
			.toEqual(['one', 'two'])
		expect(widget.state.b.get())
			.toEqual(['b', ['a', 5]])
		expect(reported)
			.toEqual([])
	})

	it('from a State subscriber runs no watcher either', () => {
		const { runtime, widget } = createBench()
		widget.state.unrelated.subscribe(() => runtime.resetState())
		widget.state.input.set(1)
		const body = vi.fn()
		first = body
		second = body
		widget.state.unrelated.set(1)
		expect(body)
			.not
			.toHaveBeenCalled()
		expect(widget.state.b.get())
			.toBeNull()
	})
})

describe('loadState()', () => {
	it('is one operation: each watcher and each subscriber once, in any key order', () => {
		const snapshots = [{ a: { answer: '1' }, b: { note: 'n' } }, { b: { note: 'n' }, a: { answer: '1' } }].map((values) => {
			const runtime = createForm(chain())
			const seen: unknown[] = []
			answer(runtime, 'a')
				.subscribe(() => seen.push(answer(runtime, 'c')
					.get()))
			expect(runtime.loadState(values))
				.toEqual([])
			expect(runs)
				.toEqual(['b', 'c'])
			expect(seen)
				.toEqual(['rule:rule:1'])
			return runtime.snapshotState()
		})
		expect(snapshots[0])
			.toEqual(snapshots[1])
	})

	it('a listed value does not win over a watcher; edits behind n watchers in a row need n + 1 loads', () => {
		const loadsNeeded = (watchers: number): number => {
			const items = linkedFields(watchers + 1)
			const original = createForm(items)
			items.forEach(({ id }) => answer(original, id)
				.set(`user ${id}`))
			const saved = original.snapshotState()
			const runtime = createForm(items)
			for (let loads = 1; ; loads++) {
				runtime.loadState(saved)
				if (items.every(({ id }) => answer(runtime, id)
					.get() === `user ${id}`)) {
					return loads
				}
				if (loads > 50)
					throw new Error('never settles')
			}
		}
		expect([0, 1, 2, 3, 10].map(loadsNeeded))
			.toEqual([1, 2, 3, 4, 11])
	})
})

describe('loadState() with `ignoreWatchers`', () => {
	const ignoreWatchers: LoadStateOptions = { ignoreWatchers: true }
	const answers = (runtime: any): unknown[] => ['a', 'b', 'c'].map(id => answer(runtime, id)
		.get())
	/** Calls `listener` once, at the next write of this State, that is, in the middle of the operation that writes it. */
	const onNextWrite = (runtime: any, id: string, key: string, listener: () => void): void => {
		const inspection = inspectRuntime(runtime)
		const { nodeId } = inspection.blueprint.nodes.find(({ node }: any) => node.id === id)!
		let armed = true
		inspection.getWidget(nodeId)!.getState(key)!.subscribe(() => {
			if (armed) {
				armed = false
				listener()
			}
		})
	}

	it('restores a chain of edited answers with one load, `null` included, in any key order', () => {
		const saved = { a: { answer: 'TW' }, b: { answer: null }, c: { answer: 'Overnight' } }
		for (const keys of [['a', 'b', 'c'], ['c', 'b', 'a'], ['b', 'a', 'c']] as const) {
			const runtime = createForm(chain())
			const heard: unknown[] = []
			answer(runtime, 'c')
				.subscribe(() => heard.push(answers(runtime)))
			runtime.getWidget('b').properties.matchedRule.subscribe((result: any) => heard.push(result.value))
			for (const id of keys)
				runtime.getWidget(id).events.autoFilled.subscribe(() => heard.push('an Event'))
			expect(runtime.loadState(Object.fromEntries(keys.map(id => [id, saved[id]])), ignoreWatchers))
				.toEqual([])
			expect(answers(runtime))
				.toEqual(['TW', null, 'Overnight'])
			expect(heard)
				.toHaveLength(2)
			expect(heard)
				.toEqual(expect.arrayContaining(['rule:TW', ['TW', null, 'Overnight']]))
			answer(runtime, 'a')
				.set('TW')
			expect([runs, answers(runtime)])
				.toEqual([[], ['TW', null, 'Overnight']])
			answer(runtime, 'a')
				.set('JP')
			expect([runs, answers(runtime)])
				.toEqual([['b', 'c'], ['JP', 'rule:JP', 'rule:rule:JP']])
		}
	})

	it('runs watchers with the option `false`, and does the same as without it where there are none', () => {
		for (const options of [undefined, {}, { ignoreWatchers: false }]) {
			const runtime = createForm(chain())
			runtime.loadState({ a: { answer: '1' } }, options)
			expect(runs)
				.toEqual(['b', 'c'])
		}
		const plain = createWidgetPlugin('plain')
			.description(undocumented)
			.interfaces<{ state: { value: string } }>()
			.state(state => state.value({ description, validate: isText }))
			.done()
		const runtime = (createWidgetSystem({ plugins: [plain] })
			.createBlueprint({ id: 'x', type: 'plain' }) as any).createRuntime()
		const heard: unknown[] = []
		runtime.getWidget('x').state.value.subscribe((value: unknown) => heard.push(value))
		expect(runtime.loadState({ x: { value: 'loaded', other: 1 } }, ignoreWatchers)
			.map(({ code }: any) => code))
			.toEqual(['unknown-state-member'])
		expect(heard)
			.toEqual(['loaded'])
	})

	it('leaves alone what is not listed, rejected or unknown, and compares with what is there', () => {
		const runtime = createForm(chain())
		answer(runtime, 'a')
			.set('1')
		runs = []
		expect(runtime.loadState({ a: { answer: 5, other: 1 }, b: { answer: 'mine' }, x: { answer: '1' } }, ignoreWatchers)
			.map(({ code }: any) => code))
			.toEqual(['unknown-state-member', 'unknown-state-widget'])
		expect([runs, answers(runtime)])
			.toEqual([[], ['1', 'mine', 'rule:rule:1']])
		expect(runtime.getDiagnostics()
			.map(({ code }: any) => code))
			.toEqual(['invalid-state-value'])
		answer(runtime, 'b')
			.set('other')
		expect([runs, answers(runtime)])
			.toEqual([['c'], ['1', 'other', 'rule:other']])
	})

	it('runs no watcher for the values set before a `validate` that throws', () => {
		const ran: string[] = []
		const thrower = createWidgetPlugin('thrower')
			.description(undocumented)
			.interfaces<{ state: { value: string }, watchers: { follow: void } }>()
			.state(state => state.value({
				description,
				validate: (input): input is string => {
					if (input === 'throw')
						throw new Error('half way')
					return true
				},
			}))
			.watchers(watchers => watchers.follow({
				description,
				registerDeps: ({ dep }) => ({ value: dep.self.state.get('value') }),
				on: ({ deps }) => [deps.value],
				execute: ({ widget }) => {
					ran.push(widget.id)
				},
			}))
			.done()
		const runtime = (createWidgetSystem({ plugins: [group, thrower] as never })
			.createBlueprint({ id: 'root', type: 'group', slots: { items: ['x', 'y', 'z'].map(id => ({ id, type: 'thrower' })) } } as never) as any).createRuntime()
		expect(() => runtime.loadState({ x: { value: '1' }, y: { value: 'throw' }, z: { value: '1' } }, ignoreWatchers))
			.toThrow('half way')
		expect([ran, runtime.snapshotState()])
			.toEqual([[], { x: { value: '1' } }])
		runtime.getWidget('x').state.value.set('1')
		expect(ran)
			.toEqual([])
		runtime.getWidget('x').state.value.set('2')
		expect(ran)
			.toEqual(['x'])
	})

	it('leaves what resetState() goes back to as creation left it, `immediate` watchers included', () => {
		const runtime = createForm(chain('field-now', { default: 'x' }))
		const fresh = runtime.snapshotState({ includeNull: true })
		runs = []
		runtime.loadState({ a: { answer: 'TW' }, b: { answer: null } }, ignoreWatchers)
		expect(runs)
			.toEqual([])
		runtime.resetState()
		expect([runs, runtime.snapshotState({ includeNull: true })])
			.toEqual([[], fresh])
		answer(runtime, 'a')
			.set('TW')
		expect(runs)
			.toEqual(['b', 'c'])
	})

	it('records a trigger that fails as failed', () => {
		const { runtime, widget } = createBench()
		const failure = new Error('bad input')
		compute = (input) => {
			if (typeof input === 'string')
				throw failure
			return input
		}
		const ran = vi.fn()
		first = ran
		second = () => {}
		runtime.loadState({ bench: { input: 'bad' } }, ignoreWatchers)
		widget.state.input.set('worse')
		expect(ran)
			.not
			.toHaveBeenCalled()
		widget.state.input.set(1)
		expect(ran)
			.toHaveBeenCalledTimes(1)
	})

	it('inside another operation leaves the watchers alone that it had triggered', () => {
		const runtime = createForm(chain())
		onNextWrite(runtime, 'a', 'answer', () => runtime.loadState({ c: { answer: 'loaded' }, a: { note: 'n' } }, ignoreWatchers))
		answer(runtime, 'a')
			.set('TW')
		expect([runs, answers(runtime), reported])
			.toEqual([['b', 'c'], ['TW', 'rule:TW', 'rule:rule:TW'], []])
	})

	it('inside another operation that had changed the same trigger leaves it to compare what is there at its end', () => {
		for (const [loaded, expected] of [['JP', [['b', 'c'], ['JP', 'rule:JP', 'rule:rule:JP']]], [null, [[], [null, null, null]]]]) {
			const runtime = createForm(chain())
			onNextWrite(runtime, 'a', 'answer', () => runtime.loadState({ a: { answer: loaded } }, ignoreWatchers))
			answer(runtime, 'a')
				.set('TW')
			expect([runs, answers(runtime)])
				.toEqual(expected)
		}
	})

	it('inside another operation keeps only the triggers that it had changed, not the others of the same watcher', () => {
		const runtime = createForm(chain())
		// `hidden` is written back after the load: only the load has changed a trigger of `b` then.
		onNextWrite(runtime, 'b', 'hidden', () => runtime.loadState({ a: { answer: 'TW' } }, ignoreWatchers))
		runtime.getWidget('b').methods.hideAndShow()
		expect([runs, answers(runtime)])
			.toEqual([[], ['TW', null, null]])
	})

	it('inside another operation keeps every trigger that it had changed, also several of one watcher', () => {
		// `hidden` is written back after the load; the `a` that the Method's listener had set before the load is not.
		const runtime = createForm(chain())
		onNextWrite(runtime, 'b', 'hidden', () => {
			answer(runtime, 'a')
				.set('TW')
			runtime.loadState({ c: { note: 'n' }, b: { answer: 'loaded' } }, ignoreWatchers)
		})
		runtime.getWidget('b').methods.hideAndShow()
		expect([runs, answers(runtime)])
			.toEqual([['b', 'c'], ['TW', 'rule:TW', 'rule:rule:TW']])
	})

	it('inside another operation counts a trigger that was and is NaN as unchanged by that operation', () => {
		const { runtime, widget } = createBench()
		const body = vi.fn()
		first = body
		compute = input => typeof input === 'number' ? input : Number.NaN
		widget.state.input.set('no number')
		body.mockClear()
		onNextWrite(runtime, 'bench', 'input', () => runtime.loadState({ bench: { input: 3 } }, ignoreWatchers))
		widget.state.input.set('none either')
		expect([body.mock.calls, widget.properties.derived.get().value])
			.toEqual([[], 3])
	})

	it('that disposes the Runtime reports nothing', () => {
		const runtime = createForm(chain())
		onNextWrite(runtime, 'a', 'answer', () => runtime.dispose())
		runtime.loadState({ a: { answer: 'TW' } }, ignoreWatchers)
		expect([runs, reported, runtime.isDisposed])
			.toEqual([[], [], true])
	})

	it('from an Event listener and from a State subscriber', () => {
		const { runtime, widget } = createBench()
		let armed = true
		widget.events.ran.subscribe(() => {
			if (armed) {
				armed = false
				runtime.loadState({ bench: { a: 'loaded', b: 'loaded' } }, ignoreWatchers)
			}
		})
		// The Method had written `input`, which triggers both.
		widget.methods.writeAndEmit()
		expect([widget.state.a.get(), widget.state.b.get()])
			.toEqual([['a', 'from the Method'], ['b', ['a', 'from the Method']]])
		widget.state.unrelated.subscribe(() => runtime.loadState({ bench: { input: 1, a: 'loaded', b: 'loaded' } }, ignoreWatchers))
		widget.state.unrelated.set(1)
		expect([widget.state.input.get(), widget.state.a.get(), widget.state.b.get()])
			.toEqual([1, 'loaded', 'loaded'])
	})

	it('from a State inspection listener in the middle of a pass', () => {
		const { runtime, widget, onWriteOfA } = createBench()
		const names: string[] = []
		widget.events.ran.subscribe((name: string) => names.push(name))
		let armed = true
		onWriteOfA(() => {
			if (armed) {
				armed = false
				runtime.loadState({ bench: { input: 5, b: 'loaded' } }, ignoreWatchers)
			}
		})
		// `first` writes `a`: it has run, and `second` is still to.
		widget.state.input.set(1)
		expect([names, widget.state.a.get(), widget.state.b.get()])
			.toEqual([['first', 'second'], ['a', 1], ['b', ['a', 1]]])
		widget.state.input.set(5)
		expect(names)
			.toEqual(['first', 'second'])
		widget.state.input.set(6)
		expect(names)
			.toEqual(['first', 'second', 'first', 'second'])
	})

	it('counts what an inspection listener writes during the load as the load', () => {
		const runtime = createForm(chain())
		onNextWrite(runtime, 'c', 'answer', () => answer(runtime, 'a')
			.set('TW'))
		runtime.loadState({ c: { answer: 'loaded' } }, ignoreWatchers)
		expect([runs, answers(runtime)])
			.toEqual([[], ['TW', null, 'loaded']])
	})
})

describe('diagnostics', () => {
	function createReporting(initial: number): any {
		const plugin = createWidgetPlugin('reporting')
			.description(undocumented)
			.interfaces<{ state: { x: number, y: number }, watchers: { copy: void }, reasons: { negative: { readonly value: number } } }>()
			.state(state => state
				.x({ description, validate: accept, default: () => initial })
				.y({ description, validate: (value): value is number => value !== -1 }))
			.watchers(watchers => watchers.copy({
				description,
				registerDeps: ({ dep }) => ({ x: dep.self.state.get('x'), setY: dep.self.state.set('y') }),
				on: ({ deps }) => [deps.x],
				immediate: true,
				execute: ({ deps, addDiagnostic }) => {
					const x = deps.x()
					const value = x.ok ? x.value! : 0
					deps.setY(value)
					if (value < 0)
						addDiagnostic({ message: 'negative', reason: 'negative', details: { value }, path: ['x'] })
				},
			}))
			.reasons({ negative: { description, details: undocumented } })
			.done()
		return (createWidgetSystem({ plugins: [plugin] })
			.createBlueprint({ id: 'p', type: 'reporting' }) as any).createRuntime()
	}
	const location = { type: 'watcher', widgetId: 'p', name: 'copy' }

	it('of a dependency and of addDiagnostic() are in both aggregates until the next run', () => {
		const runtime = createReporting(0)
		const widget = runtime.getWidget('p')
		const changes: number[] = []
		runtime.subscribeDiagnostics((diagnostics: readonly unknown[]) => changes.push(diagnostics.length))
		widget.state.x.set(-1)
		const own = widget.getDiagnostics()
		expect(own.map((diagnostic: any) => diagnostic.code))
			.toEqual(['invalid-state-value', 'dependency-target-failed', 'invalid-watcher-result'])
		expect(own[1])
			.toMatchObject({ location, cause: own[0], related: [{ type: 'state', key: 'y' }] })
		expect(own[2])
			.toEqual({ code: 'invalid-watcher-result', location, message: 'negative', reason: 'negative', details: { value: -1 }, path: ['x'] })
		expect(own.every((diagnostic: any) => Object.isFrozen(diagnostic) && Object.isFrozen(diagnostic.location)))
			.toBe(true)
		expect(runtime.getDiagnostics())
			.toEqual(own)
		expect(changes)
			.toEqual([3])
		widget.state.x.set(1)
		expect(runtime.getDiagnostics())
			.toEqual([])
		expect(changes)
			.toEqual([3, 0])
	})

	it('of an `immediate` run are there after creation; resetState() keeps those of the last run', () => {
		const runtime = createReporting(-1)
		const codes = () => runtime.getDiagnostics()
			.map((diagnostic: any) => diagnostic.code)
		expect(codes())
			.toEqual(['invalid-state-value', 'dependency-target-failed', 'invalid-watcher-result'])
		runtime.getWidget('p').state.x.set(1)
		expect(codes())
			.toEqual([])
		runtime.resetState()
		expect(codes())
			.toEqual(['invalid-state-value'])
	})
})

describe('a Runtime whose watchers do nothing', () => {
	/** The same plugin with and without a watcher that looks at everything and only reads. */
	function createPlain(withWatcher: boolean): any {
		const plugin = createWidgetPlugin('plain')
			.description(undocumented)
			.interfaces<{ state: { a: number, b: number }, properties: { sum: number }, methods: { add: (by: number) => number }, events: { added: readonly [number] }, watchers?: never } | any>() as any
		const properties = plugin
			.state((state: any) => state
				.a({ description, validate: (value: unknown) => typeof value === 'number' && value >= 0, default: () => 1 })
				.b({ description, validate: (value: unknown) => typeof value === 'number' }))
			.properties((members: any) => members.sum({
				description,
				registerDeps: ({ dep }: any) => ({ a: dep.self.state.get('a'), b: dep.self.state.get('b') }),
				compute: ({ deps }: any) => deps.a().value + (deps.b().value ?? 0),
			}))
			.methods((members: any) => members.add({
				description,
				params: [undocumented],
				returns: undocumented,
				emits: ['added'],
				registerDeps: ({ dep }: any) => ({ a: dep.self.state.get('a'), sum: dep.self.properties.get('sum'), setA: dep.self.state.set('a'), setB: dep.self.state.set('b') }),
				validateArgs: (args: unknown[]) => typeof args[0] === 'number',
				execute: ({ args, deps, emit }: any) => {
					deps.setA(deps.a().value + args[0])
					deps.setB(deps.sum().value)
					emit.added(args[0])
					if (args[0] === 3)
						throw new Error('three')
					return deps.sum().value
				},
			}))
		const watched = withWatcher
			? properties.watchers((members: any) => members.look({
					description,
					registerDeps: ({ dep }: any) => ({ a: dep.self.state.get('a'), b: dep.self.state.get('b'), sum: dep.self.properties.get('sum') }),
					on: ({ deps }: any) => [deps.a, deps.b, deps.sum],
					execute: () => {},
				}))
			: properties
		return (createWidgetSystem({ plugins: [group, watched.events({ added: { description, payload: [undocumented] } })
			.done()] as never })
			.createBlueprint({ id: 'root', type: 'group', slots: { items: [{ id: 'p', type: 'plain' }, { id: 'q', type: 'plain' }] } } as never) as any).createRuntime()
	}

	// The generated steps cover every host operation the two Runtimes compare (a State write, also of a wrong value;
	// a Method call that writes, emits, throws or fails validation; both resets; loadState with an unknown widget, a
	// widget without State, an unknown key and a wrong value), on either widget, with an Event listener that writes another widget's State. Left out: dispose and
	// a Runtime of more than these two widgets.
	it('shows the host exactly what one without watchers shows', async () => {
		const value = fc.integer({ min: 0, max: 3 })
		const step = fc.record({
			widget: fc.constantFrom('p', 'q'),
			// What the listener of `added` writes to q's `b` when this step's Method call adds 2.
			listenerWrites: fc.integer({ min: 0, max: 4 }),
			operation: fc.oneof(
				fc.record({ kind: fc.constant('setA'), value: fc.integer({ min: -1, max: 2 }) }),
				fc.record({ kind: fc.constant('setB'), value: fc.oneof(fc.constant('text'), value) }),
				fc.record({ kind: fc.constant('add'), value: fc.oneof(fc.constant('text'), value) }),
				fc.record({ kind: fc.constant('resetWidget') }),
				fc.record({ kind: fc.constant('loadState'), a: value, b: value }),
				fc.record({ kind: fc.constant('resetState') }),
			),
		})
		type Step = typeof step extends fc.Arbitrary<infer T> ? T : never
		const record = (withWatcher: boolean, steps: readonly Step[]): string[] => {
			const runtime = createPlain(withWatcher)
			const log: string[] = []
			const note = (...entry: unknown[]): void => void log.push(JSON.stringify(entry))
			let listenerWrites = 0
			// `on` evaluates a Property when the Runtime is created. That decides, as any read before subscribing does,
			// whether the subscribers of the Property or of the State it reads are notified first.
			for (const id of ['p', 'q'])
				runtime.getWidget(id).properties.sum.get()
			for (const id of ['p', 'q']) {
				const widget = runtime.getWidget(id)
				for (const key of ['a', 'b'])
					widget.state[key].subscribe((value: unknown) => note(id, key, value, widget.properties.sum.get()))
				widget.properties.sum.subscribe((result: unknown) => note(id, 'sum', result))
				widget.methods.add.subscribeDiagnostics((diagnostics: unknown) => note(id, 'add', diagnostics))
				widget.events.added.subscribe((by: number) => {
					note(id, 'added', by, widget.state.a.get())
					if (by === 2)
						runtime.getWidget('q').state.b.set(listenerWrites)
				})
			}
			runtime.subscribeDiagnostics((diagnostics: unknown) => note('runtime', diagnostics))
			for (const { widget: id, listenerWrites: writes, operation } of steps) {
				const widget = runtime.getWidget(id)
				listenerWrites = writes
				try {
					switch (operation.kind) {
						case 'setA':
							note(widget.state.a.set(operation.value))
							break
						case 'setB':
							note(widget.state.b.set(operation.value))
							break
						case 'add':
							note(widget.methods.add(operation.value))
							break
						case 'resetWidget':
							widget.resetState()
							break
						case 'loadState':
							note(runtime.loadState({ p: { a: operation.a, b: operation.b }, q: { a: -1, ghost: 1 }, ghost: { a: 1 }, root: { a: 1 } }))
							break
						case 'resetState':
							runtime.resetState()
					}
				}
				catch (error) {
					note(String(error))
				}
				note(runtime.snapshotState({ includeNull: true }))
			}
			return log
		}
		await fc.assert(fc.property(fc.array(step, { maxLength: 60 }), (steps) => {
			expect(record(true, steps))
				.toEqual(record(false, steps))
		}))
	})
})
