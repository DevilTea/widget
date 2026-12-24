/**
 * RuntimeState primitive.
 *
 * Backed by two independent `alien-signals` signals (value, diagnostics) per diagnostic #10 consolidated
 * handoff §13. `attemptSet` is the single authoritative candidate-acceptance path shared by direct
 * `set()`, state initialization (`default`), `loadState()` and dependency `state-set` crossings.
 */

import type { RelativeValueDiagnosticInput, RuntimeStateDiagnostic } from '../diagnostic'
import type { ExecutionResult } from '../execution-result'
import type { RuntimeState } from '../internal/contract'
import type { ErasedWidgetStateMemberDefinition } from '../plugin'
import type { WidgetId, WidgetMemberKey } from '../types'
import type { RuntimeContext } from './context'
import { endBatch, signal, startBatch } from 'alien-signals'
import { EMPTY_DIAGNOSTICS } from '../diagnostic'
import { createTrackedSubscription, invokeListenerIsolated, isRuntimeIdle, runRuntimeWrite, writeDeferringFlush } from './adapter'
import { createOperationCollector } from './collector'
import { callbackScope } from './context'
import { buildDefaultStateValidationDiagnostic, buildStateValidationDiagnostic, freezeDiagnosticSnapshot } from './diagnostics'
import { assertSyncValue } from './sync'

/**
 * What a Runtime keeps of one State (see {@link createStatePrimitive}): the internal surface the rest of the Runtime
 * reads and writes it through, and its `public` surface. Every function but `public`'s is called as a method.
 *
 * The retained-fact channel for the readonly `@deviltea/widget-core/inspection` subpath
 * (`getInspectionSnapshot`/`subscribeInspection`) is a frozen current-value envelope plus plain, lazily-allocated
 * listeners. Retention starts at primitive creation (Runtime creation), independent of whether an inspector ever
 * attaches — a later-created inspector must not be amnesiac. Deliberately not built on
 * `effect()`/`createTrackedSubscription`: the envelope is published directly at `attemptSet`'s fact-commit point
 * (the normal semantic pipeline), never by wrapping a semantic read in an alien-signals effect, so inspection can
 * never itself widen the reactive graph.
 */
export interface StatePrimitive {
	/** Tracked raw value read. `null` when never successfully initialized/written. */
	get: () => unknown
	/** Tracked raw diagnostic-snapshot read. Reading this never touches the value signal. */
	getDiagnostics: () => readonly RuntimeStateDiagnostic[]
	/**
	 * The authoritative candidate-acceptance path. Used by `RuntimeState.set`, state initialization
	 * and dependency `state-set` crossings alike.
	 */
	attemptSet: (candidate: unknown) => ExecutionResult<unknown, RuntimeStateDiagnostic>
	/** The retained inspection fact. */
	getInspectionSnapshot: () => Readonly<{ value: unknown }>
	/** Registers an inspection listener; returns its unsubscribe. */
	subscribeInspection: (listener: (snapshot: Readonly<{ value: unknown }>) => void) => () => void
	/** Records the current value and diagnostic snapshot as this member's initialization outcome. */
	captureInitial: () => void
	/**
	 * Restores the captured initialization outcome without running `validate`. The caller owns the
	 * surrounding Runtime operation and batch. `clearMark` says whether this State is no longer a candidate
	 * for the next `resetState()`: only a restore that flushed completely may say so (see
	 * `restoreInitialState`).
	 */
	restoreInitial: (clearMark: boolean) => void
	readonly public: RuntimeState<unknown>
}

export interface CreateStatePrimitiveParams {
	readonly widgetId: WidgetId
	readonly key: WidgetMemberKey
	/** The owning widget's plugin type, named by contract-violation errors. */
	readonly pluginType: string
	readonly definition: ErasedWidgetStateMemberDefinition
	/** Returns `{ config }` when the owning widget has config capability, `{}` otherwise. */
	readonly buildConfigFragment: () => Record<string, unknown>
	/** Called with every committed diagnostic-snapshot change (the Runtime aggregate's commit hook). */
	readonly onDiagnosticsCommitted: () => void
	/** The Runtime's State ledger; the new primitive takes the next ordinal. */
	readonly ledger: StateLedger
	/** The watchers whose `on` reads this State (see `watchersByState` of the graph analysis), or `null` for none. */
	readonly triggers: readonly number[] | null
}

/**
 * The State members of one Runtime in creation order (widget by widget, member by member), numbered
 * densely from `0`, and a bitset with one bit per ordinal marking the States that may differ from their
 * captured initialization outcome: set by every write attempt, cleared when the initial outcome is
 * captured or restored. `resetState()` only has to visit the set bits.
 */
export interface StateLedger {
	readonly dirty: Uint32Array
	readonly states: StatePrimitive[]
}

export function createStateLedger(stateCount: number): StateLedger {
	return { dirty: new Uint32Array((stateCount + 31) >>> 5), states: [] }
}

/**
 * Restores the captured initialization outcome of the State members whose ordinals lie in
 * `[first, end)` and that may have changed since — the shared implementation of
 * `WidgetSystemRuntime.resetState()` (every State) and `RuntimeWidget.resetState()` (one widget's
 * contiguous range). `validate` does not run again, all writes form one batch so dependents recompute and
 * subscribers are notified once, and Property/Method diagnostic snapshots are left untouched.
 *
 * Called from outside every Runtime operation, alien batch and reactive scope, the scan only visits the
 * set bits: restoring a State nothing wrote is then a no-op nobody can observe. In ascending ordinal order,
 * i.e. the order a scan over every State would restore them in, it re-reads the bitset word at every step,
 * so a State a listener writes during the reset is restored exactly when the scan has not passed it yet.
 * From anywhere else (a listener, a `compute`, a Method, an open batch) every State of the range is
 * restored, in order, because a restore also reads the State's signal: that read is tracked by an active
 * computed or effect and commits a value an enclosing write has not committed yet. Such a restore leaves
 * the marks set, since its own write may still be uncommitted when it returns; the next top-level reset
 * visits those States again, exactly as a full scan would, and clears the marks.
 *
 * A Runtime with watchers wraps the restore in an operation of its own (see `./watchers`), so that caller passes
 * `writtenOnly` as it was before that operation started.
 *
 * Like `set()`, a restore made while another Runtime operation is in progress does not flush on its own: the
 * outermost operation notifies the subscribers (see `runRuntimeWrite`).
 */
export function restoreInitialState(context: RuntimeContext, ledger: StateLedger, first: number, end: number, writtenOnly = isRuntimeIdle()): void {
	context.assertActive()
	runRuntimeWrite(() => {
		startBatch()
		try {
			const { dirty, states } = ledger
			let ordinal = first
			if (!writtenOnly) {
				for (; ordinal < end; ordinal++)
					states[ordinal]!.restoreInitial(false)
				return
			}
			while (ordinal < end) {
				const remaining = dirty[ordinal >>> 5]! >>> (ordinal & 31)
				if (remaining === 0) {
					ordinal = (ordinal | 31) + 1
					continue
				}
				ordinal += 31 - Math.clz32(remaining & -remaining)
				if (ordinal >= end)
					break
				states[ordinal]!.restoreInitial(true)
				++ordinal
			}
		}
		finally {
			endBatch()
		}
	})
}

/**
 * Clears the dirty bit of `ordinal`, now that its initial outcome was captured or is being restored. Writing NaN
 * over NaN counts as a change, so restoring a NaN initial value notifies even an unwritten State: that bit
 * stays set.
 */
function markCleanUnlessNaN(dirty: Uint32Array, ordinal: number, initialValue: unknown): void {
	if (Number.isNaN(initialValue))
		dirty[ordinal >>> 5]! |= 1 << (ordinal & 31)
	else
		dirty[ordinal >>> 5]! &= ~(1 << (ordinal & 31))
}

/**
 * One inspection-listener registration. Plain lazy-allocated registration list (diagnostic #10 inspection amendment
 * "runtime inspection, materialization, disposal, conformance"): never a global registry, allocated only once
 * something actually subscribes. Not a `Set` keyed by the listener function itself — two independent
 * `subscribe(sameFn)` calls must stay two independent registrations, exactly like the alien-signals-effect-backed
 * `createTrackedSubscription` never dedupes by listener identity either.
 */
interface ListenerEntry { readonly listener: (snapshot: Readonly<{ value: unknown }>) => void }

/**
 * Everything one State keeps, in one object: what it was created with (its creation params are not kept), its
 * ledger ordinal, its two signals and its inspection and initialization bookkeeping. The helpers that work on it are
 * module functions taking it as their first argument, and the methods other modules call are on the prototype, so a
 * State allocates only its public functions (see {@link createStatePrimitive}). Also the `owner` a subscription
 * names in its notification-limit report.
 */
class StateCell implements StatePrimitive {
	readonly widgetId: WidgetId
	readonly key: WidgetMemberKey
	readonly pluginType: string
	readonly definition: ErasedWidgetStateMemberDefinition
	readonly buildConfigFragment: () => Record<string, unknown>
	readonly onDiagnosticsCommitted: () => void
	readonly triggers: readonly number[] | null
	/** The ledger's bitset, and this State's bit in it (see {@link StateLedger}). */
	readonly dirty: Uint32Array
	readonly ordinal: number
	readonly value = signal<unknown>(null)
	readonly diagnostics = signal<readonly RuntimeStateDiagnostic[]>(EMPTY_DIAGNOSTICS)
	'public'!: RuntimeState<unknown>

	// The frozen envelope of the last published value, built when first read (or published to a listener)
	// and kept until the next change, so a write nobody inspects allocates nothing.
	inspectionValue: unknown = null
	inspectionSnapshot: Readonly<{ value: unknown }> | null = null
	inspectionListeners: ListenerEntry[] | null = null
	/**
	 * Untracked mirror of `diagnostics`' value: an unchanged snapshot skips the write and its deferred-flush
	 * bookkeeping, which alien-signals would not propagate anyway.
	 */
	committedDiagnostics: readonly RuntimeStateDiagnostic[] = EMPTY_DIAGNOSTICS
	initialValue: unknown = null
	initialDiagnostics: readonly RuntimeStateDiagnostic[] = EMPTY_DIAGNOSTICS

	constructor(readonly context: RuntimeContext, params: CreateStatePrimitiveParams) {
		this.widgetId = params.widgetId
		this.key = params.key
		this.pluginType = params.pluginType
		this.definition = params.definition
		this.buildConfigFragment = params.buildConfigFragment
		this.onDiagnosticsCommitted = params.onDiagnosticsCommitted
		this.triggers = params.triggers
		this.dirty = params.ledger.dirty
		this.ordinal = params.ledger.states.length
	}

	get(): unknown {
		return this.value()
	}

	getDiagnostics(): readonly RuntimeStateDiagnostic[] {
		return this.diagnostics()
	}

	/** {@link attemptSet}'s body, as a method: no extra frame for the callers that hold the State. */
	attemptSet(candidate: unknown): ExecutionResult<unknown, RuntimeStateDiagnostic> {
		return runRuntimeWrite(attemptSetWithinOperation, this, candidate)
	}

	getInspectionSnapshot(): Readonly<{ value: unknown }> {
		return readInspectionSnapshot(this)
	}

	subscribeInspection(listener: (snapshot: Readonly<{ value: unknown }>) => void): () => void {
		const entry: ListenerEntry = { listener }
		if (this.inspectionListeners === null)
			this.inspectionListeners = []
		this.inspectionListeners.push(entry)
		return () => {
			if (this.inspectionListeners === null)
				return
			const index = this.inspectionListeners.indexOf(entry)
			if (index !== -1)
				this.inspectionListeners.splice(index, 1)
		}
	}

	captureInitial(): void {
		this.initialValue = this.value()
		this.initialDiagnostics = this.committedDiagnostics
		markCleanUnlessNaN(this.dirty, this.ordinal, this.initialValue)
	}

	restoreInitial(clearMark: boolean): void {
		// Cleared first: a listener that writes this State while its restoration is published marks it again.
		if (clearMark)
			markCleanUnlessNaN(this.dirty, this.ordinal, this.initialValue)
		const previous = this.value()
		this.value(this.initialValue)
		commitDiagnostics(this, this.initialDiagnostics)
		if (this.initialValue !== previous)
			publishChange(this, this.initialValue)
	}
}

function readInspectionSnapshot(s: StateCell): Readonly<{ value: unknown }> {
	return s.inspectionSnapshot ??= Object.freeze({ value: s.inspectionValue })
}

function publishInspectionSnapshot(s: StateCell, value: unknown): void {
	s.inspectionValue = value
	s.inspectionSnapshot = null
	if (s.inspectionListeners === null)
		return
	// Iterate a stable snapshot taken at publication start: a listener that itself calls `subscribe()`
	// during this loop must not have its new registration visited by *this* publication (future-changes
	// -only / no-immediate-emission), which a live-array/live-Set iteration could otherwise do.
	const listenersSnapshot = s.inspectionListeners.slice()
	// Each listener is handed the envelope that is current when it is called: an earlier listener may
	// have changed the State again.
	for (const entry of listenersSnapshot)
		invokeListenerIsolated(entry.listener, readInspectionSnapshot(s))
}

/** What follows a changed value, once its diagnostic snapshot is committed too. */
function publishChange(s: StateCell, value: unknown): void {
	if (s.triggers !== null && s.context.watchers !== null)
		s.context.watchers.mark(s.triggers)
	publishInspectionSnapshot(s, value)
}

function commitDiagnostics(s: StateCell, next: readonly RuntimeStateDiagnostic[]): void {
	if (next === s.committedDiagnostics)
		return
	s.committedDiagnostics = next
	writeDeferringFlush(() => {
		s.diagnostics(next)
		s.onDiagnosticsCommitted()
	})
}

/**
 * The value write below is what makes the whole dependent Property graph recompute, and those
 * recomputes commit their own diagnostic snapshots from inside their evaluators. Wrapping the pipeline in
 * `runRuntimeWrite` is only what tells `writeDeferringFlush` when those evaluators are all back
 * out of the graph, so the propagations they deferred are released here: still inside the very `set()`
 * call that caused them, before its `ExecutionResult` reaches the caller.
 */
function attemptSet(s: StateCell, candidate: unknown): ExecutionResult<unknown, RuntimeStateDiagnostic> {
	return runRuntimeWrite(attemptSetWithinOperation, s, candidate)
}

/**
 * A rejected attempt changes the diagnostic snapshot, so every attempt marks the State: on entry, and once
 * more after its last mutation, because that mutation flushes listeners that may reset the State
 * (clearing its mark) before the attempt has finished writing.
 */
function attemptSetWithinOperation(s: StateCell, candidate: unknown): ExecutionResult<unknown, RuntimeStateDiagnostic> {
	const { dirty, ordinal } = s
	dirty[ordinal >>> 5]! |= 1 << (ordinal & 31)
	try {
		return attemptSetUnmarked(s, candidate)
	}
	finally {
		dirty[ordinal >>> 5]! |= 1 << (ordinal & 31)
	}
}

function attemptSetUnmarked(s: StateCell, candidate: unknown): ExecutionResult<unknown, RuntimeStateDiagnostic> {
	const collector = createOperationCollector<RelativeValueDiagnosticInput, RuntimeStateDiagnostic>(s.pluginType, 'State', s.key, 'validate')
	const ctx = {
		...s.buildConfigFragment(),
		addDiagnostic: collector.addDiagnostic,
		hasAnyDiagnostic: collector.hasAnyDiagnostic,
	}

	let isValid: unknown
	let hasDiagnostic: boolean
	// `validate` owns no dependency or `emit` callables, so no callback is open while it runs (see
	// `callbackScope`), even when a Method's dependency setter triggered it.
	const previousOwner = callbackScope.owner
	callbackScope.owner = null
	try {
		isValid = s.definition.validate(candidate, ctx)
		assertSyncValue(isValid, 'State', s.key, 'validate')
		hasDiagnostic = collector.hasAnyDiagnostic()
	}
	finally {
		callbackScope.owner = previousOwner
		collector.close()
	}

	if (!isValid || hasDiagnostic) {
		const finalized = collector.finalize(input => buildStateValidationDiagnostic(s.widgetId, s.key, candidate, input))
		// `finalize()` already returns a deep-frozen array; the generic-fallback branch builds a
		// fresh array here and needs the same immutable-snapshot treatment (diagnostic #10 diagnostic-snapshot
		// contract).
		const diagnostics = finalized.length > 0 ? finalized : freezeDiagnosticSnapshot([buildDefaultStateValidationDiagnostic(s.widgetId, s.key, candidate)])
		commitDiagnostics(s, diagnostics)
		return { ok: false, failure: { diagnostics: diagnostics as readonly [RuntimeStateDiagnostic, ...RuntimeStateDiagnostic[]] } }
	}

	// Top-level semantic execution values (state values included) must not be `PromiseLike`; a
	// candidate that would otherwise be accepted must not become the live State value if it is
	// thenable (diagnostic #10 amendment "synchronous core boundary and future async seams").
	assertSyncValue(candidate, 'State', s.key, 'value')

	// Read the pre-write raw value before committing, using the exact strict-inequality comparison
	// `alien-signals`' own signal uses to decide whether a write actually changes anything (see the
	// state conformance regressions: `NaN -> NaN` counts as changed, `+0 -> -0` does not). Publishing
	// the inspection fact only on an authoritative change keeps inspection from becoming a second,
	// looser change detector.
	const previous = s.value()
	s.value(candidate)
	commitDiagnostics(s, EMPTY_DIAGNOSTICS)
	if (candidate !== previous)
		publishChange(s, candidate)
	return { ok: true, value: candidate }
}

/**
 * Creates one State and appends it to the ledger. Besides its {@link StateCell} it allocates only its public
 * functions, closures over the cell alone.
 */
export function createStatePrimitive(context: RuntimeContext, params: CreateStatePrimitiveParams): StatePrimitive {
	const cell = new StateCell(context, params)
	cell.public = createPublicState(cell)
	params.ledger.states.push(cell)
	return cell
}

/** The public surface of `s`. `s` is a parameter: no TDZ check in its functions. */
function createPublicState(s: StateCell): RuntimeState<unknown> {
	return {
		get() {
			s.context.assertActive()
			return s.value()
		},
		set(value: unknown) {
			s.context.assertActive()
			return s.context.watchers === null
				? attemptSet(s, value)
				: s.context.watchers.run(attemptSet, s, value)
		},
		subscribe(listener) {
			s.context.assertActive()
			return createTrackedSubscription(s.context, s.value, listener, 'State', s)
		},
		getDiagnostics() {
			s.context.assertActive()
			return s.diagnostics()
		},
		subscribeDiagnostics(listener) {
			s.context.assertActive()
			return createTrackedSubscription(s.context, s.diagnostics, listener, 'the diagnostics of State', s)
		},
	}
}
