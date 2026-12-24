/**
 * The `execute` half of a Method and of a watcher: one member's latest diagnostic snapshot, and one run of its
 * `execute` with its dependency callables, its `emit` and its diagnostic collector. A Method validates its
 * arguments first and is a batch boundary of its own (see `./method`); a watcher takes no arguments and runs inside
 * the batch of the operation that triggered it (see `./watchers`).
 *
 * Normative contract: DevilTea/widget Discussion #12, Core composition architecture topic.
 */

import type { RelativeValueDiagnosticInput, RuntimeMethodDiagnostic, RuntimeWatcherDiagnostic } from '../diagnostic'
import type { ExecutionResult } from '../execution-result'
import type { CompiledDependencyTree, CompiledWidgetNode } from '../internal/contract'
import type { ErasedWidgetMethodDefinition } from '../plugin'
import type { WidgetId, WidgetMemberKey } from '../types'
import type { ActiveDiagnosticSink, CallbackOwner, RuntimeContext } from './context'
import type { PrimitiveRegistryEntry } from './deps'
import type { EventPrimitive } from './event'
import { signal } from 'alien-signals'
import { EMPTY_DIAGNOSTICS } from '../diagnostic'
import { writeDeferringFlush } from './adapter'
import { createOperationCollector } from './collector'
import { callbackScope } from './context'
import { materializeDependencyTree } from './deps'
import { toDiagnosticSnapshot } from './diagnostics'
import { createMethodEmitFragment } from './event'
import { assertSyncValue } from './sync'

export interface ExecutionParams {
	readonly widgetId: WidgetId
	readonly name: WidgetMemberKey
	readonly definition: Pick<ErasedWidgetMethodDefinition, 'execute' | 'emits'>
	readonly buildConfigFragment: () => Record<string, unknown>
	readonly selfNode: unknown
	readonly blueprintView: unknown
	/** The compiled dependency tree; its callables are materialized on the first execution. */
	readonly depsTree: CompiledDependencyTree
	readonly registry: ReadonlyMap<number, PrimitiveRegistryEntry>
	readonly nodes: readonly CompiledWidgetNode[]
	/** The plugin's type, its Event declarations and this widget's Event primitives (the last two are `null` for a plugin without Events). */
	readonly pluginType: string
	readonly eventDefinitions: ReadonlyMap<WidgetMemberKey, unknown> | null
	readonly events: ReadonlyMap<WidgetMemberKey, EventPrimitive> | null
	/** Called with every committed diagnostic-snapshot change (the Runtime aggregate's commit hook). */
	readonly onDiagnosticsCommitted: () => void
}

/**
 * Builds the diagnostic of one `addDiagnostic()` input of `execution`, given what `execute` returned. One function
 * per member kind, shared by every member of that kind.
 */
export type BuildResultDiagnostic<Diagnostic> = (execution: Execution<Diagnostic>, value: unknown, input: RelativeValueDiagnosticInput) => Diagnostic

/**
 * What a Method or a watcher keeps for its `execute` (see {@link createExecution}), in one object: what it was
 * created with (its creation params are not kept), its latest diagnostic snapshot and the context members built by
 * its first execution. The functions that work on it ({@link execute}, {@link commitExecutionDiagnostics}) are
 * module functions taking it as their first argument, so it allocates no function of its own. Also the `owner` a
 * subscription names in its notification-limit report.
 */
export class Execution<Diagnostic> implements CallbackOwner {
	readonly widgetId: WidgetId
	readonly name: WidgetMemberKey
	readonly definition: ExecutionParams['definition']
	readonly buildConfigFragment: () => Record<string, unknown>
	readonly selfNode: unknown
	readonly blueprintView: unknown
	readonly depsTree: CompiledDependencyTree
	readonly registry: ReadonlyMap<number, PrimitiveRegistryEntry>
	readonly nodes: readonly CompiledWidgetNode[]
	readonly pluginType: string
	readonly eventDefinitions: ReadonlyMap<WidgetMemberKey, unknown> | null
	readonly events: ReadonlyMap<WidgetMemberKey, EventPrimitive> | null
	readonly onDiagnosticsCommitted: () => void
	// The member's `execute` as a callback owner (see `CallbackOwner`): the record is its own owner, the one its
	// dependency callables and its `emit` callables are materialized for.
	readonly kind: 'method' | 'watcher'
	sink: ActiveDiagnosticSink | null = null
	readonly emits: readonly WidgetMemberKey[] | undefined
	/** Tracked raw diagnostic-snapshot read: the signal itself, read by calling it without an argument. */
	readonly diagnostics = signal<readonly Diagnostic[]>(EMPTY_DIAGNOSTICS)
	/** Untracked mirror of `diagnostics`' value: an unchanged snapshot skips the write. */
	committedDiagnostics: readonly Diagnostic[] = EMPTY_DIAGNOSTICS
	/** The materialized `deps` of `execute`'s context: built by the first execution, the same object ever after. */
	deps: unknown = undefined
	/** The `emit`-related members of `execute`'s context: built by the first execution, the same object ever after. */
	emitFragment: Readonly<Record<string, unknown>> | undefined = undefined

	constructor(
		readonly context: RuntimeContext,
		params: ExecutionParams,
		executor: 'method' | 'watcher',
		readonly buildResultDiagnostic: BuildResultDiagnostic<Diagnostic>,
	) {
		this.widgetId = params.widgetId
		this.name = params.name
		this.definition = params.definition
		this.buildConfigFragment = params.buildConfigFragment
		this.selfNode = params.selfNode
		this.blueprintView = params.blueprintView
		this.depsTree = params.depsTree
		this.registry = params.registry
		this.nodes = params.nodes
		this.pluginType = params.pluginType
		this.eventDefinitions = params.eventDefinitions
		this.events = params.events
		this.kind = executor
		this.emits = params.definition.emits
		this.onDiagnosticsCommitted = params.onDiagnosticsCommitted
	}

	/** Tracked raw diagnostic-snapshot read. */
	getDiagnostics(): readonly Diagnostic[] {
		return this.diagnostics()
	}
}

export function createExecution<Diagnostic extends RuntimeMethodDiagnostic | RuntimeWatcherDiagnostic>(
	context: RuntimeContext,
	params: ExecutionParams,
	executor: 'method' | 'watcher',
	buildResultDiagnostic: BuildResultDiagnostic<Diagnostic>,
): Execution<Diagnostic> {
	return new Execution<Diagnostic>(context, params, executor, buildResultDiagnostic)
}

export function commitExecutionDiagnostics<Diagnostic>(e: Execution<Diagnostic>, next: readonly Diagnostic[]): void {
	if (next === e.committedDiagnostics)
		return
	e.committedDiagnostics = next
	writeDeferringFlush(() => {
		e.diagnostics(next)
		e.onDiagnosticsCommitted()
	})
}

/** Runs `execute` and commits its diagnostics. `args` is `null` for a watcher, whose context has none. */
export function execute<Diagnostic>(e: Execution<Diagnostic>, args: readonly unknown[] | null): ExecutionResult<unknown, Diagnostic> {
	const label = e.kind === 'method' ? 'Method' : 'Watcher'
	e.deps ??= materializeDependencyTree(e.depsTree, {
		consumer: e.kind,
		ownerWidgetId: e.widgetId,
		ownerName: e.name,
		registry: e.registry,
		nodes: e.nodes,
		context: e.context,
		owner: e,
	})
	e.emitFragment ??= createMethodEmitFragment(e.context, e, e.pluginType, e.eventDefinitions, e.events, e.definition.emits)
	const execCollector = createOperationCollector<RelativeValueDiagnosticInput, Diagnostic>(e.pluginType, label, e.name, 'execute')
	const sink: ActiveDiagnosticSink = {
		addFinalizedDiagnostic: (diagnostic, dedupe) => execCollector.addFinalizedDiagnostic(diagnostic as Diagnostic, dedupe),
	}

	const executeCtx: Record<string, unknown> = {
		widget: e.selfNode,
		blueprint: e.blueprintView,
		deps: e.deps,
		...e.emitFragment,
		...e.buildConfigFragment(),
		addDiagnostic: execCollector.addDiagnostic,
		hasAnyDiagnostic: execCollector.hasAnyDiagnostic,
	}
	if (args !== null)
		executeCtx.args = args

	// This member becomes the innermost running callback for the duration of `execute` (see
	// `callbackScope`): only its own dependency callables and its own `emit` are usable, and
	// they report into `sink`. Plain-assignment save/restore, so it survives an exhausted stack.
	const previousOwner = callbackScope.owner
	const previousSink = e.sink
	callbackScope.owner = e
	e.sink = sink
	let value: unknown
	try {
		value = e.definition.execute(executeCtx)
	}
	finally {
		callbackScope.owner = previousOwner
		e.sink = previousSink
		execCollector.close()
	}
	assertSyncValue(value, label, e.name, 'execute')

	const diagnostics = execCollector.finalize(input => e.buildResultDiagnostic(e, value, input))
	commitExecutionDiagnostics(e, toDiagnosticSnapshot(diagnostics))

	// Freezing is a consistency measure, not a fix for a persistence hazard: every run builds a fresh
	// wrapper. Only Method and Property results are frozen: `RuntimeState.set()` and dependency-callable
	// results are equally fresh per call and never retained by Core, so mutating one cannot corrupt Runtime
	// state, and freezing them was measured at roughly a fifth of a dependency-heavy invocation's cost.
	const result: ExecutionResult<unknown, Diagnostic> = diagnostics.length > 0
		? { ok: false, failure: { diagnostics: diagnostics as readonly [Diagnostic, ...Diagnostic[]] } }
		: { ok: true, value }
	return Object.freeze(result)
}
