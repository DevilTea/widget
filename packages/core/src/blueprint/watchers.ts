/**
 * Watcher analysis: one writer per State among the watchers, no watcher that triggers itself, and one order in
 * which a watcher that reads what another one writes comes after it.
 *
 * All three are answered by one graph whose edges read "depends on": a watcher, Property or Method depends on
 * what its `registerDeps` reads or invokes, and a State on the watcher that writes it. A strongly connected
 * component with two or more watchers is a cycle between them. One with a single watcher triggers itself exactly
 * when something its `on` picks lies in the same component; reading its own result otherwise is allowed. Tarjan's
 * algorithm completes a component after everything it depends on, so the completion order is the run order.
 *
 * Like the evaluation graph, it covers declared dependencies only, and a Method that writes in one branch counts
 * as writing. Normative contract: DevilTea/widget Discussion #12, "Watchers, and `loadState()` in place of
 * `overrideStateDefaults`".
 */

import type { BlueprintDiagnostic, BlueprintWatcherCycleStep, BlueprintWatcherDiagnosticLocation } from '../diagnostic'
import type { CompiledDependencyTree, CompiledWatcherMember, InternalNodeId, ResolvedBlueprintWidgetNode } from '../internal/contract'
import type { NonEmptyReadonlyArray } from '../types'
import type { WorkingNode } from './recovery'
import { compiledLeaves } from './deps'
import { methodLocation, propertyLocation, watcherLocation } from './diagnostics'

export interface WatcherAnalysis {
	readonly watchers: readonly CompiledWatcherMember[]
	readonly watchersByState: ReadonlyMap<string, readonly number[]>
}

const NO_WATCHERS: WatcherAnalysis = { watchers: [], watchersByState: new Map() }

type Cycle = NonEmptyReadonlyArray<BlueprintWatcherCycleStep>

/**
 * A vertex of the graph. `State`, `Property` and `Method` vertices are created when something is found to read
 * them, so the graph holds only what a watcher can reach.
 */
type Vertex
	= | { readonly kind: 'watcher', readonly index: number }
		| { readonly kind: 'state' | 'property' | 'method', readonly nodeId: InternalNodeId, readonly name: string }

export function analyzeWatchers(nodes: readonly WorkingNode[], semanticOrder: readonly InternalNodeId[], finalDiagnostics: BlueprintDiagnostic[]): WatcherAnalysis {
	const watchers: CompiledWatcherMember[] = []
	for (const nodeId of semanticOrder)
		watchers.push(...nodes[nodeId]!.watchers.values())
	if (watchers.length === 0)
		return NO_WATCHERS

	const publicNode = (nodeId: InternalNodeId) => nodes[nodeId]!.publicNode as ResolvedBlueprintWidgetNode
	// One frozen location per watcher, shared by every diagnostic and cycle step that names it.
	const locations = watchers.map(({ nodeId, name }) => Object.freeze(watcherLocation(publicNode(nodeId), name)))

	const writerByState = findWriters(nodes, watchers, locations, finalDiagnostics)

	const vertices: Vertex[] = []
	const targets: number[][] = []
	const idByKey = new Map<string, number>()
	const vertexId = (kind: 'state' | 'property' | 'method', nodeId: InternalNodeId, name: string): number => {
		const key = `${kind}:${nodeId}:${name}`
		let id = idByKey.get(key)
		if (id === undefined) {
			id = vertices.push({ kind, nodeId, name }) - 1
			idByKey.set(key, id)
		}
		return id
	}
	const readsOf = (tree: CompiledDependencyTree): number[] => {
		const reads: number[] = []
		for (const leaf of compiledLeaves(tree)) {
			if (leaf.status !== 'resolved')
				continue
			const { operation } = leaf.reference
			if (operation.type === 'state-get')
				reads.push(vertexId('state', leaf.targetNodeId, operation.key))
			else if (operation.type === 'property-get')
				reads.push(vertexId('property', leaf.targetNodeId, operation.name))
			else if (operation.type === 'method-invoke')
				reads.push(vertexId('method', leaf.targetNodeId, operation.name))
		}
		return reads
	}

	// Watchers take the first vertex ids, so a watcher's id is its index.
	watchers.forEach((_watcher, index) => vertices.push({ kind: 'watcher', index }))
	for (let id = 0; id < vertices.length; id++) {
		const vertex = vertices[id]!
		if (vertex.kind === 'watcher') {
			targets.push(readsOf(watchers[vertex.index]!.deps))
		}
		else if (vertex.kind === 'state') {
			const writer = writerByState.get(`${vertex.nodeId}:${vertex.name}`)
			targets.push(writer === undefined ? [] : [writer])
		}
		else {
			const node = nodes[vertex.nodeId]!
			targets.push(readsOf((vertex.kind === 'property' ? node.properties : node.methods).get(vertex.name)!.deps))
		}
	}
	const triggers = watchers.map(watcher => readsOf(watcher.on as CompiledDependencyTree))

	const component = completionOrder(targets)

	/** The shortest cycle from watcher `start` back to itself whose first read is one of `firstReads`. */
	const findCycle = (start: number, firstReads: readonly number[]): Cycle => {
		const cameFrom = new Map<number, number>()
		const queue: number[] = []
		const visit = (id: number, from: number): void => {
			if (component[id] === component[start] && !cameFrom.has(id)) {
				cameFrom.set(id, from)
				queue.push(id)
			}
		}
		for (const id of firstReads)
			visit(id, start)
		for (let head = 0; head < queue.length && !cameFrom.has(start); head++) {
			for (const id of targets[queue[head]!]!)
				visit(id, queue[head]!)
		}
		const path = [start]
		for (let id = cameFrom.get(start)!; id !== start; id = cameFrom.get(id)!)
			path.push(id)
		path.push(start)
		path.reverse()

		const steps: BlueprintWatcherCycleStep[] = []
		let reader = start
		let firstRead = path[1]!
		let through: BlueprintWatcherCycleStep['through'][number][] = []
		for (let position = 1; position < path.length; position++) {
			const vertex = vertices[path[position]!]!
			if (vertex.kind === 'watcher') {
				reader = vertex.index
				firstRead = path[position + 1]!
				through = []
			}
			else if (vertex.kind === 'state') {
				steps.push(Object.freeze({
					reader: locations[reader]!,
					read: triggers[reader]!.includes(firstRead) ? 'on' : 'registerDeps',
					through: Object.freeze(through),
					state: Object.freeze({ node: publicNode(vertex.nodeId), key: vertex.name }),
					writer: locations[path[position + 1]!]!,
				}))
			}
			else {
				through.push(Object.freeze((vertex.kind === 'property' ? propertyLocation : methodLocation)(publicNode(vertex.nodeId), vertex.name)) as typeof through[number])
			}
		}
		return Object.freeze(steps) as unknown as Cycle
	}

	const watchersByComponent = new Map<number, number[]>()
	watchers.forEach((_watcher, index) => {
		const members = watchersByComponent.get(component[index]!)
		if (members === undefined)
			watchersByComponent.set(component[index]!, [index])
		else
			members.push(index)
	})
	for (const [own, members] of watchersByComponent) {
		if (members.length === 1) {
			const index = members[0]!
			const firstReads = triggers[index]!.filter(id => component[id] === own)
			if (firstReads.length > 0) {
				const cycle = findCycle(index, firstReads)
				finalDiagnostics.push({ code: 'watcher-cycle', location: locations[index]!, message: `Watcher "${watchers[index]!.name}" writes what its own "on" depends on:\n${describeCycle(cycle)}`, cycle })
			}
			continue
		}
		// One cycle for all the watchers on it: a ring of N watchers has one, not N of length N.
		const cycleByWatcher = new Map<BlueprintWatcherDiagnosticLocation, Cycle>()
		for (const index of members) {
			let cycle = cycleByWatcher.get(locations[index]!)
			if (cycle === undefined) {
				cycle = findCycle(index, targets[index]!)
				for (const { reader } of cycle) {
					if (!cycleByWatcher.has(reader))
						cycleByWatcher.set(reader, cycle)
				}
			}
			finalDiagnostics.push({ code: 'watcher-cycle', location: locations[index]!, message: `Watchers depend on each other in a cycle:\n${describeCycle(cycle)}`, cycle })
		}
	}

	const order = watchers.map((_watcher, index) => index)
		.sort((a, b) => component[a]! - component[b]! || a - b)

	const watchersByState = new Map<string, number[]>()
	order.forEach((index, position) => {
		// What `on` reaches, up to the States: what another watcher reads does not trigger this one.
		const reached = new Set(triggers[index])
		for (const id of reached) {
			const vertex = vertices[id]!
			if (vertex.kind !== 'state') {
				for (const target of targets[id]!)
					reached.add(target)
				continue
			}
			const key = `${vertex.nodeId}:${vertex.name}`
			const positions = watchersByState.get(key)
			if (positions === undefined)
				watchersByState.set(key, [position])
			else
				positions.push(position)
		}
	})

	return { watchers: order.map(index => watchers[index]!), watchersByState }
}

/**
 * By State (`${nodeId}:${key}`), the index of the watcher that sets it, itself or through the Methods it invokes.
 * Reports every further watcher that sets the same State.
 */
function findWriters(nodes: readonly WorkingNode[], watchers: readonly CompiledWatcherMember[], locations: readonly BlueprintWatcherDiagnosticLocation[], finalDiagnostics: BlueprintDiagnostic[]): ReadonlyMap<string, number> {
	const writerByState = new Map<string, number>()
	watchers.forEach((watcher, index) => {
		const written = new Set<string>()
		const invoked = new Set<CompiledDependencyTree>([watcher.deps])
		// A Set visits what is added while it is iterated, each tree once.
		for (const tree of invoked) {
			for (const leaf of compiledLeaves(tree)) {
				if (leaf.status !== 'resolved')
					continue
				const { operation } = leaf.reference
				if (operation.type === 'method-invoke') {
					invoked.add(nodes[leaf.targetNodeId]!.methods.get(operation.name)!.deps)
					continue
				}
				if (operation.type !== 'state-set')
					continue
				const key = `${leaf.targetNodeId}:${operation.key}`
				if (written.has(key))
					continue
				written.add(key)
				const writer = writerByState.get(key)
				if (writer === undefined) {
					writerByState.set(key, index)
				}
				else {
					finalDiagnostics.push({
						code: 'watcher-write-conflict',
						location: locations[index]!,
						message: `Watcher "${watcher.name}" writes State "${operation.key}" of widget "${nodes[leaf.targetNodeId]!.id}", which watcher "${watchers[writer]!.name}" of widget "${nodes[watchers[writer]!.nodeId]!.id}" writes too.`,
						related: Object.freeze([locations[writer]!]) as NonEmptyReadonlyArray<BlueprintWatcherDiagnosticLocation>,
					})
				}
			}
		}
	})
	return writerByState
}

function describeCycle(cycle: Cycle): string {
	const lines: string[] = []
	for (const { reader, read, through, state, writer } of cycle) {
		const how = [read, ...through.map(({ type, node, name }) => `${type === 'property' ? 'Property' : 'Method'} ${node.id}.${name}`)].join(' -> ')
		lines.push(`  ${reader.node.id}.${reader.name} reads ${state.node.id}.${state.key} (${how}) <- ${writer.node.id}.${writer.name} writes it`)
	}
	return lines.join('\n')
}

/**
 * Tarjan's strongly-connected-components algorithm: the component number of every vertex, numbered in completion
 * order, so a component comes after every other one it depends on. Iterative, because a dependency chain as long as the
 * Blueprint is large must not exhaust the engine's stack.
 */
function completionOrder(targets: readonly (readonly number[])[]): Int32Array {
	const count = targets.length
	const component = new Int32Array(count)
		.fill(-1)
	// One-based, so that 0 means "not visited yet".
	const visitOrder = new Int32Array(count)
	const lowlink = new Int32Array(count)
	// The next target of each vertex to examine: `callStack` replaces the recursion of the textbook algorithm.
	const cursor = new Int32Array(count)
	const stack: number[] = []
	const callStack: number[] = []
	let visited = 0
	let completed = 0

	const enter = (id: number): void => {
		callStack.push(id)
		stack.push(id)
		visitOrder[id] = lowlink[id] = ++visited
	}
	for (let root = 0; root < count; root++) {
		if (visitOrder[root] !== 0)
			continue
		enter(root)
		while (callStack.length > 0) {
			const id = callStack[callStack.length - 1]!
			if (cursor[id]! < targets[id]!.length) {
				const next = targets[id]![cursor[id]!++]!
				if (visitOrder[next] === 0)
					enter(next)
				else if (component[next] === -1)
					lowlink[id] = Math.min(lowlink[id]!, visitOrder[next]!)
				continue
			}
			callStack.pop()
			if (lowlink[id] === visitOrder[id]) {
				let member: number
				do {
					member = stack.pop()!
					component[member] = completed
				} while (member !== id)
				completed++
			}
			if (callStack.length > 0) {
				const parent = callStack[callStack.length - 1]!
				lowlink[parent] = Math.min(lowlink[parent]!, lowlink[id]!)
			}
		}
	}
	return component
}
