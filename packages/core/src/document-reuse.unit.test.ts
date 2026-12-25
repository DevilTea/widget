/**
 * A `WidgetDocument` may reuse a member's `registerDeps` result from its previous compile (guide, "When
 * `registerDeps` runs"; Discussion #12, "`registerDeps` may be reused across Blueprints (incremental compile)").
 * The acceptance test of that decision: after every patch, the Document's Blueprint equals a compile of the same
 * source from scratch, in its diagnostics, its inspection output and the behaviour of its Runtime.
 *
 * The plugins below read through every part of a `registerDeps` context that can reach another node: `slot`,
 * `blueprint.getChildrenAt`, `getChildren`, `getParent`, `getLocation`, `getWidget`, `root`, the facade's `slots`
 * and `source`, and `config`. Each one names what it read in the keys of its result, so that a stale result shows in
 * the dependencies that inspection lists even when it registers the same targets: a key always holds a dependency,
 * since inspection lists only leaves. Some members leave code behind that reads the context after the call (a
 * refinement of a Property, a Method and a watcher, and a watcher result's getter), which a reuse must not keep. The
 * leaf's Property, Method and watcher have plain results, which a reuse keeps, and its watcher's `on` edits the `deps` it
 * is given in place.
 */

import type { WidgetSystemBlueprint } from './index'
import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { createWidgetDocument, createWidgetPlugin, createWidgetSystem, undocumented } from './index'
import { inspectBlueprint } from './inspection'

const description = undocumented
const number = { description, validate: (input: unknown): input is number => typeof input === 'number', default: () => 0 }

/** Counts the calls of each `registerDeps`, by member and widget id, for the test that reuse happens at all. */
const calls = new Map<string, number>()
function counted<T>(key: string, widget: { id: string }, result: T): T {
	const name = `${key}:${widget.id}`
	calls.set(name, (calls.get(name) ?? 0) + 1)
	return result
}

function callsOfLeaf(id: string): Record<string, number> {
	return { [`twice:${id}`]: 1, [`raise:${id}`]: 1, [`mirror:${id}`]: 1 }
}

const leaf = (createWidgetPlugin('leaf')
	.description(description)
	.interfaces<any>() as any)
	.state((state: any) => state.v(number)
		.w(number))
	.properties((properties: any) => properties.twice({
		description,
		registerDeps: ({ widget, dep }: any) => counted('twice', widget, { v: dep.self.state.get('v') }),
		compute: ({ deps }: any) => {
			const v = deps.v()
			return v.ok ? v.value * 2 : -1
		},
	}))
	.methods((methods: any) => methods.raise({
		description,
		validateArgs: (args: readonly unknown[]) => args.length === 0,
		registerDeps: ({ widget, dep }: any) => counted('raise', widget, { get: dep.self.state.get('v'), set: dep.self.state.set('v') }),
		execute: ({ deps }: any) => deps.set(deps.get().value + 1).ok,
	}))
	.watchers((watchers: any) => watchers.mirror({
		description,
		registerDeps: ({ widget, dep }: any) => {
			const reads = [dep.self.state.get('v'), dep.self.properties.get('twice')]
			return counted('mirror', widget, { reads, set: dep.self.state.set('w'), same: reads })
		},
		// Takes its trigger out of `deps`, and relies on `same` being the same array.
		on: ({ deps }: any) => {
			const picked = deps.reads.splice(0, 1)
			if (deps.same.length !== 1)
				throw new Error('expected one array in two places')
			return picked
		},
		execute: ({ deps }: any) => {
			deps.set(deps.reads[1]().value)
		},
	}))
	.done()

function readsOfResolved(dep: any, children: readonly any[]): any[] {
	return children.flatMap(child => child.resolved && child.id !== undefined
		? [dep.widget(child.id)
				.optional().state.get('v')]
		: [])
}

const box = (createWidgetPlugin('box')
	.description(description)
	.interfaces<any>() as any)
	.config({
		description,
		raw: { fields: { target: { description } } },
		resolved: { fields: { target: { description } } },
		validate: (input: unknown) => input === null || (typeof input === 'object' && !Array.isArray(input)),
		resolve: (raw: any) => ({ target: typeof raw?.target === 'string' ? raw.target : null }),
	})
	.slots({ items: { description } })
	.state((state: any) => state.v(number)
		.w(number)
		.u(number))
	.properties((properties: any) => properties
		.viaSlot({
			description,
			registerDeps: ({ widget, slot }: any) => counted('viaSlot', widget, slot('items')
				.map((child: any) => child.state.get('v'))),
			compute: ({ deps }: any) => deps.map((read: any) => read().ok),
		})
		.viaChildrenAt({
			description,
			registerDeps: ({ widget, blueprint, dep }: any) => readsOfResolved(dep, blueprint.getChildrenAt(widget, 'items')),
			compute: ({ deps }: any) => deps.length,
		})
		.viaParent({
			description,
			registerDeps: ({ widget, blueprint, dep }: any) => {
				const parent = blueprint.getParent(widget)
				return parent !== null && parent.resolved && parent.type === 'box'
					? { [`parent ${parent.id}`]: dep.parent.properties.get('viaChildrenAt'), grand: readsOfResolved(dep, blueprint.getChildren(parent)) }
					: { [`parent ${parent?.id}`]: dep.self.state.get('w') }
			},
			compute: () => 0,
		})
		.viaLocation({
			description,
			registerDeps: ({ widget, blueprint, dep }: any) => {
				const location = blueprint.getLocation(widget)
				if (location === null || location.type === 'root')
					return { [`at ${location?.type}`]: dep.self.state.get('w') }
				const sibling = location.parent.slots?.[location.slot]?.[location.index - 1]
				return { [`at ${location.parent.id} ${location.type} ${location.slot} ${location.index} after ${sibling?.id}`]: sibling === undefined ? dep.self.state.get('w') : readsOfResolved(dep, [sibling]) }
			},
			compute: () => 0,
		})
		.viaTarget({
			description,
			registerDeps: ({ blueprint, dep, config }: any) => {
				if (config.target === null)
					return {}
				const target = blueprint.getWidget(config.target)
				return target !== null && target.resolved
					? { [`target ${target.type}`]: dep.widget(config.target).state.get('v') }
					: { [`target ${target === null ? 'none' : 'unresolved'}`]: dep.widget(config.target)
							.optional().state.get('v') }
			},
			compute: () => 0,
		})
		.viaRoot({
			description,
			registerDeps: ({ blueprint, dep }: any) => ({ [`root ${blueprint.root.id} ${blueprint.root.type}`]: readsOfResolved(dep, [blueprint.root, ...blueprint.root.resolved
				? Object.values(blueprint.root.slots)
						.flat()
				: []]) }),
			compute: () => 0,
		})
		.viaSource({
			description,
			registerDeps: ({ widget, dep }: any) => {
				const ref = widget.source?.meta?.ref
				return typeof ref === 'string' ? { ref: dep.widget(ref).state.get('v') } : {}
			},
			compute: () => 0,
		})
		.viaOddReads({
			// Reads that name a node by something other than its source object: an id that is no string, and the
			// parent and location of a child that is no object.
			description,
			registerDeps: ({ widget, blueprint, dep }: any) => ({
				[`numeric id ${blueprint.getWidget(1) === null}`]: blueprint.getChildren(widget)
					.filter((child: any) => typeof child.source !== 'object')
					.map((child: any) => ({ [`${blueprint.getParent(child)?.id} ${blueprint.getLocation(child)?.index}`]: dep.self.state.get('w') })),
			}),
			compute: () => 0,
		})
		.viaRefinement({
			// A refinement that reads `blueprint` when the Runtime reads the dependency, after the call.
			description,
			registerDeps: ({ widget, blueprint, dep }: any) => counted('viaRefinement', widget, { v: dep.self.state.get('v')
				.validate(() => blueprint.getWidget('a') !== null) }),
			compute: ({ deps }: any) => deps.v().ok,
		}))
	.methods((methods: any) => methods.bump({
		description,
		validateArgs: (args: readonly unknown[]) => args.length === 0,
		registerDeps: ({ widget, blueprint, dep, config }: any) => counted('bump', widget, {
			set: dep.self.state.set('v'),
			target: config.target !== null && blueprint.getWidget(config.target) !== null ? [dep.widget(config.target).state.get('v')] : [],
			checked: dep.self.state.get('w')
				.validate(() => blueprint.getWidget('a') !== null),
		}),
		execute: ({ deps }: any) => {
			const checked = deps.checked().ok
			deps.set(1)
			return [deps.target.length, checked]
		},
	}))
	.watchers((watchers: any) => watchers.lazy({
		// A result whose getter reads `blueprint` when the compile reads it, after the call.
		description,
		registerDeps: ({ widget, blueprint, dep }: any) => {
			let trigger: unknown
			return counted('lazy', widget, {
				get trigger() {
					return trigger ??= blueprint.getWidget('b') === null
						? dep.self.state.get('w')
						: dep.widget('b')
								.optional().state.get('v')
				},
			})
		},
		on: ({ deps }: any) => [deps.trigger],
		execute: () => {},
	})
		.refined({
			// A watcher whose refinement reads `blueprint` when the Runtime reads the dependency.
			description,
			registerDeps: ({ widget, blueprint, dep }: any) => counted('refined', widget, { v: dep.self.state.get('v')
				.validate(() => blueprint.getWidget('a') !== null), set: dep.self.state.set('u') }),
			on: ({ deps }: any) => [deps.v],
			execute: ({ deps }: any) => {
				deps.set(deps.v().ok ? 1 : 2)
			},
		})
		.classy({
			// A watcher whose result is no plain object, which a reuse does not keep either.
			description,
			registerDeps: ({ widget, dep }: any) => counted('classy', widget, Object.assign(new (class Deps {})(), { v: dep.self.state.get('v') })),
			on: ({ deps }: any) => [deps.v],
			execute: () => {},
		})
		.proxied({
			// A watcher whose result is a Proxy that throws where a compile from scratch never looks.
			description,
			registerDeps: ({ widget, dep }: any) => counted('proxied', widget, new Proxy({ v: dep.self.state.get('v') }, {
				getPrototypeOf: () => {
					throw new Error('not looked at by a compile from scratch')
				},
			})),
			on: ({ deps }: any) => [deps.v],
			execute: () => {},
		})
		.sync({
			description,
			registerDeps: ({ slot, dep }: any) => ({ self: dep.self.state.get('v'), children: slot('items')
				.map((child: any) => child.state.get('v')), set: dep.self.state.set('w') }),
			on: ({ deps }: any) => [deps.self, ...deps.children],
			execute: ({ deps }: any) => {
				deps.set(deps.children.length)
			},
		}))
	.done()

const system = createWidgetSystem({ plugins: [box, leaf] } as never) as any

/** Everything a host can observe of a Blueprint without a Runtime, with each node named by its inspection id. */
function observe(blueprint: WidgetSystemBlueprint): unknown {
	const inspection = inspectBlueprint(blueprint as never)
	const nodeIds = new Map<unknown, number>(inspection.nodes.map(node => [node.node, node.nodeId]))
	const named = (_key: string, value: unknown): unknown => nodeIds.has(value) ? `#node ${nodeIds.get(value)}` : value
	return {
		status: blueprint.status,
		diagnostics: JSON.parse(JSON.stringify(blueprint.diagnostics, named)),
		inspection: JSON.parse(JSON.stringify(inspection.nodes.map(node => ({ ...node, node: undefined })), named)),
		invalidCycles: JSON.parse(JSON.stringify(inspection.invalidCycles, named)),
		runtime: observeRuntime(blueprint),
	}
}

/** Every Property and the result of every Method of a Runtime, and the State after each. */
function observeRuntime(blueprint: any): unknown {
	if (blueprint.status !== 'valid')
		return null
	const runtime = blueprint.createRuntime()
	const log: unknown[] = []
	const ids = inspectBlueprint(blueprint).nodes.flatMap(node => node.resolved ? [node.node.id] : [])
	for (const id of ids) {
		const widget = runtime.getWidget(id)
		for (const name of Object.keys(widget.properties ?? {}))
			log.push(widget.properties[name].get())
		for (const name of Object.keys(widget.methods ?? {}))
			log.push(widget.methods[name]())
		log.push(runtime.snapshotState({ includeNull: true }))
	}
	runtime.dispose()
	return JSON.parse(JSON.stringify(log))
}

const IDS = ['a', 'b', 'c', 'd', 'e'] as const
/** The first ids of a document whose widgets have an id each, in an order that puts the special `a` and `b` anywhere. */
const NAMES = ['r', 'c', 'a', 'd', 'b', 'e'] as const
const id = fc.constantFrom(...IDS)
const type = fc.constantFrom('box', 'box', 'leaf', 'missing')

interface SourceNode { id?: unknown, type?: unknown, config?: unknown, meta?: unknown, slots?: { items: SourceNode[] } }

const sourceNode: fc.Memo<SourceNode> = fc.memo(depth => fc.record({
	id,
	type,
	config: fc.option(fc.record({ target: id }), { nil: undefined }),
	meta: fc.option(fc.record({ ref: id }), { nil: undefined }),
	slots: depth <= 1 ? fc.constant(undefined) : fc.option(fc.record({ items: fc.array(fc.oneof({ weight: 8, arbitrary: sourceNode(depth - 1) }, { weight: 1, arbitrary: fc.constant('not a widget' as unknown as SourceNode) }), { maxLength: 4 }) }), { freq: 4, nil: undefined }),
}, { requiredKeys: ['id', 'type'] }) as fc.Arbitrary<SourceNode>)

/** One edit, made concrete against the source it is applied to: `pick` and `other` choose widgets by position. */
const edit = fc.record({
	// Insertions and removals move the widgets after them, which is what `getLocation` and `getParent` answer.
	kind: fc.constantFrom('id', 'type', 'target', 'ref', 'add', 'add', 'remove', 'remove', 'remove', 'move', 'copy'),
	pick: fc.nat(),
	other: fc.nat(),
	id,
	type,
	child: sourceNode(2),
})

/** The JSON Pointer of every widget of a source, in document order. */
function widgetPaths(source: SourceNode, path = ''): string[] {
	const children = Array.isArray(source.slots?.items) ? source.slots.items : []
	return [path, ...children.flatMap((child, index) => child !== null && typeof child === 'object' ? widgetPaths(child, `${path}/slots/items/${index}`) : [])]
}

function readAt(source: SourceNode, path: string): SourceNode {
	return path.split('/')
		.slice(1)
		.reduce((value: any, segment) => value[segment], source)
}

/** `valid`: the edit must keep a valid document valid (see {@link namedEdit}). */
type Edit = (typeof edit extends fc.Arbitrary<infer T> ? T : never) & { valid?: boolean }

/**
 * `source` with an id of its own for every widget, no unknown type, no child that is no widget and no reference that may
 * dangle: a document whose compile is valid, so that its Runtime is compared too. `next` numbers the widgets.
 */
function named(source: SourceNode, next: { value: number }): SourceNode {
	const id = NAMES[next.value] ?? `w${next.value}`
	next.value++
	return {
		id,
		type: source.type === 'missing' ? 'leaf' : source.type,
		...(source.config === undefined || source.type !== 'box' ? {} : { config: source.config }),
		...(source.slots === undefined || source.type !== 'box'
			? {}
			: { slots: { items: source.slots.items.filter(child => typeof child === 'object')
					.map(child => named(child, next)) } }),
	}
}

/** `step` as an edit that keeps such a document valid, for the most part. */
function namedEdit(step: Edit, next: { value: number }): Edit {
	const kind = step.kind === 'copy' ? 'add' : step.kind === 'ref' ? 'target' : step.kind
	return { ...step, valid: true, kind, id: (kind === 'id' ? named({}, next).id : step.id) as Edit['id'], type: step.type === 'missing' ? 'leaf' : step.type, child: named(step.child, next) }
}

function concrete(source: SourceNode, step: Edit): unknown[] {
	const all = widgetPaths(source)
	// A leaf takes neither a config nor children.
	const paths = step.valid === true && (step.kind === 'target' || step.kind === 'add' || step.kind === 'type') ? all.filter(path => readAt(source, path).type === 'box') : all
	if (paths.length === 0)
		return []
	const path = paths[step.pick % paths.length]!
	const other = all[step.other % all.length]!
	const into = (target: string): string => Array.isArray(readAt(source, target).slots?.items) ? `${target}/slots/items/-` : `${target}/slots`
	const intoValue = (target: string, value: unknown): unknown => Array.isArray(readAt(source, target).slots?.items) ? value : { items: [value] }
	switch (step.kind) {
		case 'id': return [{ op: 'add', path: `${path}/id`, value: step.id }]
		case 'type':
			// A Box that becomes a leaf keeps nothing a leaf cannot have.
			if (step.valid === true && step.type === 'leaf')
				return path === '' ? [] : [{ op: 'replace', path, value: { id: readAt(source, path).id, type: 'leaf' } }]
			return [{ op: 'add', path: `${path}/type`, value: step.type }]
		case 'target': return [{ op: 'add', path: `${path}/config`, value: { target: step.id } }]
		case 'ref': return [{ op: 'add', path: `${path}/meta`, value: { ref: step.id } }]
		case 'add': return [{ op: 'add', path: into(path), value: intoValue(path, step.child) }]
		case 'remove': return path === '' ? [] : [{ op: 'remove', path }]
		case 'move':
		case 'copy':
			if (path === '')
				return []
			return Array.isArray(readAt(source, other).slots?.items)
				? [{ op: step.kind, from: path, path: `${other}/slots/items/-` }]
				: []
		default:
			return []
	}
}

/** Applies `patches` to a Document of `source`; after each, its Blueprint must equal a compile from scratch. Returns them all. */
function comparePatches(source: SourceNode, patches: readonly (readonly Edit[])[]): WidgetSystemBlueprint[] {
	const document = createWidgetDocument({ system, source: source as never })
	const blueprints: WidgetSystemBlueprint[] = [document.getSnapshot().blueprint]
	expect(observe(blueprints[0]!))
		.toEqual(observe(system.createBlueprint(source)))
	for (const steps of patches) {
		let current = document.getSnapshot().blueprint.source as SourceNode
		const patch: unknown[] = []
		for (const step of steps) {
			const operations = concrete(current, step)
			patch.push(...operations)
			// Later edits of the same patch are made concrete against the source the earlier ones gave.
			const trial = createWidgetDocument({ system, source: current as never })
			if (operations.length > 0 && trial.applyPatch(operations as never).ok)
				current = trial.getSnapshot().blueprint.source as SourceNode
		}
		document.applyPatch(patch as never)
		const blueprint = document.getSnapshot().blueprint
		blueprints.push(blueprint)
		expect(observe(blueprint))
			.toEqual(observe(system.createBlueprint(blueprint.source)))
	}
	return blueprints
}

describe('a WidgetDocument that reuses registerDeps results', () => {
	it('compiles every patch to what a compile from scratch gives', async () => {
		await fc.assert(fc.property(
			sourceNode(3),
			fc.boolean(),
			fc.array(fc.array(edit, { minLength: 1, maxLength: 2 }), { maxLength: 8 }),
			(root, share, patches) => {
				// A source that holds one object at two places (a Box child, where there is one, under a Box root) is compiled
				// without reuse; it must still be equal.
				const items = root.slots?.items ?? []
				const shared = items.find(item => item.type === 'box') ?? items[0]
				const source: SourceNode = share && shared !== undefined
					? { ...root, type: 'box', slots: { items: [...items, shared] } }
					: root
				comparePatches(source, patches)
			},
		))
	})

	it('compiles every patch of a valid document to one whose Runtime behaves as that of a compile from scratch', async () => {
		let compiles = 0
		let valid = 0
		await fc.assert(fc.property(
			sourceNode(3),
			fc.array(fc.array(edit, { minLength: 1, maxLength: 2 }), { minLength: 1, maxLength: 5 }),
			(root, patches) => {
				const next = { value: 0 }
				const source = named({ ...root, type: 'box' }, next)
				for (const blueprint of comparePatches(source, patches.map(steps => steps.map(step => namedEdit(step, next))))) {
					compiles++
					if (blueprint.status === 'valid')
						valid++
				}
			},
		))
		expect(valid / compiles)
			.toBeGreaterThan(0.75)
	})

	it('compiles a source that holds one object at two places like a compile from scratch', () => {
		// One `shared` object under two Boxes that the patch leaves as they were: the same source, another parent.
		const shared = { id: 's', type: 'box', slots: { items: [{ id: 'x', type: 'leaf' }] } }
		const document = createWidgetDocument({
			system,
			source: { id: 'r', type: 'box', slots: { items: [
				{ id: 'p', type: 'box', slots: { items: [shared] } },
				{ id: 'q', type: 'box', slots: { items: [shared] } },
				{ id: 'a', type: 'leaf' },
			] } },
		})
		expect(document.applyPatch([{ op: 'add', path: '/slots/items/2/id', value: 'b' }]).ok)
			.toBe(true)
		const blueprint = document.getSnapshot().blueprint
		expect(observe(blueprint))
			.toEqual(observe(system.createBlueprint(blueprint.source)))
	})

	it('compiles a cyclic source and one deeper than the JSON depth limit like a compile from scratch', () => {
		const cyclic: any = { id: 'r', type: 'box', slots: { items: [{ id: 'a', type: 'leaf' }] } }
		cyclic.slots.items.push(cyclic)
		let deep: any = { id: 'bottom', type: 'leaf' }
		for (let level = 0; level < 100; level++)
			deep = { id: `d${level}`, type: 'box', slots: { items: [deep] } }
		for (const source of [cyclic, { id: 'top', type: 'box', slots: { items: [deep, { id: 'z', type: 'leaf' }] } }]) {
			const document = createWidgetDocument({ system, source })
			expect(document.applyPatch([{ op: 'add', path: source === cyclic ? '/slots/items/0/id' : '/slots/items/1/id', value: 'b' }]).ok)
				.toBe(true)
			const blueprint = document.getSnapshot().blueprint
			expect(observe(blueprint))
				.toEqual(observe(system.createBlueprint(blueprint.source)))
		}
	})

	it('moves a widget whose source is no plain object below the depth limit like a compile from scratch', () => {
		// A SourcePatch moves an object that is neither plain nor an array without copying it, so the moved widget keeps
		// its source object at a depth where the compile cuts it off. Box `x` reads it through `getWidget`.
		let deep: any = { id: 'd85', type: 'box', slots: { items: [] } }
		for (let level = 84; level >= 1; level--)
			deep = { id: `d${level}`, type: 'box', slots: { items: [deep] } }
		const opaque = Object.assign(Object.create({ kind: 'opaque' }), { id: 'o', type: 'leaf' })
		const document = createWidgetDocument({ system, source: { id: 'r', type: 'box', slots: { items: [opaque, { id: 'x', type: 'box', config: { target: 'o' } }, deep] } } })
		expect(document.applyPatch([{ op: 'move', from: '/slots/items/0', path: `/slots/items/1${'/slots/items/0'.repeat(84)}/slots/items/-` }]))
			.toEqual({ ok: true, changed: true })
		const blueprint = document.getSnapshot().blueprint
		expect(blueprint.getSourcePath(blueprint.getWidget('o')!)?.length)
			.toBe(258)
		expect(observe(blueprint))
			.toEqual(observe(system.createBlueprint(blueprint.source)))
	})

	it('calls registerDeps again only for the members a patch reached', () => {
		calls.clear()
		const document = createWidgetDocument({
			system,
			source: { id: 'r', type: 'box', slots: { items: [{ id: 'a', type: 'leaf' }, { id: 'b', type: 'leaf' }] } },
		})
		expect(document.applyPatch([{ op: 'add', path: '/slots/items/1/id', value: 'c' }]).ok)
			.toBe(true)
		// `a` kept its source object and its members read nothing outside it; `c` is a new object, and so is the root.
		expect(Object.fromEntries(calls))
			.toEqual({ ...callsOfLeaf('a'), ...callsOfLeaf('b'), ...callsOfLeaf('c'), 'viaSlot:r': 2, 'viaRefinement:r': 2, 'bump:r': 2, 'lazy:r': 2, 'refined:r': 2, 'classy:r': 2, 'proxied:r': 2 })
	})

	it('keeps a reused result over any number of patches, and still resolves it against the widgets of each', () => {
		calls.clear()
		const document = createWidgetDocument({
			system,
			source: { id: 'r', type: 'box', slots: { items: [{ id: 'a', type: 'leaf' }] } },
		})
		// Each new widget comes before `a`, so `a` is another node in every compile.
		for (const [index, name] of ['b', 'c', 'd', 'e'].entries()) {
			expect(document.applyPatch([{ op: 'add', path: '/slots/items/0', value: { id: name, type: 'leaf' } }]).ok)
				.toBe(true)
			const blueprint = document.getSnapshot().blueprint as any
			expect(observe(blueprint))
				.toEqual(observe(system.createBlueprint(blueprint.source)))
			const runtime = blueprint.createRuntime()
			runtime.getWidget('a').methods.raise()
			expect(runtime.getWidget('a').state.v.get())
				.toBe(1)
			expect(runtime.getWidget('a').state.w.get())
				.toBe(2)
			expect(runtime.getWidget(name).state.v.get())
				.toBe(0)
			runtime.dispose()
			// The compile from scratch above calls each once more.
			expect(Object.fromEntries([...calls].filter(([key]) => key.endsWith(':a'))))
				.toEqual({ 'twice:a': index + 2, 'raise:a': index + 2, 'mirror:a': index + 2 })
		}
	})

	it('compiles like from scratch when `validate` answers otherwise about a config that a patch left as it was', () => {
		// `validate` need not be pure: here it asks a registry that the host fills later. `far` reads the config of a
		// widget outside its subtree.
		const known = new Set<string>()
		const picky = (createWidgetPlugin('picky')
			.description(description)
			.interfaces<any>() as any)
			.config({
				description,
				raw: { fields: { of: { description } } },
				resolved: { fields: { of: { description } } },
				validate: (input: any) => input === null || known.has(input.of),
				resolve: (raw: any) => ({ of: raw?.of ?? 'fallback' }),
			})
			.state((state: any) => state.v(number))
			.properties((properties: any) => properties
				.shown({
					description,
					registerDeps: ({ dep, config }: any) => ({ v: dep.widget(config.of).state.get('v') }),
					compute: () => 0,
				})
				.far({
					description,
					registerDeps: ({ blueprint, dep }: any) => ({ [`p ${JSON.stringify(blueprint.getWidget('p').rawConfig)}`]: dep.widget('real').state.get('v') }),
					compute: () => 0,
				}))
			.done()
		const pickySystem = createWidgetSystem({ plugins: [box, leaf, picky] } as never) as any
		const document = createWidgetDocument({
			system: pickySystem,
			source: { id: 'r', type: 'box', slots: { items: [
				{ id: 'p', type: 'picky', config: { of: 'real' } },
				{ id: 'q', type: 'picky' },
				{ id: 'fallback', type: 'leaf' },
				{ id: 'real', type: 'leaf' },
				{ id: 'x', type: 'leaf' },
			] } },
		})
		for (const change of [() => known.add('real'), () => known.delete('real'), () => known.add('real')]) {
			change()
			expect(document.applyPatch([{ op: 'add', path: '/slots/items/4/meta', value: [known.size] }]).ok)
				.toBe(true)
			const blueprint = document.getSnapshot().blueprint
			expect(blueprint.status)
				.toBe(known.has('real') ? 'valid' : 'invalid')
			expect(observe(blueprint))
				.toEqual(observe(pickySystem.createBlueprint(blueprint.source)))
		}
	})

	it('calls registerDeps again for a result that holds a refinement, or a watcher result that is no data, even where a patch did not reach', () => {
		calls.clear()
		const document = createWidgetDocument({
			system,
			source: { id: 'r', type: 'box', slots: { items: [{ id: 'p', type: 'box', slots: { items: [{ id: 'x', type: 'leaf' }] } }, { id: 'a', type: 'leaf' }] } },
		})
		expect(document.applyPatch([{ op: 'replace', path: '/slots/items/1/id', value: 'c' }]).ok)
			.toBe(true)
		// `p` kept its source object: its `viaSlot` is reused, while the refinements, the getter and the class
		// instance and the Proxy run again. The getter's read (`b`) still holds, so only the rule tells it.
		expect(Object.fromEntries([...calls].filter(([key]) => key.endsWith(':p'))))
			.toEqual({ 'viaSlot:p': 1, 'viaRefinement:p': 2, 'bump:p': 2, 'lazy:p': 2, 'refined:p': 2, 'classy:p': 2, 'proxied:p': 2 })
		const blueprint = document.getSnapshot().blueprint
		expect(blueprint.status)
			.toBe('valid')
		expect(observe(blueprint))
			.toEqual(observe(system.createBlueprint(blueprint.source)))
	})
})
