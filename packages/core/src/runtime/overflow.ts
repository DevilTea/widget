/**
 * What a State write does about the Properties whose cached outcome is an engine stack overflow. Such an evaluation
 * may have ended before `compute` had read everything it depends on, so alien-signals does not know which writes concern
 * it: any changed State of the Runtime may.
 */

import type { RuntimeContext } from './context'
import type { StatePrimitive } from './state'
import { startBatch } from 'alien-signals'
import { endBatchDeferringFlush, hostCall, isEngineStackOverflow } from './adapter'

export const computeExceptionKey: unique symbol = Symbol('@deviltea/widget-core:compute-exception')

/**
 * The cached outcome of an evaluation whose `compute` (or its sync-boundary check) threw. Like a completed
 * result it stays cached until a dependency changes, so every read in between rethrows the same exception
 * instead of re-running `compute` — except an engine stack overflow (see `isStaleOverflow` in `./property`). A plain
 * symbol-keyed record, never confused with an `ExecutionResult`.
 */
export interface ComputeException {
	readonly [computeExceptionKey]: unknown
	/** The host call in which the evaluation ended (see `hostCall`). */
	call: number
	/** The round of it (see `beginOverflowRound`). */
	round: number
	/** Whether a State changed since the evaluation ended, and no evaluation after that has overflowed. */
	isUnheard: boolean
	/**
	 * Whether an evaluation overflowed again, or was abandoned, and left the Property stale: what it read had been
	 * evaluated again meanwhile. That was no change, so alien-signals may take what depends on the Property for up to
	 * date, and tells it nothing when the next evaluation completes (see `tellDependents` in `./property`).
	 */
	isOwed: boolean
}

/** The part of a Property's cell that this module works on. */
export interface ThrownProperty {
	/** The outcome of the last completed evaluation when that threw, else `null`. */
	thrown: ComputeException | null
	/** The next Property of `RuntimeContext.thrown`; `undefined` while this one is not in that list. */
	nextThrown: ThrownProperty | null | undefined
	unfinishedRetry: ComputeException | null
	readonly currentNode: object | null
	retries: number
	readonly retrySignal: { (): number, (value: number): void } | null
}

/** alien-signals@3.2.1 `ReactiveFlags.Dirty | ReactiveFlags.Pending` (see ALIEN-SIGNALS COUPLING in `./property`). */
const ALIEN_STALE = 16 | 32

/**
 * Commits a State's value, which was `previous`. When that is a change and a Property of the Runtime threw since the last
 * one, those that hold an engine stack overflow are marked stale in the same batch, whether the write reached them or not.
 */
export function writeStateValue(s: StatePrimitive, value: unknown, previous: unknown): void {
	if (value === previous) {
		s.value(value)
		return
	}
	++hostCall.changes
	if (s.context.thrown === null) {
		s.value(value)
		return
	}
	startBatch()
	try {
		s.value(value)
		markOverflowedStale(s.context, true)
	}
	finally {
		endBatchDeferringFlush()
	}
}

/** `isWrite`: whether a State changed. Otherwise see {@link markUnheardStale}. */
function markOverflowedStale(context: RuntimeContext, isWrite: boolean): void {
	let next = context.thrown
	context.thrown = null
	// Two passes: marking one marks what depends on it, which then looks as if the write had reached it.
	while (next !== null) {
		const p: ThrownProperty = next
		next = p.nextThrown!
		p.nextThrown = undefined
		const { thrown } = p
		if (thrown === null || !isEngineStackOverflow(thrown[computeExceptionKey]))
			continue
		// One that overflows again is no change (see `reevaluate` in `./property`), unless it is stale already: then the
		// write reached it, or an earlier one did, or what it depends on is evaluated again, and nothing tells which.
		const isStale = (((p.currentNode as { flags: number } | null)?.flags ?? ALIEN_STALE) & ALIEN_STALE) !== 0
		p.unfinishedRetry = isStale ? null : thrown
		// Stays in the list, for another write before it is evaluated.
		p.nextThrown = context.thrown
		context.thrown = p
	}
	for (let p = context.thrown as ThrownProperty | null | undefined; p; p = p.nextThrown) {
		p.thrown!.isUnheard = isWrite
		p.retrySignal!(++p.retries)
	}
}

/**
 * An evaluation that overflows again is no change, so alien-signals tells nobody. When a write made the Property stale and
 * the first to read it was deep in a recursion, a subscriber that could evaluate it would not hear of the write. So the
 * overflowed Properties of its Runtime (`hostCall.unheard`) are marked stale once more, for those who wait for them. All
 * of them, as by a write: one that is evaluated again by the read of another's `compute`, while alien-signals checks what
 * depends on both, would not be noticed.
 *
 * When the operation ends and no effect runs any more, since alien-signals does not queue an effect for what is marked
 * while it runs. That comes to an end: only another write lets a Runtime be listed again.
 */
export function markUnheardStale(): void {
	while (hostCall.unheard !== null) {
		const context: RuntimeContext = hostCall.unheard
		hostCall.unheard = context.nextUnheard!
		context.nextUnheard = undefined
		markOverflowedStale(context, false)
	}
}
