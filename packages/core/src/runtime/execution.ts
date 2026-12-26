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
import { writeDiagnostics } from './adapter'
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
export type BuildResultDiagnostic<Diagnostic> = (execution: Execution<Diagnostic, unknown>, value: unknown, input: RelativeValueDiagnosticInput) => Diagnostic

/**
 * What a Method or a watcher keeps for its `execute` (see {@link createExecution}), in one object: what it was
 * created with (its creation params are not kept), its latest diagnostic snapshot, the context members built by
 * its first execution and, for a Method, its `public` callable. The functions that work on it ({@link execute},
 * {@link commitExecutionDiagnostics}) are module functions taking it as their first argument, so no closure is
 * allocated for them: besides its diagnostics signal, its only functions are, for a Method, its `public` surface
 * and the closures behind it. It is also the callback owner of its `execute` (see `CallbackOwner`), the one its
 * dependency callables and its `emit` callables are materialized for, and the `owner` a subscription names in its
 * notification-limit report.
 *
 * A plain object literal rather than a class instance, like a Property (see `PropertyPrimitive`).
 */
export interface Execution<Diagnostic, Public = null, Definition extends ExecutionParams['definition'] = ExecutionParams['definition']> extends CallbackOwner {
	readonly context: RuntimeContext
	readonly widgetId: WidgetId
	readonly name: WidgetMemberKey
	readonly definition: Definition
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
	readonly buildResultDiagnostic: BuildResultDiagnostic<Diagnostic>
	readonly kind: 'method' | 'watcher'
	readonly emits: readonly WidgetMemberKey[] | undefined
	/** Tracked raw diagnostic-snapshot read: the signal itself, read by calling it without an argument. */
	readonly diagnostics: { (): readonly Diagnostic[], (value: readonly Diagnostic[]): void }
	/** Untracked mirror of `diagnostics`' value: an unchanged snapshot skips the write. */
	committedDiagnostics: readonly Diagnostic[]
	/** The materialized `deps` of `execute`'s context: built by the first execution, the same object ever after. */
	deps: unknown
	/** The `emit`-related members of `execute`'s context: built by the first execution, the same object ever after. */
	emitFragment: Readonly<Record<string, unknown>> | undefined
	/** A Method's public callable, set right after creation; `null` for a watcher. */
	public: Public
}

/** Creates the record of one Method or watcher; a Method sets its `public` callable right after. */
export function createExecution<Diagnostic extends RuntimeMethodDiagnostic | RuntimeWatcherDiagnostic, Public = null, Definition extends ExecutionParams['definition'] = ExecutionParams['definition']>(
	context: RuntimeContext,
	params: ExecutionParams & { readonly definition: Definition },
	executor: 'method' | 'watcher',
	buildResultDiagnostic: BuildResultDiagnostic<Diagnostic>,
): Execution<Diagnostic, Public, Definition> {
	return {
		context,
		widgetId: params.widgetId,
		name: params.name,
		definition: params.definition,
		buildConfigFragment: params.buildConfigFragment,
		selfNode: params.selfNode,
		blueprintView: params.blueprintView,
		depsTree: params.depsTree,
		registry: params.registry,
		nodes: params.nodes,
		pluginType: params.pluginType,
		eventDefinitions: params.eventDefinitions,
		events: params.events,
		onDiagnosticsCommitted: params.onDiagnosticsCommitted,
		buildResultDiagnostic,
		kind: executor,
		sink: null,
		emits: params.definition.emits,
		diagnostics: signal<readonly Diagnostic[]>(EMPTY_DIAGNOSTICS),
		committedDiagnostics: EMPTY_DIAGNOSTICS,
		deps: undefined,
		emitFragment: undefined,
		public: null as Public,
	}
}

export function commitExecutionDiagnostics<Diagnostic>(e: Execution<Diagnostic, unknown>, next: readonly Diagnostic[]): void {
	if (next === e.committedDiagnostics)
		return
	writeDiagnostics(e.context, e.diagnostics, () => {
		e.committedDiagnostics = next
		e.diagnostics(next)
		e.onDiagnosticsCommitted()
	})
}

/** Runs `execute` and commits its diagnostics. `args` is `null` for a watcher, whose context has none. */
export function execute<Diagnostic>(e: Execution<Diagnostic, unknown>, args: readonly unknown[] | null): ExecutionResult<unknown, Diagnostic> {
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
