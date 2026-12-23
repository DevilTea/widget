/** The compile-time rules of watchers: their triggers, one writer per State, no cycle, one order. */
import type { WidgetChild, WidgetInterfaces } from '../types'
import { describe, expect, it } from 'vitest'
import { createWidgetPlugin, createWidgetSystem, undocumented } from '../index'
import { inspectBlueprint } from '../inspection'

const description = undocumented
const accept = (_input: unknown): _input is any => true

/** The watcher under test: built from loose parts, since most cases are type errors by design. */
interface Parts {
	readonly registerDeps: (ctx: any) => any
	readonly on: (ctx: any) => any
	readonly execute?: (ctx: any) => unknown
}

interface PairInterfaces extends WidgetInterfaces {
	state: { x: number, y: number, z: number }
	properties: { px: number, viaMethod: number }
	methods: { setX: () => void, setXToo: () => void, readX: () => number }
	watchers: { w1: void, w2: void }
}

const idle: Parts = { registerDeps: ({ dep }) => ({ z: dep.self.state.get('z') }), on: ({ deps }) => [deps.z] }

function pair(w1: Parts, w2: Parts = idle): any {
	const plugin = createWidgetPlugin('pair')
		.description(undocumented)
		.interfaces<PairInterfaces>()
		.state(state => state
			.x({ description, validate: accept, default: () => 0 })
			.y({ description, validate: accept, default: () => 0 })
			.z({ description, validate: accept, default: () => 0 }))
		.properties(properties => properties
			.px({ description, registerDeps: ({ dep }) => ({ x: dep.self.state.get('x') }), compute: () => 0 })
			.viaMethod({ description, registerDeps: ({ dep }) => ({ read: dep.self.methods.invoke('readX') }), compute: () => 0 }))
		.methods(methods => methods
			.setX({ description, registerDeps: ({ dep }) => ({ x: dep.self.state.set('x') }), validateArgs: accept, execute: () => {} })
			.setXToo({ description, registerDeps: ({ dep }) => ({ x: dep.self.methods.invoke('setX') }), validateArgs: accept, execute: () => {} })
			.readX({ description, returns: undocumented, registerDeps: ({ dep }) => ({ x: dep.self.state.get('x') }), validateArgs: accept, execute: () => 0 }))
		.watchers(watchers => watchers
			.w1({ description, execute: () => {}, ...w1 } as never)
			.w2({ description, execute: () => {}, ...w2 } as never))
		.done()
	return createWidgetSystem({ plugins: [plugin] })
		.createBlueprint({ id: 'p', type: 'pair' })
}

const codes = (blueprint: any): string[] => blueprint.diagnostics.map((diagnostic: any) => `${diagnostic.code}@${diagnostic.location.name}`)

describe('one writer per State among the watchers', () => {
	const writesXThrough = (method: string): Parts => ({
		registerDeps: ({ dep }) => ({ z: dep.self.state.get('z'), run: dep.self.methods.invoke(method) }),
		on: ({ deps }) => [deps.z],
	})

	it('reports the later writer, whichever Methods the writes go through', () => {
		const blueprint = pair(writesXThrough('setX'), writesXThrough('setXToo'))
		expect(blueprint.status)
			.toBe('invalid')
		expect(blueprint.diagnostics)
			.toEqual([{
				code: 'watcher-write-conflict',
				location: { type: 'watcher', node: blueprint.root, name: 'w2' },
				related: [{ type: 'watcher', node: blueprint.root, name: 'w1' }],
				message: expect.stringMatching(/"w2".*State "x".*widget "p".*"w1"/),
			}])
		expect(Object.isFrozen(blueprint.diagnostics[0].related[0]))
			.toBe(true)
	})

	it('counts one watcher that writes a State in several ways once', () => {
		const several: Parts = {
			registerDeps: ({ dep }) => ({ z: dep.self.state.get('z'), a: dep.self.state.set('x'), b: dep.self.methods.invoke('setX'), c: dep.self.methods.invoke('setXToo') }),
			on: ({ deps }) => [deps.z],
		}
		expect(codes(pair(several)))
			.toEqual([])
		expect(codes(pair(writesXThrough('setX'), several)))
			.toEqual(['watcher-write-conflict@w2'])
	})
})

describe('no watcher triggers itself', () => {
	const writesXOn = (read: (dep: any) => unknown): Parts => ({
		registerDeps: ({ dep }) => ({ read: read(dep), run: dep.self.methods.invoke('setXToo') }),
		on: ({ deps }) => [deps.read],
	})

	it.each([
		['directly', (dep: any) => dep.self.state.get('x')],
		['through a Property', (dep: any) => dep.self.properties.get('px')],
		['through a read-only Method of a Property', (dep: any) => dep.self.properties.get('viaMethod')],
	])('%s', (_name, read) => {
		expect(codes(pair(writesXOn(read))))
			.toEqual(['watcher-cycle@w1'])
	})

	it('may read what it writes when `on` does not pick it', () => {
		expect(codes(pair({
			registerDeps: ({ dep }) => ({ z: dep.self.state.get('z'), x: dep.self.state.get('x'), px: dep.self.properties.get('px'), run: dep.self.methods.invoke('setX') }),
			on: ({ deps }) => [deps.z],
		})))
			.toEqual([])
	})

	it('describes the way back to its own trigger', () => {
		const blueprint = pair({
			registerDeps: ({ dep }) => ({ through: dep.self.properties.get('viaMethod'), direct: dep.self.state.get('x'), run: dep.self.methods.invoke('setX') }),
			on: ({ deps }) => [deps.through],
		})
		expect(blueprint.diagnostics.map((diagnostic: any) => diagnostic.message))
			.toEqual(['Watcher "w1" writes what its own "on" depends on:\n  p.w1 reads p.x (on -> Property p.viaMethod -> Method p.readX) <- p.w1 writes it'])
	})
})

describe('no cycle between watchers', () => {
	it('carries the path: each State, who reads it and how, and who writes it', () => {
		const blueprint = pair(
			{ registerDeps: ({ dep }) => ({ y: dep.self.state.get('y'), run: dep.self.methods.invoke('setXToo') }), on: ({ deps }) => [deps.y] },
			{ registerDeps: ({ dep }) => ({ z: dep.self.state.get('z'), read: dep.self.methods.invoke('readX'), y: dep.self.state.set('y') }), on: ({ deps }) => [deps.z] },
		)
		expect(blueprint.status)
			.toBe('invalid')
		expect(codes(blueprint))
			.toEqual(['watcher-cycle@w1', 'watcher-cycle@w2'])
		const node = blueprint.root
		const [w1, w2] = ['w1', 'w2'].map(name => ({ type: 'watcher', node, name }))
		expect(blueprint.diagnostics[0].cycle)
			.toEqual([
				{ reader: w1, read: 'on', through: [], state: { node, key: 'y' }, writer: w2 },
				{ reader: w2, read: 'registerDeps', through: [{ type: 'method', node, name: 'readX' }], state: { node, key: 'x' }, writer: w1 },
			])
		expect(blueprint.diagnostics[0].message)
			.toBe('Watchers depend on each other in a cycle:\n  p.w1 reads p.y (on) <- p.w2 writes it\n  p.w2 reads p.x (registerDeps -> Method p.readX) <- p.w1 writes it')
		const visit = (value: any): void => {
			if (typeof value !== 'object' || value === null || value === node)
				return
			expect(Object.isFrozen(value))
				.toBe(true)
			Object.values(value)
				.forEach(visit)
		}
		blueprint.diagnostics.forEach(visit)
	})

	/** Widgets whose watcher writes its own \`v\` from the \`v\` of the widgets it is configured with. */
	function linked(items: readonly { readonly id: string, readonly config: readonly string[] }[]): any {
		const group = createWidgetPlugin('group')
			.description(undocumented)
			.interfaces<{ slots: { items: WidgetChild } }>()
			.slots({ items: { description } })
			.done()
		const link = createWidgetPlugin('link')
			.description(undocumented)
			.interfaces<{ config: { raw: readonly string[], resolved: readonly string[] }, state: { v: number }, watchers: { w: void } }>()
			.config({ description, validate: accept, resolve: raw => raw ?? [] })
			.state(state => state.v({ description, validate: accept }))
			.watchers(watchers => watchers.w({
				description,
				registerDeps: ({ dep, config }) => ({ from: config.map(id => dep.widget(id).state.get('v')), v: dep.self.state.set('v') }),
				on: ({ deps }) => [deps.from],
				execute: () => {},
			}))
			.done()
		return createWidgetSystem({ plugins: [group, link] })
			.createBlueprint({ id: 'root', type: 'group', slots: { items: items.map(item => ({ type: 'link', ...item })) } } as never)
	}
	const expectClosed = (diagnostic: any): void => {
		const { cycle, location } = diagnostic
		expect(cycle.some((step: any) => step.reader.node === location.node))
			.toBe(true)
		cycle.forEach((step: any, index: number) => expect(step.writer.node)
			.toBe(cycle[(index + 1) % cycle.length].reader.node))
	}
	const names = Array.from({ length: 40 }, (_, index) => `f${index}`)

	it('gives every watcher a cycle it is on, when many cycles share one watcher', () => {
		const { diagnostics } = linked([{ id: 'hub', config: names }, ...names.map(id => ({ id, config: ['hub'] }))])
		expect(diagnostics)
			.toHaveLength(41)
		for (const diagnostic of diagnostics) {
			expect(diagnostic.cycle)
				.toHaveLength(2)
			expectClosed(diagnostic)
		}
	})

	it('gives every watcher of a ring the whole ring', () => {
		const { diagnostics } = linked(names.map((id, index) => ({ id, config: [names[(index + 1) % names.length]!] })))
		expect(diagnostics)
			.toHaveLength(40)
		for (const diagnostic of diagnostics) {
			expect(diagnostic.cycle)
				.toHaveLength(40)
			expectClosed(diagnostic)
		}
	})

	it('compiles a very long chain', () => {
		const long = Array.from({ length: 20_000 }, (_, index) => ({ id: `f${index}`, config: index === 0 ? [] : [`f${index - 1}`] }))
		expect(linked(long).diagnostics)
			.toEqual([])
	})
})

describe('what `on` may return', () => {
	const x = ({ dep }: any) => ({ x: dep.self.state.get('x') })

	it.each<[string, Parts, RegExp]>([
		['a Method', { registerDeps: ({ dep }) => ({ m: dep.self.methods.invoke('readX') }), on: ({ deps }) => [deps.m] }, /"w1".*method-invoke/],
		['a write', { registerDeps: ({ dep }) => ({ s: dep.self.state.set('x') }), on: ({ deps }) => [deps.s] }, /"w1".*state-set/],
		['a key that is not registered', { registerDeps: x, on: ({ deps }) => [deps.nope] }, /"w1".*neither a dependency expression/],
		['a value that is not an array', { registerDeps: x, on: ({ deps }) => deps }, /"w1".*non-empty array/],
		['nothing', { registerDeps: x, on: () => [] }, /"w1".*non-empty array/],
		['a refinement made inside `on`', { registerDeps: x, on: ({ deps }) => [deps.x.validate(() => true)] }, /"w1".*did not return/],
	])('throws for %s', (_name, parts, message) => {
		expect(() => pair(parts))
			.toThrow(TypeError)
		expect(() => pair(parts))
			.toThrow(message)
	})

	it('picks containers, an empty one included, and one dependency several times', () => {
		const registerDeps = ({ dep }: any) => {
			const z = dep.self.state.get('z')
			return { all: [dep.self.state.get('x'), dep.self.state.get('y')], none: [], z, again: z, other: dep.self.state.get('z') }
		}
		const triggers = (on: (ctx: any) => any) => {
			const blueprint = pair({ registerDeps, on })
			expect(blueprint.diagnostics)
				.toEqual([])
			const node = inspectBlueprint(blueprint).nodes[0]!
			return node.resolved
				? node.watchers[0]!.dependencies.filter(dependency => dependency.triggers)
						.map(dependency => dependency.path.join('.'))
				: null
		}
		expect(triggers(({ deps }) => [deps.all, deps.z, deps.z]))
			.toEqual(['all.0', 'all.1', 'z', 'again'])
		expect(triggers(({ deps }) => [deps.none]))
			.toEqual([])
	})
})

describe('a dependency of a watcher', () => {
	it('that does not resolve is reported at the watcher', () => {
		const blueprint = pair({ registerDeps: ({ dep }) => ({ x: dep.self.state.get('x'), ghost: dep.widget('ghost').state.get('v') }), on: ({ deps }) => [deps.x] })
		expect(blueprint.status)
			.toBe('invalid')
		expect(blueprint.diagnostics)
			.toEqual([expect.objectContaining({ location: { type: 'watcher', node: blueprint.root, name: 'w1' }, dependency: expect.objectContaining({ target: expect.objectContaining({ widgetId: 'ghost' }) }) })])
	})

	it('that `on` picks and that does not resolve is reported once', () => {
		expect(codes(pair({ registerDeps: ({ dep }) => ({ ghost: dep.widget('ghost').state.get('v') }), on: ({ deps }) => [deps.ghost] })))
			.toHaveLength(1)
	})
})

describe('inspectBlueprint()', () => {
	it('lists the watchers of a node with their dependencies, and which of them trigger', () => {
		const blueprint = pair({
			registerDeps: ({ dep }) => ({ z: dep.self.state.get('z'), run: dep.self.methods.invoke('setX'), gone: dep.widget('gone')
				.optional().state.get('v') }),
			on: ({ deps }) => [deps.z, deps.gone],
		})
		const node = inspectBlueprint(blueprint).nodes[0]!
		if (!node.resolved)
			throw new Error('expected a resolved node')
		expect(node.capabilities.watchers)
			.toBe(true)
		expect(node.watchers.map(watcher => [watcher.type, watcher.name, watcher.immediate]))
			.toEqual([['watcher', 'w1', false], ['watcher', 'w2', false]])
		expect(node.watchers[0]!.dependencies.map(({ path, status, triggers }) => [path[0], status, triggers]))
			.toEqual([['z', 'resolved', true], ['run', 'resolved', false], ['gone', 'absent', true]])
		expect(Object.isFrozen(node.watchers) && Object.isFrozen(node.watchers[0]) && Object.isFrozen(node.watchers[0]!.dependencies[0]))
			.toBe(true)
	})
})
