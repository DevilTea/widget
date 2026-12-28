/**
 * What a `WidgetDocument` keeps of a `registerDeps` call: the result under the member that registered it, and every fact
 * the call read. `document-reuse.unit.test.ts` compares whole documents with a compile from scratch.
 */
import { describe, expect, it } from 'vitest'
import { createWidgetDocument, createWidgetPlugin, createWidgetSystem, undocumented } from './index'
import { inspectBlueprint } from './inspection'

const description = undocumented
const number = { description, validate: (input: unknown): input is number => typeof input === 'number', default: () => 0 }

describe('a reused result', () => {
	const read = (key: string) => ({ description, registerDeps: ({ dep }: any) => ({ [key]: dep.self.state.get(key) }), compute: () => 0 })
	const method = (key: string) => ({ description, validateArgs: () => true, registerDeps: ({ dep }: any) => ({ [key]: dep.self.state.get(key) }), execute: () => 0 })
	const watcher = (key: string) => ({ description, registerDeps: ({ dep }: any) => ({ [key]: dep.self.state.get(key) }), on: ({ deps }: any) => [deps[key]], execute: () => {} })
	const states = (state: any) => state.a(number)
		.b(number)
		.c(number)
		.d(number)
		.e(number)
		.f(number)
	const full = (createWidgetPlugin('full')
		.description(description)
		.interfaces<any>() as any)
		.state(states)
		.properties((p: any) => p.p1(read('a'))
			.p2(read('b')))
		.methods((m: any) => m.m1(method('c'))
			.m2(method('d')))
		.watchers((w: any) => w.w1(watcher('e'))
			.w2(watcher('f')))
		.done()
	const bare = (createWidgetPlugin('bare')
		.description(description)
		.interfaces<any>() as any)
		.state(states)
		.methods((m: any) => m.m1(method('c'))
			.m2(method('d')))
		.watchers((w: any) => w.w1(watcher('e'))
			.w2(watcher('f')))
		.done()
	const only = (createWidgetPlugin('only')
		.description(description)
		.interfaces<any>() as any)
		.state(states)
		.properties((p: any) => p.p1(read('a'))
			.p2(read('b')))
		.watchers((w: any) => w.w1(watcher('e'))
			.w2(watcher('f')))
		.done()
	const root = (createWidgetPlugin('root')
		.description(description)
		.interfaces<any>() as any).slots({ items: { description } })
		.done()
	const system = createWidgetSystem({ plugins: [root, full, bare, only] } as never) as any

	it('belongs to the member that registered it', () => {
		const document = createWidgetDocument({ system, source: { id: 'r', type: 'root', slots: { items: [{ id: 'x', type: 'full' }, { id: 'y', type: 'bare' }, { id: 'z', type: 'only' }] } } })
		const members = (blueprint: any): unknown => inspectBlueprint(blueprint).nodes.map(node => JSON.parse(JSON.stringify({ ...node, node: undefined })))
		for (const meta of [1, 2]) {
			expect(document.applyPatch([{ op: 'add', path: '/meta', value: { meta } }] as never).ok)
				.toBe(true)
			const { blueprint } = document.getSnapshot() as any
			expect(members(blueprint))
				.toEqual(members(system.createBlueprint(blueprint.source)))
		}
	})
})

describe('a member that reads several facts', () => {
	const calls: Record<string, number> = {}
	const property = (name: string, read: (context: any) => unknown[]) => ({
		description,
		registerDeps: (context: any) => {
			calls[name] = (calls[name] ?? 0) + 1
			return { [read(context)
				.join()]: context.dep.self.state.get('v') }
		},
		compute: () => 0,
	})
	const reader = (createWidgetPlugin('reader')
		.description(description)
		.interfaces<any>() as any).state((s: any) => s.v(number))
		.properties((p: any) => p
			.names(property('names', ({ blueprint }) => ['a', 'b', 'c'].map(id => blueprint.getWidget(id)?.type ?? 'none')))
			.parents(property('parents', ({ blueprint, widget }) => [blueprint.getParent(blueprint.getParent(widget))?.id, blueprint.getParent(widget).type]))
			.places(property('places', ({ blueprint, widget }) => [blueprint.getLocation(blueprint.getParent(widget))?.index, blueprint.getLocation(widget).slot])))
		.done()
	const plain = (type: string) => (createWidgetPlugin(type)
		.description(description)
		.interfaces<any>() as any).slots({ items: { description }, more: { description } })
		.done()
	const system = createWidgetSystem({ plugins: [plain('box'), plain('crate'), reader] } as never) as any
	const box = (id: string, items: unknown[] = []) => ({ id, type: 'box', slots: { items } })
	const members = (blueprint: any): unknown => (inspectBlueprint(blueprint).nodes.find(node => (node as any).properties.length > 0) as any).properties

	it.each([
		['an unrelated widget', { op: 'add', path: '/slots/items/3/meta', value: 1 }, 0],
		['the first widget it names', { op: 'replace', path: '/slots/items/0/type', value: 'crate' }, 1],
		['the second', { op: 'replace', path: '/slots/items/1/type', value: 'crate' }, 1],
		['a name nobody had', { op: 'replace', path: '/slots/items/3/id', value: 'c' }, 1],
		['a name that becomes ambiguous', { op: 'replace', path: '/slots/items/3/id', value: 'a' }, 1],
		['a name that goes away', { op: 'remove', path: '/slots/items/0' }, 1],
		['a sibling before its parent', { op: 'add', path: '/slots/items/0', value: box('new') }, 0],
	])('is called as often as needed after a patch of %s', (_name, patch, names) => {
		const document = createWidgetDocument({ system, source: box('r', [box('a'), box('b'), box('p', [{ id: 'x', type: 'reader' }]), box('d')]) as any })
		calls.names = 0
		expect(document.applyPatch([patch] as never).ok)
			.toBe(true)
		expect(calls.names)
			.toBe(names)
		const blueprint = document.getSnapshot().blueprint as any
		expect(members(blueprint))
			.toEqual(members(system.createBlueprint(blueprint.source)))
	})
	it('is called again when its parent becomes the root', () => {
		// A patch moves a class instance without copying it, so the reader keeps its source object, and only what it read tells.
		class Box {
			constructor(value: object) {
				Object.assign(this, value)
			}
		}
		const document = createWidgetDocument({ system, source: box('r', [new Box(box('p', [{ id: 'x', type: 'reader' }]))]) as any })
		calls.names = 0
		expect(document.applyPatch([{ op: 'move', from: '/slots/items/0', path: '' }] as never).ok)
			.toBe(true)
		// `names` read nothing that changed, and is reused; `parents` and `places` are not.
		expect(calls.names)
			.toBe(0)
		const blueprint = document.getSnapshot().blueprint as any
		expect(members(blueprint))
			.toEqual(members(system.createBlueprint(blueprint.source)))
	})

	it('of a widget that a patch added is reused by the patches after it', () => {
		const document = createWidgetDocument({ system, source: box('r', [box('a')]) as any })
		calls.names = 0
		for (const patch of [{ op: 'add', path: '/slots/items/-', value: { id: 'x', type: 'reader' } }, { op: 'add', path: '/meta', value: 1 }, { op: 'add', path: '/meta', value: 2 }]) {
			expect(document.applyPatch([patch] as never).ok)
				.toBe(true)
		}
		expect(calls.names)
			.toBe(1)
	})
})

describe('a result whose containers are not plain', () => {
	class Swapped<T> extends Array<T> {
		override map<U>(callback: (value: T, index: number, array: T[]) => U): U[] {
			return super.map(callback)
				.reverse()
		}
	}
	class Species<T> extends Array<T> {
		static override get [Symbol.species](): ArrayConstructor {
			return Swapped as unknown as ArrayConstructor
		}
	}
	const ordered = (target: object, keys: string[]) => new Proxy(target, { ownKeys: () => keys })
	const results: [string, (get: (key: string) => unknown) => unknown][] = [
		['an array that overrides `map`', get => Swapped.from([get('a'), get('b')])],
		['an array whose `map` builds another class', get => Species.from([get('a'), get('b')])],
		['a Proxy that lists its keys in an order of its own', get => ordered({ b: get('a'), 10: get('missing 10'), 9: get('missing 9') }, ['b', '10', '9'])],
	]
	it.each(results)('gives every revision the dependencies and diagnostics of a compile from scratch: %s', (_name, make) => {
		const plugin = (createWidgetPlugin('w')
			.description(description)
			.interfaces<any>() as any)
			.state((s: any) => s.a({ ...number, default: () => 1 })
				.b({ ...number, default: () => 2 }))
			.properties((p: any) => p.p({
				description,
				registerDeps: ({ dep }: any) => make(key => dep.self.state.get(key)),
				compute: ({ deps }: any) => Object.keys(deps)
					.map(key => deps[key]().value),
			}))
			.methods((m: any) => m.m({
				description,
				validateArgs: () => true,
				registerDeps: ({ dep }: any) => make(key => dep.widget(`no ${key}`)
					.optional().state.get('a')),
				execute: () => 0,
			}))
			.done()
		const root = (createWidgetPlugin('root')
			.description(description)
			.interfaces<any>() as any).slots({ items: { description } })
			.done()
		const system = createWidgetSystem({ plugins: [root, plugin] } as never) as any
		const document = createWidgetDocument({ system, source: { id: 'r', type: 'root', slots: { items: [{ id: 'x', type: 'w' }] } } })
		const observed = (blueprint: any): unknown => [
			blueprint.diagnostics.map((item: any) => item.message),
			(inspectBlueprint(blueprint).nodes[1] as any).properties[0].dependencies.map((item: any) => [item.path, item.reference.operation.key]),
			blueprint.status === 'valid' && blueprint.createRuntime()
				.getWidget('x').properties.p.get(),
		]
		for (const meta of [1, 2, 3]) {
			expect(document.applyPatch([{ op: 'add', path: '/meta', value: meta }]).ok)
				.toBe(true)
			const { blueprint } = document.getSnapshot() as any
			expect(observed(blueprint))
				.toEqual(observed(system.createBlueprint(blueprint.source)))
		}
	})
})

describe('what a later compile gets', () => {
	const ordered = (target: object, keys: string[]) => new Proxy(target, { ownKeys: () => keys })
	const messagesOf = (blueprint: any): string[] => blueprint.diagnostics.map((item: any) => item.message)

	function documentOf(add: (plugin: any) => any) {
		const plugin = add((createWidgetPlugin('w')
			.description(description)
			.interfaces<any>() as any)
			.state((s: any) => s.a({ ...number, default: () => 1 })
				.b({ ...number, default: () => 1 })))
			.done()
		const root = (createWidgetPlugin('root')
			.description(description)
			.interfaces<any>() as any).slots({ items: { description } })
			.done()
		const system = createWidgetSystem({ plugins: [root, plugin] } as never) as any
		// A patch of `/meta` replaces the root's object, and leaves the parent of `x` as it was.
		const document = createWidgetDocument({ system, source: { id: 'r', type: 'root', slots: { items: [{ id: 'parent', type: 'root', slots: { items: [{ id: 'x', type: 'w' }] } }] } } })
		let meta = 0
		return {
			scratch: () => system.createBlueprint((document.getSnapshot() as any).blueprint.source) as any,
			patched: () => {
				expect(document.applyPatch([{ op: 'add', path: '/meta', value: ++meta }]).ok)
					.toBe(true)
				return (document.getSnapshot() as any).blueprint
			},
		}
	}
	it('lists the diagnostics of a Method in the order of a compile from scratch', () => {
		const make = ({ dep }: any) => ordered({ b: dep.self.state.get('a'), 10: dep.widget('no 10').state.get('a'), 9: dep.widget('no 9').state.get('a') }, ['b', '10', '9'])
		const { patched, scratch } = documentOf(plugin => plugin.methods((m: any) => m.m({ description, validateArgs: () => true, registerDeps: make, execute: () => 0 })))
		const messages = messagesOf(patched())
		expect(messages)
			.toHaveLength(2)
		expect(messages)
			.toEqual(messagesOf(scratch()))
	})

	it.each([
		['getParent', 99, 101],
		['getWidget', 99, 101],
		['getLocation', 49, 51],
	] as const)('comes from a new call when the earlier one asked %s too often to record', (method, few, many) => {
		const callsAfterPatches = (reads: number): number => {
			let calls = 0
			const { patched } = documentOf(plugin => plugin.properties((p: any) => p.p({
				description,
				registerDeps: ({ blueprint, widget, dep }: any) => {
					calls++
					for (let read = 0; read < reads; read++)
						blueprint[method](method === 'getWidget' ? 'x' : widget)
					return { a: dep.self.state.get('a') }
				},
				compute: ({ deps }: any) => deps.a().value,
			})))
			for (let revision = 0; revision < 3; revision++) {
				expect(patched()
					.createRuntime()
					.getWidget('x').properties.p.get())
					.toEqual({ ok: true, value: 1 })
			}
			return calls
		}
		expect([callsAfterPatches(few), callsAfterPatches(many)])
			.toEqual([1, 4])
	})

	it('keeps the length of an array that ends in a hole', () => {
		const { patched, scratch } = documentOf(plugin => plugin.properties((p: any) => p.p({
			description,
			registerDeps: ({ dep }: any) => {
				const list = [dep.self.state.get('a')]
				list.length = 3
				return list
			},
			compute: ({ deps }: any) => [deps.length, 1 in deps],
		})))
		for (const blueprint of [patched(), patched(), scratch()]) {
			expect(blueprint.createRuntime()
				.getWidget('x').properties.p.get())
				.toEqual({ ok: true, value: [3, false] })
		}
	})
})

describe('a source that answers a new object each time', () => {
	it('is called again when `validate` answers otherwise about a child of an unchanged widget', () => {
		const known = new Set<string>()
		const item = (createWidgetPlugin('item')
			.description(description)
			.interfaces<any>() as any)
			.config({
				description,
				raw: { fields: { field: { description } } },
				resolved: { fields: { field: { description } } },
				validate: (input: any) => input === null || known.has(input.field),
				resolve: (raw: any) => ({ field: raw?.field ?? 'fallback' }),
			})
			.state((s: any) => s.name(number)
				.fallback(number))
			.done()
		const box = (createWidgetPlugin('box')
			.description(description)
			.interfaces<any>() as any)
			.slots({ items: { description } })
			.properties((p: any) => p.fields({
				description,
				registerDeps: ({ widget, blueprint, dep }: any) => blueprint.getChildrenAt(widget, 'items')
					.filter((child: any) => child.type === 'item')
					.map((child: any) => dep.widget(child.id).state.get(child.config.field)),
				compute: () => 0,
			}))
			.done()
		const system = createWidgetSystem({ plugins: [box, item] } as never) as any
		const wrapped = (value: unknown): unknown => typeof value !== 'object' || value === null
			? value
			: new Proxy(value, {
					getOwnPropertyDescriptor(target, key) {
						const own = Reflect.getOwnPropertyDescriptor(target, key)
						return own?.configurable ? { ...own, value: wrapped(own.value) } : own
					},
				})
		const inner = wrapped({ id: 'p', type: 'box', slots: { items: [{ id: 'x', type: 'item', config: { field: 'name' } }] } })
		const document = createWidgetDocument({ system, source: { id: 'r', type: 'box', slots: { items: [inner] } } as any })
		known.add('name')
		expect(document.applyPatch([{ op: 'add', path: '/meta', value: 1 }] as never).ok)
			.toBe(true)
		const { blueprint } = document.getSnapshot() as any
		const targets = (compiled: any): unknown => inspectBlueprint(compiled).nodes
			.flatMap(node => (node as any).properties.flatMap((property: any) => property.dependencies.map((dependency: any) => dependency.reference.operation.key)))
		expect(targets(blueprint))
			.toEqual(['name'])
		expect(targets(system.createBlueprint(blueprint.source)))
			.toEqual(['name'])
	})
})
