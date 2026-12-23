/**
 * `projectSemanticGraph()` tests against real `@deviltea/widget-core` fixtures (no mocked core — repo
 * testing policy). Covers diagnostic #13 Phase 5 "Dependency Graph semantic representation": all four
 * operation kinds, absent/invalid stub filtering, isolated-member hiding, `transitivelyWrites`
 * cross-checked against the compiler's own fact, `invalidCycles` overlay, and deterministic output.
 */

import type { WidgetChild } from '@deviltea/widget-core'
import type { ResolvedBlueprintInspectionNode } from '@deviltea/widget-core/inspection'
import { createWidgetPlugin, createWidgetSystem, undocumented } from '@deviltea/widget-core'
import { inspectBlueprint } from '@deviltea/widget-core/inspection'
import { describe, expect, it } from 'vitest'
import { projectSemanticGraph } from './projection'
import { projectRelations } from './relations'

// -------------------------------------------------------------------------------------------------
// Fixture system — a container, a dependency target, and a consumer exercising every operation kind
// (state-get/property-get/method-invoke = reads/reads/invokes, state-set = writes) plus an isolated
// member, an absent (optional) dependency and an invalid (unresolved-required) dependency.
// -------------------------------------------------------------------------------------------------

interface ContainerInterfaces {
	slots: { children: WidgetChild }
}

const containerPlugin = createWidgetPlugin('graph-container')
	.description(undocumented)
	.interfaces<ContainerInterfaces>()
	.slots({ children: { description: undocumented } })
	.done()

interface TargetInterfaces {
	state: { value: number }
	properties: { val: number }
	methods: { run: () => number }
}

const targetPlugin = createWidgetPlugin('graph-target')
	.description(undocumented)
	.interfaces<TargetInterfaces>()
	.state(state => state.value({ description: undocumented, validate: (input): input is number => typeof input === 'number', default: () => 1 }))
	.properties(properties => properties.val({ description: undocumented, compute: () => 2 }))
	.methods(methods => methods.run({ description: undocumented, validateArgs: (args): args is [] => args.length === 0, execute: () => 3 }))
	.done()

interface ConsumerInterfaces {
	properties: {
		reader: unknown
		isolated: unknown
		viaAbsent: unknown
		viaInvalid: unknown
	}
	methods: {
		writer: () => unknown
	}
}

const consumerPlugin = createWidgetPlugin('graph-consumer')
	.description(undocumented)
	.interfaces<ConsumerInterfaces>()
	.properties(properties => properties
		.reader({
			description: undocumented,
			registerDeps: ({ dep }) => ({
				s: dep.widget('target').state.get('value'),
				p: dep.widget('target').properties.get('val'),
				m: dep.widget('target').methods.invoke('run'),
			}),
			compute: () => 0,
		})
		.isolated({
			description: undocumented,
			compute: () => 0,
		})
		.viaAbsent({
			description: undocumented,
			registerDeps: ({ dep }) => ({ v: dep.widget('missing-optional')
				.optional().state.get('value') }),
			compute: () => 0,
		})
		.viaInvalid({
			description: undocumented,
			registerDeps: ({ dep }) => ({ v: dep.widget('missing-required').state.get('value') }),
			compute: () => 0,
		}))
	.methods(methods => methods.writer({
		description: undocumented,
		registerDeps: ({ dep }) => ({ setValue: dep.widget('target').state.set('value') }),
		validateArgs: (args): args is [] => args.length === 0,
		execute: () => null,
	}))
	.done()

interface WriteChainInterfaces {
	state: { value: number }
	methods: {
		a: () => unknown
		b: () => unknown
		c: () => unknown
	}
}

/** `a` -> `b` -> `c` -> direct `state.set` — a 3-layer transitive write chain (mirrors core's own conformance fixture shape). */
const writeChainPlugin = createWidgetPlugin('graph-write-chain')
	.description(undocumented)
	.interfaces<WriteChainInterfaces>()
	.state(state => state.value({ description: undocumented, validate: (input): input is number => typeof input === 'number' }))
	.methods(methods => methods
		.a({
			description: undocumented,
			registerDeps: ({ dep }) => ({ call: dep.self.methods.invoke('b') }),
			validateArgs: (args): args is [] => args.length === 0,
			execute: () => null,
		})
		.b({
			description: undocumented,
			registerDeps: ({ dep }) => ({ call: dep.self.methods.invoke('c') }),
			validateArgs: (args): args is [] => args.length === 0,
			execute: () => null,
		})
		.c({
			description: undocumented,
			registerDeps: ({ dep }) => ({ setValue: dep.self.state.set('value') }),
			validateArgs: (args): args is [] => args.length === 0,
			execute: () => null,
		}))
	.done()

interface EmitterInterfaces {
	state: { value: number }
	methods: {
		ping: () => void
		relay: () => void
		bump: () => void
		quiet: () => void
	}
	events: { pinged: [] }
}

/** `ping` emits, `relay` only invokes `ping`, `bump` writes and emits, `quiet` does neither. */
const emitterPlugin = createWidgetPlugin('graph-emitter')
	.description(undocumented)
	.interfaces<EmitterInterfaces>()
	.state(state => state.value({ description: undocumented, validate: (input): input is number => typeof input === 'number', default: () => 0 }))
	.methods(methods => methods
		.ping({ description: undocumented, registerDeps: ({ dep }) => ({ value: dep.self.state.get('value') }), validateArgs: (args): args is [] => args.length === 0, emits: ['pinged'], execute: ({ emit }) => { emit.pinged() } })
		.relay({
			description: undocumented,
			registerDeps: ({ dep }) => ({ ping: dep.self.methods.invoke('ping') }),
			validateArgs: (args): args is [] => args.length === 0,
			execute: () => null,
		})
		.bump({
			description: undocumented,
			registerDeps: ({ dep }) => ({ setValue: dep.self.state.set('value') }),
			validateArgs: (args): args is [] => args.length === 0,
			emits: ['pinged'],
			execute: ({ emit }) => { emit.pinged() },
		})
		.quiet({ description: undocumented, registerDeps: ({ dep }) => ({ value: dep.self.state.get('value') }), validateArgs: (args): args is [] => args.length === 0, execute: () => null }))
	.events({ pinged: undocumented })
	.done()

interface CycleInterfaces {
	properties: {
		p1: unknown
		p2: unknown
	}
}

/** `p1` <-> `p2` — a 2-member Property<->Property invalid evaluation cycle. */
const cyclePlugin = createWidgetPlugin('graph-cycle')
	.description(undocumented)
	.interfaces<CycleInterfaces>()
	.properties(properties => properties
		.p1({ description: undocumented, registerDeps: ({ dep }) => ({ read: dep.self.properties.get('p2') }), compute: () => null })
		.p2({ description: undocumented, registerDeps: ({ dep }) => ({ read: dep.self.properties.get('p1') }), compute: () => null }))
	.done()

const system = createWidgetSystem({
	plugins: [containerPlugin, targetPlugin, consumerPlugin, writeChainPlugin, cyclePlugin, emitterPlugin],
})

function createMainBlueprint() {
	return system.createBlueprint({
		id: 'root',
		type: 'graph-container',
		slots: {
			children: [
				{ id: 'consumer', type: 'graph-consumer' },
				{ id: 'target', type: 'graph-target' },
			],
		},
	})
}

function vertexIdOf(node: ResolvedBlueprintInspectionNode, kind: 'state' | 'property' | 'method', name: string): string {
	return `${node.nodeId}:${kind}:${name}`
}

describe('projectSemanticGraph', () => {
	it('projects clusters, vertices and edges for all four operation kinds, hiding an unresolved (root-less) container cluster with no members', () => {
		const blueprint = createMainBlueprint()
		const inspection = inspectBlueprint(blueprint)
		const graph = projectSemanticGraph(inspection)

		const consumerNode = inspection.nodes.find(node => node.resolved && node.node.id === 'consumer') as ResolvedBlueprintInspectionNode
		const targetNode = inspection.nodes.find(node => node.resolved && node.node.id === 'target') as ResolvedBlueprintInspectionNode
		expect(consumerNode)
			.toBeDefined()
		expect(targetNode)
			.toBeDefined()

		// The root `graph-container` has no state/properties/methods capability, hence no members and no
		// cluster of its own — clusters exist only where at least one visible member vertex lives.
		expect(graph.clusters.map(cluster => cluster.widgetId)
			.sort())
			.toEqual(['consumer', 'target'])
		expect(graph.clusters.map(cluster => cluster.label)
			.sort())
			.toEqual(['consumer : graph-consumer', 'target : graph-target'])

		const readerId = vertexIdOf(consumerNode, 'property', 'reader')
		const writerId = vertexIdOf(consumerNode, 'method', 'writer')
		// `viaInvalid`'s dependency is `invalid`, and an invalid stub is never filterable — its owner is
		// therefore visible by default too, alongside the three operation-kind-exercising members.
		const viaInvalidId = vertexIdOf(consumerNode, 'property', 'viaInvalid')
		const valueId = vertexIdOf(targetNode, 'state', 'value')
		const valId = vertexIdOf(targetNode, 'property', 'val')
		const runId = vertexIdOf(targetNode, 'method', 'run')

		const vertexIds = graph.vertices.map(vertex => vertex.id)
			.sort()
		expect(vertexIds)
			.toEqual([readerId, runId, valId, valueId, viaInvalidId, writerId].sort())

		function edgeBetween(source: string, target: string) {
			return graph.edges.find(edge => edge.sourceVertexId === source && edge.targetVertexId === target)
		}

		const stateGetEdge = edgeBetween(readerId, valueId)
		expect(stateGetEdge?.operation)
			.toBe('reads')
		expect(stateGetEdge?.path)
			.toEqual(['s'])

		const propertyGetEdge = edgeBetween(readerId, valId)
		expect(propertyGetEdge?.operation)
			.toBe('reads')
		expect(propertyGetEdge?.path)
			.toEqual(['p'])

		const methodInvokeEdge = edgeBetween(readerId, runId)
		expect(methodInvokeEdge?.operation)
			.toBe('invokes')
		expect(methodInvokeEdge?.path)
			.toEqual(['m'])

		const stateSetEdge = edgeBetween(writerId, valueId)
		expect(stateSetEdge?.operation)
			.toBe('writes')
		expect(stateSetEdge?.path)
			.toEqual(['setValue'])

		expect(graph.edges)
			.toHaveLength(4)
	})

	it('hides an absent (optional) stub by default but always shows an invalid stub', () => {
		const inspection = inspectBlueprint(createMainBlueprint())
		const graph = projectSemanticGraph(inspection)

		expect(graph.stubs)
			.toHaveLength(1)
		expect(graph.stubs[0]?.status)
			.toBe('invalid')

		const consumerNode = inspection.nodes.find(node => node.resolved && node.node.id === 'consumer') as ResolvedBlueprintInspectionNode
		const viaAbsentId = vertexIdOf(consumerNode, 'property', 'viaAbsent')
		const viaInvalidId = vertexIdOf(consumerNode, 'property', 'viaInvalid')

		// The absent stub's owner has no other visible relation, so it stays hidden entirely by default...
		expect(graph.vertices.some(vertex => vertex.id === viaAbsentId))
			.toBe(false)
		// ...while the invalid stub's owner is visible because the stub itself is never filterable.
		expect(graph.vertices.some(vertex => vertex.id === viaInvalidId))
			.toBe(true)
	})

	it('reveals the absent stub (and its owner) through the showAbsent filter', () => {
		const inspection = inspectBlueprint(createMainBlueprint())
		const graph = projectSemanticGraph(inspection, { showAbsent: true })

		const statuses = graph.stubs.map(stub => stub.status)
			.sort()
		expect(statuses)
			.toEqual(['absent', 'invalid'])

		const consumerNode = inspection.nodes.find(node => node.resolved && node.node.id === 'consumer') as ResolvedBlueprintInspectionNode
		const viaAbsentId = vertexIdOf(consumerNode, 'property', 'viaAbsent')
		expect(graph.vertices.some(vertex => vertex.id === viaAbsentId))
			.toBe(true)
	})

	it('hides an isolated member by default and reveals it through showIsolatedMembers', () => {
		const inspection = inspectBlueprint(createMainBlueprint())
		const consumerNode = inspection.nodes.find(node => node.resolved && node.node.id === 'consumer') as ResolvedBlueprintInspectionNode
		const isolatedId = vertexIdOf(consumerNode, 'property', 'isolated')

		const defaultGraph = projectSemanticGraph(inspection)
		expect(defaultGraph.vertices.some(vertex => vertex.id === isolatedId))
			.toBe(false)

		const withIsolated = projectSemanticGraph(inspection, { showIsolatedMembers: true })
		const isolatedVertex = withIsolated.vertices.find(vertex => vertex.id === isolatedId)
		expect(isolatedVertex)
			.toBeDefined()
		expect(isolatedVertex?.clusterId)
			.toBe(`cluster:${consumerNode.nodeId}`)
	})

	it('produces deterministic output across repeated calls on the same inspection snapshot', () => {
		const inspection = inspectBlueprint(createMainBlueprint())
		const first = projectSemanticGraph(inspection, { showAbsent: true, showIsolatedMembers: true })
		const second = projectSemanticGraph(inspection, { showAbsent: true, showIsolatedMembers: true })

		expect(second.vertices.map(vertex => vertex.id))
			.toEqual(first.vertices.map(vertex => vertex.id))
		expect(second.edges.map(edge => edge.id))
			.toEqual(first.edges.map(edge => edge.id))
		expect(second.stubs.map(stub => stub.id))
			.toEqual(first.stubs.map(stub => stub.id))
	})

	it('projects transitivelyWrites verbatim from the compiler fact for a state.set write chain', () => {
		const blueprint = system.createBlueprint({ id: 'root', type: 'graph-write-chain' })
		const inspection = inspectBlueprint(blueprint)
		const rootNode = inspection.getNode(inspection.rootNodeId) as ResolvedBlueprintInspectionNode
		expect(rootNode.resolved)
			.toBe(true)

		const graph = projectSemanticGraph(inspection)

		for (const name of ['a', 'b', 'c'] as const) {
			const fact = rootNode.methods.find(method => method.name === name)?.transitivelyWrites
			const vertex = graph.vertices.find(v => v.id === vertexIdOf(rootNode, 'method', name))
			expect(vertex)
				.toBeDefined()
			// Cross-checked against the compiler's own fact, never hardcoded/recomputed by the Lab.
			expect(vertex?.transitivelyWrites)
				.toBe(fact)
			expect(vertex?.transitivelyWrites)
				.toBe(true)
		}
	})

	it('projects transitivelyEmits verbatim from the compiler fact, beside transitivelyWrites', () => {
		const inspection = inspectBlueprint(system.createBlueprint({ id: 'root', type: 'graph-emitter' }))
		const rootNode = inspection.getNode(inspection.rootNodeId) as ResolvedBlueprintInspectionNode
		const graph = projectSemanticGraph(inspection)
		const flags = (name: string) => {
			const fact = rootNode.methods.find(method => method.name === name)
			const vertex = graph.vertices.find(v => v.id === vertexIdOf(rootNode, 'method', name))
			expect(vertex?.transitivelyEmits)
				.toBe(fact?.transitivelyEmits)
			expect(vertex?.transitivelyWrites)
				.toBe(fact?.transitivelyWrites)
			return { writes: vertex?.transitivelyWrites, emits: vertex?.transitivelyEmits }
		}

		expect(flags('ping'))
			.toEqual({ writes: false, emits: true })
		// Emits only through the Method it invokes.
		expect(flags('relay'))
			.toEqual({ writes: false, emits: true })
		expect(flags('bump'))
			.toEqual({ writes: true, emits: true })
		expect(flags('quiet'))
			.toEqual({ writes: false, emits: false })
	})

	it('projects a watcher as a member whose edges say which dependency triggers it', () => {
		const watching = createWidgetPlugin('graph-watching')
			.description(undocumented)
			.interfaces<{ state: { from: number, other: number, to: number }, watchers: { copy: void } }>()
			.state(state => state
				.from({ description: undocumented, validate: (input): input is number => typeof input === 'number' })
				.other({ description: undocumented, validate: (input): input is number => typeof input === 'number' })
				.to({ description: undocumented, validate: (input): input is number => typeof input === 'number' }))
			.watchers(watchers => watchers.copy({
				description: undocumented,
				registerDeps: ({ dep }) => ({ from: dep.self.state.get('from'), other: dep.self.state.get('other'), set: dep.self.state.set('to') }),
				on: ({ deps }) => [deps.from],
				immediate: true,
				execute: () => {},
			}))
			.done()
		const inspection = inspectBlueprint(createWidgetSystem({ plugins: [watching] as const })
			.createBlueprint({ id: 'root', type: 'graph-watching' }))
		const graph = projectSemanticGraph(inspection)
		const watcher = graph.vertices.find(vertex => vertex.kind === 'watcher')!
		expect(watcher)
			.toMatchObject({ name: 'copy', immediate: true })
		expect(graph.edges.map(edge => ({ from: edge.sourceVertexId, operation: edge.operation, member: edge.targetVertexId.split(':')
			.at(-1), triggers: edge.triggers })))
			.toEqual([
				{ from: watcher.id, operation: 'reads', member: 'from', triggers: true },
				{ from: watcher.id, operation: 'reads', member: 'other', triggers: undefined },
				{ from: watcher.id, operation: 'writes', member: 'to', triggers: undefined },
			])

		// Relations carries both facts on.
		const model = projectRelations(graph, { nodeId: watcher.nodeId, member: { type: 'watcher', name: 'copy' } })
		expect(model.mode === 'member' && model.selectedMember.immediate)
			.toBe(true)
		expect(model.mode === 'member' && model.dependsOn.flatMap(group => group.rows.map(row => [row.operation, row.triggers])))
			.toEqual([['reads', true], ['reads', undefined], ['writes', undefined]])
		const widget = projectRelations(graph, { nodeId: watcher.nodeId })
		expect(widget.mode === 'widget' && widget.selectedWidget.memberCounts)
			.toEqual({ state: 3, property: 0, method: 0, watcher: 1, total: 4 })
		expect(widget.mode === 'widget' && widget.internal.map(item => item.triggers))
			.toEqual([true, undefined, undefined])
	})

	it('overlays invalidCycles onto participating vertices and their connecting edges', () => {
		const blueprint = system.createBlueprint({ id: 'root', type: 'graph-cycle' })
		const inspection = inspectBlueprint(blueprint)
		expect(inspection.invalidCycles)
			.toHaveLength(1)

		const rootNode = inspection.getNode(inspection.rootNodeId) as ResolvedBlueprintInspectionNode
		const p1Id = vertexIdOf(rootNode, 'property', 'p1')
		const p2Id = vertexIdOf(rootNode, 'property', 'p2')

		const graph = projectSemanticGraph(inspection)
		expect(graph.invalidCycleVertexIds.has(p1Id))
			.toBe(true)
		expect(graph.invalidCycleVertexIds.has(p2Id))
			.toBe(true)

		const cycleEdges = graph.edges.filter(edge =>
			(edge.sourceVertexId === p1Id && edge.targetVertexId === p2Id)
			|| (edge.sourceVertexId === p2Id && edge.targetVertexId === p1Id),
		)
		expect(cycleEdges)
			.toHaveLength(2)
		expect(cycleEdges.every(edge => edge.invalidCycle))
			.toBe(true)
	})
})
