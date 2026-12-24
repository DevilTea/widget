/**
 * Method write-effect analysis, Property purity diagnostics and evaluation-cycle analysis — compile
 * pipeline steps 10-13 (consolidated handoff §10).
 *
 * Normative contract: DevilTea/widget Discussion #12, Core composition architecture topic. Historical source (migrated): diagnostic #10 amendment "simplify method graph semantics; only Property safety is
 * normative" (COMMENT 18, superseding COMMENT 12's Property-reachable method-only SCC rule) and
 * consolidated handoff §9.
 *
 * A cyclic SCC (size > 1, or a singleton with a self-loop) is Blueprint-invalid iff it contains at
 * least one Property. Method-only cyclic SCCs are valid and receive no diagnostics.
 */

import type { BlueprintDependencyDiagnosticLocation, BlueprintDiagnostic } from '../diagnostic'
import type { CompiledGraphAnalysis, CompiledMemberRef, InternalNodeId, ResolvedBlueprintWidgetNode } from '../internal/contract'
import type { NonEmptyReadonlyArray } from '../types'
import type { GraphEdge } from './deps'
import type { WorkingNode } from './recovery'
import { EMITS, WRITES } from './deps'
import { dependencyDiagnostic, methodLocation, propertyLocation } from './diagnostics'
import { analyzeWatchers } from './watchers'

interface MemberRef {
	readonly nodeId: InternalNodeId
	readonly kind: 'property' | 'method'
	readonly name: string
}

function memberLocation(nodes: readonly WorkingNode[], ref: MemberRef): BlueprintDependencyDiagnosticLocation {
	const node = nodes[ref.nodeId]!.publicNode as ResolvedBlueprintWidgetNode
	return ref.kind === 'property' ? propertyLocation(node, ref.name) : methodLocation(node, ref.name)
}

/**
 * Propagates effects over Method->Method edges: a Method writes when it directly writes State or invokes a
 * Method that writes, and emits when it declares an Event in `emits` or invokes a Method that emits.
 * One work list over a callee->callers adjacency built once; a caller is revisited only when it gains a
 * flag, so each Method is queued at most twice. Marks `transitivelyWrites` / `transitivelyEmits` on each
 * node's already-built `CompiledMethodMember` map and returns the flags by member id.
 */
function computeMethodEffects(
	nodes: readonly WorkingNode[],
	edges: readonly GraphEdge[],
	memberCount: number,
	directEffects: Uint8Array,
	methodId: (nodeId: InternalNodeId, name: string) => number,
): Uint8Array {
	const effects = directEffects.slice()
	// Callers of each Method in compressed form: those of member `id` are `callers[offsets[id]]` to
	// `callers[offsets[id + 1] - 1]`.
	const offsets = new Int32Array(memberCount + 1)
	let callEdges = 0
	for (const edge of edges) {
		if (edge.fromKind === 'method' && edge.toKind === 'method') {
			offsets[edge.toId + 1]!++
			callEdges++
		}
	}
	for (let id = 0; id < memberCount; id++)
		offsets[id + 1]! += offsets[id]!
	const callers = new Int32Array(callEdges)
	const fill = offsets.slice(0, memberCount)
	for (const edge of edges) {
		if (edge.fromKind === 'method' && edge.toKind === 'method')
			callers[fill[edge.toId]!++] = edge.fromId
	}

	const workList: number[] = []
	for (let id = 0; id < memberCount; id++) {
		if (effects[id] !== 0)
			workList.push(id)
	}
	for (let index = 0; index < workList.length; index++) {
		const callee = workList[index]!
		const calleeEffects = effects[callee]!
		for (let at = offsets[callee]!; at < offsets[callee + 1]!; at++) {
			const caller = callers[at]!
			const callerEffects = effects[caller]!
			if ((callerEffects | calleeEffects) !== callerEffects) {
				effects[caller] = callerEffects | calleeEffects
				workList.push(caller)
			}
		}
	}

	for (const node of nodes) {
		if (!node.resolved)
			continue
		for (const [name, member] of node.methods) {
			const flags = effects[methodId(node.nodeId, name)]!
			if (flags !== 0)
				node.methods.set(name, { ...member, transitivelyWrites: (flags & WRITES) !== 0, transitivelyEmits: (flags & EMITS) !== 0 })
		}
	}

	return effects
}

/** What the diagnostic message says about the invoked Method, by effect flags. */
const effectWording = ['', 'writes State', 'emits an Event', 'writes State and emits an Event'] as const

function emitPurityDiagnostics(nodes: readonly WorkingNode[], edges: readonly GraphEdge[], methodEffects: Uint8Array, finalDiagnostics: BlueprintDiagnostic[]): void {
	for (const edge of edges) {
		if (edge.fromKind !== 'property' || edge.toKind !== 'method')
			continue
		const flags = methodEffects[edge.toId]!
		if (flags === 0)
			continue

		const ownerNode = nodes[edge.fromNodeId]!.publicNode as ResolvedBlueprintWidgetNode
		const targetNode = nodes[edge.toNodeId]!.publicNode as ResolvedBlueprintWidgetNode
		finalDiagnostics.push(dependencyDiagnostic(
			ownerNode,
			{ type: 'property', name: edge.fromName },
			'property-dependency-has-side-effects',
			`Property "${edge.fromName}" invokes method "${edge.toName}", which ${effectWording[flags]} (itself or through the Methods it invokes).`,
			edge.reference,
			[methodLocation(targetNode, edge.toName)],
		))
	}
}

/**
 * Evaluation-graph adjacency in compressed form: the targets of member `id` are
 * `targets[offsets[id]]` to `targets[offsets[id + 1] - 1]`, in edge-insertion order.
 */
function buildAdjacency(edges: readonly GraphEdge[], memberCount: number): { offsets: Int32Array, targets: Int32Array } {
	const offsets = new Int32Array(memberCount + 1)
	for (const edge of edges)
		offsets[edge.fromId + 1]!++
	for (let id = 0; id < memberCount; id++)
		offsets[id + 1]! += offsets[id]!

	const targets = new Int32Array(edges.length)
	const next = offsets.slice(0, memberCount)
	for (const edge of edges)
		targets[next[edge.fromId]!++] = edge.toId
	return { offsets, targets }
}

/**
 * Tarjan's strongly-connected-components algorithm over the evaluation graph, started from each member
 * in member order and visiting adjacency in edge-insertion order for determinism. Returns only the
 * cyclic components (more than one member, or one member with a self-loop), in the order Tarjan
 * completes them. A member without outgoing edges is a trivial component of its own and can never
 * take part in a cycle, so it is neither started from nor entered.
 */
function findCyclicComponents(memberCount: number, offsets: Int32Array, targets: Int32Array): number[][] {
	// `visitOrder` is one-based so that 0 means "not visited yet".
	const visitOrder = new Int32Array(memberCount)
	const lowlink = new Int32Array(memberCount)
	const onStack = new Uint8Array(memberCount)
	const hasSelfLoop = new Uint8Array(memberCount)
	// Tarjan's component stack, and the explicit replacement for the call stack of the textbook
	// recursion: a dependency chain as long as the Blueprint is large must not exhaust the engine's
	// stack. A member is on `callStack` while it is being expanded; `cursor[id]` is the next edge of
	// `id` to examine.
	const stack = new Int32Array(memberCount)
	const callStack = new Int32Array(memberCount)
	const cursor = new Int32Array(memberCount)
	let stackSize = 0
	let visited = 0
	const components: number[][] = []

	for (let root = 0; root < memberCount; root++) {
		if (visitOrder[root] !== 0 || offsets[root + 1] === offsets[root])
			continue

		let depth = 0
		callStack[depth++] = root
		visitOrder[root] = lowlink[root] = ++visited
		cursor[root] = offsets[root]!
		stack[stackSize++] = root
		onStack[root] = 1

		while (depth > 0) {
			const id = callStack[depth - 1]!
			if (cursor[id]! < offsets[id + 1]!) {
				const next = targets[cursor[id]!++]!
				if (next === id)
					hasSelfLoop[id] = 1
				if (visitOrder[next] === 0) {
					if (offsets[next + 1] === offsets[next])
						continue
					// Enter `next`; `id` resumes at its following edge once `next` completes.
					callStack[depth++] = next
					visitOrder[next] = lowlink[next] = ++visited
					cursor[next] = offsets[next]!
					stack[stackSize++] = next
					onStack[next] = 1
				}
				else if (onStack[next] === 1) {
					lowlink[id] = Math.min(lowlink[id]!, visitOrder[next]!)
				}
				continue
			}

			// All edges of `id` examined: complete it.
			depth--
			if (lowlink[id] === visitOrder[id]) {
				const component: number[] = []
				let member: number
				do {
					member = stack[--stackSize]!
					onStack[member] = 0
					component.push(member)
				} while (member !== id)
				if (component.length > 1 || hasSelfLoop[id] === 1)
					components.push(component)
			}
			if (depth > 0) {
				const parent = callStack[depth - 1]!
				lowlink[parent] = Math.min(lowlink[parent]!, lowlink[id]!)
			}
		}
	}

	return components
}

function emitCycleDiagnostics(
	nodes: readonly WorkingNode[],
	semanticOrder: readonly InternalNodeId[],
	memberCount: number,
	edges: readonly GraphEdge[],
	finalDiagnostics: BlueprintDiagnostic[],
): readonly (readonly CompiledMemberRef[])[] {
	const { offsets, targets } = buildAdjacency(edges, memberCount)
	const components = findCyclicComponents(memberCount, offsets, targets)
	if (components.length === 0)
		return []

	// Member id -> member, in the member order `resolveDependencies` numbered the members in.
	const memberOrder: MemberRef[] = []
	for (const nodeId of semanticOrder) {
		const node = nodes[nodeId]!
		if (!node.resolved)
			continue
		for (const name of node.properties.keys())
			memberOrder.push({ nodeId, kind: 'property', name })
		for (const name of node.methods.keys())
			memberOrder.push({ nodeId, kind: 'method', name })
	}

	const invalidCycles: (readonly CompiledMemberRef[])[] = []

	for (const component of components) {
		const refs = component
			.sort((a, b) => a - b)
			.map(id => memberOrder[id]!)

		const properties = refs.filter(ref => ref.kind === 'property')
		if (properties.length === 0)
			continue

		invalidCycles.push(refs.map(ref => ({ nodeId: ref.nodeId, member: { type: ref.kind, name: ref.name } })))

		// One frozen list per cycle, shared by every diagnostic of the cycle: a cycle of N members would
		// otherwise build N lists of N-1 fresh locations (quadratic memory and time). The list names every
		// member, the diagnostic's own Property included, in member order.
		const related = Object.freeze(refs.map(ref => Object.freeze(memberLocation(nodes, ref)))) as NonEmptyReadonlyArray<BlueprintDependencyDiagnosticLocation>

		for (const property of properties) {
			const ownerNode = nodes[property.nodeId]!.publicNode as ResolvedBlueprintWidgetNode

			finalDiagnostics.push(dependencyDiagnostic(
				ownerNode,
				{ type: 'property', name: property.name },
				'property-evaluation-cycle',
				`Property "${property.name}" participates in an evaluation cycle.`,
				undefined,
				related,
			))
		}
	}

	return invalidCycles
}

export function runGraphAnalysis(
	nodes: readonly WorkingNode[],
	semanticOrder: readonly InternalNodeId[],
	edges: readonly GraphEdge[],
	memberCount: number,
	directEffects: Uint8Array,
	methodId: (nodeId: InternalNodeId, name: string) => number,
	finalDiagnostics: BlueprintDiagnostic[],
): CompiledGraphAnalysis {
	const methodEffects = computeMethodEffects(nodes, edges, memberCount, directEffects, methodId)
	emitPurityDiagnostics(nodes, edges, methodEffects, finalDiagnostics)

	const invalidCycles = emitCycleDiagnostics(nodes, semanticOrder, memberCount, edges, finalDiagnostics)

	return {
		invalidCycles,
		...analyzeWatchers(nodes, semanticOrder, finalDiagnostics),
	}
}
