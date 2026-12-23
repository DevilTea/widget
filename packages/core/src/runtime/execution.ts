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
	/** The owner the dependency callables and the `emit` callables are materialized for. */
	readonly owner: CallbackOwner
	/** Called with every committed diagnostic-snapshot change (the Runtime aggregate's commit hook). */
	readonly onDiagnosticsCommitted: () => void
}

export interface Execution<Diagnostic> {
	/** Tracked raw diagnostic-snapshot read. */
	readonly getDiagnostics: () => readonly Diagnostic[]
	readonly commitDiagnostics: (next: readonly Diagnostic[]) => void
	/** Runs `execute` and commits its diagnostics. `args` is `null` for a watcher, whose context has none. */
	readonly execute: (args: readonly unknown[] | null) => ExecutionResult<unknown, Diagnostic>
}

export function createExecution<Diagnostic extends RuntimeMethodDiagnostic | RuntimeWatcherDiagnostic>(
	context: RuntimeContext,
	params: ExecutionParams,
	executor: 'method' | 'watcher',
	/** Builds the diagnostic of one `addDiagnostic()` input, given what `execute` returned. */
	buildResultDiagnostic: (value: unknown, input: RelativeValueDiagnosticInput) => Diagnostic,
): Execution<Diagnostic> {
	const label = executor === 'method' ? 'Method' : 'Watcher'
	const diagnosticsSignal = signal<readonly Diagnostic[]>(EMPTY_DIAGNOSTICS)

	// Untracked mirror of `diagnosticsSignal`'s value: an unchanged snapshot skips the write.
	let committedDiagnostics: readonly Diagnostic[] = EMPTY_DIAGNOSTICS
	function commitDiagnostics(next: readonly Diagnostic[]): void {
		if (next === committedDiagnostics)
			return
		committedDiagnostics = next
		writeDeferringFlush(() => {
			diagnosticsSignal(next)
			params.onDiagnosticsCommitted()
		})
	}

	// The materialized `deps` of `execute`'s context: built by the first execution, the same object ever after.
	let deps: unknown
	// The `emit`-related members of `execute`'s context: built by the first execution, the same object ever after.
	let emitFragment: Readonly<Record<string, unknown>> | undefined

	function execute(args: readonly unknown[] | null): ExecutionResult<unknown, Diagnostic> {
		deps ??= materializeDependencyTree(params.depsTree, {
			consumer: executor,
			ownerWidgetId: params.widgetId,
			ownerName: params.name,
			registry: params.registry,
			nodes: params.nodes,
			context,
			owner: params.owner,
		})
		emitFragment ??= createMethodEmitFragment(context, params.owner, params.pluginType, params.eventDefinitions, params.events, params.definition.emits)
		const execCollector = createOperationCollector<RelativeValueDiagnosticInput, Diagnostic>(params.pluginType, label, params.name, 'execute')
		const sink: ActiveDiagnosticSink = {
			addFinalizedDiagnostic: (diagnostic, dedupe) => execCollector.addFinalizedDiagnostic(diagnostic as Diagnostic, dedupe),
		}

		const executeCtx: Record<string, unknown> = {
			widget: params.selfNode,
			blueprint: params.blueprintView,
			deps,
			...emitFragment,
			...params.buildConfigFragment(),
			addDiagnostic: execCollector.addDiagnostic,
			hasAnyDiagnostic: execCollector.hasAnyDiagnostic,
		}
		if (args !== null)
			executeCtx.args = args

		// This member becomes the innermost running callback for the duration of `execute` (see
		// `callbackScope`): only its own dependency callables and its own `emit` are usable, and
		// they report into `sink`. Plain-assignment save/restore, so it survives an exhausted stack.
		const { owner } = params
		const previousOwner = callbackScope.owner
		const previousSink = owner.sink
		callbackScope.owner = owner
		owner.sink = sink
		let value: unknown
		try {
			value = params.definition.execute(executeCtx)
		}
		finally {
			callbackScope.owner = previousOwner
			owner.sink = previousSink
			execCollector.close()
		}
		assertSyncValue(value, label, params.name, 'execute')

		const diagnostics = execCollector.finalize(input => buildResultDiagnostic(value, input))
		commitDiagnostics(toDiagnosticSnapshot(diagnostics))

		// Freezing is a consistency measure, not a fix for a persistence hazard: every run builds a fresh
		// wrapper. Only Method and Property results are frozen: `RuntimeState.set()` and dependency-callable
		// results are equally fresh per call and never retained by Core, so mutating one cannot corrupt Runtime
		// state, and freezing them was measured at roughly a fifth of a dependency-heavy invocation's cost.
		const result: ExecutionResult<unknown, Diagnostic> = diagnostics.length > 0
			? { ok: false, failure: { diagnostics: diagnostics as readonly [Diagnostic, ...Diagnostic[]] } }
			: { ok: true, value }
		return Object.freeze(result)
	}

	return { getDiagnostics: () => diagnosticsSignal(), commitDiagnostics, execute }
}
