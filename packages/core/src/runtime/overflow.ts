/**
 * What a State write does about the Properties whose cached outcome is an engine stack overflow. Such an evaluation
 * may have ended before `compute` had read everything it depends on, so alien-signals does not know which writes concern
 * it: any changed State of the Runtime may.
 */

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
		markOverflowedStale(s)
	}
	finally {
		endBatchDeferringFlush()
	}
}

function markOverflowedStale({ context }: StatePrimitive): void {
	let next = context.thrown
	context.thrown = null
	while (next !== null) {
		const p: ThrownProperty = next
		next = p.nextThrown!
		p.nextThrown = undefined
		const { thrown } = p
		if (thrown === null || !isEngineStackOverflow(thrown[computeExceptionKey]))
			continue
		if ((((p.currentNode as { flags: number } | null)?.flags ?? ALIEN_STALE) & ALIEN_STALE) !== 0) {
			// Reached by the write, so its dependents are marked too: evaluated like after any other change. Or stale since
			// an earlier write, below, and nothing tells whether this one reached it: then the same.
			p.unfinishedRetry = null
			continue
		}
		// One that overflows again is no change (see `reevaluate` in `./property`).
		p.unfinishedRetry = thrown
		p.retrySignal!(++p.retries)
		// Stays in the list, for another write before it is evaluated.
		p.nextThrown = context.thrown
		context.thrown = p
	}
}
