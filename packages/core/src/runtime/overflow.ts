/**
 * What a State write does about the Properties whose cached outcome is an engine stack overflow. Such an evaluation
 * may have ended before `compute` had read everything it depends on, so alien-signals does not know which writes concern
 * it: any changed State of the Runtime may.
 */

import type { RuntimeContext } from './context'
import type { StatePrimitive } from './state'
import { setActiveSub, startBatch } from 'alien-signals'
import { endBatchDeferringFlush, hostCall, isEngineStackOverflow, writeDeferringFlush } from './adapter'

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
	/**
	 * Whether an evaluation overflowed again, or was abandoned, and left the Property stale: what it read had been
	 * evaluated again meanwhile. That was no change, so alien-signals may take what depends on the Property for up to
	 * date, and tells it nothing when the next evaluation completes (see {@link tellDependents}).
	 */
	isOwed: boolean
	/** The version that alien-signals gave the evaluation that ended with it first (see {@link tellOfRecovered}). */
	readonly version: number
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

/** alien-signals@3.2.1 `ReactiveFlags.Recursed`: the next write that arrives there takes it away. */
const ALIEN_RECURSED = 8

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
	hostCall.idleRounds = 0
	s.context.writtenIn = hostCall.number
	if (s.context.thrown === null) {
		s.value(value)
		return
	}
	startBatch()
	try {
		s.value(value)
		markOverflowedStale(s.context)
	}
	finally {
		endBatchDeferringFlush()
	}
}

function markOverflowedStale(context: RuntimeContext): void {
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
		// write reached it, or an earlier one did, or what it depends on is evaluated again. Not when it is stale only
		// because it was marked here before, for writes that did not reach it.
		const flags = (p.currentNode as { flags: number } | null)?.flags ?? ALIEN_STALE
		if ((flags & ALIEN_STALE) === 0)
			p.unfinishedRetry = thrown
		else if ((flags & ALIEN_RECURSED) === 0)
			p.unfinishedRetry = null
		// Stays in the list, for another write before it is evaluated.
		p.nextThrown = context.thrown
		context.thrown = p
	}
	for (let p = context.thrown as ThrownProperty | null | undefined; p; p = p.nextThrown) {
		p.retrySignal!(++p.retries)
		if (p.unfinishedRetry !== null)
			(p.currentNode as { flags: number }).flags |= ALIEN_RECURSED
	}
}

/**
 * The first to read a Property after a write can be deep in a recursion (of a Method, a listener, a watcher) and overflow
 * where the next reader would not. A Property that caught that keeps what it made of it, and an evaluation that overflows
 * again is no change, so alien-signals tells nobody: neither those who caught it nor those who wait for the write would be
 * corrected. So the overflowed Properties of the Runtimes in which that happened (`hostCall.unheard`) are marked stale
 * once more. All of them, as by a write: one that is evaluated again by the read of another's `compute`, while
 * alien-signals checks what depends on both, would not be noticed.
 *
 * Before a watcher's triggers are read, and when the operation ends and no effect runs any more, since alien-signals does
 * not queue an effect for what is marked while it runs. That comes to an end: only another write lets a Runtime be listed
 * again. And only a call that wrote does so. The write made the same Properties stale, so nothing is lost by it; what a
 * call that only reads evaluated must stay cached, or a long chain that is read in parts, the first ones first, would
 * be evaluated from its end again for as long as something below it overflows.
 */
export function markUnheardStale(): void {
	while (hostCall.unheard !== null) {
		const context: RuntimeContext = hostCall.unheard
		hostCall.unheard = context.nextUnheard!
		context.nextUnheard = undefined
		context.writtenIn = 0
		markOverflowedStale(context)
	}
}

/** The fields of an alien-signals@3.2.1 node that this module uses (see ALIEN-SIGNALS COUPLING in `./property`). */
interface AlienNode {
	readonly deps?: AlienLink | undefined
	readonly subs?: AlienLink | undefined
	/** The outcome of a Property's computed. */
	readonly value?: object | undefined
	flags: number
}

interface AlienLink {
	/** alien-signals' count of evaluations and effect runs when `sub` last read the dependency. */
	readonly version: number
	readonly sub: AlienNode
	readonly nextSub: AlienLink | undefined
}

/** alien-signals@3.2.1 `ReactiveFlags.Dirty`. */
const ALIEN_DIRTY = 16

/**
 * The version of the evaluation that produced the outcome of `node`: what read it with a lower one has seen an earlier
 * outcome. An evaluation reads its `retrySignal` first. One that overflows again keeps the outcome.
 */
function versionOf(node: AlienNode): number {
	const outcome = node.value as Partial<ComputeException> | undefined
	return outcome !== undefined && computeExceptionKey in outcome ? outcome.version! : node.deps?.version ?? Infinity
}

/**
 * Marks what depends on `p`, whose evaluation has completed or is about to, for a check: alien-signals then finds the new
 * outcome. `p` itself is up to date, so its flags are put back and the signal is read: nothing evaluates it again for this.
 */
export function tellDependents(p: ThrownProperty): void {
	const node = p.currentNode as AlienNode
	const { flags } = node
	writeDeferringFlush(() => p.retrySignal!(++p.retries))
	node.flags = flags
	const reader = setActiveSub(undefined)
	try {
		p.retrySignal!()
	}
	finally {
		setActiveSub(reader)
	}
}

/**
 * The outcome of a Property that no longer overflows can change while alien-signals checks something that depends on it
 * and that it has found unchanged already: another dependency it checks next reads the Property, and that read evaluates
 * it again. The check then ends as if nothing had changed: a Property keeps its old outcome for good, and an effect does
 * not run. So when the operation ends and no effect runs any more, everything above such Properties (`hostCall.recovered`)
 * is checked once more, and what has not read the outcome that something below it has now is evaluated again.
 */
export function tellOfRecovered(): void {
	const { recovered } = hostCall
	if (recovered === null)
		return
	hostCall.recovered = null
	const told = recovered.filter(p => p.currentNode !== null)
	const above = new Set<AlienNode>()
	const waiting = told.map(p => p.currentNode as AlienNode)
	const missed: AlienNode[] = []
	for (let node = waiting.pop(); node !== undefined; node = waiting.pop()) {
		const version = versionOf(node)
		for (let link = node.subs; link !== undefined; link = link.nextSub) {
			const { sub } = link
			if (link.version < version)
				missed.push(sub)
			if (above.has(sub))
				continue
			above.add(sub)
			// A write passes through what is stale already only then.
			if ((sub.flags & ALIEN_STALE) !== 0)
				sub.flags |= ALIEN_RECURSED
			waiting.push(sub)
		}
	}
	// The others are above one of these, which reaches them.
	for (const p of told) {
		if (!above.has(p.currentNode as AlienNode))
			tellDependents(p)
	}
	for (const node of missed)
		node.flags |= ALIEN_DIRTY
}
