/**
 * Blueprint compilation entry.
 *
 * Runs the full compile pipeline of diagnostic #10's consolidated handoff §10 (recovery -> identity ->
 * config -> semantic slots -> definition diagnostics -> structure validation -> dependency
 * registration/resolution -> write-effect/purity/cycle analysis -> finalize) and returns a public
 * `ValidWidgetSystemBlueprint` or `InvalidWidgetSystemBlueprint`, carrying the compiled internal model
 * under the `blueprintInternals` symbol for the Runtime unit (U3) to read.
 */

import type { BlueprintDiagnostic, BlueprintNodeDiagnostic } from '../diagnostic'
import type {
	BlueprintSourcePath,
	BlueprintWidgetNode,
	CompiledBlueprint,
	CompiledWidgetNode,
	InternalNodeId,
	InvalidWidgetSystemBlueprint,
	ResolvedBlueprintWidgetNode,
	ValidWidgetSystemBlueprint,
	WidgetLocation,
	WidgetSource,
	WidgetSystemBlueprint,
	WidgetSystemBlueprintStatus,
} from '../internal/contract'
import type { JsonValue } from '../json'
import type { AnyWidgetPluginTuple } from '../plugin'
import type { WidgetSystem } from '../system'
import type { WidgetId, WidgetMemberKey } from '../types'
import type { WorkingNode } from './recovery'
import type { DepsReuse } from './reuse'
import { EMPTY_DIAGNOSTICS } from '../diagnostic'
import { blueprintInternals } from '../internal/contract'
import { inspectJsonValue, inspectParsedJsonValue } from '../json'
import { runOutsideCallbacks } from '../runtime/context'
import { freezeDiagnosticSnapshot } from '../runtime/diagnostics'
import { createWidgetSystemRuntime } from '../runtime/index'
import { resolveDependencies } from './deps'
import { runGraphAnalysis } from './graph'
import { computeSemanticOrder, recoverBlueprint } from './recovery'
import { runStructureValidation } from './structure'
import { createCompileFacade, createNavigator } from './view'

function finalizeDiagnosticsByNode(
	nodeIdByPublicNode: ReadonlyMap<BlueprintWidgetNode, InternalNodeId>,
	finalDiagnostics: readonly BlueprintDiagnostic[],
	diagnosticsByNode: Map<InternalNodeId, BlueprintNodeDiagnostic[]>,
): void {
	for (const diagnostic of finalDiagnostics) {
		if (diagnostic.code === 'json-incompatible-value' || diagnostic.code === 'source-access-failed')
			continue
		const node = diagnostic.location.node
		const nodeId = nodeIdByPublicNode.get(node)
		if (nodeId === undefined)
			continue

		const list = diagnosticsByNode.get(nodeId)
		if (list === undefined)
			diagnosticsByNode.set(nodeId, [diagnostic])
		else
			list.push(diagnostic)
	}
}

function buildCompiledNodes(nodes: readonly WorkingNode[], diagnosticsByNode: ReadonlyMap<InternalNodeId, BlueprintNodeDiagnostic[]>): CompiledWidgetNode[] {
	return nodes.map((node): CompiledWidgetNode => {
		const diagnostics = diagnosticsByNode.get(node.nodeId) ?? (EMPTY_DIAGNOSTICS as readonly BlueprintNodeDiagnostic[])
		const base = {
			nodeId: node.nodeId,
			publicNode: node.publicNode,
			source: node.source,
			parentNodeId: node.parentNodeId,
			location: node.location,
			sourcePath: node.sourcePath,
			rawSlots: Object.freeze(node.rawSlots),
			diagnostics,
		}

		if (!node.resolved)
			return { ...base, resolved: false, id: node.id, type: node.typeHint }

		return {
			...base,
			resolved: true,
			id: node.id!,
			type: node.type!,
			plugin: node.plugin!,
			rawConfig: node.rawConfig,
			config: node.config,
			semanticSlots: node.semanticSlots,
			state: node.state,
			properties: node.properties,
			methods: node.methods,
			watchers: node.watchers,
		}
	})
}

/**
 * `sourceJsonProven` is set only for a value Core itself produced with `JSON.parse` (no reviver): such a
 * value can only leave the JSON domain through a non-finite number (`1e400`), so a cheap scan replaces the
 * full `inspectJsonValue` inspection and the result stays equivalent to `createBlueprint(JSON.parse(text))`.
 *
 * Compile-time plugin callbacks (config, structure, `registerDeps`) own no dependency or `emit` callables,
 * so a Blueprint compiled while a Method runs must not let them use that Method's (see `callbackScope`).
 *
 * `reuse` is given by a `WidgetDocument` only: the compile reuses `registerDeps` results of the previous compile
 * whose facts still hold, and leaves its own records in `reuse.next` (see `reuse.ts`).
 */
export function compileBlueprint<Plugins extends AnyWidgetPluginTuple>(
	system: WidgetSystem<Plugins>,
	definition: unknown,
	sourceJsonProven = false,
	reuse?: DepsReuse,
): WidgetSystemBlueprint<Plugins> {
	return runOutsideCallbacks(() => compileBlueprintOutsideCallbacks(system, definition, sourceJsonProven, reuse))
}

function compileBlueprintOutsideCallbacks<Plugins extends AnyWidgetPluginTuple>(
	system: WidgetSystem<Plugins>,
	definition: unknown,
	sourceJsonProven: boolean,
	reuse: DepsReuse | undefined,
): WidgetSystemBlueprint<Plugins> {
	const recovery = recoverBlueprint(system, definition)
	const { nodes, rootNodeId, nodeIdByPublicNode, nodeIdsByWidgetId, finalDiagnostics, diagnosticsByNode } = recovery
	const jsonInspection = sourceJsonProven ? inspectParsedJsonValue(definition) : inspectJsonValue(definition)
	const sourceJsonCompatible = jsonInspection.compatible
	// One push per diagnostic, never `push(...diagnostics)`: wide input can produce more diagnostics than an
	// engine accepts as call arguments.
	for (const diagnostic of jsonInspection.diagnostics)
		finalDiagnostics.push(diagnostic)

	const semanticOrder = computeSemanticOrder(nodes, rootNodeId)
	// `navigator` (full public nodes) backs only the *finalized* Blueprint's own navigation methods
	// below. Compile-time callbacks (`validateStructure`, `registerDeps`) never see it directly — they
	// receive `compileFacade.view`, a genuinely restricted and frozen runtime facade, so a JS/`any`
	// callback cannot reach `getDiagnostics()` or corrupt the view for later callbacks in this compile pass.
	const navigator = createNavigator<Plugins>(nodes, nodeIdByPublicNode, nodeIdsByWidgetId, rootNodeId)
	const compileFacade = createCompileFacade<Plugins>(nodes, nodeIdByPublicNode, nodeIdsByWidgetId, rootNodeId)

	runStructureValidation(system as unknown as WidgetSystem<AnyWidgetPluginTuple>, nodes, semanticOrder, compileFacade, finalDiagnostics)

	const { edges, memberCount, directEffects, methodId } = resolveDependencies(nodes, semanticOrder, rootNodeId, nodeIdsByWidgetId, compileFacade, finalDiagnostics, reuse)

	const analysis = runGraphAnalysis(nodes, semanticOrder, edges, memberCount, directEffects, methodId, finalDiagnostics)

	finalizeDiagnosticsByNode(nodeIdByPublicNode, finalDiagnostics, diagnosticsByNode)

	// Blueprint diagnostics are an immutable compiled snapshot: freeze every per-node diagnostic array (the
	// same array `node.diagnostics` refers to) plus the aggregate array. Every per-node list only holds
	// diagnostics taken from the aggregate (`finalizeDiagnosticsByNode`), so deep-freezing the aggregate
	// freezes each diagnostic and its framework-owned structural fields exactly once and the per-node
	// lists need only their own freeze. Caller/plugin-owned Runtime payload values are left alone.
	freezeDiagnosticSnapshot(finalDiagnostics)
	for (const list of diagnosticsByNode.values())
		Object.freeze(list)
	for (const node of nodes) {
		const shell = node.publicNode as unknown as Record<string, unknown>
		shell.diagnostics = diagnosticsByNode.get(node.nodeId) ?? EMPTY_DIAGNOSTICS
		Object.freeze(shell)
	}

	const status: WidgetSystemBlueprintStatus = finalDiagnostics.length === 0 ? 'valid' : 'invalid'
	const canCreateRuntime = status === 'valid' && sourceJsonCompatible
	const compiledNodes = buildCompiledNodes(nodes, diagnosticsByNode)

	const compiled: CompiledBlueprint<Plugins> = {
		system,
		source: definition,
		sourceJsonCompatible,
		status: canCreateRuntime ? 'valid' : 'invalid',
		rootNodeId,
		nodes: compiledNodes as readonly CompiledWidgetNode<Plugins>[],
		nodeIdByPublicNode,
		nodeIdsByWidgetId,
		semanticOrder,
		diagnostics: finalDiagnostics,
		analysis,
	}

	if (canCreateRuntime) {
		const validNavigator = navigator as unknown as {
			root: ResolvedBlueprintWidgetNode<Plugins, JsonValue>
			getWidget: (id: WidgetId) => ResolvedBlueprintWidgetNode<Plugins, JsonValue> | null
			getParent: (node: BlueprintWidgetNode<Plugins>) => ResolvedBlueprintWidgetNode<Plugins, JsonValue> | null
			getLocation: (node: BlueprintWidgetNode<Plugins>) => WidgetLocation<Plugins, JsonValue> | null
			getSourcePath: (node: BlueprintWidgetNode<Plugins>) => BlueprintSourcePath | null
			getChildren: (node: BlueprintWidgetNode<Plugins>) => readonly ResolvedBlueprintWidgetNode<Plugins, JsonValue>[]
			getChildrenAt: (node: BlueprintWidgetNode<Plugins>, slot: WidgetMemberKey) => readonly ResolvedBlueprintWidgetNode<Plugins, JsonValue>[]
		}

		const blueprint: ValidWidgetSystemBlueprint<Plugins> = {
			system,
			source: definition as WidgetSource<Plugins>,
			sourceJsonCompatible: true,
			status: 'valid',
			root: validNavigator.root,
			getWidget: validNavigator.getWidget,
			getParent: validNavigator.getParent,
			getLocation: validNavigator.getLocation,
			getSourcePath: validNavigator.getSourcePath,
			getChildren: validNavigator.getChildren,
			getChildrenAt: validNavigator.getChildrenAt,
			diagnostics: EMPTY_DIAGNOSTICS,
			recompile: next => system.createBlueprint(next),
			createRuntime: () => createWidgetSystemRuntime(blueprint),
		}

		return attachInternalsAndFreeze(blueprint, compiled)
	}

	// The finalized (non-compile-time) Blueprint surface exposes full nodes (with `.diagnostics`); the
	// Navigator/BlueprintCompileView type is intentionally narrower (COMMENT: compile-view contract), so
	// this reinterprets the same underlying navigation functions/objects under the finalized shape.
	const invalidNavigator = navigator as unknown as {
		root: BlueprintWidgetNode<Plugins>
		getWidget: (id: WidgetId) => BlueprintWidgetNode<Plugins> | null
		getParent: (node: BlueprintWidgetNode<Plugins>) => BlueprintWidgetNode<Plugins> | null
		getLocation: (node: BlueprintWidgetNode<Plugins>) => WidgetLocation<Plugins> | null
		getSourcePath: (node: BlueprintWidgetNode<Plugins>) => BlueprintSourcePath | null
		getChildren: (node: BlueprintWidgetNode<Plugins>) => readonly BlueprintWidgetNode<Plugins>[]
		getChildrenAt: (node: BlueprintWidgetNode<Plugins>, slot: WidgetMemberKey) => readonly BlueprintWidgetNode<Plugins>[]
	}

	if (sourceJsonCompatible) {
		const jsonInvalidNavigator = invalidNavigator as unknown as {
			root: BlueprintWidgetNode<Plugins, JsonValue>
			getWidget: (id: WidgetId) => BlueprintWidgetNode<Plugins, JsonValue> | null
			getParent: (node: BlueprintWidgetNode<Plugins>) => BlueprintWidgetNode<Plugins, JsonValue> | null
			getLocation: (node: BlueprintWidgetNode<Plugins>) => WidgetLocation<Plugins, JsonValue> | null
			getSourcePath: (node: BlueprintWidgetNode<Plugins>) => BlueprintSourcePath | null
			getChildren: (node: BlueprintWidgetNode<Plugins>) => readonly BlueprintWidgetNode<Plugins, JsonValue>[]
			getChildrenAt: (node: BlueprintWidgetNode<Plugins>, slot: WidgetMemberKey) => readonly BlueprintWidgetNode<Plugins, JsonValue>[]
		}
		const blueprint: InvalidWidgetSystemBlueprint<Plugins, JsonValue, true> = {
			system,
			source: definition as JsonValue,
			sourceJsonCompatible: true,
			status: 'invalid',
			root: jsonInvalidNavigator.root,
			getWidget: jsonInvalidNavigator.getWidget,
			getParent: jsonInvalidNavigator.getParent,
			getLocation: jsonInvalidNavigator.getLocation,
			getSourcePath: jsonInvalidNavigator.getSourcePath,
			getChildren: jsonInvalidNavigator.getChildren,
			getChildrenAt: jsonInvalidNavigator.getChildrenAt,
			diagnostics: finalDiagnostics,
			recompile: next => system.createBlueprint(next),
		}

		return attachInternalsAndFreeze(blueprint, compiled)
	}

	const blueprint: InvalidWidgetSystemBlueprint<Plugins, unknown, false> = {
		system,
		source: definition,
		sourceJsonCompatible: false,
		status: 'invalid',
		root: invalidNavigator.root,
		getWidget: invalidNavigator.getWidget,
		getParent: invalidNavigator.getParent,
		getLocation: invalidNavigator.getLocation,
		getSourcePath: invalidNavigator.getSourcePath,
		getChildren: invalidNavigator.getChildren,
		getChildrenAt: invalidNavigator.getChildrenAt,
		diagnostics: finalDiagnostics,
		recompile: next => system.createBlueprint(next),
	}

	return attachInternalsAndFreeze(blueprint, compiled)
}

/**
 * Attaches the compiled internal model under the private `blueprintInternals` symbol (not part of the
 * published Blueprint contract) and freezes the public Blueprint object.
 */
function attachInternalsAndFreeze<Plugins extends AnyWidgetPluginTuple, Blueprint extends WidgetSystemBlueprint<Plugins>>(
	blueprint: Blueprint,
	compiled: CompiledBlueprint<Plugins>,
): Blueprint {
	;(blueprint as unknown as Record<PropertyKey, unknown>)[blueprintInternals] = compiled
	return Object.freeze(blueprint)
}
