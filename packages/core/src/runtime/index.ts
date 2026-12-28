/**
 * Runtime factory.
 *
 * Builds an executable `WidgetSystemRuntime` from a valid Blueprint's compiled internals: initializes state
 * (its `default`, validated through the authoritative `attemptSet`, else `null`), materializes dependency
 * callables, creates Property/Method/watcher primitives, runs the `immediate` watchers, assembles RuntimeWidget objects and wires the
 * deterministic aggregate.
 *
 * Normative contract: DevilTea/widget Discussion #12, Core composition architecture topic. Historical source (migrated): diagnostic #10 consolidated handoff §11 (Runtime creation/initialization pipeline).
 */

import type { LoadStateDiagnostic } from '../diagnostic'
import type {
	CompiledBlueprint,
	InternalNodeId,
	LoadStateOptions,
	SnapshotStateOptions,
	ValidWidgetSystemBlueprint,
	WidgetSystemRuntime,
} from '../internal/contract'
import type { AnyWidgetPluginTuple } from '../plugin'
import type { WidgetId, WidgetMemberKey } from '../types'
import type { PrimitiveRegistryEntry } from './deps'
import type { WatcherPrimitive } from './watchers'
import { setActiveSub, startBatch } from 'alien-signals'
import { readCompiledBlueprint } from '../internal/contract'
import { readWidgetPluginDefinition } from '../plugin'
import { endBatchDeferringFlush, runRuntimeWrite } from './adapter'
import { createRuntimeAggregate } from './aggregate'
import { buildBlueprintView } from './blueprint-view'
import { callbackScope, createRuntimeContext } from './context'
import { createEventPrimitive } from './event'
import { runtimeInternals } from './internals'
import { resolveStateValues } from './load-state'
import { createMethodPrimitive } from './method'
import { createPropertyPrimitive } from './property'
import { attemptSetState, captureInitialState, createStateLedger, createStatePrimitive, restoreInitialState } from './state'
import { assertSyncValue } from './sync'
import { createWatcherPrimitive, WatcherScheduler } from './watchers'
import { buildRuntimeWidget } from './widget'

/**
 * Adds `key` to `record` as an own, enumerable, writable, configurable data property. Plain assignment
 * does exactly that unless the key exists on `Object.prototype` (`__proto__` is a setter there), so only
 * those keys pay for `defineProperty`.
 */
function defineOwnValue(record: Record<string, unknown>, key: string, value: unknown): void {
	if (key in Object.prototype)
		Object.defineProperty(record, key, { value, enumerable: true, writable: true, configurable: true })
	else
		record[key] = value
}

/**
 * Creates a Runtime of `blueprint`. Whoever creates it, an effect of the host or a `compute` for example, does not depend
 * on the States that are initialized here, and initializing them is not a write of that `compute`.
 */
export function createWidgetSystemRuntime<Plugins extends AnyWidgetPluginTuple>(
	blueprint: ValidWidgetSystemBlueprint<Plugins>,
): WidgetSystemRuntime<Plugins> {
	const { isComputing } = callbackScope
	callbackScope.isComputing = false
	const previous = setActiveSub(undefined)
	try {
		return buildRuntime(blueprint)
	}
	finally {
		// The plain assignment first: it still runs when the stack is exhausted.
		callbackScope.isComputing = isComputing
		setActiveSub(previous)
	}
}

function buildRuntime<Plugins extends AnyWidgetPluginTuple>(
	blueprint: ValidWidgetSystemBlueprint<Plugins>,
): WidgetSystemRuntime<Plugins> {
	const compiled: CompiledBlueprint<Plugins> = readCompiledBlueprint(blueprint)
	const context = createRuntimeContext()
	// A real restricted facade, not the full Blueprint object: `compute`/`execute` must not be able to
	// reach `createRuntime`/`recompile`/`diagnostics`/`system`/`source` through JS/`any`.
	const blueprintView = buildBlueprintView(blueprint)

	const registry = new Map<InternalNodeId, PrimitiveRegistryEntry & {
		state: Map<string, ReturnType<typeof createStatePrimitive>>
		properties: Map<string, ReturnType<typeof createPropertyPrimitive>>
		methods: Map<string, ReturnType<typeof createMethodPrimitive>>
		events: Map<string, ReturnType<typeof createEventPrimitive>>
		watchers: Map<string, WatcherPrimitive> | null
	}>()

	const { watchers: compiledWatchers, watchersByState } = compiled.analysis

	// The live diagnostic aggregate has to exist before the primitives that report into it.
	const aggregate = createRuntimeAggregate(context, compiled, registry)
	// One commit hook and one config fragment getter per widget, shared by all of its primitives.
	const commitHooks: Array<() => void> = []
	const configFragments: Array<() => Record<string, unknown>> = []

	let stateCount = 0
	for (const node of compiled.nodes) {
		if (node !== undefined && node.resolved)
			stateCount += node.state.size
	}
	const stateLedger = createStateLedger(stateCount)
	// Each widget's States hold a contiguous range of ledger ordinals: [stateStart, stateEnd).
	const stateStart: number[] = []
	const stateEnd: number[] = []

	// 1. Runtime/widget indexes + 2. create all states (null + empty diagnostic snapshot).
	for (let nodeId = 0; nodeId < compiled.nodes.length; nodeId++) {
		const node = compiled.nodes[nodeId]
		if (node === undefined || !node.resolved)
			continue

		const entry = {
			state: new Map<string, ReturnType<typeof createStatePrimitive>>(),
			properties: new Map<string, ReturnType<typeof createPropertyPrimitive>>(),
			methods: new Map<string, ReturnType<typeof createMethodPrimitive>>(),
			events: new Map<string, ReturnType<typeof createEventPrimitive>>(),
			watchers: null,
		}
		registry.set(nodeId, entry)

		const definition = readWidgetPluginDefinition(node.plugin)
		if (definition.events !== null) {
			for (const name of definition.events.keys())
				entry.events.set(name, createEventPrimitive(context, node.id, name))
		}

		// One frozen fragment per node: callers spread it into their own context objects.
		const fragment: Record<string, unknown> = definition.config === null ? Object.freeze({}) : Object.freeze({ config: node.config })
		const buildConfigFragment = () => fragment
		configFragments[nodeId] = buildConfigFragment
		const onDiagnosticsCommitted = aggregate.commitHookFor(nodeId)
		commitHooks[nodeId] = onDiagnosticsCommitted

		stateStart[nodeId] = stateLedger.states.length
		for (const member of node.state.values()) {
			const { key } = member
			const primitive = createStatePrimitive(context, {
				widgetId: node.id,
				key,
				pluginType: node.type,
				definition: member.definition,
				buildConfigFragment,
				onDiagnosticsCommitted,
				ledger: stateLedger,
				triggers: compiledWatchers.length === 0 ? null : watchersByState.get(`${nodeId}:${key}`) ?? null,
			})
			entry.state.set(key, primitive)
		}
		stateEnd[nodeId] = stateLedger.states.length
	}

	// 3. Initialize every State to its `default`, through authoritative validation, else leave it `null`.
	for (let nodeId = 0; nodeId < compiled.nodes.length; nodeId++) {
		const node = compiled.nodes[nodeId]
		if (node === undefined || !node.resolved)
			continue

		const entry = registry.get(nodeId)
		if (entry === undefined)
			continue

		const buildConfigFragment = configFragments[nodeId]!

		for (const member of node.state.values()) {
			const { key } = member
			const primitive = entry.state.get(key)
			if (primitive === undefined)
				continue

			if (member.definition.default) {
				let candidate: unknown
				// `default` owns no dependency or `emit` callables: a Runtime created while a Method runs must
				// not let it use that Method's (see `callbackScope`).
				// (`runOutsideCallbacks` inlined: no closure per defaulted State.)
				const previousOwner = callbackScope.owner
				callbackScope.owner = null
				try {
					candidate = member.definition.default({ ...buildConfigFragment() })
				}
				finally {
					callbackScope.owner = previousOwner
				}
				assertSyncValue(candidate, 'State', key, 'default')
				attemptSetState(primitive, candidate)
			}
			captureInitialState(primitive)
		}
	}

	// 4. Create the property computed/diagnostics + 5. method wrappers and watchers. Each member materializes its
	// dependency callables from the compiled tree on its first evaluation or invocation.
	for (let nodeId = 0; nodeId < compiled.nodes.length; nodeId++) {
		const node = compiled.nodes[nodeId]
		if (node === undefined || !node.resolved)
			continue

		const entry = registry.get(nodeId)
		if (entry === undefined)
			continue

		const buildConfigFragment = configFragments[nodeId]!
		const onDiagnosticsCommitted = commitHooks[nodeId]!
		const definition = readWidgetPluginDefinition(node.plugin)

		for (const member of node.properties.values()) {
			const { name } = member
			const primitive = createPropertyPrimitive(context, {
				widgetId: node.id,
				name,
				pluginType: node.type,
				definition: member.definition,
				buildConfigFragment,
				selfNode: node.publicNode,
				blueprintView,
				depsTree: member.deps,
				registry,
				nodes: compiled.nodes,
				onDiagnosticsCommitted,
			})
			entry.properties.set(name, primitive)
		}

		for (const member of node.methods.values()) {
			const { name } = member
			const primitive = createMethodPrimitive(context, {
				widgetId: node.id,
				name,
				definition: member.definition,
				buildConfigFragment,
				selfNode: node.publicNode,
				blueprintView,
				depsTree: member.deps,
				registry,
				nodes: compiled.nodes,
				pluginType: node.type,
				eventDefinitions: definition.events,
				events: definition.events === null ? null : entry.events,
				onDiagnosticsCommitted,
			})
			entry.methods.set(name, primitive)
		}

		if (node.watchers.size > 0) {
			entry.watchers = new Map()
			for (const [name, watcher] of node.watchers) {
				entry.watchers.set(name, createWatcherPrimitive(context, watcher, {
					widgetId: node.id,
					name,
					definition: watcher.definition,
					buildConfigFragment,
					selfNode: node.publicNode,
					blueprintView,
					depsTree: watcher.deps,
					registry,
					nodes: compiled.nodes,
					pluginType: node.type,
					eventDefinitions: definition.events,
					events: definition.events === null ? null : entry.events,
					onDiagnosticsCommitted,
				}))
			}
		}
	}

	// 6. Create the watchers and run the `immediate` ones. What they leave behind is part of the State that
	// `resetState()` restores.
	if (compiledWatchers.length > 0) {
		const scheduler = new WatcherScheduler(context, registry, compiledWatchers.map(watcher => registry.get(watcher.nodeId)!.watchers!.get(watcher.name)!))
		context.watchers = scheduler
		scheduler.initialize()
		for (const state of stateLedger.states)
			captureInitialState(state)
	}

	// 7. Build the RuntimeWidgets (the live Runtime-level diagnostic aggregate was created up front).
	const runtimeWidgetsByNodeId = new Map<InternalNodeId, unknown>()
	const nodeIdByRuntimeWidget = new Map<object, InternalNodeId>()
	for (let nodeId = 0; nodeId < compiled.nodes.length; nodeId++) {
		const node = compiled.nodes[nodeId]
		const entry = registry.get(nodeId)
		if (node === undefined || !node.resolved || entry === undefined)
			continue
		const runtimeWidget = buildRuntimeWidget(context, node, entry, stateLedger, stateStart[nodeId]!, stateEnd[nodeId]!)
		runtimeWidgetsByNodeId.set(nodeId, runtimeWidget)
		nodeIdByRuntimeWidget.set(runtimeWidget as object, nodeId)
	}

	function getWidget(id: WidgetId): unknown {
		context.assertActive()
		const publicNode = blueprint.getWidget(id)
		if (publicNode === null)
			return null

		const nodeId = compiled.nodeIdByPublicNode.get(publicNode)
		if (nodeId === undefined)
			return null

		return runtimeWidgetsByNodeId.get(nodeId) ?? null
	}

	function resetState(): void {
		const restore = (writtenOnly?: boolean): void => restoreInitialState(context, stateLedger, 0, stateLedger.states.length, writtenOnly)
		if (context.watchers === null)
			restore()
		else
			context.watchers.restore(restore)
	}

	function loadState(values: Readonly<Record<WidgetId, Readonly<Record<WidgetMemberKey, unknown>>>>, options?: LoadStateOptions): readonly LoadStateDiagnostic[] {
		context.assertActive()
		// Everything the caller passed is read before the first write.
		const ignoreWatchers = options?.ignoreWatchers === true
		const { candidates, diagnostics } = resolveStateValues(compiled, values)
		const write = (): void => {
			for (const { nodeId, key, value } of candidates) {
				// As in every `set()`: the `validate` of an earlier value may have disposed the Runtime.
				context.assertActive()
				attemptSetState(registry.get(nodeId)!.state.get(key)!, value)
			}
		}
		if (context.watchers === null) {
			runRuntimeWrite(() => {
				startBatch()
				try {
					write()
				}
				finally {
					endBatchDeferringFlush()
				}
			})
		}
		else if (ignoreWatchers) {
			context.watchers.runIgnored(write)
		}
		else {
			context.watchers.run(write, undefined)
		}
		return diagnostics
	}

	function snapshotState(options?: SnapshotStateOptions): Record<WidgetId, Record<WidgetMemberKey, unknown>> {
		context.assertActive()
		const includeNull = options?.includeNull === true
		// Plain objects owned by the caller. Keys are arbitrary strings (`__proto__` included), so they are
		// always own data properties (see `defineOwnValue`).
		const snapshot: Record<WidgetId, Record<WidgetMemberKey, unknown>> = {}
		for (const nodeId of compiled.semanticOrder) {
			const node = compiled.nodes[nodeId]
			const entry = registry.get(nodeId)
			if (node === undefined || !node.resolved || entry === undefined)
				continue

			let values: Record<WidgetMemberKey, unknown> | null = null
			for (const key of entry.state.keys()) {
				const value = entry.state.get(key)!.value()
				if (includeNull || value !== null)
					defineOwnValue(values ??= {}, key, value)
			}
			if (values !== null)
				defineOwnValue(snapshot, node.id, values)
		}
		return snapshot
	}

	// 8. Finalize Runtime.
	const runtime = {
		blueprint,
		get isDisposed() {
			return context.isDisposed()
		},
		getWidget,
		resetState,
		loadState,
		snapshotState,
		getDiagnostics: aggregate.getDiagnostics,
		subscribeDiagnostics: aggregate.subscribeDiagnostics,
		subscribeDisposal: context.subscribeDisposal,
		dispose: () => context.dispose(),
	}

	// Attaches the framework-internal carrier the dedicated `@deviltea/widget-core/inspection` subpath
	// reads (registry + disposal context); not part of the published Runtime contract.
	;(runtime as unknown as Record<PropertyKey, unknown>)[runtimeInternals] = { context, registry, compiled, nodeIdByRuntimeWidget }

	return runtime as unknown as WidgetSystemRuntime<Plugins>
}
