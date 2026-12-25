/**
 * Reuse of `registerDeps` results across the compiles of one `WidgetDocument` (Discussion #12, "`registerDeps`
 * may be reused across Blueprints (incremental compile)"): a member's earlier result is reused when its plugin,
 * its node's resolved config and every fact the call read are unchanged.
 *
 * What a call can read, and how each is recorded:
 *
 * - Its own node through `widget`, `slot` and `config`, and every node of that node's subtree through the facade's
 *   `source` and `slots`. A facade's content is a function of the node's source subtree and the System (`resolve`
 *   is pure normalization) but for `validate`, which nothing requires to be pure (it may ask a registry the host fills
 *   later) and which decides whether a config is resolved or replaced by `null`. So the record keys on the node's
 *   source object, and a compile in which a config of an unchanged source has another outcome reuses nothing
 *   ({@link configsHold}). A `SourcePatch` is copy-on-write: an
 *   unchanged subtree keeps its object, and a changed one gets a new object on every node of its path to the root.
 * - What `blueprint` answers: `getWidget`, `getParent` and `getLocation` reach nodes outside the subtree, so each
 *   answer is a recorded fact, its nodes named by their source objects. `root` is the whole tree, whose object every
 *   committed patch replaces, so a call that reads it is never reused. `getChildren` and `getChildrenAt` answer from
 *   the subtree of their argument, which the call already reached through a recorded fact.
 *
 * A result is kept only when it is data: a refinement (`validate`), or an accessor of a watcher's result (whose raw
 * result is kept for `on`), is code the call left behind, which can read the context after the call, where nothing
 * records it, and which keeps the compile it came from alive (and through its reused results every compile before
 * it). A Property's or Method's result is kept as the compiled tree, which its getters were read into while the call
 * was recorded. A watcher's is kept as a copy of its containers, and `on` of a later compile gets a copy of that copy:
 * `on` may edit the `deps` it is given (pick with `splice`, `sort` in place), and a Proxy that passes for data is not kept.
 *
 * Source objects name nodes only while each node has its own object and its facade does not depend on its
 * position, so a compile in which a source object stands for two nodes, repeats an ancestor or is cut off by
 * depth neither records nor reuses anything. A repeat is also a second node of one object, but depth is not:
 * a patch copies the plain objects and arrays it moves, yet keeps any other object, which can so reach a depth the
 * compile cuts off.
 */

import type { InternalNodeId } from '../internal/contract'
import type { WidgetId } from '../types'
import type { WorkingNode } from './recovery'
import { copyDepExpression, isDepExpression } from '../dep'
import { MAX_JSON_DEPTH } from '../json'

export const FACT_WIDGET = 1
export const FACT_PARENT = 2
export const FACT_LOCATION = 3

/**
 * The reads of one call through `blueprint`, as flat runs: `WIDGET id result`, `PARENT of result`,
 * `LOCATION of type slot index parent` (the last three `undefined` for the root).
 */
export type CallFacts = unknown[]

/**
 * How many slots of {@link CallFacts} one call may fill; a call that reads more is not reused. A call that looks at
 * every widget of the document would otherwise keep a list as long as the document, for each of its members.
 */
const MAX_FACT_SLOTS = 300

/**
 * The records of one node, by member slot: the plugin's Properties, then its Methods, then its watchers, each in
 * declaration order. `facts[slot]` is `undefined` when the member has no record, and `null` when its call read
 * nothing through `blueprint`. `results[slot]` is the compiled dependency tree of a Property or Method, which the
 * Blueprint holds anyway and which keeps the shape and every leaf's reference and refinements, and for a watcher a copy
 * ({@link copyOfData}) of what `registerDeps` returned, since `on` picks from its expressions.
 */
export interface NodeRecord {
	/** The node of this source object in the compile that made the record. */
	readonly nodeId: InternalNodeId
	/** Its raw config where `validate` accepted it, else `null`. */
	readonly rawConfig: unknown
	readonly results: unknown[]
	readonly facts: (CallFacts | null | undefined)[]
}

/** The records of one compile, by the source object of each node: also its index of nodes by source object. */
export type ReuseRecords = Map<object, NodeRecord>

/** Passed to a compile: the records of the previous compile, and the place for this compile's own. */
export interface DepsReuse {
	readonly previous: ReuseRecords | null
	next: ReuseRecords | null
}

/** An empty record for the node of each source object, or `null` when this compile must neither record nor reuse. */
export function indexNodesBySource(nodes: readonly WorkingNode[]): ReuseRecords | null {
	const bySource: ReuseRecords = new Map()
	for (const node of nodes) {
		if (node.repeatsAncestor || node.sourcePath.length >= MAX_JSON_DEPTH)
			return null
		const source = node.source
		if (source === null || typeof source !== 'object')
			continue
		if (bySource.has(source))
			return null
		bySource.set(source, { nodeId: node.nodeId, rawConfig: node.rawConfig, results: [], facts: [] })
	}
	return bySource
}

/** Whether `validate` accepts and rejects the configs of the nodes both compiles have as it did in the previous one. */
export function configsHold(previous: ReuseRecords, next: ReuseRecords): boolean {
	for (const [source, record] of next) {
		const earlier = previous.get(source)
		if (earlier !== undefined && !Object.is(earlier.rawConfig, record.rawConfig))
			return false
	}
	return true
}

/**
 * A copy of a watcher's `registerDeps` result, or `null` when it is not data (see the comment at the top): new
 * expressions for the same members, none of which carries a refinement, in new containers of the same shape, each a
 * plain object or array of data properties. What the result holds in two places stays one object, and property
 * attributes are kept, so `on` cannot tell the copy from the original, and what it writes on one reaches no other. A Proxy trap that throws makes the result no data, so that the copy never
 * fails a compile that would succeed from scratch.
 */
export function copyOfData(value: unknown): object | null {
	try {
		return copy(value, new Map())
	}
	catch {
		return null
	}
}

/** Another copy of a recorded one, for `on`. What it throws is the engine's: a host that is out of stack must see that. */
export function copyOfRecorded(data: object): object {
	return copy(data, new Map())!
}

/** A key that no container has. */
const UNLISTED_KEY = '(a key that no registerDeps result has)'

function copy(value: unknown, copies: Map<object, object>): object | null {
	if (value === null || typeof value !== 'object')
		return null
	const copied = copies.get(value)
	if (copied !== undefined)
		return copied
	if (isDepExpression(value)) {
		const expression = copyDepExpression(value)
		if (expression !== null)
			copies.set(value, expression)
		return expression
	}
	const prototype = Object.getPrototypeOf(value)
	const isArray = Array.isArray(value)
	if (prototype !== (isArray ? Array.prototype : Object.prototype) && prototype !== null)
		return null
	// A Proxy may answer keys that it does not list, which the copy would not.
	if ((value as Record<string, unknown>)[UNLISTED_KEY] !== undefined)
		return null
	const result: object = isArray ? [] : {}
	if (prototype === null)
		Object.setPrototypeOf(result, null)
	copies.set(value, result)
	for (const key of Reflect.ownKeys(value)) {
		const descriptor = Object.getOwnPropertyDescriptor(value, key)!
		if (!isArray || key !== 'length') {
			// A Proxy may answer a read with something else than its descriptor says.
			if (!('value' in descriptor) || (value as Record<PropertyKey, unknown>)[key] !== descriptor.value)
				return null
			descriptor.value = copy(descriptor.value, copies)
			if (descriptor.value === null)
				return null
			// The same as the definition below, which is several times slower.
			if (descriptor.writable && descriptor.enumerable && descriptor.configurable && key !== '__proto__') {
				(result as Record<PropertyKey, unknown>)[key] = descriptor.value
				continue
			}
		}
		else if (descriptor.writable && (result as unknown[]).length === descriptor.value) {
			continue
		}
		Object.defineProperty(result, key, descriptor)
	}
	if (!Object.isExtensible(value))
		Object.preventExtensions(result)
	return result
}

function isObject(value: unknown): value is object {
	return value !== null && typeof value === 'object'
}

/** Whether every fact of an earlier call holds in this compile. */
export function factsHold(
	facts: CallFacts | null,
	nodes: readonly WorkingNode[],
	nodeIdsByWidgetId: ReadonlyMap<WidgetId, readonly InternalNodeId[]>,
	bySource: ReadonlyMap<unknown, NodeRecord>,
): boolean {
	if (facts === null)
		return true
	let index = 0
	while (index < facts.length) {
		switch (facts[index]) {
			case FACT_WIDGET: {
				const ids = nodeIdsByWidgetId.get(facts[index + 1] as WidgetId)
				const result = ids === undefined || ids.length !== 1 ? null : nodes[ids[0]!]!.source
				if (result !== facts[index + 2])
					return false
				index += 3
				break
			}
			case FACT_PARENT: {
				const nodeId = bySource.get(facts[index + 1])?.nodeId
				if (nodeId === undefined)
					return false
				const parentNodeId = nodes[nodeId]!.parentNodeId
				if ((parentNodeId === null ? null : nodes[parentNodeId]!.source) !== facts[index + 2])
					return false
				index += 3
				break
			}
			case FACT_LOCATION: {
				const nodeId = bySource.get(facts[index + 1])?.nodeId
				if (nodeId === undefined)
					return false
				const node = nodes[nodeId]!
				const location = node.location
				if (location.type !== facts[index + 2])
					return false
				if (location.type !== 'root') {
					if (location.slot !== facts[index + 3] || location.index !== facts[index + 4] || nodes[node.parentNodeId!]!.source !== facts[index + 5])
						return false
				}
				index += 6
				break
			}
			default:
				return false
		}
	}
	return true
}

/**
 * Records the reads of the calls made while a list is set. The compile facade calls it from its navigation
 * methods; it is a no-op outside a recorded call.
 */
export interface FactRecorder {
	/** Whether a call is being recorded. */
	active: boolean
	/** Its reads, allocated by the first one. */
	list: CallFacts | null
	/**
	 * Set when the result of the call cannot be reused: it named a node by a value that is not an object, or read more
	 * than {@link MAX_FACT_SLOTS} allows. Nothing is recorded from then on.
	 */
	unreusable: boolean
}

/** The list for the next read of the call in progress, or `null` when it is not to be recorded. */
function openList(recorder: FactRecorder): CallFacts | null {
	if (!recorder.active || recorder.unreusable)
		return null
	const list = recorder.list ??= []
	if (list.length < MAX_FACT_SLOTS)
		return list
	recorder.unreusable = true
	recorder.list = null
	return null
}

/** `root`: see the comment at the top. */
export function recordRoot(recorder: FactRecorder): void {
	if (recorder.active)
		recorder.unreusable = true
}

export function recordWidget(recorder: FactRecorder, id: unknown, result: WorkingNode | null): void {
	const list = openList(recorder)
	if (list === null)
		return
	if (typeof id !== 'string' || (result !== null && !isObject(result.source)))
		recorder.unreusable = true
	else
		list.push(FACT_WIDGET, id, result === null ? null : result.source)
}

export function recordParent(recorder: FactRecorder, node: WorkingNode, parent: WorkingNode | null): void {
	const list = openList(recorder)
	if (list === null)
		return
	if (!isObject(node.source))
		recorder.unreusable = true
	else
		list.push(FACT_PARENT, node.source, parent === null ? null : parent.source)
}

export function recordLocation(recorder: FactRecorder, node: WorkingNode, parent: WorkingNode | null): void {
	const list = openList(recorder)
	if (list === null)
		return
	if (!isObject(node.source)) {
		recorder.unreusable = true
		return
	}
	const location = node.location
	if (location.type === 'root')
		list.push(FACT_LOCATION, node.source, 'root', undefined, undefined, undefined)
	else
		list.push(FACT_LOCATION, node.source, location.type, location.slot, location.index, parent!.source)
}
