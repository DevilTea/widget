/**
 * What a `WidgetDocument` keeps of a `registerDeps` call: the result under the member that registered it, every fact the
 * call read, and for a watcher's `on` a copy that it cannot tell from the original. `document-reuse.unit.test.ts` compares
 * whole documents with a compile from scratch.
 */
import { describe, expect, it } from 'vitest'
import { isDepExpression } from './dep'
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

describe('the deps that `on` gets on a reuse', () => {
	function signature(root: unknown): unknown {
		const ids = new Map<unknown, number>()
		const walk = (value: any): unknown => {
			if (ids.has(value))
				return `#${ids.get(value)}`
			ids.set(value, ids.size)
			if (isDepExpression(value))
				return 'dep'
			return [Object.getPrototypeOf(value) === Object.prototype ? 'object' : Object.getPrototypeOf(value) === null ? 'null' : 'array', Object.isExtensible(value), Reflect.ownKeys(value)
				.map((key) => {
					const { value: member, ...attributes } = Object.getOwnPropertyDescriptor(value, key)!
					return [String(key), attributes, typeof member === 'object' ? walk(member) : member]
				})]
		}
		return walk(root)
	}
	type Dep = (key: string) => unknown
	it.each<[string, (d: Dep) => any, (deps: any) => unknown]>([
		['a frozen result', d => Object.freeze({ a: d('a'), l: Object.freeze([d('b'), d('c')]) }), deps => deps.a],
		['an object without a prototype', d => Object.assign(Object.create(null), { a: d('a') }), deps => deps.a],
		['a key named __proto__', d => ({ a: d('a'), ['__proto__']: d('b') }), deps => deps.a],
		['an array that ends in a hole', d => Object.assign([d('a')], { length: 3 }), deps => deps[0]],
		['properties that are read-only or hidden', d => Object.defineProperties({ a: d('a') }, { r: { value: d('b'), enumerable: true }, h: { value: d('c'), writable: true, configurable: true }, s: { value: d('c'), writable: true, enumerable: true } }), deps => deps.a],
		['one container in two places', d => ((l: unknown[]) => ({ x: l, y: l }))([d('a')]), deps => deps.x[0]],
	])('are like the original: %s', (_name, make, pick) => {
		const seen: unknown[] = []
		let calls = 0
		const plugin = (createWidgetPlugin('w')
			.description(description)
			.interfaces<any>() as any).state((s: any) => s.a(number)
			.b(number)
			.c(number))
			.watchers((w: any) => w.w({ description, registerDeps: ({ dep }: any) => {
				calls++
				return make(key => dep.self.state.get(key))
			}, on: ({ deps }: any) => {
				seen.push(signature(deps))
				return [pick(deps)]
			}, execute: () => {} }))
			.done()
		const root = (createWidgetPlugin('root')
			.description(description)
			.interfaces<any>() as any).slots({ items: { description } })
			.done()
		const document = createWidgetDocument({ system: createWidgetSystem({ plugins: [root, plugin] } as never) as any, source: { id: 'r', type: 'root', slots: { items: [{ id: 'x', type: 'w' }] } } })
		for (const meta of [1, 2]) {
			expect(document.applyPatch([{ op: 'add', path: '/meta', value: { meta } }] as never).ok)
				.toBe(true)
		}
		expect(calls)
			.toBe(1)
		expect(seen)
			.toEqual([seen[0], seen[0], seen[0]])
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
				.b({ ...number, default: () => 1 })
				.runs({ ...number, default: () => 0 })))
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
	function watching(registerDeps: (context: any) => unknown, on: (context: any) => unknown) {
		const calls = { registerDeps: 0 }
		const document = documentOf(plugin => plugin.watchers((w: any) => w.w({
			description,
			registerDeps: (context: any) => {
				calls.registerDeps++
				return registerDeps(context)
			},
			on,
			execute: ({ deps }: any) => deps.set(deps.runs().value + 1),
		})))
		return { ...document, calls }
	}
	/** How often the watcher ran after a write of `a` and one of `b`. */
	const runsOf = (blueprint: any): unknown => {
		const widget = blueprint.createRuntime()
			.getWidget('x')
		widget.state.a.set(5)
		widget.state.b.set(5)
		return widget.state.runs.get()
	}
	const own = (dep: any) => ({ runs: dep.self.state.get('runs'), set: dep.self.state.set('runs') })

	it('lists the diagnostics of a Method and of a watcher in the order of a compile from scratch', () => {
		const make = ({ dep }: any) => ordered({ b: dep.self.state.get('a'), 10: dep.widget('no 10').state.get('a'), 9: dep.widget('no 9').state.get('a') }, ['b', '10', '9'])
		for (const { patched, scratch } of [
			documentOf(plugin => plugin.methods((m: any) => m.m({ description, validateArgs: () => true, registerDeps: make, execute: () => 0 }))),
			watching(make, ({ deps }) => [deps.b]),
		]) {
			const messages = messagesOf(patched())
			expect(messages)
				.toHaveLength(2)
			expect(messages)
				.toEqual(messagesOf(scratch()))
		}
	})

	it('gives `on` expressions without what the `on` of an earlier compile wrote on them', () => {
		const { patched, scratch, calls } = watching(
			({ dep }) => {
				const a = dep.self.state.get('a')
				return { first: a, list: [a, dep.self.state.get('b')], ...own(dep) }
			},
			({ deps }) => {
				deps.first.picked = true
				expect(deps.list[0])
					.toBe(deps.first)
				const rest = deps.list.filter((read: any) => !('picked' in read))
				for (const read of rest)
					read.picked = true
				return [deps.first, ...rest]
			},
		)
		for (let revision = 0; revision < 3; revision++) {
			expect(runsOf(patched()))
				.toBe(2)
		}
		expect(calls.registerDeps)
			.toBe(1)
		expect(runsOf(scratch()))
			.toBe(2)
	})

	it('gives `on` what `registerDeps` itself wrote on an expression', () => {
		const { patched } = watching(
			({ dep }) => ({ list: [Object.assign(dep.self.state.get('a'), { trigger: true }), dep.self.state.get('b')], ...own(dep) }),
			({ deps }) => deps.list.filter((read: any) => read.trigger),
		)
		const frozen = watching(
			({ dep }) => ({ list: [Object.freeze(dep.self.state.get('a')), dep.self.state.get('b')], ...own(dep) }),
			({ deps }) => deps.list.filter((read: any) => Object.isFrozen(read)),
		)
		for (let revision = 0; revision < 3; revision++) {
			expect(runsOf(patched()))
				.toBe(1)
			expect(runsOf(frozen.patched()))
				.toBe(1)
		}
	})

	it.each<[string, (read: any) => void, (read: any) => boolean]>([
		['own `validate`', (read) => {
			read.validate = () => read
		}, read => read.validate(() => true) === read],
		['prototype', read => Object.setPrototypeOf(read, { mark: true }), read => read.mark],
		['read-only `validate`', read => Object.defineProperty(read, 'validate', { writable: false }), read => !Object.getOwnPropertyDescriptor(read, 'validate')!.writable],
		['hidden `validate`', read => Object.defineProperty(read, 'validate', { enumerable: false }), read => !Object.keys(read)
			.includes('validate')],
		['fixed `validate`', read => Object.defineProperty(read, 'validate', { configurable: false }), read => !Object.getOwnPropertyDescriptor(read, 'validate')!.configurable],
		['closed set of keys', read => Object.preventExtensions(read), read => !Object.isExtensible(read)],
	])('gives `on` an expression with the %s that `registerDeps` gave it', (_name, change, isChanged) => {
		const { patched } = watching(
			({ dep }) => {
				const a = dep.self.state.get('a')
				change(a)
				return { list: [a, dep.self.state.get('b')], ...own(dep) }
			},
			({ deps }) => deps.list.filter(isChanged),
		)
		for (let revision = 0; revision < 3; revision++) {
			expect(runsOf(patched()))
				.toBe(1)
		}
	})

	it('gives `on` an expression without `validate` for what cannot be read', () => {
		const { patched } = watching(
			({ dep }) => ({ a: dep.self.state.get('a'), ...own(dep) }),
			({ deps }) => 'validate' in deps.set ? [] : [deps.a],
		)
		for (let revision = 0; revision < 3; revision++) {
			expect(runsOf(patched()))
				.toBe(1)
		}
	})

	it.each([
		['getParent', 99, 101],
		['getWidget', 99, 101],
		['getLocation', 49, 51],
	] as const)('comes from a new call when the earlier one asked %s too often to record', (method, few, many) => {
		const callsAfterPatches = (reads: number): number => {
			const { patched, calls } = watching(
				({ blueprint, widget, dep }) => {
					for (let read = 0; read < reads; read++)
						blueprint[method](method === 'getWidget' ? 'x' : widget)
					return { a: dep.self.state.get('a'), ...own(dep) }
				},
				({ deps }) => [deps.a],
			)
			for (let revision = 0; revision < 3; revision++) {
				expect(runsOf(patched()))
					.toBe(1)
			}
			return calls.registerDeps
		}
		expect([callsAfterPatches(few), callsAfterPatches(many)])
			.toEqual([1, 4])
	})

	it('gives `on` a Proxy that answers keys it does not list', () => {
		const { patched } = watching(
			({ dep }) => new Proxy({ all: dep.self.state.get('a'), ...own(dep) } as Record<string, unknown>, { get: (target, key) => target[key as string] ?? target.all }),
			({ deps }) => [deps.anything],
		)
		for (let revision = 0; revision < 3; revision++) {
			expect(runsOf(patched()))
				.toBe(1)
		}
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
