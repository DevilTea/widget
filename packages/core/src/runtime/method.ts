/**
 * RuntimeMethod primitive.
 *
 * Every invocation is one `alien-signals` batch boundary (start before `validateArgs`, end only after
 * the method's final diagnostic snapshot commits, `endBatch()` always in `finally`). Nested
 * dependency-invoked methods reuse this exact same pipeline, so nested calls naturally nest batch
 * depth; only the outermost `endBatch()` flushes. When runaway recursion (a valid Method <-> Method
 * cycle) exhausts the stack, the deepest frames' `endBatch()` calls can themselves overflow; the
 * outermost `runRuntimeOperation` frame closes those leaked levels (see `releaseBatches` in the adapter).
 *
 * That rule is kept true one level further out: a Property may declare a dependency on a write-free
 * Method, so `invoke` can run inside a Property evaluator — also one alien-signals' own flush started, at
 * batch depth `0` — and there the invocation's own batch must not be the one that flushes: doing so
 * re-enters alien-signals' propagation while the evaluating computed is uncommitted (`writeDeferringFlush`
 * documents the mechanism). An invocation in an evaluation therefore opens none (`startInvocationBatch`), one
 * enclosed by another Runtime operation leaves its level open (`endBatchDeferringFlush`), and the flush happens once the outermost enclosing read/write call is
 * leaving instead, whether or not the invocation committed a changed diagnostic snapshot.
 *
 * Normative contract: DevilTea/widget Discussion #12, Core composition architecture topic. Historical source (migrated): diagnostic #10 consolidated handoff §15, amendment "RuntimeMethod invocation as
 * alien-signals batch boundary".
 */

import type { RelativeValueDiagnosticInput, RuntimeMethodDiagnostic } from '../diagnostic'
import type { ExecutionResult } from '../execution-result'
import type { RuntimeMethod } from '../internal/contract'
import type { ErasedWidgetMethodDefinition } from '../plugin'
import type { RuntimeContext } from './context'
import type { BuildResultDiagnostic, Execution, ExecutionParams } from './execution'
import { createTrackedSubscription, endInvocationBatch, hostCall, noteDiagnosticsRead, runRuntimeOperation, startInvocationBatch } from './adapter'
import { createOperationCollector } from './collector'
import { callbackScope, declaredInvocation } from './context'
import { buildDefaultMethodArgsDiagnostic, buildMethodArgsDiagnostic, buildMethodResultDiagnostic, freezeDiagnosticSnapshot } from './diagnostics'
import { commitExecutionDiagnostics, createExecution, execute } from './execution'
import { assertSyncValue } from './sync'

export interface CreateMethodPrimitiveParams extends ExecutionParams {
	readonly definition: ErasedWidgetMethodDefinition
}

/**
 * What a Runtime keeps of one Method (see {@link createMethodPrimitive}): its {@link Execution}, with its argument
 * validation and its public callable. The rest of the Runtime reads its diagnostics through `diagnostics`.
 */
export interface MethodPrimitive extends Execution<RuntimeMethodDiagnostic, RuntimeMethod<(...args: readonly unknown[]) => unknown>, ErasedWidgetMethodDefinition> {}

type MethodCell = MethodPrimitive

const buildResultDiagnostic: BuildResultDiagnostic<RuntimeMethodDiagnostic> = (method, value, input) => buildMethodResultDiagnostic(method.widgetId, method.name, value, input)

/**
 * Creates one Method. Besides its {@link Execution} it allocates only the function its invocations run inside their
 * Runtime operation and its public functions, all closures over the Method alone.
 */
export function createMethodPrimitive(context: RuntimeContext, params: CreateMethodPrimitiveParams): MethodPrimitive {
	const cell: MethodCell = createExecution<RuntimeMethodDiagnostic, MethodPrimitive['public'], ErasedWidgetMethodDefinition>(context, params, 'method', buildResultDiagnostic)
	cell.public = createPublicMethod(cell)
	return cell
}

/** The public callable of `m`. `m` is a parameter: no TDZ check in its functions. */
function createPublicMethod(m: MethodCell): RuntimeMethod<(...args: readonly unknown[]) => unknown> {
	function invokeWithinOperation(args: readonly unknown[]): ExecutionResult<unknown, RuntimeMethodDiagnostic> {
		const isBatchOpen = startInvocationBatch()
		try {
			const argsCollector = createOperationCollector<RelativeValueDiagnosticInput, RuntimeMethodDiagnostic>(m.pluginType, 'Method', m.name, 'validateArgs')
			const argsCtx = {
				...m.buildConfigFragment(),
				addDiagnostic: argsCollector.addDiagnostic,
				hasAnyDiagnostic: argsCollector.hasAnyDiagnostic,
			}

			let validArgs: unknown
			let hasArgsDiagnostic: boolean
			// `validateArgs` owns no dependency or `emit` callables, so no callback is open while it runs (see
			// `callbackScope`), even when the invoking Method or Property is still running.
			const previousArgsOwner = callbackScope.owner
			callbackScope.owner = null
			try {
				validArgs = m.definition.validateArgs(args, argsCtx)
				assertSyncValue(validArgs, 'Method', m.name, 'validateArgs')
				hasArgsDiagnostic = argsCollector.hasAnyDiagnostic()
			}
			finally {
				callbackScope.owner = previousArgsOwner
				argsCollector.close()
			}

			if (!validArgs || hasArgsDiagnostic) {
				const finalized = argsCollector.finalize(input => buildMethodArgsDiagnostic(m.widgetId, m.name, args, input))
				// `finalize()` already returns a deep-frozen array; the generic-fallback branch builds
				// a fresh array here and needs the same immutable-snapshot treatment (diagnostic #10
				// diagnostic-snapshot contract).
				const diagnostics = finalized.length > 0 ? finalized : freezeDiagnosticSnapshot([buildDefaultMethodArgsDiagnostic(m.widgetId, m.name, args)])
				commitExecutionDiagnostics(m, diagnostics)
				// `invoke()` doesn't cache its return value, so mutating it can't corrupt a later call
				// the way Property's cached computed result could — freezing the wrapper here is a
				// consistency/defense-in-depth measure, not a fix for a persistence hazard.
				return Object.freeze({ ok: false, failure: { diagnostics: diagnostics as readonly [RuntimeMethodDiagnostic, ...RuntimeMethodDiagnostic[]] } })
			}

			return execute(m, args)
		}
		finally {
			endInvocationBatch(isBatchOpen)
		}
	}

	// The rest parameter is the one fresh `args` array of the invocation: it is handed on as is.
	const callable = ((...args: readonly unknown[]) => {
		if (declaredInvocation.isNext)
			declaredInvocation.isNext = false
		else if (hostCall.evaluating !== 0 && m.context.isUsedByClosure === false)
			m.context.isUsedByClosure = true
		m.context.assertActive()
		return m.context.watchers === null
			? runRuntimeOperation(invokeWithinOperation, args)
			: m.context.watchers.run(invokeWithinOperation, args)
	}) as RuntimeMethod<(...args: readonly unknown[]) => unknown>

	Object.assign(callable, {
		getDiagnostics() {
			m.context.assertActive()
			noteDiagnosticsRead(m.context)
			return m.diagnostics()
		},
		subscribeDiagnostics(listener: (diagnostics: readonly RuntimeMethodDiagnostic[]) => void) {
			m.context.assertActive()
			m.context.areDiagnosticsObserved = true
			return createTrackedSubscription(m.context, m.diagnostics, listener, 'the diagnostics of Method', m)
		},
	})

	return callable
}
