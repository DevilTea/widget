/**
 * RuntimeProperty primitive.
 *
 * Lazy/cached `alien-signals` computed whose reactive value is the fresh completed
 * `ExecutionResult` snapshot (not the raw value alone), so every actual recompute has fresh identity
 * and notifies subscribers exactly once even when the raw value compares equal. Diagnostics live on a
 * separate signal written as a side effect of evaluation; `subscribeDiagnostics`/`getDiagnostics` only ever
 * touch that signal, never the computed, so they never activate evaluation. That in-evaluator write is
 * committed through `writeDeferringFlush`, so watching the diagnostics channel can never perturb value
 * propagation (see the `alien-signals@3.2.1` mechanism documented on that helper).
 *
 * A `compute` that throws never throws out of the alien computed: the exception is cached as the
 * computed's outcome (see {@link ComputeException}) and rethrown by every tracked/direct read. An
 * exception escaping a computed would otherwise escape alien-signals' flush from whichever effect's
 * dirty check re-evaluated it, through an unrelated writer, and drop the rest of that flush's queue. An
 * engine stack overflow is the one outcome a later read does not reuse: it reflects the stack depth of the
 * read that produced it, not the compute's inputs.
 *
 * Reading a Property is not bounded by the engine stack, cold or warm. Evaluations nest one per link of a
 * dependency chain: on a first read every `compute` reads its dependency, whose `compute` reads the next; on a
 * re-read after a write, alien-signals' dirty check stops at the first changed dependency of each link, so when
 * every link of a chain reads something changed before its next link (its own State, say), each re-evaluation
 * reads the next stale link and nests as well. Core therefore bounds the nesting of every evaluation with an
 * internal limit: an evaluation that would nest deeper abandons the evaluations in progress, and the boundary
 * read that started them completes them, deepest first, in a loop (see {@link driveAbandonedRead}). An
 * abandoned evaluation caches nothing that is kept, commits no diagnostics and publishes no inspection
 * completion, so the outcome is that of an evaluation that had enough stack. Accepted in DevilTea/widget
 * Discussion #12 (https://github.com/DevilTea/widget/discussions/12#discussioncomment-19593596).
 *
 * An abandoned computed stays dirty and keeps every dependency link it had, also those its abandoned run did
 * not read again (see `keepAbandoned`): nothing below it is torn down, and every later read of it, also
 * alien-signals' own dirty check, evaluates it again. Nothing is written to make an abandoned computed evaluate
 * again, so no subscriber is notified because of it. Every abandoned computed of a read is evaluated again
 * before the read returns (each one's reader reads it again), so completing a read leaves nothing to evaluate
 * again or to notify without a State write.
 *
 * Normative contract: DevilTea/widget Discussion #12, Core composition architecture topic. Historical source (migrated): diagnostic #10 consolidated handoff §14, amendment "Implementation verification —
 * alien-signals@3.2.1 conformance" (#4).
 */

import type { RelativeValueDiagnosticInput, RuntimePropertyDiagnostic } from '../diagnostic'
import type { ExecutionResult } from '../execution-result'
import type { CompiledDependencyTree, CompiledWidgetNode, RuntimeProperty } from '../internal/contract'
import type { ErasedWidgetPropertyDefinition } from '../plugin'
import type { WidgetId, WidgetMemberKey } from '../types'
import type { ActiveDiagnosticSink, CallbackOwner, RuntimeContext } from './context'
import type { PrimitiveRegistryEntry } from './deps'
import type { ComputeException, ThrownProperty } from './overflow'
import { computed, getActiveSub, setActiveSub, signal } from 'alien-signals'
import { EMPTY_DIAGNOSTICS } from '../diagnostic'
import { beginOverflowRound, createTrackedSubscription, deliverWhenIdle, hostCall, invokeListenerIsolated, isEngineStackOverflow, isOutsideOperation, noteDiagnosticsRead, openSubscription, runFlushEvaluation, runRuntimeOperation, runRuntimeOperationWith, writeDeferringFlush, writeDiagnostics } from './adapter'
import { createOperationCollector } from './collector'
import { callbackScope } from './context'
import { materializeDependencyTree } from './deps'
import { buildPropertyResultDiagnostic, toDiagnosticSnapshot } from './diagnostics'
import { readPropertyInspection } from './member-inspection'
import { computeExceptionKey, isBelowEvaluating, markAbove, markAboveEvaluating, markInFlush, markLinkRead, MAX_INNER_ROUNDS, MAX_REMARKS, staleRecordOf } from './overflow'
import { assertSyncValue } from './sync'

/**
 * Readonly-inspection `RuntimePropertyInspectionSnapshot`-shaped envelope, kept structural here (no
 * import from the `inspection` subpath — this internal module must stay usable independent of it).
 */
export type PropertyInspectionSnapshot
	= | { readonly status: 'never-evaluated' }
		| { readonly status: 'completed', readonly result: ExecutionResult<unknown, RuntimePropertyDiagnostic> }

/** The frozen singleton every Property inspection channel starts at and returns to before first evaluation. */
const NEVER_EVALUATED_SNAPSHOT: PropertyInspectionSnapshot = Object.freeze({ status: 'never-evaluated' })

type PropertyOutcome = ExecutionResult<unknown, RuntimePropertyDiagnostic> | ComputeException

/** The alien-signals subscriber active when a boundary read starts, if any. */
type ActiveSubscriber = ReturnType<typeof getActiveSub>

/*
 * ALIEN-SIGNALS COUPLING. Beyond the public API (`computed`, `signal`, `getActiveSub`, `setActiveSub`), this
 * module relies on these alien-signals@3.2.1 internals, each pinned by `alien-signals-coupling.unit.test.ts`:
 *
 * 1. A computed's getter is called as a method of the computed's node (`c.getter(oldValue)`): `this` in
 *    `evaluate` is the node (see `currentNode`).
 * 2. The node's dependency list: `deps` (first link), `depsTail` and each link's `nextDep`. An evaluation starts
 *    with `depsTail` reset, each read moves it to the link read, and when the getter returns alien-signals
 *    unlinks every link after `depsTail` (`purgeDeps`). Setting `depsTail` to the last link from inside the
 *    getter keeps every link (`keepAbandoned`); setting it back to `undefined` drops them all (a replaced
 *    computed, see `evaluate`).
 * 3. `flags`, with `Dirty` = 16: a computed whose getter leaves `Dirty` set stays dirty when the getter returns
 *    (alien-signals then only clears its running flag), so its next read, also from alien-signals' dirty
 *    check, evaluates it again (`keepAbandoned`, `abandonedWithoutReevaluation`).
 * 4. Tearing a computed down (its last subscriber unlinked) empties its `deps` (`hasCompletedLinks`).
 * 5. Reading a computed with no active subscriber links nothing, and a computed's reader is linked only when the
 *    read returns (`readFromProperty`, `readAtBoundary`).
 * 6. `flags`, with `Pending` = 32: a write that reaches a computed through a dependency it has already read in the
 *    evaluation in progress leaves it `Pending` when the getter returns, and is not passed on to what reads it. Its
 *    next read checks its dependencies again (`needsAnotherRead`).
 * 7. `flags`, with `Recursed` = 8, and the `dep` of each link: a write made while an effect runs marks what the effect
 *    reads `Pending` without queueing the effect, and a later write passes through such a computed only when it is
 *    `Recursed` (`keepInReach` in `./adapter`, `keepAboveInReach` in `./overflow`). Whatever effect is running, such a write
 *    marks a computed that was up to date `Recursed`, and a write outside one does not (`isEffectRunning`, `reevaluate`). A
 *    running effect that is marked `Dirty` hears of later writes only when it is `Recursed`, too; `RecursedCheck` = 4 is
 *    set while an effect runs or a computed is evaluated (`tellOfRecovered`).
 * 8. The `subs` of a node (`sub` and `nextSub` of each link), its `value`, and the `version` of each link: a count that
 *    grows with every evaluation and effect run, as it was when the `sub` last read the `dep`. A computed that has read
 *    the present value of another has no lower version on that link than the other has on its first one
 *    (`tellOfRecovered` in `./overflow`). A computed that is not up to date and is marked `Dirty` is evaluated when it is read or
 *    checked. A dependency read twice in a row keeps the `version` of the first read (`markLinkRead`). `Mutable` = 1 is set on
 *    what has a value, a signal or a computed, and not on an effect.
 * 9. The links of a computed also are in the list of each dependency (`subs`, `subsTail`, `prevSub`, `nextSub`), and a
 *    dependency read at another place than the last time gets a new link; the old one stays behind `depsTail`. A link that
 *    is taken out of both lists is gone, while the dependency has another one (`dropRepeatedLinks`).
 *
 * Observed hazard, not relied on: an engine stack overflow thrown inside alien-signals' own bookkeeping (when
 * it calls the getter, or between a computed's update and the marking of its readers) can leave a computed
 * marked clean with its previous outcome, which then stays a stale value until a write reaches it.
 * `abandonedWithoutReevaluation`, `isUnreachable` and the claim in `evaluate` recover the states of this kind
 * that Core can recognize.
 */

/** One link of an alien-signals@3.2.1 node's dependency list (see ALIEN-SIGNALS COUPLING). */
interface AlienLink {
	readonly version: number
	readonly dep: { subsTail: AlienLink | undefined, subs: AlienLink | undefined }
	prevDep: AlienLink | undefined
	nextDep: AlienLink | undefined
	prevSub: AlienLink | undefined
	nextSub: AlienLink | undefined
}

/** The fields of an alien-signals@3.2.1 computed node this module reads or writes (see ALIEN-SIGNALS COUPLING). */
interface AlienComputedNode {
	readonly deps: AlienLink | undefined
	depsTail: AlienLink | undefined
	flags: number
	/** The cached outcome; `undefined` before the first one. */
	readonly value: PropertyOutcome | undefined
}

/** alien-signals@3.2.1 `ReactiveFlags.Dirty`. */
const ALIEN_DIRTY = 16

/** alien-signals@3.2.1 `ReactiveFlags.Pending`: a dependency may have changed. */
const ALIEN_PENDING = 32

/** alien-signals@3.2.1 `ReactiveFlags.Recursed`: marked by an effect that was running. */
const ALIEN_RECURSED = 8

/** alien-signals@3.2.1 `ReactiveFlags.Mutable | ReactiveFlags.RecursedCheck`: a computed in the middle of its evaluation. */
const ALIEN_EVALUATING = 1 | 4

/**
 * Makes the evaluation running for `node`, which is abandoned, leave the computed dirty, so that its next read
 * evaluates it again, and keep every dependency link it had, also those it has not read again (alien-signals
 * would drop them when the getter returns), so that nothing it depends on is torn down. See ALIEN-SIGNALS
 * COUPLING 2 and 3.
 */
function keepAbandoned(node: AlienComputedNode): void {
	node.flags |= ALIEN_DIRTY
	let last = node.depsTail ?? node.deps
	if (last === undefined)
		return
	while (last.nextDep !== undefined)
		last = last.nextDep
	node.depsTail = last
}

/** See {@link dropRepeatedLinks}. */
const MIN_KEPT_LINKS = 16

/**
 * Removes, of the links that the evaluation in progress for `node` keeps without having read them, those to a dependency
 * that it has another link to, and returns the last one left: alien-signals makes a new link when a dependency is read at
 * another place than the last time, so a Property that keeps overflowing while its reads change their order would gather
 * links for ever. Looked for only when their number has doubled since the last time (`overflow.keptLinks`). Every removal is
 * complete before the next call, so an exhausted stack leaves a list that is in order.
 */
function dropRepeatedLinks(node: AlienComputedNode, overflow: ComputeException): AlienLink {
	const seen = new Set<object>()
	const read = node.depsTail!
	for (let link: AlienLink | undefined = read; link !== undefined; link = link.prevDep)
		seen.add(link.dep)
	let last = read
	let kept = 0
	for (let link = read.nextDep; link !== undefined; link = link.nextDep) {
		const { dep } = link
		if (!seen.has(dep)) {
			seen.add(dep)
			last = link
			++kept
			continue
		}
		const { nextDep, prevSub, nextSub } = link
		last.nextDep = nextDep
		if (nextDep !== undefined)
			nextDep.prevDep = last
		if (nextSub !== undefined)
			nextSub.prevSub = prevSub
		else
			dep.subsTail = prevSub
		if (prevSub !== undefined)
			prevSub.nextSub = nextSub
		else
			dep.subs = nextSub
	}
	overflow.keptLinks = Math.max(MIN_KEPT_LINKS, 2 * kept)
	return last
}

/**
 * How many Property evaluations may nest on one stack segment (see {@link segment}) before the evaluation
 * that would nest deeper is abandoned and completed later from a shallower stack. Internal: not API, not
 * configurable, and it may change.
 *
 * The figure that bounds it is the smallest stack Core has to run on. Older QuickJS builds default to a
 * smaller stack than quickjs-ng's 1 MiB, so it is 256 KB: there quickjs-ng 0.18.0 reads the head of a chain
 * of trivial `compute`s cold, without this limit, only up to 31 nested evaluations (63 at 512 KB, 128 at
 * 1 MiB: about 8 KB of stack per evaluation). Core's read path nests a little more stack per evaluation than
 * that measurement's: in V8 without its JIT (an interpreter like QuickJS) a chain read cold without the limit
 * reached 942 evaluations against 1 072, so about 27 at 256 KB. 12 leaves more than twice that margin, for
 * real `compute` bodies (refinements, diagnostics, helper calls), the host's own stack below the read,
 * listener and flush frames, and further segments a read can open on top of this one (a Method a `compute`
 * depends on reads its own Properties on a new segment), even if QuickJS's frames turn out an eighth larger
 * than that estimate.
 *
 * A smaller limit only adds driver rounds, hardly `compute` calls: a chain whose every link is evaluated
 * (read cold, or re-read with every link stale) costs about two `compute` calls per Property whatever the
 * limit, since each link nested beyond it runs `compute` once until it is abandoned and once to completion.
 * Measured on the differential test's graphs that the unmodified Core can read (cold reads, and State writes
 * under subscriptions) against the unmodified Core's 446 and 447 calls: 8 cost 606 and 461, 12 cost 542 and
 * 447, 15 and 16 cost 491 to 494 and 447, 32 cost 446 and 447; on a Property reading 250 or 1 000 chains of
 * 40 links, a cold read costs 2.0x (8), 1.9x (12), 1.75x (15) and 1.8x (16 and 32) the unmodified Core's
 * calls, writes the same at every limit. A 300-link chain whose every link reads its own State, or one shared
 * State, first, re-read with every link stale, costs 1.96x the unmodified Core's calls at 12; a write that
 * leaves one link stale at a time (re-evaluated without nesting) costs the same.
 */
const EVALUATION_NESTING_LIMIT = 12

/**
 * Thrown by a Property's dependency read through `compute` to abandon the evaluation in progress (see
 * {@link evaluate}). Internal: plugin code must not rely on it. A `compute` that catches it has its return
 * value discarded anyway; one that keeps it and throws it in a later evaluation throws an ordinary compute
 * exception, cached and rethrown by `get()` like any other. An `Error` only so that code which logs what it
 * caught says what it is.
 */
const ABANDONMENT: Error = Object.freeze(new Error('widget-core: internal — this Property evaluation was abandoned to be completed from a shallower stack; do not catch it.'))

/**
 * What a read of an abandoned evaluation yields. The computed itself keeps the outcome it had (this one when it had none)
 * and stays dirty (see `keepAbandoned`), so its next read evaluates it again; `cachedAbandoned` says so meanwhile. Another
 * outcome would be a change for alien-signals: whatever depends on it would be evaluated and notified, also when
 * the evaluation then completes with none, for ever when that writes a State.
 *
 * One shared object, recognized by identity: an ABANDONMENT that plugin code keeps and throws later is cached
 * as an ordinary compute exception.
 */
const ABANDONED_OUTCOME: ComputeException = Object.freeze({ [computeExceptionKey]: ABANDONMENT, call: 0, round: 0, order: 0, retriedAt: 0, keptLinks: 0, version: 0 })

interface Unwound {
	readonly node: object
	readonly next: Unwound | null
}

/**
 * Evaluation-nesting bookkeeping of the current stack segment. A segment is the stretch of the stack between
 * one boundary read and the next: every read of a Property other than a Property's own dependency read (the
 * public `get()`, a subscription effect, a Method's dependency read, ...) is a boundary, which saves the
 * bookkeeping, starts the segment from zero and restores it when it returns. The abandonment therefore
 * only ever travels through Property `compute` frames: it never reaches a Method's failure handling,
 * listener isolation, the isolated-exception reporting or the host.
 *
 * A mutable holder updated with plain assignments, like `callbackScope`, so the bookkeeping survives an
 * exhausted stack, and realm-wide, since segments follow the stack, not a Runtime. Its fields are read on
 * every warm read, which costs less than reading module `let` bindings from inside closures.
 */
const segment: {
	/** How many Property evaluations are in progress on the segment. */
	nesting: number
	/**
	 * While the segment unwinds abandoned evaluations: the Property whose evaluation would have exceeded the
	 * limit, i.e. the one to complete first. Every evaluation that finishes while it is set is abandoned, and
	 * the outermost evaluation of the segment clears it when it finishes.
	 */
	abandonedAt: PropertyCell | null
	/**
	 * Where the outermost evaluation of the segment hands `abandonedAt` over when it finishes, for the
	 * segment's driver loop; `null` until an abandonment reaches the root of the segment.
	 */
	recordedTarget: PropertyCell | null
	/**
	 * Set with `abandonedAt` until the dependency read during which that happened ends, which becomes the target: when alien-signals
	 * checks what is read, it starts with the lowest stale Property, and completing that alone would leave the next one for another round.
	 */
	isTargetOpen: boolean
	/**
	 * The Property that a driver above reads at the root of the segment, and completes when an evaluation below is
	 * abandoned; `null` when alien-signals itself starts one there, which checks an effect in a flush (see {@link driveCheck}).
	 */
	driven: PropertyCell | null
	/** The nodes of the computeds that kept an outcome when their evaluation was abandoned in the unwinding (see {@link remarkUnwound}). */
	unwound: Unwound | null
	/** What was marked above them for a read in the middle of the unwinding (see {@link markUnwound}); `null` without one. */
	markedEarly: Set<object> | null
	/** What read then: until it ends or more is abandoned, its next reads find the same marks. */
	markedFor: object | undefined
	/** How many overflows of an earlier host call were evaluated again, ever (see {@link needsAnotherRead}). Not saved. */
	reevaluations: number
} = { nesting: 0, abandonedAt: null, recordedTarget: null, isTargetOpen: false, driven: null, unwound: null, markedEarly: null, markedFor: undefined, reevaluations: 0 }

/**
 * Ends what a Property's `compute` does after one of its reads was abandoned: a `compute` that catches everything goes
 * on with a fallback, whose result is discarded, but a Method it invoked there would leave its diagnostics behind.
 */
export function assertNotAbandoned(): void {
	if (segment.abandonedAt !== null)
		throw ABANDONMENT
}

/** Numbers the driver loops, for their no-progress guard. */
let drives = 0

/**
 * How many times one drive may find a Property it already completed abandoned again. Without a write
 * during the drive this never happens (completed outcomes stay cached and the dependency graph is acyclic);
 * code that keeps invalidating what the drive completes (a `compute` writing by closure, say) would otherwise
 * make it spin.
 */
const MAX_DRIVE_STALLS = 256

/**
 * Whether `outcome` is an engine stack overflow to evaluate again: one of an earlier host call, or one from before the
 * watcher or subscriber that is notified now (see `beginOverflowRound`). Any other one is an outcome like a completed
 * one, so that each is evaluated again at most once per call and per notification. Evaluating it again marks the
 * dependents that caught it, also those a Property still evaluating has read already (see {@link needsAnotherRead}).
 */
function isStaleOverflow(outcome: ComputeException): boolean {
	return (outcome.call !== hostCall.number || outcome.round !== hostCall.round) && isEngineStackOverflow(outcome[computeExceptionKey])
}

/**
 * Whether `p`, just read, has to be read again: an overflow of an earlier host call was evaluated again meanwhile
 * (`seen` is the count before the read), after `p` had read a Property that caught it. alien-signals leaves `p` marked
 * for a check then, but what read `p` is not: it would hold a value made of both outcomes, and since a write is not
 * passed on through a computed that is marked already, it would hear of no later one. The read checks `p` and its
 * dependencies again. It ends: every round needs another overflow of an earlier call.
 */
function needsAnotherRead(p: PropertyCell, seen: number): boolean {
	return segment.reevaluations !== seen
		&& (((p.currentNode as AlienComputedNode | null)?.flags ?? 0) & (ALIEN_DIRTY | ALIEN_PENDING)) !== 0
}

/**
 * Called when an evaluation of `p`, whose cached outcome is an engine stack overflow, ends with another outcome: those
 * whom alien-signals does not tell are told when the operation ends (see {@link tellOfRecovered}).
 */
function leaveOverflow(p: PropertyCell): void {
	++hostCall.recoveries
	if (p.context.isUsedByClosure === null && hostCall.innerRoundsIn === hostCall.number && hostCall.innerRounds >= MAX_INNER_ROUNDS)
		return
	hostCall.recovered ??= []
	hostCall.recovered.push(p)
	hostCall.hasLeftover = true
}

/**
 * Called when an unwinding has ended. alien-signals may have started one of its evaluations to check a computed that another
 * `compute` read, and then took all between the two for unchanged, since an abandoned evaluation is no change. So they are
 * marked for a check again. The `compute` was abandoned, too, and reads them again.
 */
function remarkUnwound(): void {
	const { unwound, markedEarly } = segment
	segment.unwound = null
	segment.markedEarly = null
	segment.markedFor = undefined
	markUnwound(unwound, markedEarly, null)
}

/**
 * The same for a read that begins another segment in the middle of the unwinding, by a computed of the host or by a
 * `compute` that goes on after its read was abandoned: it must not take them for unchanged. What is still checked further
 * up is taken for that again when the check ends, so the unwinding marks them once more, also above those which are still
 * marked from the first time (`markedEarly`). What is marked now is added to `marked`.
 */
function markUnwound(unwound: Unwound | null, markedEarly: Set<object> | null, marked: Set<object> | null): void {
	for (let one = unwound; one !== null; one = one.next)
		markAbove(one.node, markedEarly, marked)
}

/**
 * Completes a boundary read whose attempt was abandoned: a loop over an explicit stack of Properties, which
 * evaluates the recorded target first (itself possibly abandoned further down, which pushes the next
 * target) and then attempts the waiting Property again, until the read's own Property completes. Runs
 * inside the boundary's Runtime operation, so the diagnostic propagations deferred by every attempt are
 * released once, after the read's own result has been committed, as for any other outermost read.
 *
 * Every attempt runs with no active subscriber (the boundary read, `getResultWithInspectionPublish` in
 * {@link bindPropertyFunctions}, cleared it). A completed target publishes no inspection completion here: its reader,
 * attempted again, reads it as any reader does, and publishes it then, exactly when a read without the limit
 * would have. A target whose evaluation ends in an engine stack overflow (its own recursion, or a
 * host that called from an already deep stack) hands that overflow to the waiting Properties like any other compute
 * exception, without evaluating it again: it is not cached for good (see {@link isStaleOverflow}), so a read of a later
 * host call evaluates them all again. They must not stay abandoned: alien-signals does not pass a write on through a computed that is
 * dirty already, so a subscription above them would hear of no later write. Disposal during the loop ends it with the post-dispose error: a `compute`
 * that catches what its dependency reads throw after the disposal could otherwise complete the read with
 * values computed from a disposed Runtime.
 */
function driveAbandonedRead(root: PropertyCell): PropertyOutcome {
	const drive = ++drives
	const pending: PropertyCell[] = []
	let current = root
	let outcome: PropertyOutcome = ABANDONED_OUTCOME
	let stalls = 0
	for (;;) {
		if (outcome === ABANDONED_OUTCOME) {
			remarkUnwound()
			const target = segment.recordedTarget
			// An attempt starts at nesting zero, so its abandonment always started below it and reached it.
			if (target === null || target === current || target.pendingIn === drive)
				throw new Error('widget-core: internal error — an abandoned Property evaluation did not record a deeper evaluation to complete first.')
			if (target.completedBy === drive && ++stalls > MAX_DRIVE_STALLS)
				throw new Error('widget-core: internal error — completing an abandoned Property evaluation made no progress.')
			current.pendingIn = drive
			pending.push(current)
			current = target
		}
		else {
			if (current === root)
				return outcome
			current.completedBy = drive
			current = pending.pop()!
			current.pendingIn = 0
		}
		root.context.assertActive()
		segment.nesting = 0
		segment.abandonedAt = null
		segment.recordedTarget = null
		outcome = attempt(current)
	}
}

/**
 * Evaluates `p`, whose alien-signals node is `node`, for alien-signals itself, which checks whether something above it is
 * still up to date. Nobody above completes an abandoned evaluation then. So what it needs first is completed here, and the
 * same evaluation runs again.
 *
 * It takes no more stack than one driver, which also completes what alien-signals starts to check a target.
 */
function driveCheck(p: PropertyCell, node: AlienComputedNode): PropertyOutcome {
	const { driven } = segment
	const savedTarget = segment.recordedTarget
	try {
		const completed = new Set<PropertyCell>()
		for (let stalls = 0; ;) {
			segment.driven = p
			segment.recordedTarget = null
			const outcome = p.evaluate.call(node)
			if (p.currentNode !== node || !p.cachedAbandoned)
				return outcome
			remarkUnwound()
			const target = segment.recordedTarget as PropertyCell | null
			if (target === null || target === p || (completed.has(target) && ++stalls > MAX_DRIVE_STALLS))
				return ABANDONED_OUTCOME
			completed.add(target)
			const reader = setActiveSub(undefined)
			try {
				runRuntimeOperation(completeTarget, target)
			}
			catch {
				// Disposed meanwhile, or no stack left: it stays abandoned, which has to count as a change here, and the next read
				// completes it.
				return ABANDONED_OUTCOME
			}
			finally {
				setActiveSub(reader)
			}
			// As alien-signals prepares an evaluation: the links that it reads again are kept, not doubled.
			node.flags &= ~ALIEN_DIRTY
			node.depsTail = undefined
		}
	}
	finally {
		segment.driven = driven
		segment.recordedTarget = savedTarget
	}
}

function completeTarget(target: PropertyCell): void {
	segment.recordedTarget = null
	if (attempt(target) === ABANDONED_OUTCOME)
		driveAbandonedRead(target)
}

export interface CreatePropertyPrimitiveParams {
	readonly widgetId: WidgetId
	readonly name: WidgetMemberKey
	/** The owning widget's plugin type, named by contract-violation errors. */
	readonly pluginType: string
	readonly definition: ErasedWidgetPropertyDefinition
	readonly buildConfigFragment: () => Record<string, unknown>
	readonly selfNode: unknown
	readonly blueprintView: unknown
	/** The compiled dependency tree; its callables are materialized on the first evaluation. */
	readonly depsTree: CompiledDependencyTree
	readonly registry: ReadonlyMap<number, PrimitiveRegistryEntry>
	readonly nodes: readonly CompiledWidgetNode[]
	/** Called with every committed diagnostic-snapshot change (the Runtime aggregate's commit hook). */
	readonly onDiagnosticsCommitted: () => void
}

/**
 * One inspection-listener registration. Plain lazy-allocated registration list (not a `Set` keyed by the listener
 * function itself — two independent `subscribe(sameFn)` calls must stay two independent registrations, exactly like
 * the alien-signals-effect-backed `createTrackedSubscription` never dedupes by listener identity either).
 */
interface ListenerEntry { readonly listener: (snapshot: PropertyInspectionSnapshot) => void, active: boolean }

/**
 * Everything a Runtime keeps of one Property, in one object (see {@link createPropertyPrimitive}): what it was created
 * with (its creation params are not kept), its evaluation and inspection bookkeeping, the Property as the driver loop
 * sees it ({@link driveAbandonedRead}), and its `public` surface. The rest of the Runtime reads it through
 * `getResult`, `readFromProperty`, `diagnostics` and the inspection functions (`readPropertyInspection`,
 * `subscribePropertyInspection`, in their own module); the helpers that work on it are module functions taking it
 * as their first argument. It is also the callback owner of its `compute` (see `CallbackOwner`) and the `owner` a subscription names
 * in its notification-limit report.
 *
 * The retained-fact channel for the readonly `@deviltea/widget-core/inspection` subpath is committed only after
 * `resultComputed()` has returned — see the boundary read below for why publishing from inside the computed getter
 * body is wrong — and never by wrapping `getResult()` in a second alien-signals effect. Listeners are notified once
 * the outermost Runtime operation has left (see {@link publishInspectionCompletion}).
 *
 * A plain object literal, not a class instance (measured on V8): a literal's hidden class stays alive with the
 * literal's boilerplate, whereas the hidden classes a class instance goes through field by field are kept alive only
 * by live instances. A collection that finds no Property alive then drops them, and the next Runtime rebuilds them and
 * throws away the optimized code that embedded them (`runtime.create` measured it once per collection).
 */
export interface PropertyPrimitive extends CallbackOwner {
	readonly context: RuntimeContext
	readonly widgetId: WidgetId
	readonly name: WidgetMemberKey
	readonly pluginType: string
	readonly definition: ErasedWidgetPropertyDefinition
	readonly buildConfigFragment: () => Record<string, unknown>
	readonly selfNode: unknown
	readonly blueprintView: unknown
	readonly depsTree: CompiledDependencyTree
	readonly registry: ReadonlyMap<number, PrimitiveRegistryEntry>
	readonly nodes: readonly CompiledWidgetNode[]
	readonly onDiagnosticsCommitted: () => void
	readonly kind: 'property'
	readonly emits: undefined
	/**
	 * The same read as `getResult` for a Property's own dependency callable, from inside that Property's `compute`
	 * (see {@link readFromProperty}). Called as a method: one module function shared by every Property.
	 */
	readonly readFromProperty: (this: PropertyPrimitive) => ExecutionResult<unknown, RuntimePropertyDiagnostic>
	/**
	 * The diagnostics signal: calling it without an argument is the tracked raw diagnostic-snapshot read, which never
	 * activates the computed.
	 */
	readonly diagnostics: { (): readonly RuntimePropertyDiagnostic[], (value: readonly RuntimePropertyDiagnostic[]): void }

	// The computed and the functions this Property hands out, set once by `bindPropertyFunctions`.
	/** The computed's getter (see `evaluate`), kept for {@link replaceComputed}. */
	evaluate: (this: object) => PropertyOutcome
	resultComputed: () => PropertyOutcome
	/**
	 * Tracked, lazy/cached read of the completed `ExecutionResult` snapshot, for every reader that is not a
	 * Property's own dependency read (a boundary, see {@link segment}): never bounded by the engine stack.
	 */
	getResult: () => ExecutionResult<unknown, RuntimePropertyDiagnostic>
	public: RuntimeProperty<unknown>
	/** The function `subscribe()` runs inside its Runtime operation, created by the first subscription. */
	subscribeWithinOperation: ((listener: (result: ExecutionResult<unknown, RuntimePropertyDiagnostic>) => void) => () => void) | null

	/** Untracked mirror of `diagnostics`' value: an unchanged snapshot skips the write. */
	committedDiagnostics: readonly RuntimePropertyDiagnostic[]
	/**
	 * Built on demand from `lastPublishedResult` while no inspection listener is attached; the same object is
	 * returned until the next completed evaluation.
	 */
	inspectionSnapshot: PropertyInspectionSnapshot | null
	inspectionListeners: ListenerEntry[] | null
	lastPublishedResult: ExecutionResult<unknown, RuntimePropertyDiagnostic> | null

	// Recovery bookkeeping for the outcomes that are not kept (see the boundary read): how many evaluations have
	// started, and the per-Property signal a read writes to make the computed evaluate again. The signal is created
	// by the first evaluation, so a Property that is never read costs nothing.
	evaluations: number
	/** The materialized `deps` of `compute`'s context: built by the first evaluation, the same object ever after. */
	deps: unknown
	retries: number
	retrySignal: { (): number, (value: number): void } | null
	/**
	 * The overflow whose evaluation again has not completed: it was abandoned, or a changed State made it stale (see
	 * `./overflow`). Else `null`.
	 */
	unfinishedRetry: ComputeException | null
	/** See {@link ThrownProperty}. */
	thrown: ComputeException | null
	nextThrown: ThrownProperty | null | undefined
	nextUpToDate: ThrownProperty | null | undefined

	/**
	 * The current result computed is replaced (see {@link replaceComputed}) when it has no outcome, or when its cached
	 * outcome is abandoned while an earlier evaluation of it is still in progress further up the stack. Only the
	 * current one evaluates. `currentNode` is its alien-signals node: alien-signals calls a computed's getter as a
	 * method of the node (`c.getter(...)` in alien-signals@3.2.1), and a replacement is always read at once, so the
	 * first evaluation after a replacement records it.
	 */
	currentNode: object | null
	/** Whether the last evaluation of the current computed was abandoned: its cached outcome is an older one. */
	cachedAbandoned: boolean
	/** How many evaluations of the current computed are in progress on the stack. */
	inProgress: number
	/**
	 * Whether the current computed's dependency links, if it has any, are those of an evaluation that produced an
	 * outcome other than the abandoned one. Reset by an evaluation that starts with no links (a first one, or one
	 * after alien-signals tore the computed down): the links an abandoned evaluation leaves behind do not count. See
	 * {@link hasCompletedLinks}.
	 */
	linksCompleted: boolean

	/** The drive (see {@link drives}) that last completed this Property as an abandonment target. */
	completedBy: number
	/** The drive whose pending stack holds this Property, or `0`. */
	pendingIn: number
}

type PropertyCell = PropertyPrimitive

/**
 * The boundary read (`getResult`) for a Property's own dependency callable, nested in the reading Property's
 * evaluation on the same segment. An abandoned outcome is thrown as the internal {@link ABANDONMENT}, through
 * the reader's `compute`, to the reader's evaluation. A cached abandonment is evaluated again by the read itself
 * (the computed is dirty, see `keepAbandoned`), unless it would not be (see
 * {@link abandonedWithoutReevaluation}): it is then replaced first (see {@link replaceComputed}), rather than
 * abandoning the reader and being replaced only when the driver loop attempts it.
 *
 * The callable calls it as a method of the Property (`readFromProperty`), not through a wrapper: a deep first read
 * nests through it, one frame per nesting level, and as a method rather than a function taking the Property, so no
 * argument slot either.
 */
function readFromProperty(this: PropertyCell): ExecutionResult<unknown, RuntimePropertyDiagnostic> {
	const { reevaluations } = segment
	// Left by a check that nobody read for (of a computed of the host).
	segment.isTargetOpen = false
	if (this.cachedAbandoned && abandonedWithoutReevaluation(this))
		replaceComputed(this)
	let result: PropertyOutcome | undefined
	if (hasCompletedLinks(this, this.currentNode)) {
		const evaluationsBefore = this.evaluations
		const read = this.resultComputed
		result = runRuntimeOperation(read) as PropertyOutcome | undefined
		if (result !== undefined) {
			if (this.cachedAbandoned)
				result = ABANDONED_OUTCOME
			else if (computeExceptionKey in result && this.evaluations === evaluationsBefore && isStaleOverflow(result))
				result = reevaluateFromProperty(this, result)
			// Replaced while it evaluated (code it ran read this Property again, see `replaceComputed`): the
			// reader links the fresh computed too, since the replaced one drops its dependency links.
			else if (this.resultComputed !== read)
				result = runRuntimeOperation(this.resultComputed) as PropertyOutcome
			if (segment.reevaluations !== reevaluations)
				result = readUntilSettled(this, result, reevaluations)
			return finishReadFromProperty(this, result)
		}
		replaceComputed(this)
	}
	// Any other computed (one that has never completed, or that alien-signals tore down) is read with no
	// active subscriber, and the reader is linked to it only once it has completed (the second, cached read
	// below): when it is attempted again after an abandonment, it evaluates by nested reads, exactly like a
	// first read, rather than by alien-signals walking a chain of readers that have never completed. Inline
	// rather than a helper: this is the path a deep first read nests through.
	const reader = setActiveSub(undefined)
	try {
		const evaluationsBefore = this.evaluations
		result = runRuntimeOperation(this.resultComputed) as PropertyOutcome | undefined
		if (result === undefined) {
			replaceComputed(this)
			result = runRuntimeOperation(this.resultComputed) as PropertyOutcome
		}
		if (this.cachedAbandoned) {
			result = ABANDONED_OUTCOME
		}
		else if (computeExceptionKey in result && this.evaluations === evaluationsBefore && isStaleOverflow(result)) {
			result = reevaluateFromProperty(this, result)
		}
	}
	finally {
		setActiveSub(reader)
	}
	// Links the reader. Cached, unless foreign code changed this Property since: then it is evaluated again
	// here, as any tracked read would.
	if (result !== ABANDONED_OUTCOME) {
		result = runRuntimeOperation(this.resultComputed) as PropertyOutcome
		if (this.cachedAbandoned)
			result = ABANDONED_OUTCOME
	}
	if (segment.reevaluations !== reevaluations)
		result = readUntilSettled(this, result, reevaluations)
	return finishReadFromProperty(this, result)
}

function reevaluateFromProperty(p: PropertyCell, overflow: ComputeException): PropertyOutcome {
	return runRuntimeOperationWith(reevaluate, p, overflow)
}

/** Reads `p` again, tracked by the reading Property, while {@link needsAnotherRead} says so. */
function readUntilSettled(p: PropertyCell, result: PropertyOutcome, seen: number): PropertyOutcome {
	while (result !== ABANDONED_OUTCOME && needsAnotherRead(p, seen)) {
		seen = segment.reevaluations
		result = runRuntimeOperation(attempt, p)
	}
	markLinkRead(p)
	return result
}

/**
 * Commits the completion as the retained fact at once ({@link readPropertyInspection} returns it from now on) and
 * delivers it to the listeners registered now once no Runtime operation is in progress (see `deliverWhenIdle`), so
 * that a listener never runs while alien-signals is evaluating, checking or flushing (issue #198). Each completion
 * is delivered with its own snapshot, in completion order. A listener unsubscribed before the delivery is skipped,
 * one subscribed after the completion does not receive it, and nothing is delivered once the Runtime is disposed
 * (its subscriptions are detached without a final call).
 */
function publishInspectionCompletion(p: PropertyCell): void {
	p.inspectionSnapshot = null
	if (p.inspectionListeners === null || p.inspectionListeners.length === 0)
		return
	const snapshot = readPropertyInspection(p)
	// The audience is fixed at completion: a listener that itself calls `subscribe()` must not have its new
	// registration visited by *this* completion (future-changes-only / no-immediate-emission).
	const listenersSnapshot = p.inspectionListeners.slice()
	const { context } = p
	deliverWhenIdle(() => {
		if (context.isDisposed())
			return
		for (const entry of listenersSnapshot) {
			if (entry.active)
				invokeListenerIsolated(entry.listener, snapshot)
		}
	}, p)
}

/**
 * Whether the computed whose alien-signals node is `target` has dependency links left by an evaluation that
 * completed: it is neither new nor torn down (ALIEN-SIGNALS COUPLING 4). A reader links such a computed at
 * once; any other one it reads without linking until it has completed (see `readFromProperty`).
 */
function hasCompletedLinks(p: PropertyCell, target: object | null): boolean {
	return p.linksCompleted && (target as AlienComputedNode).deps !== undefined
}

/**
 * An evaluation abandoned before running `compute` (see `evaluate`): leaves the computed dirty with its
 * links (see `keepAbandoned`) and keeps its outcome (see {@link ABANDONED_OUTCOME}).
 */
function abandonAtStart(p: PropertyCell, target: object): PropertyOutcome {
	p.cachedAbandoned = true
	keepAbandoned(target as AlienComputedNode)
	const { value } = target as AlienComputedNode
	if (value === undefined)
		return ABANDONED_OUTCOME
	segment.unwound = { node: target, next: segment.unwound }
	segment.markedFor = undefined
	return value
}

/**
 * Records `candidate` as the current computed's node if none is recorded yet (the first evaluation after a
 * replacement); returns whether it is now the current one.
 */
function claimCurrentNode(p: PropertyCell, candidate: object): boolean {
	if (p.currentNode !== null)
		return false
	p.currentNode = candidate
	return true
}

/**
 * Replaces the result computed by a fresh one that has not evaluated yet. Used for a computed that has no
 * outcome at all (see the boundary read), and for one whose cached outcome is abandoned while
 * an evaluation of it is still in progress further up the stack: code run during that evaluation reads this
 * Property again through the public surface (a `compute`, refinement or `validateArgs` reading by closure, or
 * an Event listener of an emit made by a Method a Property depends on; not supported, but recovered here.
 * Inspection listeners no longer run there). Making that computed evaluate again would re-enter an
 * evaluation alien-signals has not finished; the fresh one evaluates on its own instead, exactly as a
 * re-entrant read of a Property whose first evaluation is in progress always did. The replaced computed
 * finishes its evaluation in progress for its own readers and never evaluates again (see `evaluate`).
 */
function replaceComputed(p: PropertyCell): void {
	p.inProgress = 0
	p.cachedAbandoned = false
	p.linksCompleted = false
	p.currentNode = null
	p.unfinishedRetry = null
	p.resultComputed = computed<PropertyOutcome>(p.evaluate as () => PropertyOutcome)
}

/**
 * Makes the computed evaluate again although no dependency changed, for a cached engine stack overflow: it
 * depends on how deep the stack was when the evaluation ran, not on the compute's inputs. The write marks
 * this Property (and through it its dependents) stale; its propagation is held until the enclosing Runtime
 * operation leaves, like any write made while an evaluation may run (in the flush for a signal of the host it is marked
 * without a write, see {@link markInFlush}). A computed no write reaches any more
 * is replaced instead (see {@link isUnreachable}; only reachable after an engine stack overflow; not covered
 * by a deterministic test).
 *
 * An evaluation that overflows again returns the same outcome object, which is no change: the Properties that caught
 * it are not evaluated again, and nobody is notified. Otherwise a subscriber that reads this Property and one that
 * caught its overflow, each read a host call of its own (a Vue component that renders both), would notify itself forever.
 */
function reevaluate(p: PropertyCell, overflow: ComputeException): PropertyOutcome {
	++segment.reevaluations
	hostCall.reevaluated = true
	++hostCall.reevaluations
	hostCall.reread ??= []
	hostCall.reread.push(p)
	hostCall.hasLeftover = true
	if (isUnreachable(p)) {
		replaceComputed(p)
	}
	else if (hostCall.isFlushEvaluation || (hostCall.isInHostComputed && isBelowEvaluating([p]))) {
		markInFlush(p)
	}
	else {
		const signal = p.retrySignal!
		writeDeferringFlush(() => signal(++p.retries))
		// alien-signals says so of what an effect marks.
		if (((p.currentNode as AlienComputedNode).flags & ALIEN_RECURSED) !== 0)
			hostCall.rereadInEffect = true
	}
	const outcome = readComputed(p)
	// The read that completes the evaluation still is this one.
	if (outcome === ABANDONED_OUTCOME)
		p.unfinishedRetry = overflow
	return outcome
}

/** Reads the result computed: {@link ABANDONED_OUTCOME} when its evaluation was abandoned, and `undefined` when it has no outcome at all. */
function readComputed(p: PropertyCell): PropertyOutcome {
	const outcome = p.resultComputed()
	return outcome !== undefined && (p.cachedAbandoned || isCheckAbandoned(p)) ? ABANDONED_OUTCOME : outcome
}

/**
 * Whether `p`, just read at the root of a segment, was taken for unchanged because an evaluation that alien-signals started
 * to check it was abandoned (see {@link remarkUnwound}).
 */
function isCheckAbandoned(p: PropertyCell): boolean {
	if (segment.unwound === null || segment.nesting !== 0)
		return false
	remarkUnwound()
	return (((p.currentNode as AlienComputedNode | null)?.flags ?? 0) & (ALIEN_DIRTY | ALIEN_PENDING)) !== 0
}

/**
 * Whether the current computed has no dependency link, so that the write that makes a computed evaluate
 * again would not reach it: an engine stack overflow at the very start of an evaluation (when alien-signals
 * calls the getter) leaves the computed marked clean, with its previous outcome and with every link purged
 * (`deps`, its alien-signals@3.2.1 dependency list, is empty), so nothing would ever evaluate it again.
 */
function isUnreachable(p: PropertyCell): boolean {
	return (p.currentNode as { deps?: unknown } | null)?.deps === undefined
}

/**
 * Reads the result computed once, tracked by the active subscriber, evaluating again a cached outcome that is not
 * kept (an abandonment, or an engine stack overflow of an earlier host call). Never throws a compute exception: it
 * is returned as the outcome. What the driver loop runs for each Property; runs inside the boundary's Runtime
 * operation with no active subscriber.
 */
function attempt(p: PropertyCell): PropertyOutcome {
	if (segment.nesting === 0)
		segment.driven = p
	const evaluationsBefore = p.evaluations
	const result = readComputed(p) as PropertyOutcome | undefined
	if (result === undefined) {
		replaceComputed(p)
		return readComputed(p)
	}
	if (computeExceptionKey in result && p.evaluations === evaluationsBefore) {
		if (result === ABANDONED_OUTCOME)
			return p.cachedAbandoned ? readAbandonedAgain(p) : result
		if (isStaleOverflow(result))
			return reevaluate(p, result)
	}
	return result
}

/**
 * Called when a boundary read throws what is no outcome of its Property (a computed of the host that throws while it is
 * checked, a disposal, no stack left), before the operation ends: its flush evaluates others, also of other Runtimes.
 */
function endSegment(): void {
	const { unwound, markedEarly } = segment
	segment.nesting = 0
	segment.abandonedAt = null
	segment.recordedTarget = null
	segment.isTargetOpen = false
	segment.driven = null
	segment.unwound = null
	segment.markedEarly = null
	segment.markedFor = undefined
	try {
		markUnwound(unwound, markedEarly, null)
	}
	catch {
		// No stack left: they are taken for unchanged until something below them changes.
	}
}

/**
 * A boundary read's own Property, read with no active subscriber: attempted, completed by the driver loop
 * when abandoned, and only then read once more by `subscriber` (when there is one) to link it, so that a
 * running subscriber is linked to the outcome the read completed, never to an abandoned one. The link read
 * evaluates nothing unless foreign code changed this Property after it completed; that evaluation is driven
 * like the first.
 *
 * A completed result not published yet is published here, still inside the boundary's Runtime operation, so
 * that its delivery is queued behind the completions this read produced and runs when the outermost
 * operation leaves (see {@link publishInspectionCompletion}), never from the caller's frame after it returned.
 */
function readAtBoundary(p: PropertyCell, subscriber: ActiveSubscriber): PropertyOutcome {
	try {
		// {@link attempt}, with its rare branches out of line.
		const evaluationsBefore = p.evaluations
		let { reevaluations } = segment
		const node = p.currentNode as AlienComputedNode | null
		const mayEvaluate = node === null || (node.flags & (ALIEN_DIRTY | ALIEN_PENDING)) !== 0
		if (mayEvaluate)
			segment.driven = p
		let outcome = p.resultComputed() as PropertyOutcome | undefined
		if (outcome !== undefined && (p.cachedAbandoned || (mayEvaluate && isCheckAbandoned(p)))) {
			outcome = ABANDONED_OUTCOME
		}
		// The warm read: the result already published, which every evaluation replaces.
		else if (outcome === p.lastPublishedResult && subscriber === undefined) {
			if (mayEvaluate)
				segment.driven = null
			return outcome as PropertyOutcome
		}
		if (outcome === undefined || computeExceptionKey in outcome)
			outcome = completeBoundaryOutcome(p, outcome, evaluationsBefore)
		while (needsAnotherRead(p, reevaluations)) {
			reevaluations = segment.reevaluations
			outcome = attempt(p)
			if (outcome === ABANDONED_OUTCOME)
				outcome = driveAbandonedRead(p)
		}
		if (subscriber !== undefined)
			outcome = linkSubscriber(p, subscriber, outcome)
		// Before the operation ends, with a flush that may evaluate this Property for an effect.
		segment.driven = null
		if (outcome !== p.lastPublishedResult && !(computeExceptionKey in outcome)) {
			p.lastPublishedResult = outcome
			publishInspectionCompletion(p)
		}
		return outcome
	}
	catch (error) {
		endSegment()
		throw error
	}
}

/**
 * Whether the current computed, whose cached outcome is abandoned, would not evaluate again when read,
 * although an abandoned computed is left dirty (see `keepAbandoned`): its evaluation is still in progress
 * further up the stack (code run by that evaluation reads this Property again, see {@link replaceComputed};
 * alien-signals returns the cached outcome of a
 * computed it is evaluating), or, only reachable after an engine stack overflow and not covered by a
 * deterministic test, an overflow inside alien-signals' own bookkeeping left it marked clean.
 */
function abandonedWithoutReevaluation(p: PropertyCell): boolean {
	return p.inProgress > 0 || (((p.currentNode as AlienComputedNode | null)?.flags ?? 0) & ALIEN_DIRTY) === 0
}

/**
 * A read found a cached abandonment it did not produce, and evaluated nothing (see
 * {@link abandonedWithoutReevaluation}): the computed is replaced (see {@link replaceComputed}), and the
 * fresh one read.
 */
function readAbandonedAgain(p: PropertyCell): PropertyOutcome {
	replaceComputed(p)
	return readComputed(p)
}

/**
 * The outcome of a boundary read's first read that is not a completed result: no outcome at all, an engine
 * stack overflow of an earlier host call, or an abandonment, each completed as {@link attempt} and the
 * driver loop do; a compute exception is returned as it is.
 */
function completeBoundaryOutcome(p: PropertyCell, outcome: PropertyOutcome | undefined, evaluationsBefore: number): PropertyOutcome {
	segment.driven = p
	if (outcome === undefined) {
		replaceComputed(p)
		outcome = readComputed(p)
	}
	else if (p.evaluations === evaluationsBefore) {
		if (outcome === ABANDONED_OUTCOME) {
			if (p.cachedAbandoned)
				outcome = readAbandonedAgain(p)
		}
		else if (isStaleOverflow(outcome as ComputeException)) {
			outcome = reevaluate(p, outcome as ComputeException)
		}
	}
	return outcome === ABANDONED_OUTCOME ? driveAbandonedRead(p) : outcome
}

/**
 * Links `subscriber` to the computed whose `outcome` the boundary read just produced, by reading it once more
 * with `subscriber` active (see {@link readAtBoundary}).
 */
function linkSubscriber(p: PropertyCell, subscriber: NonNullable<ActiveSubscriber>, outcome: PropertyOutcome): PropertyOutcome {
	for (let rounds = 0; ; rounds++) {
		setActiveSub(subscriber)
		let linked: PropertyOutcome | undefined
		try {
			linked = readComputed(p) as PropertyOutcome | undefined
		}
		finally {
			setActiveSub(undefined)
		}
		if (linked === outcome)
			return outcome
		if (linked !== undefined && linked !== ABANDONED_OUTCOME)
			return linked
		// A read that ended in an engine stack overflow (see `driveAbandonedRead`) leaves the subscriber linked
		// to the computed whose evaluation it could not complete, which a later write evaluates again.
		if (outcome !== ABANDONED_OUTCOME && computeExceptionKey in outcome)
			return outcome
		if (rounds >= MAX_DRIVE_STALLS)
			throw new Error('widget-core: internal error — a Property read made no progress.')
		outcome = attempt(p)
		if (outcome === ABANDONED_OUTCOME)
			outcome = driveAbandonedRead(p)
	}
}

/**
 * Evaluates `p`, whose outcome is an engine stack overflow, once more, as a read of a later host call would (see
 * `retryUnheard` in `./overflow`).
 */
function evaluateOverflowAgain(p: PropertyCell): void {
	const overflow = p.thrown!
	const reader = setActiveSub(undefined)
	const { nesting, abandonedAt, recordedTarget, isTargetOpen, driven, unwound, markedEarly } = segment
	segment.nesting = 0
	segment.abandonedAt = null
	segment.recordedTarget = null
	segment.isTargetOpen = false
	segment.driven = p
	segment.unwound = null
	segment.markedEarly = null
	try {
		const { evaluations } = p
		let outcome = runRuntimeOperation(attempt, p)
		if (outcome === overflow && p.evaluations === evaluations)
			outcome = runRuntimeOperationWith(reevaluate, p, overflow)
		if (outcome === ABANDONED_OUTCOME)
			outcome = runRuntimeOperation(driveAbandonedRead, p)
		if (outcome !== p.lastPublishedResult && !(computeExceptionKey in outcome)) {
			p.lastPublishedResult = outcome
			publishInspectionCompletion(p)
		}
	}
	finally {
		segment.nesting = nesting
		segment.abandonedAt = abandonedAt
		segment.recordedTarget = recordedTarget
		segment.isTargetOpen = isTargetOpen
		segment.driven = driven
		segment.unwound = unwound
		segment.markedEarly = markedEarly
		setActiveSub(reader)
	}
}

/** Throws an abandonment or a compute exception, or publishes a completed result unless already published. */
function finishReadFromProperty(p: PropertyCell, result: PropertyOutcome): ExecutionResult<unknown, RuntimePropertyDiagnostic> {
	// Also one that was only checked, when the check was abandoned: it was taken for unchanged (see `remarkUnwound`).
	if (result === ABANDONED_OUTCOME || segment.abandonedAt !== null) {
		if (segment.isTargetOpen) {
			segment.isTargetOpen = false
			segment.abandonedAt = p
		}
		segment.abandonedAt ??= segment.recordedTarget ?? p
		throw ABANDONMENT
	}
	if (computeExceptionKey in result)
		throw result[computeExceptionKey]
	if (result !== p.lastPublishedResult) {
		p.lastPublishedResult = result
		publishInspectionCompletion(p)
	}
	return result
}

/**
 * Creates one Property. Besides its {@link PropertyPrimitive}, its diagnostics signal and the computed of its result,
 * it allocates only the functions it hands out, all closures over the cell alone: the computed's getter (`evaluate`,
 * handed to alien-signals), the boundary read (`getResult`, handed to subscriptions unbound) and the public surface;
 * the function a subscription runs inside its Runtime operation is created by the first `subscribe()`.
 */
export function createPropertyPrimitive(context: RuntimeContext, params: CreatePropertyPrimitiveParams): PropertyPrimitive {
	const cell: PropertyCell = {
		context,
		widgetId: params.widgetId,
		name: params.name,
		pluginType: params.pluginType,
		definition: params.definition,
		buildConfigFragment: params.buildConfigFragment,
		selfNode: params.selfNode,
		blueprintView: params.blueprintView,
		depsTree: params.depsTree,
		registry: params.registry,
		nodes: params.nodes,
		onDiagnosticsCommitted: params.onDiagnosticsCommitted,
		kind: 'property',
		sink: null,
		emits: undefined,
		readFromProperty,
		diagnostics: signal<readonly RuntimePropertyDiagnostic[]>(EMPTY_DIAGNOSTICS),
		evaluate: undefined!,
		resultComputed: undefined!,
		getResult: undefined!,
		public: undefined!,
		subscribeWithinOperation: null,
		committedDiagnostics: EMPTY_DIAGNOSTICS,
		inspectionSnapshot: NEVER_EVALUATED_SNAPSHOT,
		inspectionListeners: null,
		lastPublishedResult: null,
		evaluations: 0,
		deps: undefined,
		retries: 0,
		retrySignal: null,
		unfinishedRetry: null,
		thrown: null,
		nextThrown: undefined,
		nextUpToDate: undefined,
		currentNode: null,
		cachedAbandoned: false,
		inProgress: 0,
		linksCompleted: false,
		completedBy: 0,
		pendingIn: 0,
	}
	bindPropertyFunctions(cell)
	return cell
}

/** See `RuntimeContext.isUsedByClosure`. */
function noteUseByClosure(p: PropertyCell): void {
	if (p.context.isUsedByClosure === false)
		p.context.isUsedByClosure = true
}

/** Creates the functions `p` hands out (see {@link createPropertyPrimitive}). `p` is a parameter: no TDZ check. */
function bindPropertyFunctions(p: PropertyCell): void {
	/**
	 * The computed's getter. Besides a completed result or a cached compute exception, an evaluation can yield
	 * an abandonment (see {@link ABANDONED_OUTCOME}), which is never kept; it then leaves the computed dirty, with the outcome it had and
	 * with every dependency link it had (see `keepAbandoned`):
	 *
	 * - one that would start with {@link EVALUATION_NESTING_LIMIT} evaluations already in progress on the
	 *   segment does not run `compute`: it records itself as where the unwinding started ({@link segment}) and
	 *   yields it. The dependency read in the enclosing `compute` then throws the internal
	 *   {@link ABANDONMENT} (see `readFromProperty`), so the enclosing evaluation finishes too;
	 * - one that finishes while the segment unwinds yields it whatever its `compute` did (returned a fallback
	 *   after catching the abandonment, or threw anything else), and commits no diagnostics;
	 * - one that would start while the segment unwinds yields it without running `compute`.
	 *
	 * The getter itself never throws, also not the abandonment: it returns the outcome that the computed had. The
	 * outermost evaluation of the segment ends the unwinding and hands the target to the segment's driver.
	 *
	 * `this` is the alien-signals node of the computed this evaluation runs for (see `currentNode`). A computed
	 * replaced while it ran drops every dependency link when it finishes, so nothing evaluates it again; one
	 * alien-signals would still evaluate (only reachable after an engine stack overflow; not covered by a
	 * deterministic test) reads nothing and yields the abandoned outcome without running `compute`.
	 * A plain function rather than a closure per computed: no extra call frame per nesting level.
	 */
	function evaluate(this: object): PropertyOutcome {
		// One that alien-signals evaluates for a write of a host's signal is a host call of its own: if each of its reads were
		// one, an overflow below it would be of an earlier call each time, and evaluated again for ever.
		if (isOutsideOperation())
			return runFlushEvaluation(() => evaluate.call(this))
		if (segment.nesting === 0 && segment.driven === null)
			return driveCheck(p, this as AlienComputedNode)
		if (p.currentNode !== this && !claimCurrentNode(p, this))
			return ABANDONED_OUTCOME
		++p.evaluations
		if (p.unfinishedRetry !== null)
			++hostCall.reevaluations
		const staleRecord = p.context.stale === null ? null : staleRecordOf(p.context, this)
		// Decided before anything is read: only the links of the previous evaluation count.
		if (!hasCompletedLinks(p, this))
			p.linksCompleted = false
		// Tracked first, before anything that could throw, so every evaluation that produced an outcome depends
		// on it. Outside the `try`: an evaluation that cannot even read it never produces an outcome (see
		// the boundary read for how that case is recovered).
		;(p.retrySignal ??= signal(0))()

		// At the root another one that the same check started was abandoned: the driver goes on with that first.
		if (segment.abandonedAt !== null || (segment.nesting === 0 && segment.unwound !== null))
			return abandonAtStart(p, this)
		if (segment.nesting >= EVALUATION_NESTING_LIMIT) {
			segment.abandonedAt = p
			segment.isTargetOpen = true
			return abandonAtStart(p, this)
		}
		++segment.nesting
		++p.inProgress
		const { evaluating } = hostCall
		hostCall.evaluating = evaluating + 1
		let abandoned = false
		let keepsLinks = false
		let isUnheard = false

		// Everything below is caught: this getter can run inside any effect's dirty check during a flush, and
		// an exception escaping it would escape that flush (see the module doc).
		try {
			p.deps ??= materializeDependencyTree(p.depsTree, {
				consumer: 'property',
				ownerWidgetId: p.widgetId,
				ownerName: p.name,
				registry: p.registry,
				nodes: p.nodes,
				context: p.context,
				owner: p,
			})
			const collector = createOperationCollector<RelativeValueDiagnosticInput, RuntimePropertyDiagnostic>(p.pluginType, 'Property', p.name, 'compute')
			const sink: ActiveDiagnosticSink = {
				addFinalizedDiagnostic: (diagnostic, dedupe) => collector.addFinalizedDiagnostic(diagnostic as RuntimePropertyDiagnostic, dedupe),
			}

			const ctx = {
				widget: p.selfNode,
				blueprint: p.blueprintView,
				deps: p.deps,
				...p.buildConfigFragment(),
				addDiagnostic: collector.addDiagnostic,
				hasAnyDiagnostic: collector.hasAnyDiagnostic,
			}

			// This Property becomes the innermost running callback for the duration of `compute` (see
			// `callbackScope`): only its own dependency callables are usable, and they report into `sink`.
			// Saved and restored with plain assignments, so the restore survives an exhausted stack.
			const previousOwner = callbackScope.owner
			const previousSink = p.sink
			callbackScope.owner = p
			p.sink = sink
			let value: unknown
			try {
				value = p.definition.compute(ctx)
			}
			finally {
				callbackScope.owner = previousOwner
				p.sink = previousSink
				collector.close()
			}
			if (segment.abandonedAt !== null) {
				abandoned = true
				const { value: previous } = this as AlienComputedNode
				return previous === undefined || this !== p.currentNode ? ABANDONED_OUTCOME : previous
			}
			assertSyncValue(value, 'Property', p.name, 'compute')

			const diagnostics = collector.finalize(input => buildPropertyResultDiagnostic(p.widgetId, p.name, value, input))
			// Commit the snapshot here — the fact-commit point every consumer's `getDiagnostics()` must already
			// reflect — but hold its *propagation* inside an alien batch until this evaluation (and whatever
			// drove it) is done. A watched signal write from inside a computed's own evaluator starts a nested
			// alien-signals flush while this computed is mid-`updateComputed`, which permanently marks the
			// Property's other dependents clean-but-stale; `writeDeferringFlush` documents the exact
			// alien-signals@3.2.1 mechanism.
			const snapshot = toDiagnosticSnapshot(diagnostics)
			if (snapshot !== p.committedDiagnostics) {
				writeDiagnostics(p.context, p.diagnostics, () => {
					p.committedDiagnostics = snapshot
					p.diagnostics(snapshot)
					p.onDiagnosticsCommitted()
				})
			}

			// The alien computed caches this exact object as its reactive value and reuses it for every
			// `.get()`/dependency read until the next actual recompute; shallow-freeze the wrapper so external
			// code cannot rewrite `.value`/`.ok` in place with no invalidation. `diagnostics` is already
			// deep-frozen (via `finalize()`); `value` is the plugin's own payload and is deliberately left
			// untouched.
			const result: ExecutionResult<unknown, RuntimePropertyDiagnostic> = diagnostics.length > 0
				? { ok: false, failure: { diagnostics: diagnostics as readonly [RuntimePropertyDiagnostic, ...RuntimePropertyDiagnostic[]] } }
				: { ok: true, value }
			if (p.thrown !== null) {
				if (isEngineStackOverflow(p.thrown[computeExceptionKey]))
					leaveOverflow(p)
				p.thrown = null
			}
			if (staleRecord !== null)
				staleRecord.hasChanged = true
			return Object.freeze(result)
		}
		catch (error) {
			if (segment.abandonedAt !== null) {
				abandoned = true
				const { value: previous } = this as AlienComputedNode
				return previous === undefined || this !== p.currentNode ? ABANDONED_OUTCOME : previous
			}
			// The in-progress collector is discarded and the previous diagnostic snapshot kept, exactly as when
			// the exception used to propagate out of the computed.
			// Without a call: the stack may be exhausted here.
			hostCall.hasWork = true
			hostCall.threw = true
			if (p.nextThrown === undefined) {
				p.nextThrown = p.context.thrown
				p.context.thrown = p
			}
			if (p.nextUpToDate === undefined) {
				p.nextUpToDate = p.context.upToDate
				p.context.upToDate = p
			}
			// One that overflows again is no change, also after a write that reached it: whoever caught it would do so again, and
			// one that writes a State then would never come to an end.
			const retried = p.unfinishedRetry ?? p.thrown
			if (retried !== null) {
				try {
					if (isEngineStackOverflow(error) && isEngineStackOverflow(retried[computeExceptionKey])) {
						retried.call = hostCall.number
						retried.round = hostCall.round
						// No change, so those that the write made wait for it hear nothing. What evaluated it may have been deeper than
						// they are: a read, or alien-signals for a computed of the host that is read deep in a recursion.
						isUnheard = true
						retried.order = ++hostCall.overflows
						keepsLinks = true
						return retried
					}
				}
				catch {
					// No stack left for that call: another outcome, as for a first evaluation.
				}
			}
			// Something may have caught it.
			isUnheard = true
			try {
				isUnheard = isEngineStackOverflow(error)
			}
			catch {
				// No stack left for that call either.
			}
			// Not after a value: what that had read, and this one did not get to, would be evaluated again for nothing.
			keepsLinks = isUnheard && p.thrown !== null
			const keptLinks = p.thrown !== null ? p.thrown.keptLinks : MIN_KEPT_LINKS
			if (p.thrown !== null) {
				try {
					if (!isEngineStackOverflow(error) && isEngineStackOverflow(p.thrown[computeExceptionKey])) {
						leaveOverflow(p)
					}
				}
				catch {
					// No stack left: the next evaluation tells them.
				}
			}
			if (staleRecord !== null)
				staleRecord.hasChanged = true
			return p.thrown = { [computeExceptionKey]: error, call: hostCall.number, round: hostCall.round, order: ++hostCall.overflows, retriedAt: -1, keptLinks, version: (this as AlienComputedNode).deps?.version ?? 0 }
		}
		finally {
			// The outermost evaluation of the segment ends the unwinding, so evaluations that start later on this
			// segment (the next effect of a flush, say) are not abandoned, and hands the target to the segment's
			// driver. Plain expressions, so they still run when the stack is exhausted.
			if (isUnheard && p.context.writtenIn === hostCall.number && p.context.remarks < MAX_REMARKS
				&& (p.context.isUsedByClosure !== null || hostCall.innerRoundsIn !== hostCall.number || hostCall.innerRounds < MAX_INNER_ROUNDS)) {
				// Those who caught the overflow, or wait for what the call wrote, get another chance (see `retryUnheard`).
				if (p.context.nextUnheard === undefined) {
					p.context.nextUnheard = hostCall.unheard
					hostCall.unheard = p.context
					hostCall.evaluateAgain = evaluateOverflowAgain as (p: ThrownProperty) => void
					hostCall.hasLeftover = true
				}
				hostCall.hasNewUnheard = true
			}
			// Not one less: a deeper evaluation may have had no stack left to do this.
			hostCall.evaluating = evaluating
			if (--segment.nesting === 0 && segment.abandonedAt !== null) {
				segment.recordedTarget = segment.abandonedAt
				segment.abandonedAt = null
			}
			if (this !== p.currentNode) {
				// Replaced while it ran (see `replaceComputed`): alien-signals drops every link when the getter
				// returns, so this computed no longer keeps its dependencies alive (nothing reads it again).
				(this as AlienComputedNode).depsTail = undefined
			}
			else if (abandoned || keepsLinks) {
				// Keeps every dependency link, also those this evaluation did not get to read again (see `keepAbandoned`);
				// inline, since a call could exhaust the stack here. An abandoned one stays dirty. One that overflowed after
				// another may not have read all that one did: a subscriber hears of a later write only through the links, and
				// alien-signals drops the cached outcome of a dependency that loses its last one.
				const links = this as AlienComputedNode
				if (abandoned)
					links.flags |= ALIEN_DIRTY
				let last = links.depsTail ?? links.deps
				if (last !== undefined) {
					let kept = 0
					while (last.nextDep !== undefined) {
						last = last.nextDep
						++kept
					}
					if (keepsLinks && p.thrown !== null && kept > p.thrown.keptLinks) {
						try {
							last = dropRepeatedLinks(links, p.thrown)
						}
						catch {
							// No stack left for it: the next evaluation looks for them.
							while (last.nextDep !== undefined)
								last = last.nextDep
						}
					}
					links.depsTail = last
				}
			}
			// Only the current computed's bookkeeping: this one may have been replaced while it ran.
			if (this === p.currentNode) {
				--p.inProgress
				p.cachedAbandoned = abandoned
				if (abandoned) {
					if ((this as AlienComputedNode).value !== undefined) {
						segment.unwound = { node: this, next: segment.unwound }
						segment.markedFor = undefined
					}
				}
				else {
					p.linksCompleted = true
					// Left stale by an overflow below it that was evaluated again meanwhile: the next evaluation is one more retry.
					p.unfinishedRetry = keepsLinks && ((this as AlienComputedNode).flags & (ALIEN_DIRTY | ALIEN_PENDING)) !== 0 ? p.thrown : null
				}
			}
		}
	}

	/**
	 * The boundary read (see {@link segment}): starts a new segment, reads the computed result through the
	 * exact same call every existing consumer already makes — completing it in the driver loop when its
	 * evaluation was abandoned (see {@link driveAbandonedRead}) — then publishes the inspection fact only after
	 * that call has returned (in {@link readAtBoundary}, still inside this read's Runtime operation). Publishing
	 * commits the fact; its listeners are notified once the outermost Runtime operation has left (see
	 * {@link publishInspectionCompletion}): for a top-level read, when this read's own operation leaves.
	 *
	 * In pinned alien-signals@3.2.1 a computed's cache assignment happens as `c.value = c.getter(...)`:
	 * the getter runs to completion *before* the assignment to `c.value` takes effect. Publishing from
	 * inside the getter body (as an earlier revision did) therefore ran before alien-signals had committed
	 * the fresh result to its own cache — a synchronous inspection listener that read the same Property
	 * back through the ordinary `.get()`/computed path during that window could observe the *previous*
	 * cached result (or an inconsistent one on the very first evaluation). Reading `resultComputed()` to
	 * completion here first, and only then comparing/publishing, means the cache is already committed by
	 * the time any listener runs. This is not a second alien-signals effect and creates no new tracked
	 * read: it is a plain post-return identity check on the same synchronous call `getResult()` already
	 * made. Every actual recompute produces a brand-new frozen `ExecutionResult` literal (see above), so
	 * comparing by reference — never by value — still notifies twice for two equal-value completions while
	 * never re-publishing a merely-re-read, already-cached result.
	 *
	 * A cached {@link ComputeException} is rethrown here, after the computed read has linked the caller
	 * (an enclosing evaluation or a subscription effect) to this Property, and is never published.
	 *
	 * Three outcomes are not kept, because they depend on the stack depth of an earlier read rather than on
	 * the Property's inputs, and a later read from a shallower stack must be able to succeed:
	 *
	 * - a cached engine stack overflow of an earlier host call is evaluated again (see {@link reevaluate}); one of
	 *   this call is thrown (see {@link isStaleOverflow}). The engine's own overflow stays the last line of defence, for example when the host
	 *   itself calls from an already deep stack;
	 * - a cached abandonment (see `evaluate`) that this read did not just produce is evaluated again
	 *   too (its computed is dirty), for example when the read that abandoned it was itself abandoned. One this read
	 *   produced is completed by the driver loop;
	 * - a computed with no outcome at all: the stack ran out inside alien-signals' own bookkeeping or at the
	 *   very start of the first evaluation, so the exception escaped the computed and left it marked clean
	 *   without a value. Nothing ever linked to a computed whose evaluation never completed (alien-signals
	 *   links the reader only after a read returns), so it is replaced by a fresh one.
	 */
	function getResultWithInspectionPublish(): ExecutionResult<unknown, RuntimePropertyDiagnostic> {
		const subscriber = getActiveSub()
		let reader: object | undefined
		// See `isBelowEvaluating`.
		const { isInHostComputed } = hostCall
		const isReadByHostComputed = subscriber !== undefined && isOutsideOperation() && ((subscriber as AlienComputedNode).flags & ALIEN_EVALUATING) === ALIEN_EVALUATING
		if (subscriber !== undefined) {
			setActiveSub(undefined)
			if (isReadByHostComputed)
				hostCall.isInHostComputed = true
			reader = hostCall.reader
			hostCall.reader = subscriber
		}
		// Another segment: what is below it on the stack can be a driver, too, whose check evaluates a computed of the host.
		const savedNesting = segment.nesting
		const savedAbandonedAt = segment.abandonedAt
		const savedDriven = segment.driven
		const savedTarget = segment.recordedTarget
		const savedTargetOpen = segment.isTargetOpen
		const savedUnwound = segment.unwound
		let savedMarkedEarly = segment.markedEarly
		const { markedFor } = segment
		segment.unwound = null
		segment.markedEarly = null
		segment.markedFor = undefined
		segment.nesting = 0
		segment.abandonedAt = null
		segment.driven = null
		segment.recordedTarget = null
		segment.isTargetOpen = false
		let result: PropertyOutcome
		try {
			if (savedUnwound !== null && (savedMarkedEarly === null || subscriber === undefined || markedFor !== subscriber)) {
				const marked = new Set<object>()
				markUnwound(savedUnwound, savedMarkedEarly, marked)
				savedMarkedEarly = marked
			}
			if (savedNesting !== 0 && p.context.isUsedByClosure === true && p.currentNode !== null && ((p.currentNode as AlienComputedNode).flags & ALIEN_PENDING) !== 0)
				markAboveEvaluating(p.currentNode)
			// `runRuntimeOperationWith` only records that an evaluation may start here: when this read is the
			// outermost such call, the diagnostic-snapshot propagations deferred during the evaluation (and
			// during every attempt of the driver loop) are released as soon as the computed has committed, and
			// then the inspection completions the read produced, its own included (see `readAtBoundary`), are
			// delivered — exactly the order a direct in-evaluator write produced. A nested read (a dependent
			// Property's evaluator, or an effect run inside a state write's flush) leaves both to the outermost
			// call instead.
			result = runRuntimeOperationWith(readAtBoundary, p, subscriber)
		}
		finally {
			segment.nesting = savedNesting
			segment.abandonedAt = savedAbandonedAt
			segment.driven = savedDriven
			// With nothing in progress outside this read, nothing can still use one.
			segment.recordedTarget = savedNesting === 0 && savedDriven === null ? null : savedTarget
			segment.isTargetOpen = savedTargetOpen
			segment.unwound = savedUnwound
			segment.markedEarly = savedMarkedEarly
			// Only for an unwinding in progress: kept longer, it would keep a disposed Runtime alive.
			segment.markedFor = savedUnwound === null ? undefined : subscriber
			if (subscriber !== undefined) {
				hostCall.isInHostComputed = isInHostComputed
				setActiveSub(subscriber)
				hostCall.reader = reader
			}
		}
		if (computeExceptionKey in result)
			throw result[computeExceptionKey]
		return result as ExecutionResult<unknown, RuntimePropertyDiagnostic>
	}

	const publicProperty: RuntimeProperty<unknown> = {
		get() {
			p.context.assertActive()
			if (segment.nesting !== 0)
				noteUseByClosure(p)
			// The closure itself rather than `p.getResult`: a warm read is a handful of nanoseconds.
			return getResultWithInspectionPublish()
		},
		subscribe(listener) {
			p.context.assertActive()
			if (segment.nesting !== 0)
				noteUseByClosure(p)
			// A subscription is linked to what its first read depends on, which an overflow from before it may not know.
			beginOverflowRound()
			// Created inside a Runtime operation: the subscription's first read can evaluate Properties, and the
			// inspection completions it produces must reach their listeners after the subscription exists (see
			// `createTrackedSubscription`).
			return openSubscription(p.subscribeWithinOperation ??= next => createTrackedSubscription(p.context, p.getResult, next, 'Property', p), listener)
		},
		getDiagnostics() {
			p.context.assertActive()
			noteDiagnosticsRead(p.context)
			return p.diagnostics()
		},
		subscribeDiagnostics(listener) {
			p.context.assertActive()
			p.context.areDiagnosticsObserved = true
			return createTrackedSubscription(p.context, p.diagnostics, listener, 'the diagnostics of Property', p)
		},
	}

	p.evaluate = evaluate
	p.resultComputed = computed<PropertyOutcome>(evaluate as () => PropertyOutcome)
	p.getResult = getResultWithInspectionPublish
	p.public = publicProperty
}
