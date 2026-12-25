/**
 * `registerDeps` invocation and dependency target/member resolution — compile pipeline steps 7-9
 * (consolidated handoff §10).
 *
 * Normative contract: DevilTea/widget Discussion #12, Core composition architecture topic. Historical source (migrated): diagnostic #10 checkpoint D, amendments "dependency resolution and compiled-edge
 * invariants" (COMMENT 11) and "graph-analysis diagnostics" (COMMENT 12), consolidated handoff §8.
 */

import type { AnyDepExpression, DepExpressionInternals } from '../dep'
import type { BlueprintDependencyMember, BlueprintDependencyReference, BlueprintDiagnostic } from '../diagnostic'
import type {
	CompiledDependency,
	CompiledDependencyTree,
	InternalNodeId,
	ResolvedBlueprintWidgetNode,
} from '../internal/contract'
import type { AnyWidgetPluginTuple, WidgetPluginDefinition } from '../plugin'
import type { WidgetId } from '../types'
import type { WorkingNode } from './recovery'
import type { DepsReuse, ReuseRecords } from './reuse'
import type { CompileFacade } from './view'
import { createDependencyBuilder, createWidgetDependencyTarget, isDepExpression, readDepExpression } from '../dep'
import { compiledDependencyBrand, isCompiledDependency } from '../internal/contract'
import { readWidgetPluginDefinition } from '../plugin'
import { assertSyncValue } from '../runtime/sync'
import { dependencyDiagnostic, sharedWidgetLocation, widgetLocation } from './diagnostics'
import { configsHold, copyOfData, copyOfRecorded, factsHold, indexNodesBySource } from './reuse'

/** What {@link resolveDependencies}'s `earlierResult` returns when no earlier result holds. */
const NOT_REUSED: unique symbol = Symbol('not reused')

/** The member id of a watcher, which is no member of the evaluation graph. */
const NO_MEMBER_ID = -1

export interface GraphEdge {
	readonly fromKind: 'property' | 'method'
	readonly fromNodeId: InternalNodeId
	readonly fromName: string
	/** Dense member id of the owner (see {@link MemberIds}). */
	readonly fromId: number
	readonly toKind: 'property' | 'method'
	readonly toNodeId: InternalNodeId
	readonly toName: string
	/** Dense member id of the target (see {@link MemberIds}). */
	readonly toId: number
	readonly reference: BlueprintDependencyReference
}

/** Effect flags of a Method, by member id: it writes State, it emits an Event. */
export const WRITES = 1
export const EMITS = 2

export interface DependencyResolutionResult {
	/** Distinct edges in first-reference order. */
	readonly edges: readonly GraphEdge[]
	/** Number of Property and Method members of resolved nodes, i.e. the exclusive upper bound of a member id. */
	readonly memberCount: number
	/**
	 * The direct effects of each member, by member id: `WRITES` for a Method with a resolved `state.set` leaf,
	 * `EMITS` for one that declares an Event in `emits`; `0` for every other member.
	 */
	readonly directEffects: Uint8Array
	/** The member id of Method `name` of resolved node `nodeId`. */
	readonly methodId: (nodeId: InternalNodeId, name: string) => number
}

/**
 * Dense integer ids for the members of resolved nodes, in the evaluation-graph member order: semantic
 * traversal order, a node's Properties before its Methods, each in declaration order. `baseByNodeId`
 * holds a node's first id; `offsetsByNodeId` maps a member name to its id relative to that base (a
 * Method's offset already includes the node's Property count). Nodes with the same plugin share one
 * offsets table.
 */
interface MemberIds {
	readonly baseByNodeId: number[]
	readonly offsetsByNodeId: (MemberOffsets | undefined)[]
	readonly count: number
}

interface MemberOffsets {
	readonly properties: ReadonlyMap<string, number>
	readonly methods: ReadonlyMap<string, number>
	readonly size: number
}

function createMemberIds(nodes: readonly WorkingNode[], semanticOrder: readonly InternalNodeId[]): MemberIds {
	const offsetsByDefinition = new Map<WidgetPluginDefinition, MemberOffsets>()
	const baseByNodeId: number[] = []
	const offsetsByNodeId: (MemberOffsets | undefined)[] = []
	let count = 0
	for (const nodeId of semanticOrder) {
		const node = nodes[nodeId]!
		if (!node.resolved || node.plugin === null)
			continue
		const definition = readWidgetPluginDefinition(node.plugin)
		let offsets = offsetsByDefinition.get(definition)
		if (offsets === undefined) {
			const properties = new Map<string, number>()
			const methods = new Map<string, number>()
			let size = 0
			for (const name of definition.properties?.keys() ?? [])
				properties.set(name, size++)
			for (const name of definition.methods?.keys() ?? [])
				methods.set(name, size++)
			offsets = { properties, methods, size }
			offsetsByDefinition.set(definition, offsets)
		}
		baseByNodeId[nodeId] = count
		offsetsByNodeId[nodeId] = offsets
		count += offsets.size
	}
	return { baseByNodeId, offsetsByNodeId, count }
}

/**
 * The context of one `registerDeps` call, with `config` last when the plugin has the capability. Two literals
 * rather than a spread of a config fragment: this runs once per member, and the keys stay in the same order.
 */
function registerDepsContext(node: WorkingNode, hasConfig: boolean, widget: unknown, blueprint: unknown, dep: unknown, slot: (slotName: unknown) => readonly unknown[]): Record<string, unknown> {
	return hasConfig
		? { widget, blueprint, dep, slot, config: node.config }
		: { widget, blueprint, dep, slot }
}

/**
 * Set by {@link walkDeps} when a container listed its keys in an order that the tree cannot have (a Proxy may answer
 * `b` before `1`): a result that is resolved again from its tree would report its diagnostics in another order.
 */
let reordered = false

function walkDeps(value: unknown, resolveLeaf: (leaf: AnyDepExpression) => CompiledDependency, source = 'registerDeps()'): CompiledDependencyTree {
	if (isDepExpression(value))
		return resolveLeaf(value)

	if (Array.isArray(value)) {
		// Not `value.map`: a subclass may override it, or make it build an instance of its own, and the tree is mapped again
		// by every reuse and by each Runtime. A hole stays a hole.
		const { length } = value
		const result: CompiledDependencyTree[] = []
		for (let index = 0; index < length; index++) {
			if (index in value)
				result[index] = walkDeps(value[index], resolveLeaf, source)
		}
		result.length = length
		return Object.freeze(result) as CompiledDependencyTree
	}

	if (typeof value === 'object' && value !== null) {
		// A `registerDeps` container's keys are arbitrary plugin-authored strings, including special
		// JavaScript names (`__proto__`, `constructor`, ...). A plain `{}` plus bracket assignment would
		// let a `"__proto__"` key mutate this object's own `[[Prototype]]` instead of creating an own
		// member, after which prototype delegation would make the smuggled leaf visible through every
		// other key via `isCompiledDependency`. `Object.create(null)` keeps every key an own,
		// prototype-safe data property (COMMENT amendment: builder/member-key special-name safety).
		const result: Record<string, CompiledDependencyTree> = Object.create(null)
		const keys = Object.keys(value)
		let numeric = false
		for (const key of keys) {
			result[key] = walkDeps((value as Record<string, unknown>)[key], resolveLeaf, source)
			numeric ||= key >= '0' && key < ':'
		}
		if (numeric && Object.keys(result)
			.some((key, index) => key !== keys[index])) {
			reordered = true
		}
		return Object.freeze(result)
	}

	// A non-expression, non-container leaf can only be reached through a plugin `any`/contract escape
	// (COMMENT 31 §10): treat it the same as a `registerDeps` implementation throw, not as user data.
	throw new TypeError(`${source} returned a value that is neither a dependency expression nor a container of one; this is a plugin implementation bug.`)
}

/**
 * A compiled tree of an earlier compile, resolved again in this one: the same shape, in the same order as `walkDeps`
 * visited the expressions it came from, each leaf resolved from its reference and refinements.
 */
function rewalkDeps(tree: CompiledDependencyTree, resolveReference: (leaf: CompiledDependency) => CompiledDependency): CompiledDependencyTree {
	if (isCompiledDependency(tree))
		return resolveReference(tree)
	if (Array.isArray(tree)) {
		// A loop, as in `walkDeps`: `map` takes more stack per level, and a result that compiled once must compile again.
		const { length } = tree
		const result: CompiledDependencyTree[] = []
		for (let index = 0; index < length; index++) {
			if (index in tree)
				result[index] = rewalkDeps(tree[index]!, resolveReference)
		}
		result.length = length
		return Object.freeze(result) as CompiledDependencyTree
	}
	const result: Record<string, CompiledDependencyTree> = Object.create(null)
	for (const key of Object.keys(tree))
		result[key] = rewalkDeps((tree as Record<string, CompiledDependencyTree>)[key]!, resolveReference)
	return Object.freeze(result)
}

function describeMissingTarget(target: BlueprintDependencyReference['target']): string {
	switch (target.type) {
		case 'parent':
			return 'Dependency target (parent) does not exist.'
		case 'widget':
			return `Dependency target widget "${target.widgetId}" does not exist.`
		default:
			return 'Dependency target does not exist.'
	}
}

// The computed brand key goes last in these literals: V8's interpreter builds a literal whose first key is
// computed one property at a time, which is several times slower than a literal with constant leading keys.
// `Reflect.ownKeys` order is unaffected (string keys always precede symbol keys).
function absentDependency(reference: BlueprintDependencyReference, refinements: DepExpressionInternals['refinements']): CompiledDependency {
	return { status: 'absent', reference, refinements, [compiledDependencyBrand]: true }
}

// Every other ordinary resolution failure is `invalid`, never `absent` (diagnostic #10 inspection
// amendment "inspection exact API v1 part 1"): `targetNodeId` is included only when cardinality
// resolved to exactly one recovered node before the later step failed.
function invalidDependency(reference: BlueprintDependencyReference, refinements: DepExpressionInternals['refinements'], targetNodeId?: InternalNodeId): CompiledDependency {
	return targetNodeId === undefined
		? { status: 'invalid', reference, refinements, [compiledDependencyBrand]: true }
		: { status: 'invalid', reference, refinements, targetNodeId, [compiledDependencyBrand]: true }
}

/** A target that designates no node: `absent` when it is optional, otherwise `invalid` with a diagnostic. */
function missingTarget(
	ownerPublicNode: ResolvedBlueprintWidgetNode,
	member: BlueprintDependencyMember,
	reference: BlueprintDependencyReference,
	refinements: DepExpressionInternals['refinements'],
	finalDiagnostics: BlueprintDiagnostic[],
): CompiledDependency {
	const { target } = reference
	if ((target.type === 'parent' || target.type === 'widget') && target.optional)
		return absentDependency(reference, refinements)
	finalDiagnostics.push(dependencyDiagnostic(ownerPublicNode, member, 'missing-dependency-target', describeMissingTarget(target), reference))
	return invalidDependency(reference, refinements)
}

function resolveLeaf(
	nodes: readonly WorkingNode[],
	nodeIdsByWidgetId: ReadonlyMap<WidgetId, readonly InternalNodeId[]>,
	rootNodeId: InternalNodeId,
	ownerNodeId: InternalNodeId,
	ownerMemberId: number,
	member: BlueprintDependencyMember,
	reference: BlueprintDependencyReference,
	refinements: DepExpressionInternals['refinements'],
	finalDiagnostics: BlueprintDiagnostic[],
	memberIds: MemberIds,
	edges: GraphEdge[],
	edgeKeys: Set<number>,
	directEffects: Uint8Array,
): CompiledDependency {
	const { target, operation } = reference
	const owner = nodes[ownerNodeId]!
	const ownerPublicNode = owner.publicNode as ResolvedBlueprintWidgetNode

	// A Property-owned `state-set` expression is impossible through the legitimate dep grammar (the
	// fluent builder never exposes `.set` to a property consumer); reaching this is only possible via a
	// JS / `any` contract escape (COMMENT 31 §10 amendment). Property members must stay transitively
	// side-effect free, so this is a plugin implementation bug, never a silently-accepted resolved edge
	// or a normal Blueprint diagnostic.
	if (operation.type === 'state-set' && member.type === 'property') {
		throw new TypeError(
			'registerDeps() produced a state-set dependency owned by a Property; Property members must remain side-effect free. This is a plugin implementation bug.',
		)
	}

	// No array for the targets that name one node: this runs once per dependency leaf.
	let targetNodeId: InternalNodeId
	switch (target.type) {
		case 'self':
			targetNodeId = ownerNodeId
			break
		case 'root':
			targetNodeId = rootNodeId
			break
		case 'parent':
			if (owner.parentNodeId === null)
				return missingTarget(ownerPublicNode, member, reference, refinements, finalDiagnostics)
			targetNodeId = owner.parentNodeId
			break
		case 'widget': {
			const candidateIds = nodeIdsByWidgetId.get(target.widgetId)
			if (candidateIds === undefined || candidateIds.length === 0)
				return missingTarget(ownerPublicNode, member, reference, refinements, finalDiagnostics)
			if (candidateIds.length > 1) {
				const related = candidateIds.map(id => sharedWidgetLocation(nodes[id]!.publicNode))
				finalDiagnostics.push(dependencyDiagnostic(ownerPublicNode, member, 'ambiguous-dependency-target', 'Dependency target is ambiguous: multiple widgets share that id.', reference, related))
				return invalidDependency(reference, refinements)
			}
			targetNodeId = candidateIds[0]!
			break
		}
	}

	const targetWorking = nodes[targetNodeId]!

	if (!targetWorking.resolved) {
		finalDiagnostics.push(dependencyDiagnostic(ownerPublicNode, member, 'unresolved-dependency-target', 'Dependency target could not be resolved to a widget.', reference, [widgetLocation(targetWorking.publicNode)]))
		return invalidDependency(reference, refinements, targetNodeId)
	}

	const targetDefinition = readWidgetPluginDefinition(targetWorking.plugin!)
	const targetPublicNode = targetWorking.publicNode as ResolvedBlueprintWidgetNode

	if (operation.type === 'state-get' || operation.type === 'state-set') {
		if (targetDefinition.state === null) {
			finalDiagnostics.push(dependencyDiagnostic(ownerPublicNode, member, 'missing-dependency-capability', 'Dependency target has no state capability.', reference, [widgetLocation(targetPublicNode)]))
			return invalidDependency(reference, refinements, targetNodeId)
		}
		if (!targetDefinition.state.has(operation.key)) {
			finalDiagnostics.push(dependencyDiagnostic(ownerPublicNode, member, 'missing-dependency-member', `Dependency target has no state member "${operation.key}".`, reference, [widgetLocation(targetPublicNode)]))
			return invalidDependency(reference, refinements, targetNodeId)
		}
		if (operation.type === 'state-set' && member.type === 'method')
			directEffects[ownerMemberId]! |= WRITES
	}
	else if (operation.type === 'property-get') {
		if (targetDefinition.properties === null) {
			finalDiagnostics.push(dependencyDiagnostic(ownerPublicNode, member, 'missing-dependency-capability', 'Dependency target has no properties capability.', reference, [widgetLocation(targetPublicNode)]))
			return invalidDependency(reference, refinements, targetNodeId)
		}
		if (!targetDefinition.properties.has(operation.name)) {
			finalDiagnostics.push(dependencyDiagnostic(ownerPublicNode, member, 'missing-dependency-member', `Dependency target has no property "${operation.name}".`, reference, [widgetLocation(targetPublicNode)]))
			return invalidDependency(reference, refinements, targetNodeId)
		}
		const toId = memberIds.baseByNodeId[targetNodeId]! + memberIds.offsetsByNodeId[targetNodeId]!.properties.get(operation.name)!
		// `ownerMemberId * count + toId` is injective because `toId < count`.
		const key = ownerMemberId * memberIds.count + toId
		if (member.type !== 'watcher' && !edgeKeys.has(key)) {
			edgeKeys.add(key)
			edges.push({ fromKind: member.type, fromNodeId: ownerNodeId, fromName: member.name, fromId: ownerMemberId, toKind: 'property', toNodeId: targetNodeId, toName: operation.name, toId, reference })
		}
	}
	else {
		if (targetDefinition.methods === null) {
			finalDiagnostics.push(dependencyDiagnostic(ownerPublicNode, member, 'missing-dependency-capability', 'Dependency target has no methods capability.', reference, [widgetLocation(targetPublicNode)]))
			return invalidDependency(reference, refinements, targetNodeId)
		}
		if (!targetDefinition.methods.has(operation.name)) {
			finalDiagnostics.push(dependencyDiagnostic(ownerPublicNode, member, 'missing-dependency-member', `Dependency target has no method "${operation.name}".`, reference, [widgetLocation(targetPublicNode)]))
			return invalidDependency(reference, refinements, targetNodeId)
		}
		const toId = memberIds.baseByNodeId[targetNodeId]! + memberIds.offsetsByNodeId[targetNodeId]!.methods.get(operation.name)!
		const key = ownerMemberId * memberIds.count + toId
		if (member.type !== 'watcher' && !edgeKeys.has(key)) {
			edgeKeys.add(key)
			edges.push({ fromKind: member.type, fromNodeId: ownerNodeId, fromName: member.name, fromId: ownerMemberId, toKind: 'method', toNodeId: targetNodeId, toName: operation.name, toId, reference })
		}
	}

	return {
		status: 'resolved',
		targetNodeId,
		reference,
		refinements,
		[compiledDependencyBrand]: true,
	}
}

/**
 * `slot(name)` of a `registerDeps` context: one `dep.widget(child.id)` target per resolved child of the
 * widget's own slot, in Blueprint order. An unresolved child has no widget to depend on and is left out. A
 * name the plugin does not declare is a contract violation.
 */
function slotChildTargets(nodes: readonly WorkingNode[], node: WorkingNode, owner: 'Property' | 'Method' | 'Watcher', name: string, slotName: unknown): readonly unknown[] {
	const children = typeof slotName === 'string' ? node.semanticSlots.get(slotName) : undefined
	if (children === undefined)
		throw new TypeError(`${owner} "${name}"'s registerDeps: slot(${typeof slotName === 'string' ? JSON.stringify(slotName) : typeof slotName}) names a slot that plugin "${node.type}" does not declare. This is a plugin implementation bug.`)

	const targets: unknown[] = []
	for (const childNodeId of children) {
		const child = nodes[childNodeId]!
		if (child.resolved && child.id !== null)
			targets.push(createWidgetDependencyTarget(child.id))
	}
	return Object.freeze(targets)
}

/**
 * The `slot` of a `registerDeps` context. Made here, not inside `resolveDependencies`: a refinement may keep it as long as
 * the Blueprint lives, and with it the scope it was made in, which holds the previous compile's records.
 */
function slotReader(nodes: readonly WorkingNode[], node: WorkingNode, owner: 'Property' | 'Method' | 'Watcher', name: string): (slotName: unknown) => readonly unknown[] {
	return slotName => slotChildTargets(nodes, node, owner, name, slotName)
}

export function resolveDependencies(
	nodes: readonly WorkingNode[],
	semanticOrder: readonly InternalNodeId[],
	rootNodeId: InternalNodeId,
	nodeIdsByWidgetId: ReadonlyMap<WidgetId, readonly InternalNodeId[]>,
	compileFacade: CompileFacade<AnyWidgetPluginTuple>,
	finalDiagnostics: BlueprintDiagnostic[],
	reuse?: DepsReuse,
): DependencyResolutionResult {
	const memberIds = createMemberIds(nodes, semanticOrder)

	// Reuse of earlier `registerDeps` results (`reuse.ts`): `next` is `null` when this compile neither records nor reuses.
	const next: ReuseRecords | null = reuse === undefined ? null : indexNodesBySource(nodes)
	const earlierRecords = next === null ? null : reuse!.previous
	const previous = earlierRecords !== null && configsHold(earlierRecords, next!) ? earlierRecords : null
	if (reuse !== undefined)
		reuse.next = next
	const recorder = compileFacade.recorder

	/**
	 * The earlier result of member `slot` (see `NodeRecord` in `reuse.ts`) when all its facts hold, kept with them for the next
	 * compile (a Property or Method then replaces it with the tree it resolves from it); otherwise `NOT_REUSED`, and the
	 * call that follows is recorded.
	 */
	function earlierResult(node: WorkingNode, slot: number): unknown {
		const source = node.source as object
		const earlier = previous === null ? undefined : previous.get(source)
		const facts = earlier === undefined ? undefined : earlier.facts[slot]
		if (facts !== undefined && factsHold(facts, nodes, nodeIdsByWidgetId, next!)) {
			const record = next!.get(source)!
			record.results[slot] = earlier!.results[slot]
			record.facts[slot] = facts
			return earlier!.results[slot]
		}
		recorder.active = true
		recorder.list = null
		recorder.unreusable = false
		return NOT_REUSED
	}

	/**
	 * Ends the recording of the call just made, and keeps its result when it is data (`reusable`) and the call read
	 * nothing a later compile cannot check.
	 */
	function keep(node: WorkingNode, slot: number, result: unknown, reusable: boolean): void {
		recorder.active = false
		if (reusable && !recorder.unreusable) {
			const record = next!.get(node.source as object)!
			record.results[slot] = result
			record.facts[slot] = recorder.list
		}
	}
	const edges: GraphEdge[] = []
	const edgeKeys = new Set<number>()
	const directEffects = new Uint8Array(memberIds.count)

	// Whether a leaf that `resolve` met since the last reset has a refinement: a result that holds one is not reused.
	let refined = false
	const resolve = (ownerNodeId: InternalNodeId, ownerMemberId: number, member: BlueprintDependencyMember, leaf: AnyDepExpression): CompiledDependency => {
		const { reference, refinements } = readDepExpression(leaf)
		if (refinements.length !== 0)
			refined = true
		return resolveLeaf(nodes, nodeIdsByWidgetId, rootNodeId, ownerNodeId, ownerMemberId, member, reference, refinements, finalDiagnostics, memberIds, edges, edgeKeys, directEffects)
	}
	const resolveAgain = (ownerNodeId: InternalNodeId, ownerMemberId: number, member: BlueprintDependencyMember, tree: unknown): CompiledDependencyTree =>
		rewalkDeps(tree as CompiledDependencyTree, leaf => resolveLeaf(nodes, nodeIdsByWidgetId, rootNodeId, ownerNodeId, ownerMemberId, member, leaf.reference, leaf.refinements, finalDiagnostics, memberIds, edges, edgeKeys, directEffects))

	// Properties (step 7), then methods (step 8), each in semantic traversal + declaration order.
	for (const nodeId of semanticOrder) {
		const node = nodes[nodeId]!
		if (!node.resolved || node.plugin === null)
			continue
		const definition = readWidgetPluginDefinition(node.plugin)
		if (definition.properties === null)
			continue

		const hasConfig = definition.config !== null
		let index = -1
		for (const [name, propertyDefinition] of definition.properties) {
			index++
			// A present callback returning `undefined`/`null` (only reachable via a JS/`any` contract
			// escape) is malformed callback output, not the same as the callback being omitted; only an
			// *omitted* callback synthesizes empty deps. `walkDeps` already throws on any non-expression,
			// non-container value (including `null`/`undefined`), so a present callback's result is
			// always routed through it unmodified.
			const member: BlueprintDependencyMember = { type: 'property', name }
			const ownerMemberId = memberIds.baseByNodeId[nodeId]! + memberIds.offsetsByNodeId[nodeId]!.properties.get(name)!
			const recorded = next !== null && propertyDefinition.registerDeps !== undefined
			const earlier = recorded ? earlierResult(node, index) : NOT_REUSED
			let deps: CompiledDependencyTree
			if (earlier !== NOT_REUSED) {
				deps = resolveAgain(nodeId, ownerMemberId, member, earlier)
				next!.get(node.source as object)!.results[index] = deps
			}
			else {
				let rawDeps: unknown = {}
				if (propertyDefinition.registerDeps !== undefined) {
					rawDeps = propertyDefinition.registerDeps(registerDepsContext(
						node,
						hasConfig,
						compileFacade.facadeForNodeId(nodeId),
						compileFacade.view,
						createDependencyBuilder<never, 'property'>(),
						slotReader(nodes, node, 'Property', name),
					))
					assertSyncValue(rawDeps, `Property "${name}"'s registerDeps`)
				}
				refined = false
				reordered = false
				deps = walkDeps(rawDeps, leaf => resolve(nodeId, ownerMemberId, member, leaf))
				if (recorded)
					keep(node, index, deps, !refined && !reordered)
			}
			node.properties.set(name, { name, definition: propertyDefinition, deps })
		}
	}

	for (const nodeId of semanticOrder) {
		const node = nodes[nodeId]!
		if (!node.resolved || node.plugin === null)
			continue
		const definition = readWidgetPluginDefinition(node.plugin)
		if (definition.methods === null)
			continue

		const hasConfig = definition.config !== null
		let index = -1
		for (const [name, methodDefinition] of definition.methods) {
			index++
			// Same "omitted vs malformed" distinction as the properties loop above.
			const member: BlueprintDependencyMember = { type: 'method', name }
			const ownerMemberId = memberIds.baseByNodeId[nodeId]! + memberIds.offsetsByNodeId[nodeId]!.methods.get(name)!
			const slot = (definition.properties?.size ?? 0) + index
			const recorded = next !== null && methodDefinition.registerDeps !== undefined
			const earlier = recorded ? earlierResult(node, slot) : NOT_REUSED
			let deps: CompiledDependencyTree
			if (earlier !== NOT_REUSED) {
				deps = resolveAgain(nodeId, ownerMemberId, member, earlier)
				next!.get(node.source as object)!.results[slot] = deps
			}
			else {
				let rawDeps: unknown = {}
				if (methodDefinition.registerDeps !== undefined) {
					rawDeps = methodDefinition.registerDeps(registerDepsContext(
						node,
						hasConfig,
						compileFacade.facadeForNodeId(nodeId),
						compileFacade.view,
						createDependencyBuilder<never, 'method'>(),
						slotReader(nodes, node, 'Method', name),
					))
					assertSyncValue(rawDeps, `Method "${name}"'s registerDeps`)
				}
				refined = false
				reordered = false
				deps = walkDeps(rawDeps, leaf => resolve(nodeId, ownerMemberId, member, leaf))
				if (recorded)
					keep(node, slot, deps, !refined && !reordered)
			}
			node.methods.set(name, { name, definition: methodDefinition, deps, transitivelyWrites: false, transitivelyEmits: false })
			if (methodDefinition.emits !== undefined && methodDefinition.emits.length > 0)
				directEffects[ownerMemberId]! |= EMITS
		}
	}

	// Watchers last, in the same order. Nothing can depend on a watcher, so its leaves add no evaluation-graph
	// edge: `analyzeWatchers` reads the compiled trees.
	for (const nodeId of semanticOrder) {
		const node = nodes[nodeId]!
		if (!node.resolved || node.plugin === null)
			continue
		const definition = readWidgetPluginDefinition(node.plugin)
		if (definition.watchers === null)
			continue

		const hasConfig = definition.config !== null
		let index = -1
		for (const [name, watcherDefinition] of definition.watchers) {
			index++
			const slot = (definition.properties?.size ?? 0) + (definition.methods?.size ?? 0) + index
			let rawDeps: unknown = next === null ? NOT_REUSED : earlierResult(node, slot)
			const called = rawDeps === NOT_REUSED
			if (!called) {
				// `on` may edit what it gets, and the record is for the next compile.
				rawDeps = copyOfRecorded(rawDeps as object)
			}
			else {
				rawDeps = watcherDefinition.registerDeps(registerDepsContext(
					node,
					hasConfig,
					compileFacade.facadeForNodeId(nodeId),
					compileFacade.view,
					createDependencyBuilder<never, 'method'>(),
					slotReader(nodes, node, 'Watcher', name),
				))
				assertSyncValue(rawDeps, `Watcher "${name}"'s registerDeps`)
			}

			const member: BlueprintDependencyMember = { type: 'watcher', name }
			const leafByExpression = new Map<AnyDepExpression, CompiledDependency>()
			reordered = false
			const deps = walkDeps(rawDeps, (expression) => {
				// An expression that is registered in two places is one leaf: `on` cannot tell the places apart.
				let leaf = leafByExpression.get(expression)
				if (leaf === undefined) {
					leaf = resolve(nodeId, NO_MEMBER_ID, member, expression)
					leafByExpression.set(expression, leaf)
				}
				return leaf
			})
			// Copied before `on`, which may edit it, and recorded up to here: a Proxy's traps may still read the context.
			if (called && next !== null) {
				const data = reordered ? null : copyOfData(rawDeps)
				keep(node, slot, data, data !== null)
			}
			const on = pickTriggers(name, watcherDefinition.on({ deps: rawDeps }), leafByExpression)
			node.watchers.set(name, { nodeId, name, definition: watcherDefinition, deps, on })
		}
	}

	return {
		edges,
		memberCount: memberIds.count,
		directEffects,
		// Defined for the Methods of resolved nodes only: `node.methods` is filled from the same `definition.methods` the
		// member ids were assigned from, so every name it holds has an id.
		methodId: (nodeId, name) => memberIds.baseByNodeId[nodeId]! + memberIds.offsetsByNodeId[nodeId]!.methods.get(name)!,
	}
}

/**
 * The leaves `on` picked, each once. `on` returns the very expressions `registerDeps` returned, so identity tells
 * them; anything else is a contract violation.
 */
function pickTriggers(name: string, picked: unknown, leafByExpression: ReadonlyMap<AnyDepExpression, CompiledDependency>): readonly CompiledDependency[] {
	if (!Array.isArray(picked) || picked.length === 0)
		throw new TypeError(`Watcher "${name}"'s on must return a non-empty array of dependencies. This is a plugin implementation bug.`)
	const triggers = new Set<CompiledDependency>()
	walkDeps(picked, (expression) => {
		const leaf = leafByExpression.get(expression)
		if (leaf === undefined)
			throw new TypeError(`Watcher "${name}"'s on returned a dependency that its registerDeps did not return. This is a plugin implementation bug.`)
		const { type } = leaf.reference.operation
		if (type !== 'state-get' && type !== 'property-get')
			throw new TypeError(`Watcher "${name}"'s on returned a ${type} dependency; only State and Property reads can trigger. This is a plugin implementation bug.`)
		triggers.add(leaf)
		return leaf
	}, `Watcher "${name}"'s on`)
	return Object.freeze([...triggers])
}

/** Every leaf of a compiled dependency tree, in container order. */
export function* compiledLeaves(tree: CompiledDependencyTree): Generator<CompiledDependency> {
	if (isCompiledDependency(tree)) {
		yield tree
		return
	}
	for (const child of Object.values(tree))
		yield* compiledLeaves(child as CompiledDependencyTree)
}
