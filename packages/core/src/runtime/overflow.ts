/**
 * What a State write does about the Properties whose cached outcome is an engine stack overflow. Such an evaluation
 * may have ended before `compute` had read everything it depends on, so alien-signals does not know which writes concern
 * it: any changed State of the Runtime may.
 */

import type { RuntimeContext } from './context'
import type { StatePrimitive } from './state'
import { computed, effect, getActiveSub, getBatchDepth, setActiveSub, signal, startBatch } from 'alien-signals'
import { endBatchDeferringFlush, hasSubscriber, hostCall, isEngineStackOverflow, knownNodeOf, writeDeferringFlush } from './adapter'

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
	/** How many dependency links that the last evaluation did not read may be kept before the repeated ones are looked for. */
	keptLinks: number
	/**
	 * Counts the evaluations that ended with an engine stack overflow; `0` once {@link retryUnheard} has evaluated it again,
	 * or when alien-signals did for a dependent it checks: a call has no more stack than that.
	 */
	order: number
	/** {@link countProgress} when {@link retryUnheard} last evaluated it again. */
	retriedAt: number
	/** The version that alien-signals gave the evaluation that ended with it first (see {@link tellOfRecovered}). */
	readonly version: number
}

/** The part of a Property's cell that this module works on. */
export interface ThrownProperty {
	readonly context: RuntimeContext
	/** The outcome of the last completed evaluation when that threw, else `null`. */
	thrown: ComputeException | null
	/** The next Property of `RuntimeContext.thrown`; `undefined` while this one is not in that list. */
	nextThrown: ThrownProperty | null | undefined
	unfinishedRetry: ComputeException | null
	readonly currentNode: object | null
	retries: number
	readonly retrySignal: { (): number, (value: number): void } | null
}

/** alien-signals@3.2.1 `ReactiveFlags.Mutable`: a signal or a computed, not an effect. */
const ALIEN_MUTABLE = 1

/** alien-signals@3.2.1 `ReactiveFlags.Dirty | ReactiveFlags.Pending` (see ALIEN-SIGNALS COUPLING in `./property`). */
const ALIEN_STALE = 16 | 32

/** alien-signals@3.2.1 `ReactiveFlags.RecursedCheck`: a computed that is evaluated, or an effect that runs. */
const ALIEN_RECURSED_CHECK = 4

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
	s.context.remarks = 0
	// In a `compute`, which writes only States of a Runtime that it created: an open level would run the other effects of a
	// flush in the middle of it (see `writeDiagnostics`), and is needed only to hold back what the write itself notifies.
	if (hostCall.evaluating !== 0 && getBatchDepth() === 0 && hasSubscriber(s.value))
		startBatch()
	// By an effect or a computed of the host, which may have read what depends on it.
	if (getActiveSub() !== undefined)
		noteWritten(s)
	// The listener may read, and write on.
	if (s.inspectionListeners !== null)
		s.context.isWritingMany = false
	if (s.context.thrown === null) {
		s.value(value)
		return
	}
	startBatch()
	try {
		// Also by one that writes with no active subscriber: marking what overflowed is a second write to what is above it.
		if (hostCall.written !== null || isEffectRunning())
			noteWritten(s)
		s.value(value)
		if (s.context.isWritingMany)
			return
		markOverflowedStale(s.context)
	}
	finally {
		endBatchDeferringFlush()
	}
}

/** Lists `s` for {@link keepAboveInReach} at the end of the operation. */
function noteWritten(s: StatePrimitive): void {
	hostCall.written ??= new Set()
	hostCall.written.add(s)
	// Now, since it is up to date: finding the node of one that was written would read it.
	knownNodeOf(s.value)
	hostCall.hasLeftover = true
}

/**
 * Runs `write`, which writes any number of States of the Runtime and evaluates nothing in between, inside a batch. The
 * overflowed Properties are marked once, after it: marking them for each write would take the product of both numbers.
 * From the first State that has an inspection listener on, they are marked at each write all the same.
 *
 * A `validate` may do the same meanwhile: that marks for what it changed itself, and this one still does.
 */
export function writeStates(context: RuntimeContext, write: () => void): void {
	const { changes } = hostCall
	const { isWritingMany } = context
	context.isWritingMany = true
	try {
		write()
	}
	finally {
		if (context.isWritingMany && context.thrown !== null && hostCall.changes !== changes)
			markOverflowedStale(context)
		context.isWritingMany = isWritingMany
	}
}

function markOverflowedStale(context: RuntimeContext): void {
	let next = context.thrown
	context.thrown = null
	// Three passes: marking one marks what depends on it, which then looks as if the write had reached it, and takes away
	// the `Recursed` of another one there.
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
	}
	for (let p = context.thrown as ThrownProperty | null | undefined; p; p = p.nextThrown) {
		if (p.unfinishedRetry !== null)
			(p.currentNode as { flags: number }).flags |= ALIEN_RECURSED
	}
}

/** Grows whenever a State changes or a Property no longer overflows: only then can one that overflows have another outcome. */
function countProgress(): number {
	return hostCall.changes + hostCall.recoveries
}

/** Those of `nodes` that an effect depends on, with what is between them: one walk up to the effects, and one back down. */
function findObserved(nodes: readonly AlienNode[]): Set<AlienNode> {
	const below = new Map<AlienNode, AlienNode[]>()
	const waiting: AlienNode[] = []
	const effects: AlienNode[] = []
	for (const node of nodes) {
		if (!below.has(node)) {
			below.set(node, [])
			waiting.push(node)
		}
	}
	for (let node = waiting.pop(); node !== undefined; node = waiting.pop()) {
		if ((node.flags & ALIEN_MUTABLE) === 0) {
			effects.push(node)
			continue
		}
		for (let link = node.subs; link !== undefined; link = link.nextSub) {
			const known = below.get(link.sub)
			if (known !== undefined) {
				known.push(node)
				continue
			}
			below.set(link.sub, [node])
			waiting.push(link.sub)
		}
	}
	const observed = new Set<AlienNode>()
	for (let node = effects.pop(); node !== undefined; node = effects.pop()) {
		if (observed.has(node))
			continue
		observed.add(node)
		effects.push(...below.get(node)!)
	}
	return observed
}

/**
 * Marks these Properties, whose outcome is an engine stack overflow, stale. One that overflows again is no change, also
 * when it depends on another one here (passes of their own, as in {@link markOverflowedStale}).
 */
function markForRetry(properties: readonly ThrownProperty[]): void {
	const upToDate = properties.filter(p => ((p.currentNode as AlienNode).flags & ALIEN_STALE) === 0)
	for (const p of upToDate)
		p.unfinishedRetry = p.thrown
	for (const p of properties)
		p.retrySignal!(++p.retries)
	for (const p of upToDate)
		(p.currentNode as AlienNode).flags |= ALIEN_RECURSED
}

/**
 * The first to read a Property after a write can be deep in a recursion (of a Method, a listener, a watcher, or the
 * `compute` of another Property) and overflow where the next reader would not. A Property that caught that keeps what it
 * made of it, and an evaluation that overflows again is no change, so alien-signals tells nobody: neither those who caught
 * it nor those who wait for the write would be corrected. So when the operation ends, where the call has the most stack,
 * the Properties that overflowed in it are evaluated here once more, in the Runtimes that it wrote (`hostCall.unheard`).
 * One that has another outcome now tells its dependents. Marking them stale would not do: the first dependent that
 * alien-signals checks then can be one that reads them deep in a recursion again, each time.
 *
 * The one that overflowed first goes first: it can be what made the next one overflow. The effects that hear of it can
 * overflow others, which come here again. One that overflows here, too, is not evaluated here again
 * before a State has changed or another one no longer overflows. Two that read deep in their own `compute` can make each other
 * overflow in turn, without end: {@link MAX_REMARKS} stops them, with the outcome of the deeper read.
 *
 * Only for an effect: what nothing observes is marked stale instead, for whoever reads it. And only in a call that wrote: what a call that only reads evaluated must stay cached,
 * or a long chain that is read in parts, the first ones first, would be evaluated from its end again for as long as
 * something below it overflows.
 */
export function retryUnheard(marked: Set<ThrownProperty> | null): void {
	hostCall.hasNewUnheard = false
	while (hostCall.unheard !== null) {
		const context: RuntimeContext = hostCall.unheard
		hostCall.unheard = context.nextUnheard!
		context.nextUnheard = undefined
		++context.remarks
		const candidates: ThrownProperty[] = []
		for (let p = context.thrown as ThrownProperty | null | undefined; p; p = p.nextThrown) {
			const { thrown } = p
			if (thrown !== null && thrown.order !== 0 && thrown.retriedAt !== countProgress() && thrown.call === hostCall.number && (p.currentNode as AlienNode | null)?.subs !== undefined)
				candidates.push(p)
		}
		candidates.sort((p, other) => p.thrown!.order - other.thrown!.order)
		const observed = findObserved(candidates.map(p => p.currentNode as AlienNode))
		const others: ThrownProperty[] = []
		for (const p of candidates) {
			// One before it may have evaluated it.
			if (p.thrown === null || p.thrown.order === 0 || !isEngineStackOverflow(p.thrown[computeExceptionKey]))
				continue
			marked?.add(p)
			if (observed.has(p.currentNode as AlienNode))
				hostCall.evaluateAgain!(p)
			else
				others.push(p)
			const thrown = p.thrown as ComputeException | null
			if (thrown !== null) {
				thrown.order = 0
				thrown.retriedAt = countProgress()
			}
		}
		markForRetry(others)
	}
}

/**
 * Called before the triggers of a watcher are read, if anything overflowed since the last time: all overflowed Properties
 * of the Runtimes in `hostCall.unheard` are marked stale once more, as by a write, so that the read of a trigger evaluates
 * them. That does not replace {@link retryUnheard}: alien-signals does not queue an effect for what is marked while it runs,
 * as the one whose listener made the watchers run may.
 */
export function markUnheardForWatcher(): void {
	hostCall.hasNewUnheard = false
	for (let context = hostCall.unheard; context; context = context.nextUnheard!)
		markOverflowedStale(context)
}

/** How often the overflowed Properties of a Runtime are evaluated once more at the end of an operation for one write. */
export const MAX_REMARKS = 16

/** The fields of an alien-signals@3.2.1 node that this module uses (see ALIEN-SIGNALS COUPLING in `./property`). */
interface AlienNode {
	readonly deps?: AlienLink | undefined
	readonly depsTail?: AlienLink | undefined
	readonly subs?: AlienLink | undefined
	/** The outcome of a Property's computed; anything in one that the host created. */
	readonly value?: unknown
	flags: number
}

interface AlienLink {
	readonly prevDep: AlienLink | undefined
	/** alien-signals' count of evaluations and effect runs when `sub` last read the dependency. */
	version: number
	readonly dep: AlienNode
	readonly sub: AlienNode
	readonly nextSub: AlienLink | undefined
}

/** alien-signals@3.2.1 `ReactiveFlags.Dirty`. */
const ALIEN_DIRTY = 16

/** alien-signals@3.2.1 `ReactiveFlags.Pending`. */
const ALIEN_PENDING = 32

/**
 * The version of the evaluation that produced the outcome of `node`: what read it with a lower one has seen an earlier
 * outcome. An evaluation reads its `retrySignal` first. One that overflows again keeps the outcome.
 */
function versionOf(node: AlienNode): number {
	const outcome = node.value as Partial<ComputeException> | null | undefined
	return typeof outcome === 'object' && outcome !== null && computeExceptionKey in outcome ? outcome.version! : node.deps?.version ?? Infinity
}

/**
 * Records that the evaluation in progress has just read the present outcome of `p`: alien-signals leaves the link as it
 * is when a dependency is read twice in a row, and an overflow may have been evaluated again in between.
 */
export function markLinkRead(p: ThrownProperty): void {
	const link = (getActiveSub() as { depsTail?: AlienLink } | undefined)?.depsTail
	if (link !== undefined && link.dep === p.currentNode)
		link.version = Math.max(link.version, versionOf(p.currentNode as AlienNode))
}

/**
 * Marks what depends on `p`, whose evaluation has completed or is about to, for a check: alien-signals then finds the new
 * outcome. `p` itself is up to date, so its flags are put back and the signal is read: nothing evaluates it again for this.
 */
function tellDependents(p: ThrownProperty): void {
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

/** Whether the evaluation of `sub` that is in progress has read `link`, as alien-signals' own `isValidLink` finds out. */
function hasRead(sub: AlienNode, link: AlienLink): boolean {
	let read = sub.depsTail
	while (read !== undefined && read !== link)
		read = read.prevDep
	return read !== undefined
}

/**
 * Makes `p` evaluate again when it is read next, and marks the computeds above it for a check, as a write of its
 * `retrySignal` would, in an evaluation that a flush for a signal of the host began: the write would have to hold a batch
 * open, whose end would run the other effects of that flush now. The effects above are not queued; they are told when a
 * later operation ends (see {@link tellOfRecovered}). `Recursed` lets the next write pass until then.
 */
export function markInFlush(p: ThrownProperty): void {
	const node = p.currentNode as AlienNode
	node.flags |= ALIEN_DIRTY
	const waiting = [node]
	for (let below = waiting.pop(); below !== undefined; below = waiting.pop()) {
		for (let link = below.subs; link !== undefined; link = link.nextSub) {
			const { sub } = link
			if ((sub.flags & ALIEN_MUTABLE) === 0 || (sub.flags & ALIEN_STALE) !== 0 || ((sub.flags & ALIEN_RECURSED_CHECK) !== 0 && !hasRead(sub, link)))
				continue
			sub.flags |= ALIEN_PENDING | ALIEN_RECURSED
			waiting.push(sub)
		}
	}
}

/**
 * The outcome of a Property that no longer overflows can change while alien-signals checks something that depends on it
 * and that it has found unchanged already: another dependency it checks next reads the Property, and that read evaluates
 * it again. The check then ends as if nothing had changed: a Property keeps its old outcome for good, and an effect does
 * not run. So when the operation ends and no effect runs any more, everything above such Properties (`hostCall.recovered`)
 * is checked once more, and what has not read the outcome that something below it has now is evaluated again.
 *
 * A call that wrote nothing evaluates only what it reads, so there the walk goes no further than what is stale already:
 * what is above that is stale, too. Reading many Properties, each in a call of its own, would otherwise walk through all
 * that is above them every time.
 */
export function tellOfRecovered(marked: Set<ThrownProperty> | null): void {
	const { recovered } = hostCall
	if (recovered === null)
		return
	hostCall.recovered = null
	const told = recovered.filter(p => p.currentNode !== null)
	const isWritten = recovered.some(p => p.context.writtenIn === hostCall.number)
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
			const isStale = (sub.flags & ALIEN_STALE) !== 0
			if (isStale)
				sub.flags |= ALIEN_RECURSED
			// An effect has no outcome: what is above it is the effect it was created in.
			if ((sub.flags & ALIEN_MUTABLE) !== 0 && (isWritten || !isStale))
				waiting.push(sub)
		}
	}
	// The others are above one of these, which reaches them.
	for (const p of told) {
		if (!above.has(p.currentNode as AlienNode))
			tellDependents(p)
	}
	// One that is running is not queued for this, and hears of a later write only when it is `Recursed`, too.
	for (const node of missed)
		node.flags |= (node.flags & ALIEN_RECURSED_CHECK) === 0 ? ALIEN_DIRTY : ALIEN_DIRTY | ALIEN_RECURSED
	for (const p of told)
		marked?.add(p)
}

/** A computed that depends on a signal, for {@link isEffectRunning} alone. */
const probe = { signal: signal(0), node: null as AlienNode | null, writes: 0, read: null as (() => unknown) | null }

/**
 * Whether alien-signals is running an effect, whoever created it: it marks what an effect writes meanwhile `Recursed`, and
 * does not say so otherwise. Called inside a batch.
 */
function isEffectRunning(): boolean {
	probe.read ??= computed(function (this: AlienNode) {
		probe.node = this
		return probe.signal()
	} as () => number)
	const reader = setActiveSub(undefined)
	try {
		probe.read()
		probe.signal(++probe.writes)
		const isRunning = (probe.node!.flags & ALIEN_RECURSED) !== 0
		probe.read()
		return isRunning
	}
	finally {
		setActiveSub(reader)
	}
}

/**
 * The set in which {@link retryUnheard} and {@link tellOfRecovered} list what they mark, for {@link keepAboveInReach};
 * `null` when nothing reads. `hasReader` says whether a computed does: also one that alien-signals evaluates for an effect.
 */
export function createMarked(hasReader: boolean): Set<ThrownProperty> | null {
	return hasReader || isEffectRunning() ? new Set() : null
}

/** The node of a signal. alien-signals does not give it away, but an effect that reads the signal has a link to it. */
export function nodeOfSignal(read: () => unknown): AlienNode {
	let node: AlienNode | undefined
	const reader = setActiveSub(undefined)
	try {
		effect(() => {
			read()
			node = (getActiveSub() as AlienNode).deps!.dep
		})()
	}
	finally {
		setActiveSub(reader)
	}
	return node!
}

/** The reason of a computed that alien-signals evaluates in any case when it is read next. */
const WRITTEN = Symbol('written')

/**
 * A computed that {@link keepAboveInReach} found stale, with the version of its last evaluation, and what made it stale:
 * another computed, or a write of what it reads itself (`null` when that is not known).
 */
export interface StaleRecord {
	readonly node: AlienNode
	readonly version: number | undefined
	readonly cause: StaleRecord | typeof WRITTEN | null
}

/**
 * Whether the computed of `record` has been stale ever since. Its version alone does not say so: alien-signals can check it,
 * find that nothing it depends on has changed, and take it for up to date without an evaluation. But then it has evaluated
 * one of those below it, through which the write came.
 */
function isStillStale(record: StaleRecord): boolean {
	let cause: StaleRecord['cause'] = record
	while (cause !== null && cause !== WRITTEN) {
		if (cause.node.deps?.version !== cause.version)
			return false
		cause = cause.cause
	}
	return cause === WRITTEN
}

/**
 * Whether `sub` is evaluated when it is read next, because of a write of the signal `dep`, which it reads. Every write here
 * is another value than the last one that was read, and a read of the signal marks `sub` `Dirty`.
 */
function causeBy(dep: AlienNode | undefined, sub: AlienNode): typeof WRITTEN | null {
	return dep !== undefined && ((dep.flags | sub.flags) & ALIEN_DIRTY) !== 0 ? WRITTEN : null
}

/**
 * Called when Properties were marked, or the States `written` changed, while an effect or a computed, which can be one of the host, runs and may have read
 * them: alien-signals queues neither for that, and passes no later write through a computed that is stale, unless it is
 * `Recursed`. A write that arrives there by two ways, and a second write, takes that away again. So every stale computed above
 * them is marked here, or the effect would hear of no later write until something else reads them. From below, since the
 * effect may read any number of others. A write also marks every overflowed Property of its Runtime.
 *
 * Nothing is marked when no effect, and no computed that is evaluated, is above. Nothing can come to depend on a computed, or on what is above it,
 * while it stays stale, so the next walk ends there (see {@link isStillStale}): an effect that only writes, one State after another, would otherwise walk
 * through all that is above them each time.
 */
export function keepAboveInReach(marked: Set<ThrownProperty> | null, written: Set<StatePrimitive> | null): void {
	const stale: { record: StaleRecord, context: RuntimeContext }[] = []
	let isNeeded = false
	const seen = new Set<AlienNode>()
	// First in, first out: the shortest way from below, which {@link isStillStale} follows back.
	const waiting: { node: AlienNode, cause: StaleRecord['cause'], context: RuntimeContext }[] = []
	const contexts = new Set<RuntimeContext>()
	for (const s of written ?? []) {
		const { context } = s
		contexts.add(context)
		const node = knownNodeOf(s.value) as AlienNode
		for (let link = node.subs; link !== undefined; link = link.nextSub)
			waiting.push({ node: link.sub, cause: causeBy(node, link.sub), context })
	}
	const startAt = (p: ThrownProperty): void => {
		const node = p.currentNode as AlienNode | null
		// An evaluation reads its `retrySignal` first.
		if (node !== null)
			waiting.push({ node, cause: causeBy(node.deps?.dep, node), context: p.context })
	}
	for (const context of contexts) {
		for (let p = context.thrown as ThrownProperty | null | undefined; p; p = p.nextThrown)
			startAt(p)
	}
	marked?.forEach(startAt)
	for (let index = 0; index < waiting.length; index++) {
		const { node, cause, context } = waiting[index]!
		if ((node.flags & ALIEN_MUTABLE) === 0 || (node.flags & ALIEN_RECURSED_CHECK) !== 0)
			isNeeded = true
		if ((node.flags & ALIEN_MUTABLE) === 0 || seen.has(node))
			continue
		seen.add(node)
		let record: StaleRecord | null = null
		if ((node.flags & ALIEN_STALE) !== 0) {
			const known = context.unobserved?.get(node)
			if (known !== undefined && isStillStale(known))
				continue
			record = { node, version: node.deps?.version, cause }
			stale.push({ record, context })
		}
		for (let link = node.subs; link !== undefined; link = link.nextSub)
			waiting.push({ node: link.sub, cause: record, context })
	}
	if (isNeeded) {
		for (const { record } of stale)
			record.node.flags |= ALIEN_RECURSED
		return
	}
	for (const { record, context } of stale) {
		context.unobserved ??= new WeakMap()
		context.unobserved.set(record.node, record)
	}
}
