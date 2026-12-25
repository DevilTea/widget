/** What a `registerDeps` may return and what its context answers, at the edges the other suites do not reach. */
import { describe, expect, it } from 'vitest'
import { createWidgetPlugin, createWidgetSystem, undocumented } from './index'

const description = undocumented
const number = { description, validate: (input: unknown) => typeof input === 'number', default: () => 0 }
function plugin(type: string) {
	return createWidgetPlugin(type)
		.description(description)
		.interfaces<any>() as any
}
const systemOf = (...plugins: unknown[]) => createWidgetSystem({ plugins } as never) as any

describe('an async registerDeps', () => {
	const registerDeps = async ({ dep }: any) => ({ v: dep.self.state.get('v') })
	const base = () => plugin('w')
		.state((s: any) => s.v(number))
	it.each([
		['Property', base()
			.properties((p: any) => p.p({ description, registerDeps, compute: () => 0 }))],
		['Method', base()
			.methods((m: any) => m.p({ description, validateArgs: () => true, registerDeps, execute: () => 0 }))],
		['Watcher', base()
			.watchers((w: any) => w.p({ description, registerDeps, on: ({ deps }: any) => [deps.v], execute: () => {} }))],
	])('of a %s is refused, and the error says so', (kind, built) => {
		expect(() => systemOf(built.done())
			.createBlueprint({ id: 'x', type: 'w' }))
			.toThrow(new RegExp(`${kind} "p"'s registerDeps returned a thenable`))
	})
})

describe('the context', () => {
	it('answers null for an id that two widgets have', () => {
		const asked: unknown[] = []
		const built = plugin('w')
			.slots({ items: { description } })
			.properties((p: any) => p.p({ description, registerDeps: ({ blueprint }: any) => {
				asked.push(blueprint.getWidget('twice'))
				return {}
			}, compute: () => 0 }))
			.done()
		systemOf(built)
			.createBlueprint({ id: 'r', type: 'w', slots: { items: [{ id: 'twice', type: 'w' }, { id: 'twice', type: 'w' }] } })
		expect(asked)
			.toEqual([null, null, null])
	})

	it('reaches the root through dep.root', () => {
		const built = plugin('w')
			.slots({ items: { description } })
			.state((s: any) => s.v(number))
			.properties((p: any) => p.p({ description, registerDeps: ({ dep }: any) => ({ v: dep.root.state.get('v') }), compute: ({ deps }: any) => deps.v().value }))
			.done()
		const runtime = systemOf(built)
			.createBlueprint({ id: 'r', type: 'w', slots: { items: [{ id: 'c', type: 'w' }] } })
			.createRuntime()
		runtime.getWidget('r').state.v.set(7)
		expect(runtime.getWidget('c').properties.p.get())
			.toEqual({ ok: true, value: 7 })
	})
})

describe('a Property that invokes a Method that writes', () => {
	it('is reported, and no other Property is', () => {
		const pure = plugin('pure')
			.slots({ items: { description } })
			.methods((m: any) => m.pure({ description, validateArgs: () => true, execute: () => 0 }))
			.done()
		const reader = plugin('reader')
			.properties((p: any) => p.q({ description, registerDeps: ({ dep }: any) => ({ m: dep.parent.methods.invoke('pure') }), compute: () => 0 }))
			.done()
		const writer = plugin('writer')
			.state((s: any) => s.v(number))
			.properties((p: any) => p.p({ description, registerDeps: ({ dep }: any) => ({ m: dep.self.methods.invoke('write') }), compute: () => 0 }))
			.methods((m: any) => m.write({ description, validateArgs: () => true, registerDeps: ({ dep }: any) => ({ s: dep.self.state.set('v') }), execute: () => 0 }))
			.done()
		const blueprint = systemOf(pure, reader, writer)
			.createBlueprint({ id: 'r', type: 'pure', slots: { items: [{ id: 'a', type: 'reader' }, { id: 'b', type: 'writer' }] } })
		expect(blueprint.diagnostics.map((item: any) => [item.code, /"(\w+)"/.exec(item.message)?.[1]]))
			.toEqual([['property-dependency-has-side-effects', 'p']])
	})
})
