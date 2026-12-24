/**
 * The shape of the member surfaces of a RuntimeWidget: a State, a Property and a Method surface carry their functions
 * as own enumerable data properties, in a fixed order, and every one of them works when it is taken off its surface
 * (destructured, or stored and called later), since none of them depends on `this`. Each member of each Runtime has
 * functions of its own.
 */

import type { WidgetInterfaces } from '../index'
import { describe, expect, it } from 'vitest'
import { createWidgetPlugin, createWidgetSystem, undocumented } from '../index'

interface ShapeInterfaces extends WidgetInterfaces {
	state: { count: number, other: number }
	properties: { doubled: number, tripled: number }
	methods: { add: (amount: number) => number, reset: () => null }
}

const isNumber = (input: unknown): input is number => typeof input === 'number'

const shape = createWidgetPlugin('shape')
	.description(undocumented)
	.interfaces<ShapeInterfaces>()
	.state(state => state
		.count({ description: undocumented, validate: (input, { addDiagnostic }) => {
			if (input === -1)
				addDiagnostic({ message: 'minus one' })
			return isNumber(input)
		}, default: () => 1 })
		.other({ description: undocumented, validate: isNumber, default: () => 0 }))
	.properties(properties => properties
		.doubled({
			description: undocumented,
			registerDeps: ({ dep }) => ({ count: dep.self.state.get('count') }),
			compute: ({ deps }) => {
				const count = deps.count()
				return count.ok && count.value !== null ? count.value * 2 : 0
			},
		})
		.tripled({ description: undocumented, compute: () => 3 }))
	.methods(methods => methods
		.add({
			description: undocumented,
			params: [undocumented],
			returns: undocumented,
			validateArgs: (args): args is [number] => args.length === 1 && isNumber(args[0]),
			registerDeps: ({ dep }) => ({ count: dep.self.state.get('count'), set: dep.self.state.set('count') }),
			execute: ({ args: [amount], deps }) => {
				const count = deps.count()
				const next = (count.ok && count.value !== null ? count.value : 0) + amount
				deps.set(next)
				return next
			},
		})
		.reset({ description: undocumented, validateArgs: (args): args is [] => args.length === 0, execute: () => null }))
	.done()

const system = createWidgetSystem({ plugins: [shape] })
const compiled = system.createBlueprint({ id: 'root', type: 'shape' })
if (compiled.status !== 'valid')
	throw new Error('fixture setup error: expected a valid Blueprint')
const blueprint = compiled

function rootOf(runtime: ReturnType<typeof blueprint.createRuntime>) {
	const widget = runtime.getWidget('root')
	if (widget === null)
		throw new Error('fixture setup error: expected the root widget')
	return widget
}

/** Every own key of `surface` with what its property is: `value:<typeof>` with its flags, or `accessor`. */
function describeOwn(surface: object): string[] {
	return Reflect.ownKeys(surface)
		.map((key) => {
			const descriptor = Object.getOwnPropertyDescriptor(surface, key)!
			if (!('value' in descriptor))
				return `${String(key)}: accessor`
			return `${String(key)}: ${typeof descriptor.value}${descriptor.enumerable ? ' enumerable' : ''}${descriptor.writable ? ' writable' : ''}${descriptor.configurable ? ' configurable' : ''}`
		})
}

describe('member surfaces', () => {
	it('carry their functions as own enumerable data properties, in a fixed order', () => {
		const widget = rootOf(blueprint.createRuntime())
		const data = 'function enumerable writable configurable'
		expect(describeOwn(widget.state.count))
			.toEqual([`get: ${data}`, `set: ${data}`, `subscribe: ${data}`, `getDiagnostics: ${data}`, `subscribeDiagnostics: ${data}`])
		expect(Object.getPrototypeOf(widget.state.count))
			.toBe(Object.prototype)
		expect(describeOwn(widget.properties.doubled))
			.toEqual([`get: ${data}`, `subscribe: ${data}`, `getDiagnostics: ${data}`, `subscribeDiagnostics: ${data}`])
		expect(Object.getPrototypeOf(widget.properties.doubled))
			.toBe(Object.prototype)
		expect(typeof widget.methods.add)
			.toBe('function')
		expect(describeOwn(widget.methods.add)
			.filter(entry => !entry.startsWith('length:') && !entry.startsWith('name:')))
			.toEqual([`getDiagnostics: ${data}`, `subscribeDiagnostics: ${data}`])
		expect(Object.getPrototypeOf(widget.methods.add))
			.toBe(Function.prototype)
	})

	it('give every member of every Runtime functions of its own', () => {
		const first = rootOf(blueprint.createRuntime())
		const second = rootOf(blueprint.createRuntime())
		const functions = [first, second].flatMap(widget => [
			...Object.values(widget.state.count),
			...Object.values(widget.state.other),
			...Object.values(widget.properties.doubled),
			...Object.values(widget.properties.tripled),
			widget.methods.add,
			...Object.values(widget.methods.add),
			widget.methods.reset,
			...Object.values(widget.methods.reset),
		])
		expect(new Set(functions).size)
			.toBe(functions.length)
	})

	it('work when taken off their surface: State', () => {
		const runtime = blueprint.createRuntime()
		const { get, set, subscribe, getDiagnostics, subscribeDiagnostics } = rootOf(runtime).state.count
		const values: unknown[] = []
		const diagnostics: unknown[] = []
		const unsubscribe = subscribe(value => values.push(value))
		const unsubscribeDiagnostics = subscribeDiagnostics(snapshot => diagnostics.push(snapshot.length))
		expect(get())
			.toBe(1)
		expect(set(5))
			.toEqual({ ok: true, value: 5 })
		expect(set(-1).ok)
			.toBe(false)
		expect(getDiagnostics()
			.map(diagnostic => diagnostic.message))
			.toEqual(['minus one'])
		expect(get())
			.toBe(5)
		unsubscribe()
		unsubscribeDiagnostics()
		expect(set(6).ok)
			.toBe(true)
		expect(values)
			.toEqual([5])
		expect(diagnostics)
			.toEqual([1])
	})

	it('work when taken off their surface: Property', () => {
		const runtime = blueprint.createRuntime()
		const widget = rootOf(runtime)
		const { get, subscribe, getDiagnostics, subscribeDiagnostics } = widget.properties.doubled
		const results: unknown[] = []
		const unsubscribe = subscribe(result => results.push(result))
		const unsubscribeDiagnostics = subscribeDiagnostics(() => {})
		expect(get())
			.toEqual({ ok: true, value: 2 })
		widget.state.count.set(4)
		expect(get())
			.toEqual({ ok: true, value: 8 })
		expect(getDiagnostics())
			.toEqual([])
		unsubscribe()
		unsubscribeDiagnostics()
		expect(results)
			.toEqual([{ ok: true, value: 8 }])
	})

	it('work when taken off their surface: Method', () => {
		const runtime = blueprint.createRuntime()
		const widget = rootOf(runtime)
		const add = widget.methods.add
		const { getDiagnostics, subscribeDiagnostics } = add
		const diagnostics: number[] = []
		const unsubscribe = subscribeDiagnostics(snapshot => diagnostics.push(snapshot.length))
		expect(add(2))
			.toEqual({ ok: true, value: 3 })
		expect((add as unknown as (...args: unknown[]) => { ok: boolean })('x').ok)
			.toBe(false)
		expect(getDiagnostics())
			.toHaveLength(1)
		unsubscribe()
		expect(diagnostics)
			.toEqual([1])
		expect(widget.state.count.get())
			.toBe(3)
	})
})
