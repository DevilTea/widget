/**
 * `toVueFlow()` — the final step of the `SemanticGraph -> toElkGraph() -> ELK layout -> toVueFlow()`
 * pipeline (diagnostic #13 Phase 5 "Dependency Graph implementation stack" comment): projects a laid-out
 * `SemanticGraph` into plain Vue Flow `nodes`/`edges`. Vue Flow is viewer-only here — every node is
 * `draggable: false`/`connectable: false` and no edge is `updatable`, so nothing in this module ever
 * produces an editable graph (diagnostic #13 Phase 5 "implementation stack" comment: "Do not enable graph
 * editing, edge creation, deletion or reparenting").
 */

import type { BlueprintDependencyReference } from '@deviltea/widget-core'
import type { InspectionNodeId } from '@deviltea/widget-core/inspection'
import type { Edge as VueFlowEdge, Node as VueFlowNode } from '@vue-flow/core'
import type { InspectorFocus } from '../lab/focus'
import type { GraphEdgeRoute } from './edge-geometry'
import type { LayoutedGraph } from './layout'
import type { GraphEdge, GraphEdgeOperation, GraphStubStatus, GraphVertexKind, SemanticGraph } from './types'
import type { GraphArrowKind } from './zoom-scale'
import { aggregateEdgeId } from './layout'

export type GraphNodeKind = 'cluster' | GraphVertexKind | 'stub'

export interface MemberCounts {
	readonly state: number
	readonly property: number
	readonly method: number
	readonly watcher: number
	readonly total: number
}

export interface GraphNodeData {
	readonly kind: GraphNodeKind
	readonly label: string
	readonly transitivelyWrites?: boolean
	readonly transitivelyEmits?: boolean
	readonly immediate?: boolean
	readonly invalidCycle?: boolean
	readonly stubStatus?: GraphStubStatus
	readonly isExpanded?: boolean
	readonly memberCount?: number
	readonly memberCounts?: MemberCounts
	readonly widgetId?: string
	readonly widgetType?: string
	readonly hasInvalidCycle?: boolean
	readonly isFocused?: boolean
	readonly isDimmed?: boolean
}

/**
 * What a highlighted edge is to the focused widget or member, in the words of the Relations view: the focus
 * **depends on** the other end (the edge leaves the focus) or is **used by** it (the edge arrives at the focus).
 * An edge between two members of the focus itself has neither.
 */
export type GraphEdgeRelation = 'depends-on' | 'used-by'

/** The Vue Flow edge type every Graph edge uses: `GraphCanvas.vue` registers its Bezier edge under this name. */
export const GRAPH_EDGE_TYPE = 'dependency'

/**
 * The colour family of the arrowhead (and so of the stroke it ends, `GraphCanvas.vue` styles both by this name). An edge
 * runs from the declaring owner to the member it declared a dependency on (`projection.ts`), and the arrowhead is on the
 * target: **the arrow points at what the owner depends on**. An edge around the focused widget or member is `accent`,
 * an invalid cycle or an invalid stub `danger`, otherwise the operation decides.
 */
function arrowKindOf(operation: GraphEdgeOperation, invalidCycle: boolean, relation: GraphEdgeRelation | undefined): GraphArrowKind {
	if (invalidCycle)
		return 'danger'
	if (relation !== undefined)
		return 'accent'
	if (operation === 'writes')
		return 'writes'
	if (operation === 'invokes')
		return 'invokes'
	return 'muted'
}

export interface GraphEdgeData {
	/** ELK's route points for this edge (canvas coordinates); the edge is drawn as Bezier curves through them. */
	readonly route?: GraphEdgeRoute
	/** The colour family of the arrowhead on the edge's target; the canvas picks the marker of that family and zoom. */
	readonly arrow: GraphArrowKind
	/** What the edge is to the focused widget or member; set only on a highlighted edge. */
	readonly relation?: GraphEdgeRelation
	/** The other end in words (`#sessions`, `#mode.value`, `invalid`): what the focus depends on, or what uses it. Set with `relation`. */
	readonly otherEnd?: string
	/** Both ends in words (`#sessions`, `#mode.value`, `invalid`): the accessible name of the edge is built from them (`graph/edge-a11y.ts`). */
	readonly sourceName?: string
	readonly targetName?: string
	/** A change of the target runs the watcher that declares this dependency (`GraphEdge.triggers`). */
	readonly triggers?: boolean
	readonly operation: GraphEdgeOperation
	/** Dependency-container path (diagnostic #13 Phase 5: belongs in edge details, never on the canvas). */
	readonly path: readonly (string | number)[]
	readonly reference: BlueprintDependencyReference
	readonly invalidCycle?: boolean
	readonly stubStatus?: GraphStubStatus
	readonly isDimmed?: boolean
	readonly count?: number
	readonly semanticEdges?: readonly GraphEdge[]
}

export type GraphFlowNode = VueFlowNode<GraphNodeData>
export type GraphFlowEdge = VueFlowEdge<GraphEdgeData>

export interface ToVueFlowOptions {
	readonly expandedClusterIds?: ReadonlySet<string>
	readonly focused?: InspectorFocus | null
	readonly rootNodeId?: InspectionNodeId
	/** The label of an aggregated edge: how many dependencies it stands for. English (`1 dep`, `4 deps`) when absent. */
	readonly countLabel?: (count: number) => string
}

function stubLabel(status: GraphStubStatus): string {
	return status === 'absent' ? 'absent' : 'invalid'
}

export function toVueFlow(
	graph: SemanticGraph,
	layout: LayoutedGraph,
	options?: ToVueFlowOptions,
): { nodes: GraphFlowNode[], edges: GraphFlowEdge[] } {
	const expandedClusterIds = options?.expandedClusterIds ?? new Set(graph.clusters.map(c => c.id))
	const focused = options?.focused

	// Determine active inspection target (member or non-root cluster)
	let activeMemberKey: string | null = null
	let activeClusterId: string | null = null

	if (focused?.member !== undefined) {
		activeMemberKey = `${focused.nodeId}:${focused.member.type}:${focused.member.name}`
	}
	else if (focused?.nodeId !== undefined && (options?.rootNodeId === undefined || focused.nodeId !== options.rootNodeId)) {
		activeClusterId = `cluster:${focused.nodeId}`
	}

	const hasActiveInspection = Boolean(activeMemberKey || activeClusterId)

	const clusterIdByVertex = new Map(graph.vertices.map(vertex => [vertex.id, vertex.clusterId] as const))

	interface CrossClusterGroup {
		readonly effectiveSource: string
		readonly effectiveTarget: string
		readonly edgeId: string
		readonly edges: GraphEdge[]
	}

	// Group cross-cluster edges and collect same-cluster edges
	const crossClusterMap = new Map<string, CrossClusterGroup>()
	const sameClusterEdges: GraphEdge[] = []

	for (const edge of graph.edges) {
		const sourceCluster = clusterIdByVertex.get(edge.sourceVertexId)
		const targetCluster = clusterIdByVertex.get(edge.targetVertexId)
		if (sourceCluster === undefined || targetCluster === undefined)
			continue

		if (sourceCluster === targetCluster) {
			sameClusterEdges.push(edge)
		}
		else {
			const effectiveSource = expandedClusterIds.has(sourceCluster) ? edge.sourceVertexId : sourceCluster
			const effectiveTarget = expandedClusterIds.has(targetCluster) ? edge.targetVertexId : targetCluster
			const key = JSON.stringify([effectiveSource, effectiveTarget])
			let group = crossClusterMap.get(key)
			if (group === undefined) {
				group = {
					effectiveSource,
					effectiveTarget,
					edgeId: aggregateEdgeId(effectiveSource, effectiveTarget),
					edges: [],
				}
				crossClusterMap.set(key, group)
			}
			group.edges.push(edge)
		}
	}

	// What the focus is, as semantic vertices: the member, or every member of the focused widget. An edge is related when
	// it touches one; everything else is dimmed. Relatedness is only ever decided against this set.
	const focusVertexIds = new Set<string>()
	if (activeMemberKey) {
		focusVertexIds.add(activeMemberKey)
	}
	else if (activeClusterId) {
		for (const vertex of graph.vertices) {
			if (vertex.clusterId === activeClusterId)
				focusVertexIds.add(vertex.id)
		}
	}
	const touchesFocus = (edge: GraphEdge): boolean => focusVertexIds.has(edge.sourceVertexId) || focusVertexIds.has(edge.targetVertexId)

	const relatedNodeIds = new Set<string>()
	const relatedEdgeIds = new Set<string>()
	const markRelatedEnd = (id: string): void => {
		relatedNodeIds.add(id)
		const cluster = clusterIdByVertex.get(id)
		if (cluster)
			relatedNodeIds.add(cluster)
	}

	if (activeMemberKey) {
		markRelatedEnd(activeMemberKey)
	}
	else if (activeClusterId) {
		relatedNodeIds.add(activeClusterId)
		for (const id of focusVertexIds)
			relatedNodeIds.add(id)
		for (const stub of graph.stubs) {
			if (clusterIdByVertex.get(stub.ownerVertexId) === activeClusterId)
				relatedNodeIds.add(stub.id)
		}
	}
	for (const stub of graph.stubs) {
		if (focusVertexIds.has(stub.ownerVertexId)) {
			relatedNodeIds.add(stub.id)
			relatedEdgeIds.add(`${stub.id}-edge`)
		}
	}
	for (const edge of sameClusterEdges) {
		if (touchesFocus(edge)) {
			relatedEdgeIds.add(edge.id)
			markRelatedEnd(edge.sourceVertexId)
			markRelatedEnd(edge.targetVertexId)
		}
	}
	for (const group of crossClusterMap.values()) {
		if (group.edges.some(touchesFocus)) {
			relatedEdgeIds.add(group.edgeId)
			markRelatedEnd(group.effectiveSource)
			markRelatedEnd(group.effectiveTarget)
		}
	}

	// What a related edge is to the focus, in the words of the Relations view: it leaves the focus (the focus depends on the
	// other end) or arrives at it (the other end uses the focus). An edge inside the focus has neither.
	const clusterById = new Map(graph.clusters.map(cluster => [cluster.id, cluster] as const))
	const vertexById = new Map(graph.vertices.map(vertex => [vertex.id, vertex] as const))
	const nameOf = (id: string): string => {
		const cluster = clusterById.get(id)
		if (cluster)
			return `#${cluster.widgetId}`
		const vertex = vertexById.get(id)
		return vertex ? `#${clusterById.get(vertex.clusterId)?.widgetId ?? ''}.${vertex.name}` : id
	}
	const relationOf = (edges: readonly GraphEdge[], effectiveSource: string, effectiveTarget: string): { relation: GraphEdgeRelation, otherEnd: string } | undefined => {
		if (!hasActiveInspection)
			return undefined
		const leaving = edges.some(edge => focusVertexIds.has(edge.sourceVertexId) && !focusVertexIds.has(edge.targetVertexId))
		const arriving = edges.some(edge => focusVertexIds.has(edge.targetVertexId) && !focusVertexIds.has(edge.sourceVertexId))
		if (leaving === arriving)
			return undefined
		return leaving ? { relation: 'depends-on', otherEnd: nameOf(effectiveTarget) } : { relation: 'used-by', otherEnd: nameOf(effectiveSource) }
	}
	const relationClass = (relation: GraphEdgeRelation | undefined): string => relation === undefined ? '' : ` graph-edge--${relation}`

	const nodes: GraphFlowNode[] = []

	// Clusters
	for (const cluster of graph.clusters) {
		const rect = layout.clusters.get(cluster.id)
		if (rect === undefined)
			continue
		const isExpanded = expandedClusterIds.has(cluster.id)
		const clusterMembers = graph.vertices.filter(v => v.clusterId === cluster.id)
		const hasInvalidCycle = clusterMembers.some(v => graph.invalidCycleVertexIds.has(v.id))
		// A focused member of a collapsed widget is not drawn, so its card shows the focus (one widget is expanded at a time,
		// issue #254, so the focused member is often inside a collapsed one).
		const isFocused = cluster.id === activeClusterId
			|| (!isExpanded && activeMemberKey !== null && clusterIdByVertex.get(activeMemberKey) === cluster.id)
		const isDimmed = hasActiveInspection && !relatedNodeIds.has(cluster.id)
		let stateCount = 0
		let propertyCount = 0
		let methodCount = 0
		let watcherCount = 0
		for (const v of clusterMembers) {
			if (v.kind === 'state')
				stateCount++
			else if (v.kind === 'property')
				propertyCount++
			else if (v.kind === 'method')
				methodCount++
			else if (v.kind === 'watcher')
				watcherCount++
		}

		nodes.push({
			id: cluster.id,
			type: 'cluster',
			position: { x: rect.x, y: rect.y },
			style: { width: `${rect.width}px`, height: `${rect.height}px` },
			data: {
				kind: 'cluster',
				label: cluster.label,
				widgetId: cluster.widgetId,
				widgetType: cluster.widgetType,
				isExpanded,
				memberCount: clusterMembers.length,
				memberCounts: {
					state: stateCount,
					property: propertyCount,
					method: methodCount,
					watcher: watcherCount,
					total: clusterMembers.length,
				},
				hasInvalidCycle,
				isFocused,
				isDimmed,
			},
			draggable: false,
			selectable: !isExpanded,
			connectable: false,
			zIndex: isExpanded ? -1 : 1,
		})
	}

	// Member vertices (only for expanded clusters)
	for (const vertex of graph.vertices) {
		if (!expandedClusterIds.has(vertex.clusterId))
			continue
		const rect = layout.vertices.get(vertex.id)
		if (rect === undefined)
			continue
		const isFocused = vertex.id === activeMemberKey
		const isDimmed = hasActiveInspection && !relatedNodeIds.has(vertex.id)

		nodes.push({
			id: vertex.id,
			type: 'member',
			parentNode: vertex.clusterId,
			position: { x: rect.x, y: rect.y },
			style: { width: `${rect.width}px`, height: `${rect.height}px` },
			data: {
				kind: vertex.kind,
				label: vertex.name,
				transitivelyWrites: vertex.transitivelyWrites,
				transitivelyEmits: vertex.transitivelyEmits,
				immediate: vertex.immediate,
				invalidCycle: graph.invalidCycleVertexIds.has(vertex.id),
				isFocused,
				isDimmed,
			},
			draggable: false,
			connectable: false,
		})
	}

	// Stubs (only for expanded clusters)
	for (const stub of graph.stubs) {
		const clusterId = clusterIdByVertex.get(stub.ownerVertexId)
		if (clusterId === undefined || !expandedClusterIds.has(clusterId))
			continue
		const rect = layout.stubs.get(stub.id)
		if (rect === undefined)
			continue
		const isDimmed = hasActiveInspection && !relatedNodeIds.has(stub.id)

		nodes.push({
			id: stub.id,
			type: 'stub',
			parentNode: clusterId,
			position: { x: rect.x, y: rect.y },
			style: { width: `${rect.width}px`, height: `${rect.height}px` },
			data: { kind: 'stub', label: stubLabel(stub.status), stubStatus: stub.status, isDimmed },
			draggable: false,
			selectable: false,
			connectable: false,
		})
	}

	const edges: GraphFlowEdge[] = []

	// Same-cluster edges (only for expanded clusters)
	for (const edge of sameClusterEdges) {
		const clusterId = clusterIdByVertex.get(edge.sourceVertexId)
		if (clusterId === undefined || !expandedClusterIds.has(clusterId))
			continue
		const isDimmed = hasActiveInspection && !relatedEdgeIds.has(edge.id)
		const related = relationOf([edge], edge.sourceVertexId, edge.targetVertexId)
		const relation = related?.relation

		edges.push({
			id: edge.id,
			source: edge.sourceVertexId,
			sourceHandle: 'b',
			target: edge.targetVertexId,
			targetHandle: 't',
			type: GRAPH_EDGE_TYPE,
			label: edge.operation,
			ariaLabel: edge.operation,
			class: `graph-edge graph-edge--${edge.operation}${edge.invalidCycle ? ' graph-edge--invalid-cycle' : ''}${isDimmed ? ' graph-edge--dimmed' : ''}${relationClass(relation)}`,
			data: { operation: edge.operation, path: edge.path, reference: edge.reference, invalidCycle: edge.invalidCycle, triggers: edge.triggers, isDimmed, route: layout.edges?.get(edge.id), arrow: arrowKindOf(edge.operation, edge.invalidCycle, relation), relation, otherEnd: related?.otherEnd, sourceName: nameOf(edge.sourceVertexId), targetName: nameOf(edge.targetVertexId) },
			selectable: true,
			updatable: false,
			focusable: true,
		})
	}

	// Cross-cluster presentation edges
	for (const group of crossClusterMap.values()) {
		const { effectiveSource, effectiveTarget, edgeId, edges: semanticEdges } = group
		const isDimmed = hasActiveInspection && !relatedEdgeIds.has(edgeId)
		const related = relationOf(semanticEdges, effectiveSource, effectiveTarget)
		const relation = related?.relation
		const primaryOp = semanticEdges[0]!.operation
		const invalidCycle = semanticEdges.some(e => e.invalidCycle)
		const isClusterLevel = effectiveSource.startsWith('cluster:') || effectiveTarget.startsWith('cluster:')
		const countLabel = options?.countLabel ?? ((count: number) => `${count} ${count === 1 ? 'dep' : 'deps'}`)
		const label = isClusterLevel
			? countLabel(semanticEdges.length)
			: (semanticEdges.length === 1 ? primaryOp : countLabel(semanticEdges.length))

		edges.push({
			id: edgeId,
			source: effectiveSource,
			sourceHandle: 'b',
			target: effectiveTarget,
			targetHandle: 't',
			type: GRAPH_EDGE_TYPE,
			label,
			ariaLabel: label,
			class: `graph-edge graph-edge--${primaryOp} graph-edge--aggregate${invalidCycle ? ' graph-edge--invalid-cycle' : ''}${isDimmed ? ' graph-edge--dimmed' : ''}${relationClass(relation)}`,
			data: {
				operation: primaryOp,
				path: semanticEdges[0]!.path,
				reference: semanticEdges[0]!.reference,
				invalidCycle,
				count: semanticEdges.length,
				semanticEdges,
				isDimmed,
				route: layout.edges?.get(edgeId),
				arrow: arrowKindOf(primaryOp, invalidCycle, relation),
				relation,
				otherEnd: related?.otherEnd,
				sourceName: nameOf(effectiveSource),
				targetName: nameOf(effectiveTarget),
			},
			selectable: true,
			updatable: false,
			focusable: true,
		})
	}

	// Stub edges (only for expanded clusters)
	for (const stub of graph.stubs) {
		const clusterId = clusterIdByVertex.get(stub.ownerVertexId)
		if (clusterId === undefined || !expandedClusterIds.has(clusterId))
			continue
		const stubEdgeId = `${stub.id}-edge`
		const isDimmed = hasActiveInspection && !relatedEdgeIds.has(stubEdgeId)
		const related = relatedEdgeIds.has(stubEdgeId) && focusVertexIds.has(stub.ownerVertexId)
			? { relation: 'depends-on' as const, otherEnd: stubLabel(stub.status) }
			: undefined
		const relation = related?.relation

		edges.push({
			id: stubEdgeId,
			source: stub.ownerVertexId,
			sourceHandle: 'b',
			target: stub.id,
			targetHandle: 't',
			type: GRAPH_EDGE_TYPE,
			label: stubLabel(stub.status),
			ariaLabel: stubLabel(stub.status),
			class: `graph-edge graph-edge--stub graph-edge--${stub.status}${isDimmed ? ' graph-edge--dimmed' : ''}${relationClass(relation)}`,
			data: { operation: stub.operation, path: stub.path, reference: stub.reference, stubStatus: stub.status, isDimmed, route: layout.edges?.get(stubEdgeId), arrow: stub.status === 'invalid' ? 'danger' : arrowKindOf(stub.operation, false, relation), relation, otherEnd: related?.otherEnd, sourceName: nameOf(stub.ownerVertexId), targetName: stubLabel(stub.status) },
			selectable: true,
			updatable: false,
			focusable: true,
		})
	}

	return { nodes, edges }
}
