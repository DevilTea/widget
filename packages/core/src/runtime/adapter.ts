/**
 * Thin `alien-signals@3.2.1` adapter.
 *
 * `alien-signals` owns dependency tracking, lazy computed, cache/stale state, invalidation and
 * batching/propagation. This module only adds the thin wrapper behavior diagnostic #10 consolidated
 * handoff §17 (mirroring the amendment "Implementation verification — alien-signals@3.2.1
 * conformance") requires on top of it:
 *
 * 1. suppress the effect's bootstrap run so `subscribe`/`subscribeDiagnostics` have no immediate emission;
 * 2. invoke external listeners with no active alien subscriber, so listener code reading other Runtime
 *    primitives cannot silently extend the dependency graph;
 * 3. isolate listener exceptions — and exceptions a subscription's own tracked read throws, i.e. a
 *    Property `compute` throwing while its subscription re-evaluates it — outside the current
 *    alien-signals flush (an event listener's runaway-emit-loop error is the one exception rethrown, see
 *    {@link isEmitLoopError});
 * 4. hold an diagnostic-snapshot commit performed *during* an evaluation inside an alien batch until the call
 *    that drove that evaluation has returned, so its propagation can never re-enter alien-signals' flush
 *    while a computed is still mid-evaluation (see {@link writeDeferringFlush});
 * 5. deliver Property inspection completions once the outermost Runtime operation has left, so an inspection
 *    listener never runs while alien-signals is evaluating, checking or flushing (see {@link deliverWhenIdle});
 *    the isolated exceptions of 3. reach a host-supplied handler the same way (see {@link setIsolatedErrorHandler}).
 *
 * 6. keep the effect of a subscription in reach of later writes when its own listener wrote what it observes (see
 *    {@link keepInReach}).
 *
 * None of this is a parallel reactive engine: it is a pure call-order wrapper around `effect()`,
 * `startBatch()`/`endBatch()` and the exported active-subscriber seam. alien-signals still owns every
 * queue and every notification decision; Core touches its flags only as ALIEN-SIGNALS COUPLING in `./property` lists.
 */

import type { ExecutionResult } from '../execution-result'
import type { RuntimeContext } from './context'
import type { ThrownProperty } from './overflow'
import type { StatePrimitive } from './state'
import { effect, endBatch, getActiveSub, getBatchDepth, setActiveSub, startBatch } from 'alien-signals'
import { WidgetSystemRuntimeReentrancyError } from '../diagnostic'
import { jsonEqual } from '../json'
import { callbackScope } from './context'
import { countInnerRound, createMarked, isBelowEvaluating, keepAboveInReach, nodeOfSignal, retryUnheard, tellOfRecovered } from './overflow'

/**
 * `queueMicrotask` is a host global (browser + Node), not part of the ECMAScript lib this
 * platform-neutral package compiles against. Ambient-declare it locally; the JS emitted for a
 * `declare` has no runtime footprint, so this resolves to the real host global at call time.
 */
declare function queueMicrotask(callback: () => void): void

/**
 * Receives an exception Core isolated from the operation that raised it (see {@link setIsolatedErrorHandler}).
 * It receives only the exception: nothing says which Runtime, member or call isolated it.
 */
export type IsolatedErrorHandler = (error: unknown) => void

/**
 * The function isolated exceptions are handed to, or `null` for the default report: a queued microtask
 * rethrow. Realm-wide, like the delivery queue it relies on: a report site has no Runtime at hand, and some
 * reports (a `WidgetDocument` subscriber's exception, the delivery bound's `RangeError`) belong to none.
 */
let isolatedErrorHandler: IsolatedErrorHandler | null = null

/**
 * Sets the function that receives the exceptions Core isolates: those thrown by a State, Property,
 * diagnostics, Event, disposal, inspection or `WidgetDocument` listener, by a Property `compute` while a
 * subscription re-evaluates it, and the `RangeError` that reports a bounded runaway loop. `null` or
 * `undefined` restores the default report, a rethrow in a queued microtask. Returns the handler that was set
 * before (`null` for the default), so a caller that sets one temporarily can put it back.
 *
 * Every report goes through one hand-over pass (see {@link deliverQueued}): an exception isolated while a
 * Runtime operation is in progress is handed over once the outermost operation has finished its work, still
 * before it returns to its caller (also when it throws); one isolated with no operation in progress starts the
 * pass at once. Within a pass, reports and Property inspection deliveries are handed over one at a time, in the
 * order Core produced them, and the handler is never re-entered: what its own calls isolate is handed over
 * after it returns, behind what was already waiting. The handler therefore never runs while Core is evaluating,
 * checking or flushing (unless the host holds its own alien-signals batch, which is unsupported), and it may
 * read and write any Runtime. A `compute` exception that several subscriptions re-read is handed over once
 * per pass.
 *
 * A handler that throws breaks nothing: its exception is rethrown in a queued microtask, and the remaining
 * reports are still handed over. A report still queued when the handler is replaced goes to the new handler;
 * one still queued when the handler is removed is rethrown in a microtask. A handler whose handling keeps
 * causing new isolated exceptions is stopped by {@link MAX_HANDLER_CAUSED_DEPTH} and
 * {@link MAX_HANDLER_CAUSED_REPORTS}, and what its handling causes after the inspection delivery bound stopped a
 * pass is rethrown in a microtask too. These rethrows are the only microtasks Core queues while a handler is
 * set; in a host without `queueMicrotask` such a report is dropped, and nothing else is affected. One handler serves the
 * whole loaded Core module, every System, Runtime and `WidgetDocument` alike: it belongs to the host, and a
 * plugin or renderer library must not set it.
 */
export function setIsolatedErrorHandler(handler: IsolatedErrorHandler | null | undefined): IsolatedErrorHandler | null {
	if (handler !== null && handler !== undefined && typeof handler !== 'function')
		throw new TypeError(`setIsolatedErrorHandler() expects a function, null or undefined, got ${typeof handler}.`)
	const previous = isolatedErrorHandler
	isolatedErrorHandler = handler ?? null
	return previous
}

/**
 * Reports an exception isolated from the current operation through the host's error-reporting
 * boundary, outside the current alien-signals flush: to the handler when one is set (see
 * {@link handOverIsolatedException}), otherwise by a queued microtask rethrow.
 */
export function reportIsolatedException(error: unknown): void {
	if (isolatedErrorHandler !== null) {
		handOverIsolatedException(error, false)
		return
	}
	queueMicrotask(() => {
		throw error
	})
}

/**
 * Exception objects a subscription's tracked read, or a watcher's `on`, threw that are queued for reporting and not reported yet.
 * One failing Property is re-read by each of its subscriptions and by every dependent's, and each read
 * rethrows the one cached exception object; it is reported once per synchronous turn, not once per read.
 * With a handler set the turn is the hand-over pass: an exception handed over stays here until the pass ends
 * (see {@link readExceptionsHandedOver}).
 */
const queuedReadExceptions = new Set<unknown>()

/** Reports an exception a Property read of Core's own rethrew: a subscription's, or a watcher's `on`. */
export function reportTrackedReadException(error: unknown): void {
	// Only objects: two equal thrown primitives may be unrelated failures.
	if ((typeof error !== 'object' || error === null) && typeof error !== 'function') {
		reportIsolatedException(error)
		return
	}
	if (queuedReadExceptions.has(error))
		return
	if (isolatedErrorHandler !== null) {
		handOverIsolatedException(error, true)
		return
	}
	queuedReadExceptions.add(error)
	queueMicrotask(() => {
		queuedReadExceptions.delete(error)
		throw error
	})
}

/**
 * Invokes `listener(value)` with no active alien subscriber and no open callback (see `callbackScope`), so
 * neither its reads nor a dependency or `emit` callable it retained from a running Method reach into the
 * operation that notified it, restoring both afterward. A synchronous throw is isolated so it cannot escape
 * into the current alien-signals flush (see {@link reportIsolatedException}).
 */
export function invokeListenerIsolated<Value>(listener: (value: Value) => void, value: Value): void {
	const previousOwner = callbackScope.owner
	callbackScope.owner = null
	const previous = setActiveSub(undefined)
	try {
		listener(value)
	}
	catch (error) {
		reportIsolatedException(error)
	}
	finally {
		// The plain assignment first: it still runs when the stack is exhausted.
		callbackScope.owner = previousOwner
		setActiveSub(previous)
	}
}

/** Runs `read` with no active alien subscriber, so whatever it reads is not tracked by the caller. */
export function readUntracked<Value>(read: () => Value): Value {
	// The common case of a write, which reads the value it replaces.
	if (getActiveSub() === undefined)
		return read()
	const previous = setActiveSub(undefined)
	try {
		return read()
	}
	finally {
		setActiveSub(previous)
	}
}

/**
 * Whether `error` is an engine's call-stack exhaustion. Engines give it no dedicated type: V8,
 * JavaScriptCore, Hermes and QuickJS-ng throw a `RangeError` ("Maximum call stack size exceeded"),
 * SpiderMonkey an `InternalError` ("too much recursion"), QuickJS and XS a "stack overflow". The message is
 * the only signal, so an ordinary `RangeError` (an invalid date, array length, ...) never matches.
 */
export function isEngineStackOverflow(error: unknown): boolean {
	try {
		return (error instanceof RangeError || (error instanceof Error && error.name === 'InternalError'))
			&& /call stack|stack overflow|too much recursion/i.test(error.message)
	}
	catch {
		return false
	}
}

/**
 * Whether `error` is unwinding a runaway emit loop: the emit re-entrancy guard's
 * {@link WidgetSystemRuntimeReentrancyError}, or an engine stack overflow. These are the exceptions event
 * listener isolation does not swallow. Isolating one would make the emit retry its remaining listeners,
 * each of which runs into the same failure again — at every nesting level, which is exponential work.
 */
export function isEmitLoopError(error: unknown): boolean {
	return error instanceof WidgetSystemRuntimeReentrancyError || isEngineStackOverflow(error)
}

/**
 * {@link invokeListenerIsolated} for a synchronous semantic event listener and its argument tuple: no
 * reads leak into an enclosing Property/effect, and a throw is reported outside the emit instead of
 * aborting the emitting Method and the remaining listeners — unless it is unwinding a runaway emit loop
 * ({@link isEmitLoopError}), which is rethrown. Event delivery never runs inside an alien-signals flush, so
 * the rethrow cannot strand another subscriber's queued notification.
 */
export function invokeEventListenerIsolated(listener: (...args: readonly unknown[]) => void, args: readonly unknown[]): void {
	const previousOwner = callbackScope.owner
	callbackScope.owner = null
	const previous = setActiveSub(undefined)
	try {
		listener(...args)
	}
	catch (error) {
		if (isEmitLoopError(error))
			throw error
		reportIsolatedException(error)
	}
	finally {
		// The plain assignment first: it still runs when the stack is exhausted.
		callbackScope.owner = previousOwner
		setActiveSub(previous)
	}
}

/**
 * Nesting depth of the calls that can drive an `alien-signals` evaluation/flush and therefore have to be
 * back out of the reactive graph before a deferred propagation is safe to release: `RuntimeState`'s
 * `attemptSet`, `RuntimeMethod`'s `invoke`, `loadState`, `resetState` and the tracked read of a Property's
 * result computed. Purely local bookkeeping for {@link writeDeferringFlush}, not a semantic boundary of its own.
 */
let operationDepth = 0

/**
 * Whether the caller is outside everything of the Runtime and of the reactive graph: no Runtime operation in
 * progress, no open alien batch and no active subscriber. Only then does a read or a no-op write of a signal
 * have no side effect anyone could observe.
 */
export function isRuntimeIdle(): boolean {
	return operationDepth === 0 && getBatchDepth() === 0 && getActiveSub() === undefined
}

/**
 * alien-signals' batch depth when the outermost {@link runRuntimeOperation} frame was entered. Every batch
 * level opened inside that operation — a `RuntimeMethod` invocation's own batch, the batch of `loadState` or
 * `resetState`, and every level {@link writeDeferringFlush} opened — is above it.
 */
let entryBatchDepth = 0

/**
 * The batch depth that an outermost operation should have gone back to and did not: the host called with so little stack
 * left that nothing could be called to close the levels. Nothing in the realm would be notified again, so the next
 * outermost operation closes them, when it finds a batch open. `-1`: none.
 */
let unclosedBatchDepth = -1
/** Set by {@link closeBatches} when it throws what an effect threw, after it closed every level. */
let closedBeforeThrow = false

/** Closes the levels of {@link unclosedBatchDepth}. */
function closeForgottenBatches(): void {
	entryBatchDepth = unclosedBatchDepth
	unclosedBatchDepth = -1
	++operationDepth
	try {
		releaseBatches()
	}
	catch (error) {
		// Of an effect that does not belong to a Runtime, about an earlier call: this one goes on.
		reportIsolatedException(error)
	}
	finally {
		--operationDepth
	}
	closedBeforeThrow = false
}

/**
 * Listener deliveries requested while a Runtime operation was in progress (Property inspection completions,
 * and the isolated exceptions queued for the handler, see {@link handOverIsolatedException}), in request
 * order, each with its generation (see {@link MAX_DELIVERY_GENERATIONS}).
 *
 * A listener that runs while a Property evaluation, an alien-signals dirty check or a flush is in progress and
 * reads or writes the Runtime re-enters alien-signals@3.2.1 there, which it does not support: `checkDirty` has
 * no branch for a computed whose getter is running (`RecursedCheck`), treats it as clean and clears the
 * `Pending` flag of every reader between it and the read, which then stay clean with a stale value; a write
 * flushes a second time inside the first and can re-enter the running getter, whose older result then
 * overwrites the newer one; and an effect that is running is not queued again by a write its own run caused
 * (issue #198). Queued deliveries run once the outermost operation has left, after its deferred propagations
 * were released: nothing is evaluating, checking or flushing then.
 */
let queuedDeliveries: (() => void)[] = []
let queuedGenerations: number[] = []
/** How many deliveries after the first generation were queued, and the Properties they are about (see {@link MAX_CAUSED_DELIVERIES}). */
let causedDeliveries = 0
const causedSubjects = new Set<object>()
/** Whether {@link deliverQueued} is running: operations its listeners start queue their deliveries behind. */
let delivering = false
/** The generation of the delivery running now; `0` outside {@link deliverQueued}. */
let deliveryGeneration = 0

/**
 * How many generations of deliveries one outermost operation runs. A delivery queued by an operation that a
 * delivered listener started is one generation later than that listener's. A listener that keeps changing what
 * it observes (it writes, on every completion, a State its own Property depends on) would otherwise make the
 * outermost call loop until the values stop changing, or forever. Beyond the limit the remaining deliveries
 * are dropped and a `RangeError` is reported through the isolated-exception channel (not a coded error: it
 * reports a listener bug, like any exception an isolated listener throws). The reports queued for the handler
 * are not dropped with the deliveries (see {@link handOverAtDeliveryLimit}); a report that the handler's own
 * calls cause stays in the generation of the report the handler was handling, because the handler's feedback
 * has its own bounds ({@link MAX_HANDLER_CAUSED_DEPTH}, {@link MAX_HANDLER_CAUSED_REPORTS}). Internal, not
 * configurable.
 */
const MAX_DELIVERY_GENERATIONS = 100

/**
 * How many deliveries after the first generation one outermost operation runs, whatever their generation, before it also
 * has to have run at most {@link MAX_DELIVERY_GENERATIONS} for each Property they were about. The bound on generations
 * alone does not stop a listener that causes two completions for each one it receives: the generations stay short of
 * the limit while each has twice the deliveries of the one before. The first generation, which the host's own
 * operation caused, is not counted; and a listener that once changes what a very large number of Properties read is no
 * loop, however many completions that is.
 * Beyond it the run ends as at {@link MAX_DELIVERY_GENERATIONS}. Internal, not configurable; exported for the tests only.
 */
export const MAX_CAUSED_DELIVERIES = 100_000

/**
 * The same bound for the deliveries after the first generation that wait in the queue at one time: a loop in which each
 * delivery causes a hundred more would exhaust the memory before {@link MAX_CAUSED_DELIVERIES} have run. A waiting one
 * takes about 300 bytes. Internal, not configurable; exported for the tests only.
 */
export const MAX_WAITING_DELIVERIES = 300_000

/**
 * How many nodes {@link keepAboveInReach} may go through for an effect that is still running: an effect that depends on
 * much above the States that it writes would otherwise go through all of that for each of them. Then it waits until the
 * effect has ended. Only a write of a signal of the host can come before that, with no operation in between, and be missed.
 */
const MAX_WALK_CREDIT = 10_000
const WALK_CREDIT_PER_WRITE = 100

/**
 * `number` numbers the host's calls into the Runtime in which a subscription was notified. A subscription compares it with
 * the number it last counted in to restart its count of notifications (see {@link MAX_NOTIFICATIONS_PER_CALL}).
 * Realm-wide, like {@link operationDepth}.
 *
 * It is advanced when such a call ends, not when a call starts, so that an operation in which nothing is
 * notified (a cached read, a write nobody observes) executes nothing for it: the first notification a
 * subscription counts in a call sets `hasWork`, and the outermost operation's exit, which tests that
 * flag already, advances the number in {@link finishHostCall}. A call ends when its outermost operation leaves
 * outside the queued-delivery drain, after the drain: the operations that the listeners of a queued delivery
 * start are outermost too, but they run before the host's call returns, on its behalf, so they keep its number.
 * A hand-over pass of the isolated-error handler that starts while no operation is in progress is a call of its
 * own and advances it too (see {@link handOverIsolatedException}); one that runs at the end of an operation
 * belongs to that call.
 * It starts at `1`, above every value a subscription stores before its first count (see
 * {@link createTrackedSubscription}).
 *
 * `hasWork` says whether the call in progress has anything to finish when its outermost operation leaves (see
 * {@link finishHostCall}): deliveries in `queuedDeliveries`, or something that compared `number` and has to find
 * another one in the next call (a subscription that counted a notification, a Property whose evaluation overflowed the
 * engine stack). One flag for all, so that the check every outermost operation makes when it leaves is one load and one
 * test while there is none, the common case. Fields rather than functions, for a reader that has no stack left for a call.
 *
 * `round` numbers the stretches of all calls between which an engine stack overflow that a Property caches is evaluated
 * again (see {@link beginOverflowRound}), and `threw` says whether a Property's evaluation threw since the last one began.
 * `idleRounds` counts those that began in this call since a State changed.
 *
 * `changes` counts the changed States of all Runtimes, and `reevaluations` the overflows that were evaluated again, from
 * the start (see {@link createTrackedSubscription}).
 *
 * `unheard` lists the Runtimes that the call wrote and in which an evaluation overflowed since (a list through
 * `nextUnheard`, see {@link retryUnheard}), `hasNewUnheard` says whether that happened since the last marking, `evaluateAgain` is the function of `./property`
 * that {@link retryUnheard} uses, set with `unheard` (importing it there would be circular), `innerRounds` counts the rounds of {@link releaseLeftovers} in the
 * call `innerRoundsIn` that were about a Runtime created during an evaluation (see `countInnerRound` in `./overflow`), `recovered` the Properties of {@link tellOfRecovered}, and `reread` those whose
 * overflow a read evaluated again, which marks what depends on them (see {@link keepAboveInReach}; `rereadInEffect`: while an effect ran), as do the States `written` by an effect or a computed of the host, `writer` last (when that is not known, `writerVersion` stands for it). `keptFor` is
 * the effect for which a write of another one called {@link keepInReach} last, and `keptVersion` in which run of it. `hasLeftover`
 * says whether one of them has something for {@link releaseLeftovers}: one flag for all, since every outermost operation
 * tests it. `isFlushEvaluation` and `isInHostComputed` say that a flush now could do harm (see {@link runFlushEvaluation} and
 * `isBelowEvaluating` in `./overflow`).
 */
export const hostCall = {
	hasWork: false,
	number: 1,
	round: 0,
	threw: false,
	reevaluated: false,
	idleRounds: 0,
	evaluating: 0,
	reader: undefined as object | undefined,
	changes: 0,
	overflows: 0,
	recoveries: 0,
	reevaluations: 0,
	hasLeftover: false,
	unheard: null as RuntimeContext | null,
	hasNewUnheard: false,
	innerRounds: 0,
	innerRoundsIn: 0,
	evaluateAgain: null as ((p: ThrownProperty) => void) | null,
	recovered: null as ThrownProperty[] | null,
	reread: null as ThrownProperty[] | null,
	rereadInEffect: false,
	written: null as Set<StatePrimitive> | null,
	writer: undefined as object | undefined,
	writerVersion: 0,
	keptFor: undefined as object | undefined,
	keptVersion: 0,
	walkCredit: MAX_WALK_CREDIT,
	isFlushEvaluation: false,
	isInHostComputed: false,
}

/**
 * How many rounds may begin in one host call while no State changes. Without a bound, Properties that overflow and
 * invoke Methods, or are read by the listener of a diagnostic such a Method commits, could evaluate one another again
 * for ever. More subscribers than this that each overflow a Property in their own recursion, and write nothing, are not
 * to be expected.
 */
const MAX_IDLE_OVERFLOW_ROUNDS = 100

/**
 * Called before watchers and subscribers see what an operation wrote, and between two of them. When a Property
 * overflowed the engine stack meanwhile, that may have been deep in a recursion (of the operation's Method, a State
 * inspection listener, the watcher or subscriber before), and the next one would miss the write if it were given the
 * overflow. So a read evaluates it again from here on (`isStaleOverflow` in `./property`).
 *
 * Not where a nested operation ends, which can be at the bottom of such a recursion: evaluating there again only
 * overflows alien-signals' own bookkeeping. Never while a Property is being evaluated, also when its `compute` creates or
 * drives another Runtime: that evaluation would evaluate what it reads again for as long as it overflows.
 */
export function beginOverflowRound(): void {
	if (!hostCall.threw || hostCall.evaluating !== 0)
		return
	if (hostCall.idleRounds >= MAX_IDLE_OVERFLOW_ROUNDS)
		return
	if (hostCall.reevaluated) {
		++hostCall.idleRounds
		hostCall.reevaluated = false
	}
	++hostCall.round
	hostCall.threw = false
}

/**
 * How many times one subscription's listener is notified within one host call into the Runtime, the deliveries
 * that call queues included (see {@link hostCall}). Listeners that keep changing what they observe (a
 * self-normaliser that writes a fresh copy while something else reads the member, two listeners mirroring each
 * other's objects, a diverging pair) would otherwise make that call loop forever: the loop runs inside
 * alien-signals' flush, iteratively, so nothing else bounds it. Beyond the limit the listener is not called again
 * until the call returns, and one `RangeError` naming what the subscription observes is reported through the
 * isolated-exception channel (not a coded error: it reports a listener bug, like any exception an isolated
 * listener throws). High enough that a converging cascade of listeners does not reach it (it takes thousands of
 * listener steps in one call), low enough that a loop reaches it within milliseconds. Counted separately from
 * {@link MAX_DELIVERY_GENERATIONS}: an inspection delivery round is not a subscriber notification. It must stay
 * well above it, because a loop that runs through delivery rounds notifies a subscriber once per round, and
 * stopping and reporting that loop is the delivery bound's job. Internal, not configurable; exported for the tests only.
 */
export const MAX_NOTIFICATIONS_PER_CALL = 10_000

/**
 * What a subscription observes, for the limit's report: `"State"`/`"Property"` and `"the diagnostics of
 * State"`/`"of Property"`/`"of Method"` with the member's own primitive parameters as the owner, `"the
 * diagnostics of widget"` with the widget id as the owner. Static strings, so a subscription stores no message.
 */
export type SubscriptionSubject
	= | 'State'
		| 'the inspection of State'
		| 'Property'
		| 'the diagnostics of State'
		| 'the diagnostics of Property'
		| 'the diagnostics of Method'
		| 'the diagnostics of widget'

/**
 * Who the observed member belongs to, for the limit's report: an object the caller already holds (a primitive's
 * parameters, which name the widget and the member) or a widget id, so that a subscription keeps one reference
 * and the report's text is built only when the limit is reached.
 */
export type SubscriptionOwner
	= | { readonly widgetId: string, readonly key: string }
		| { readonly widgetId: string, readonly name: string }
		| string

/** Reports that a subscription reached {@link MAX_NOTIFICATIONS_PER_CALL}; `observed` names what it observes. */
function reportNotificationLimit(observed: string): void {
	reportIsolatedException(new RangeError(`The subscription to ${observed} was notified ${MAX_NOTIFICATIONS_PER_CALL} times within one call into the Runtime, so its listener is not called again until that call returns. The usual cause is listeners that keep writing what one another observe.`))
}

/** Reports the limit for a listener that is not a tracked subscription, see {@link reportNotificationLimit}. */
export function reportListenerLimit(subject: SubscriptionSubject, owner: SubscriptionOwner): void {
	reportNotificationLimit(describeSubscription(subject, owner))
}

function describeSubscription(subject: SubscriptionSubject, owner: SubscriptionOwner): string {
	if (typeof owner === 'string')
		return `${subject} "${owner}"`
	return `${subject} "${'key' in owner ? owner.key : owner.name}" of widget "${owner.widgetId}"`
}

/** Whether no Runtime operation is in progress, as when alien-signals flushes what a write of a host's signal reaches. */
export function isOutsideOperation(): boolean {
	return operationDepth === 0
}

/** alien-signals@3.2.1 `ReactiveFlags.Recursed`: a write is passed on although the node is stale already. */
const ALIEN_RECURSED = 8

/** alien-signals@3.2.1 `ReactiveFlags.Dirty | ReactiveFlags.Pending`. */
const ALIEN_STALE = 16 | 32

/**
 * Closes every batch level opened inside the outermost Runtime operation, letting alien-signals flush the
 * notifications it already queued.
 *
 * In normal operation the only levels still open here are the ones {@link writeDeferringFlush} opened, the ones
 * nested Method invocations left open ({@link endBatchDeferringFlush}) and the ones nested writes opened
 * ({@link runRuntimeWrite}): every other level is closed by its own `endBatch()` in a `finally`.
 * But that `finally` cannot be relied
 * on when runaway recursion (a valid Method <-> Method cycle) exhausts the engine's stack: the deepest
 * frames' `endBatch()` calls themselves overflow and never decrement. Draining to the depth recorded on
 * entry, rather than counting the levels this module opened, closes those leaked levels too, so a
 * `RangeError` can never leave the realm permanently batched.
 *
 * The loop condition is re-tested after every `endBatch()`: that flush can run an effect whose Property
 * recompute commits its own diagnostic snapshot, which opens a fresh level this same drain must then close.
 * Runtime subscriptions never throw out of a flush (listener and tracked-read exceptions are isolated),
 * but any other alien effect sharing the realm can; such a throw must not leave alien-signals permanently
 * batched (every later flush in the realm would be silently suspended), so the remaining levels are
 * closed before the throw is rethrown.
 *
 * Then the same once more for what {@link retryUnheard} and {@link tellOfRecovered} mark, if anything is listed.
 */
function releaseBatches(): void {
	if (getBatchDepth() > entryBatchDepth)
		closeBatches()
	if (hostCall.hasLeftover && !hostCall.isFlushEvaluation)
		releaseLeftovers()
}

/**
 * Runs the evaluation of a Property that alien-signals starts outside every operation, in the flush for a changed signal
 * of the host, as an operation. It opens no batch, whose end would run the other effects of that flush now (see
 * {@link writeDiagnostics}): the effects that depend on an overflow from before that is evaluated again here hear of it at the end of a later operation.
 */
export function runFlushEvaluation<Result>(evaluate: () => Result): Result {
	hostCall.isFlushEvaluation = true
	try {
		return runRuntimeOperation(evaluate)
	}
	finally {
		hostCall.isFlushEvaluation = false
	}
}

/** What reads in the outermost operation: also what a Property's boundary read has set aside (`hostCall.reader`). */
function runningReader(): AlienNode | undefined {
	return (hostCall.reader ?? getActiveSub()) as AlienNode | undefined
}

function closeBatches(): void {
	while (getBatchDepth() > entryBatchDepth) {
		beginOverflowRound()
		try {
			endBatch()
		}
		catch (error) {
			releaseBatches()
			closedBeforeThrow = true
			throw error
		}
	}
}

/** Apart from {@link releaseBatches}, which every read runs and which stays small enough for the engine to inline. */
function releaseLeftovers(): void {
	// A later operation does it then.
	if (hostCall.isInHostComputed && isBelowEvaluating([...hostCall.recovered ?? [], ...hostCall.reread ?? []]))
		return
	const reader = runningReader()
	let marked: Set<ThrownProperty> | null | undefined
	while (hostCall.hasLeftover) {
		hostCall.hasLeftover = false
		// Only States that were written: nothing to evaluate or to tell, and a batch would run the other effects of a flush now.
		if (hostCall.unheard === null && hostCall.recovered === null && hostCall.reread === null)
			break
		const { unheard } = hostCall
		const remarks = unheard?.remarks
		startBatch()
		try {
			if (marked === undefined) {
				// Set already when there is no stack left to find out: what goes on must come to an end.
				marked = new Set()
				marked = createMarked(reader !== undefined || hostCall.written !== null)
			}
			// What it evaluates can catch another overflow of this call, which is not known to depend on it yet.
			beginOverflowRound()
			countInnerRound()
			retryUnheard(marked)
			tellOfRecovered(marked)
			if (hostCall.rereadInEffect)
				marked ??= new Set()
			for (const p of hostCall.reread ?? [])
				marked?.add(p)
			hostCall.reread = null
			hostCall.rereadInEffect = false
		}
		catch {
			// The host left no stack for it: they stay unheard. The level just opened must be closed all the same.
			hostCall.hasLeftover = hostCall.unheard !== null
			hostCall.reread = null
			hostCall.rereadInEffect = false
			// Not even for the first of them: another round would fail in the same way, without end. They stay as they are until the next write, or until something reads them.
			if (unheard !== null && hostCall.unheard === unheard && unheard.remarks === remarks) {
				closeBatches()
				return
			}
		}
		closeBatches()
	}
	const { written } = hostCall
	if (written !== null && !marked && reader !== undefined && reader === hostCall.writer) {
		hostCall.walkCredit = Math.min(hostCall.walkCredit + WALK_CREDIT_PER_WRITE, MAX_WALK_CREDIT)
		if (hostCall.walkCredit <= 0) {
			// The next operation does it when another effect runs then, and the next write by another one does it first.
			hostCall.hasLeftover = true
			return
		}
	}
	hostCall.written = null
	hostCall.writer = undefined
	hostCall.keptFor = undefined
	if (marked || written !== null) {
		try {
			hostCall.walkCredit -= keepAboveInReach(marked ?? null, written)
		}
		catch {
			// No stack left for that either.
		}
	}
}

/**
 * Tracks one nesting level of the calls that can drive an evaluation, and closes every batch level opened
 * inside it (see {@link releaseBatches}) once the outermost level is leaving.
 *
 * The release runs while the depth is still `1`, so a listener that the release's own flush invokes and
 * that re-enters the Runtime cannot re-enter the drain loop. The decrement is unconditional: a throw
 * inside the release's flush must not leave the depth pinned above `0`, or every later call would look
 * nested and no release would ever run again. Both depth updates are plain expressions, never calls, so
 * they still run when the stack is exhausted.
 *
 * `fn` receives `argument`, so a hot path passes a function that already exists together with its
 * argument instead of allocating a closure per call.
 *
 * Reads, Method invocations and subscriptions use this entry; State writes use {@link runRuntimeWrite}, which
 * differs only on a nested entry, so that this one executes nothing for a feature only writes need.
 */
export function runRuntimeOperation<Result, Argument = undefined>(fn: (argument: Argument) => Result, argument?: Argument): Result {
	if (operationDepth === 0) {
		entryBatchDepth = getBatchDepth()
		if (entryBatchDepth !== 0 && unclosedBatchDepth !== -1)
			closeForgottenBatches()
	}
	++operationDepth
	try {
		return fn(argument as Argument)
	}
	finally {
		if (operationDepth === 1) {
			let isReleased = false
			try {
				releaseBatches()
				isReleased = true
			}
			finally {
				// Plain statements: there may be no stack left for a call.
				if (!isReleased) {
					if (!closedBeforeThrow)
						unclosedBatchDepth = entryBatchDepth
					closedBeforeThrow = false
				}
				--operationDepth
				// Only the outermost frame looks at what the host call has to finish, through a flag that is false
				// while there is nothing (always, when no inspection listener is registered and nobody was notified).
				// In this `finally`, so the queued deliveries also run when `fn` or the release threw (an effect that
				// does not belong to a Runtime can throw out of the release's flush); `finishHostCall` itself never
				// throws, so that exception still reaches the caller.
				if (hostCall.hasWork && !delivering) {
					try {
						finishHostCall()
					}
					finally {
						// Still set when there was no stack left to call it (not covered by a deterministic test): the next call
						// is another one all the same.
						if (hostCall.hasWork)
							++hostCall.number
					}
				}
			}
		}
		else {
			--operationDepth
		}
	}
}

/**
 * {@link runRuntimeOperation} for a function of two arguments: a boundary Property read passes its Property and the
 * subscriber it took over. A separate entry rather than a second parameter of {@link runRuntimeOperation}, which a
 * Property's own dependency read calls once per nesting level of a deep first read, so that its frame keeps one
 * argument slot; and a copy of its body rather than a call to it, so that no frame is added. Keep the two bodies
 * identical apart from the second argument.
 */
export function runRuntimeOperationWith<Result, Argument, Argument2>(fn: (argument: Argument, argument2: Argument2) => Result, argument: Argument, argument2: Argument2): Result {
	if (operationDepth === 0) {
		entryBatchDepth = getBatchDepth()
		if (entryBatchDepth !== 0 && unclosedBatchDepth !== -1)
			closeForgottenBatches()
	}
	++operationDepth
	try {
		return fn(argument, argument2)
	}
	finally {
		if (operationDepth === 1) {
			let isReleased = false
			try {
				releaseBatches()
				isReleased = true
			}
			finally {
				// Plain statements: there may be no stack left for a call.
				if (!isReleased) {
					if (!closedBeforeThrow)
						unclosedBatchDepth = entryBatchDepth
					closedBeforeThrow = false
				}
				--operationDepth
				if (hostCall.hasWork && !delivering) {
					try {
						finishHostCall()
					}
					finally {
						// Still set when there was no stack left to call it (not covered by a deterministic test): the next call
						// is another one all the same.
						if (hostCall.hasWork)
							++hostCall.number
					}
				}
			}
		}
		else {
			--operationDepth
		}
	}
}

/**
 * {@link runRuntimeOperation} for an operation that writes State (`RuntimeState`'s `attemptSet`,
 * `loadState()`, both `resetState()`s). It executes the same statements, except that when it is entered while another operation is
 * in progress (a listener the enclosing operation's flush invokes, say) with no batch level open, it opens one,
 * which the outermost frame's release closes: its writes never flush on their own, like a nested Method
 * invocation's (see {@link endBatchDeferringFlush}). Flushing them there would run the effects they queue inside
 * the flush that is running the listener's own effect, and alien-signals does not queue an effect again for a
 * write made while that effect runs, so a subscriber whose value the write changes could miss it. Not while a
 * `compute` runs, where `writeStateValue` opens the level only for a State that has subscribers.
 *
 * A separate entry rather than a parameter of {@link runRuntimeOperation}, so that a read, outermost or nested,
 * executes nothing for this; and a copy of its body rather than a call to it, so that an outermost write executes
 * exactly what it did before. Keep the two bodies identical apart from the entries and the second argument,
 * which lets a State write pass its State and its candidate to a function that already exists. An outermost write
 * notifies when it writes, so its overflow round begins on entry: one that the listener of a queued delivery makes
 * belongs to a call in which Properties may have overflowed already.
 */
export function runRuntimeWrite<Result, Argument = undefined, Argument2 = undefined>(fn: (argument: Argument, argument2: Argument2) => Result, argument?: Argument, argument2?: Argument2): Result {
	// The nested case first: then the outermost case executes the same bytecodes as `runRuntimeOperation`'s, with
	// no jump over the other branch.
	if (operationDepth !== 0) {
		if (getBatchDepth() === 0 && hostCall.evaluating === 0)
			startBatch()
	}
	else {
		entryBatchDepth = getBatchDepth()
		if (entryBatchDepth !== 0 && unclosedBatchDepth !== -1)
			closeForgottenBatches()
		if (hostCall.threw)
			beginOverflowRound()
	}
	++operationDepth
	try {
		return fn(argument as Argument, argument2 as Argument2)
	}
	finally {
		if (operationDepth === 1) {
			let isReleased = false
			try {
				releaseBatches()
				isReleased = true
			}
			finally {
				// Plain statements: there may be no stack left for a call.
				if (!isReleased) {
					if (!closedBeforeThrow)
						unclosedBatchDepth = entryBatchDepth
					closedBeforeThrow = false
				}
				--operationDepth
				if (hostCall.hasWork && !delivering) {
					try {
						finishHostCall()
					}
					finally {
						// Still set when there was no stack left to call it (not covered by a deterministic test): the next call
						// is another one all the same.
						if (hostCall.hasWork)
							++hostCall.number
					}
				}
			}
		}
		else {
			--operationDepth
		}
	}
}

/**
 * Runs `deliver` now when no Runtime operation is in progress, otherwise once the outermost one has left
 * (still synchronously, before it returns to its caller), after the deliveries requested before it. `deliver`
 * must not throw: it invokes listeners through {@link invokeListenerIsolated}. `subject` is the Property it is about.
 */
export function deliverWhenIdle(deliver: () => void, subject: object): void {
	if (operationDepth === 0 && !delivering) {
		deliver()
		return
	}
	queuedDeliveries.push(deliver)
	enqueueGeneration(deliveryGeneration + 1, subject)
	hostCall.hasWork = true
}

/** Records the generation of the delivery queued last; `subject` is the Property it is about, `null` for a report. */
function enqueueGeneration(generation: number, subject: object | null): void {
	queuedGenerations.push(generation)
	if (generation > 1) {
		++causedDeliveries
		if (subject !== null)
			causedSubjects.add(subject)
	}
}

/** The effect of the subscription that {@link openSubscription} creates, until it is told something, or that returns or its call delivers what it queued. */
let opening: object | null = null

/**
 * Finishes the host call whose outermost operation is leaving: runs the deliveries it queued (see
 * {@link deliverQueued}), then advances {@link hostCall}, so the notifications of those deliveries count in this
 * call and the next call starts every count from zero. The advance is in a `finally` of plain statements, so it
 * happens even when the drain throws (only an exhausted engine stack can make it throw).
 */
function finishHostCall(): void {
	// No evaluation is in progress any more, but one that had no stack left at its end may still be counted.
	hostCall.evaluating = 0
	try {
		if (queuedDeliveries.length > 0) {
			// What a listener calls is an operation of its own.
			hostCall.isFlushEvaluation = false
			// What a listener changes is news for a subscription that this call created, too.
			opening = null
			deliverQueued()
		}
	}
	finally {
		hostCall.hasWork = false
		hostCall.idleRounds = 0
		++hostCall.number
	}
}

/**
 * The causal depth of the report the handler is handling now, or `-1` while it is not running. Every hand-over
 * happens inside {@link deliverQueued}, so the handler is never re-entered: one value is enough. A report
 * isolated while the handler runs was caused by its handling of this report, one level deeper.
 */
let handlingDepth = -1
/** Whether the running pass of {@link deliverQueued} handed a report over: its end then resets the state below. */
let handOverPassDirty = false
/** Read exceptions handed over in the running pass: they stay in {@link queuedReadExceptions} until it ends. */
let readExceptionsHandedOver: unknown[] = []
/** Reports caused by the handler's handling (depth above `0`) handed over in the running pass. */
let handlerCausedReports = 0
/** Whether the running pass already handed the handler the `RangeError` of each bound below. */
let depthBoundReported = false
let totalBoundReported = false

/**
 * How long a chain of reports, each caused by the handler's handling of the previous one, is handed back to the
 * handler within one pass. A handler that keeps causing what it handles (on every report it writes a State whose
 * subscriber throws) would otherwise make the host's call loop forever. Independent reports are not counted: a
 * call in which 150 listeners throw and the handler causes one new exception for each hands all 300 over.
 * Beyond the limit the handler is handed one `RangeError`, and the exceptions further down that chain are
 * rethrown in a microtask. Internal, not configurable; exported for the tests only.
 */
export const MAX_HANDLER_CAUSED_DEPTH = 100

/**
 * How many reports caused by the handler's handling are handed over within one pass, whatever their depth. The
 * depth bound alone does not stop a handler whose handling of each report causes two new ones: the chains stay
 * short of the limit while their number doubles at every level. Far above anything a converging handler
 * causes. Beyond it the handler is handed one `RangeError`, and the reports its handling causes later in that
 * pass are rethrown in a microtask. Internal, not configurable; exported for the tests only.
 */
export const MAX_HANDLER_CAUSED_REPORTS = 10_000

/**
 * Runs every queued delivery in order, including those queued by the operations the delivered listeners start
 * (each of those operations is outermost while it runs, so it releases its own deferred propagations), up to
 * {@link MAX_DELIVERY_GENERATIONS} generations and {@link MAX_CAUSED_DELIVERIES} deliveries caused by deliveries. This is also the one hand-over pass of the isolated-error handler
 * (see {@link handOverIsolatedException}).
 */
function deliverQueued(): void {
	delivering = true
	let ran = 0
	try {
		for (let index = 0; index < queuedDeliveries.length; index++) {
			deliveryGeneration = queuedGenerations[index]!
			if (deliveryGeneration > MAX_DELIVERY_GENERATIONS) {
				handOverAtDeliveryLimit(index, `for more than ${MAX_DELIVERY_GENERATIONS} rounds`)
				break
			}
			if (deliveryGeneration > 1) {
				const allowed = MAX_DELIVERY_GENERATIONS * causedSubjects.size
				const waiting = causedDeliveries - ran
				if (++ran > MAX_CAUSED_DELIVERIES && ran > allowed) {
					handOverAtDeliveryLimit(index, `and caused more than ${MAX_CAUSED_DELIVERIES} further notifications`)
					break
				}
				if (waiting > MAX_WAITING_DELIVERIES && waiting > allowed) {
					handOverAtDeliveryLimit(index, `until more than ${MAX_WAITING_DELIVERIES} notifications were waiting`)
					break
				}
			}
			queuedDeliveries[index]!()
		}
	}
	finally {
		queuedDeliveries = []
		queuedGenerations = []
		if (causedDeliveries > 0) {
			causedDeliveries = 0
			causedSubjects.clear()
		}
		deliveryGeneration = 0
		delivering = false
		if (handOverPassDirty)
			endHandOverPass()
	}
}

function endHandOverPass(): void {
	handOverPassDirty = false
	for (const error of readExceptionsHandedOver)
		queuedReadExceptions.delete(error)
	readExceptionsHandedOver = []
	handlerCausedReports = 0
	depthBoundReported = false
	totalBoundReported = false
}

/** An isolated exception waiting in the delivery queue for the handler. */
interface QueuedReport {
	readonly error: unknown
	/** Whether it is in {@link queuedReadExceptions} until the pass that hands it over ends. */
	readonly readException: boolean
	/** `0`, or one more than the depth of the report whose handling caused it (see {@link MAX_HANDLER_CAUSED_DEPTH}). */
	readonly depth: number
}

/** The queued delivery of each report, so the delivery bound can tell reports apart from inspection deliveries. */
const queuedReports = new WeakMap<() => void, QueuedReport>()

/**
 * Ends a delivery run that reached {@link MAX_DELIVERY_GENERATIONS} or {@link MAX_CAUSED_DELIVERIES} (`reached` says which) at `from`. The inspection deliveries from
 * there on are dropped; the reports among them are still handed over, in order, and then the `RangeError` that
 * reports the bound. An exception isolated by what the handler does meanwhile is not handed to it in this call
 * (that could go on forever): it is rethrown in a microtask, like an exception the handler throws.
 */
function handOverAtDeliveryLimit(from: number, reached: string): void {
	const end = queuedDeliveries.length
	for (let index = from; index < end; index++) {
		const report = queuedReports.get(queuedDeliveries[index]!)
		if (report !== undefined)
			handOverQueuedReport(report)
	}
	const handler = isolatedErrorHandler
	const limitError = new RangeError(`Inspection listeners kept changing what they observe ${reached} within one Runtime call; the remaining inspection notifications of that call were dropped.`)
	// Not `reportIsolatedException`: a delivery run is in progress, so it would queue the report behind the
	// deliveries this run is dropping.
	if (handler === null) {
		queueMicrotask(() => {
			throw limitError
		})
	}
	else {
		callIsolatedErrorHandler(handler, limitError, 0)
	}
	for (let index = end; index < queuedDeliveries.length; index++) {
		const report = queuedReports.get(queuedDeliveries[index]!)
		if (report !== undefined)
			fallBack(report)
	}
}

/**
 * Queues `error` for the handler behind the deliveries already waiting, exactly like {@link deliverWhenIdle},
 * and starts the pass at once when no Runtime operation is in progress and none is running: otherwise the
 * outermost operation's existing exit check, or the running pass, hands it over.
 */
function handOverIsolatedException(error: unknown, readException: boolean): void {
	const depth = handlingDepth < 0 ? 0 : handlingDepth + 1
	if (readException)
		queuedReadExceptions.add(error)
	const report: QueuedReport = { error, readException, depth }
	const deliver = (): void => handOverQueuedReport(report)
	queuedReports.set(deliver, report)
	queuedDeliveries.push(deliver)
	// A report the handler's handling caused stays in the round being delivered: the handler's feedback is
	// bounded by `MAX_HANDLER_CAUSED_DEPTH` and `MAX_HANDLER_CAUSED_REPORTS`, not by `MAX_DELIVERY_GENERATIONS`.
	enqueueGeneration(depth === 0 ? deliveryGeneration + 1 : deliveryGeneration, null)
	hostCall.hasWork = true
	// With no operation in progress the pass is a host call of its own: `finishHostCall` runs it and then
	// advances `hostCall.number`, so what the handler's own calls notify is counted apart from the host's other calls.
	if (operationDepth === 0 && !delivering)
		finishHostCall()
}

/** Hands a queued report to the handler that is set now, or rethrows it in a microtask when none is. */
function handOverQueuedReport(report: QueuedReport): void {
	const handler = isolatedErrorHandler
	if (handler === null) {
		fallBack(report)
		return
	}
	handOverPassDirty = true
	if (report.readException)
		readExceptionsHandedOver.push(report.error)
	const depth = report.depth
	if (depth > MAX_HANDLER_CAUSED_DEPTH) {
		if (!depthBoundReported) {
			depthBoundReported = true
			callIsolatedErrorHandler(handler, new RangeError(`The isolated-error handler caused a new isolated exception while handling the previous one ${MAX_HANDLER_CAUSED_DEPTH} times in a row within one Runtime call; the exceptions further down that chain are rethrown in a microtask instead of being handed to it.`), depth)
		}
		fallBack(report)
		return
	}
	if (depth > 0 && ++handlerCausedReports > MAX_HANDLER_CAUSED_REPORTS) {
		if (!totalBoundReported) {
			totalBoundReported = true
			callIsolatedErrorHandler(handler, new RangeError(`The isolated-error handler caused more than ${MAX_HANDLER_CAUSED_REPORTS} new isolated exceptions while handling others within one Runtime call; the ones it causes later in that call are rethrown in a microtask instead of being handed to it.`), depth)
		}
		fallBack(report)
		return
	}
	callIsolatedErrorHandler(handler, report.error, depth)
}

/** Rethrows a report the handler does not take in a microtask; it leaves the de-duplication set when the pass ends. */
function fallBack(report: QueuedReport): void {
	handOverPassDirty = true
	if (report.readException)
		readExceptionsHandedOver.push(report.error)
	rethrowInMicrotask(report.error)
}

/**
 * Calls the handler with no active alien subscriber (see {@link invokeListenerIsolated}), recording the depth of
 * the report it handles; its own exception goes to a microtask rethrow, never back to it.
 */
function callIsolatedErrorHandler(handler: IsolatedErrorHandler, error: unknown, depth: number): void {
	const previous = setActiveSub(undefined)
	handlingDepth = depth
	try {
		handler(error)
	}
	catch (handlerError) {
		rethrowInMicrotask(handlerError)
	}
	finally {
		handlingDepth = -1
		setActiveSub(previous)
	}
}

/**
 * The fallback channel while a handler is set. It never throws: in a host without `queueMicrotask` the report is
 * dropped, and the pass, the host's call and every other report go on as if it had been queued.
 */
function rethrowInMicrotask(error: unknown): void {
	try {
		queueMicrotask(() => {
			throw error
		})
	}
	catch {
		// No microtask channel: this one report is lost (documented under "Host requirements").
	}
}

/**
 * Performs a signal write whose propagation must not be flushed while a computed may still be
 * mid-evaluation, by holding an alien batch open until the outermost {@link runRuntimeOperation} frame on
 * the stack is leaving — i.e. until nothing that could still be evaluating remains.
 *
 * Why this is required in pinned alien-signals@3.2.1 (`esm/index.mjs` / `esm/system.mjs`):
 *
 * - `signalOper` ends a changed write with `propagate(subs, ...)` followed by `if (!batchDepth) flush()`.
 *   A write performed from inside a computed's own evaluator therefore starts a *nested* flush that runs
 *   the effects the outer propagation had already queued — while the computed that queued them is still
 *   mid-`updateComputed`.
 * - `updateComputed` sets `c.flags = 1 | 4` (`Mutable | RecursedCheck`) and only assigns
 *   `c.value = c.getter(...)` after the getter returns, so during that window the computed carries
 *   neither `Dirty` (16) nor `Pending` (32) and still holds its previous value.
 * - `checkDirty` has no `RecursedCheck` branch: a queued effect whose dependency chain passes through
 *   that computed hits none of its `(1 | 16)` / `(1 | 32)` cases, concludes `dirty === false`, and then
 *   clears its own intermediate's `Pending` flag (`sub.flags &= ~32`). The intermediate is now marked
 *   clean while still holding a stale cached value, so the later `shallowPropagate` — which only
 *   upgrades subscribers that are still `Pending` — skips it for good: the effect never runs again and
 *   even an untracked `.get()` returns the stale cache.
 *
 * Keeping `batchDepth > 0` for the write removes the nested flush entirely: `propagate` still marks and
 * queues every watcher through alien-signals' own bookkeeping, and the queue is drained later — by the
 * flush that is already running (it re-reads the shared queue length) or by
 * {@link runRuntimeOperation}'s release. Nothing here re-implements propagation, ordering or dedupe.
 *
 * The write itself is unconditional and immediate, so a snapshot is committed exactly where it was
 * before: `pendingValue` is written synchronously and every later read commits it (`signalOper`'s read
 * path runs `updateSignal` when the signal is `Dirty`), which keeps "the snapshot is committed by the
 * time the operation's `ExecutionResult` is observable" true. Only the *notification* moves — never past
 * the end of the operation that produced it.
 *
 * One consequence of using an alien batch as the deferral mechanism, rather than a normative rule about
 * Runtime operations: while a level is open, alien-signals coalesces as it does inside any batch, so two
 * writes to the *same* signal before the release notify its subscribers once, with the final value. This
 * is not a new Runtime semantic — it is the ordinary behavior of the batching alien-signals already owns,
 * already observable inside `RuntimeMethod.invoke`'s batch. Every actual completed recompute still
 * notifies each of its own subscribers exactly once; alien-signals, not this module, decides which
 * recomputes happen.
 */
export function writeDeferringFlush(write: () => void): void {
	if (operationDepth === 0) {
		// No Runtime operation is in flight, so no computed can be mid-evaluation and there is nothing to
		// protect: let the write flush immediately, exactly like any other top-level write.
		write()
		return
	}

	startBatch()
	write()
}

/**
 * {@link writeDeferringFlush} for the diagnostics of a Property, a Method or a watcher, without a batch level while nothing
 * observes what is written, `diagnostics` and the Runtime's `diagnosticsRevision`: such a write flushes nothing. When a signal
 * of the host has changed, the outermost operation can be the evaluation of one Property in the middle of a flush. Closing a
 * level there runs the other effects of that flush, which take the Property above for unchanged and keep the old value for good.
 */
export function writeDiagnostics(context: RuntimeContext, diagnostics: () => unknown, write: () => void): void {
	if (context.areDiagnosticsObserved && (hasSubscriber(diagnostics) || (context.diagnosticsRevision !== null && hasSubscriber(context.diagnosticsRevision))))
		writeDeferringFlush(write)
	else
		write()
}

/** The nodes of the signals that {@link hasSubscriber} was asked about. */
const signalNodes = new WeakMap<() => unknown, AlienNode>()

/** See {@link nodeOfSignal}, which reads the signal the first time. */
export function knownNodeOf(signal: () => unknown): AlienNode {
	let node = signalNodes.get(signal)
	if (node === undefined) {
		node = nodeOfSignal(signal) as AlienNode
		signalNodes.set(signal, node)
	}
	return node
}

export function hasSubscriber(signal: () => unknown): boolean {
	return knownNodeOf(signal).subs !== undefined
}

/** Called before diagnostics are read, for {@link writeDiagnostics}: until something has observed any, nothing does. */
export function noteDiagnosticsRead(context: RuntimeContext): void {
	if (getActiveSub() !== undefined)
		context.areDiagnosticsObserved = true
}

/**
 * Opens the batch of a Method invocation, or of a call that writes several States, unless a `compute` makes it: such a call can
 * write only States of a Runtime that the `compute` created, and a level that it opened would be closed in the wrong place
 * (see {@link writeDiagnostics}). {@link endInvocationBatch} takes the answer.
 */
export function startInvocationBatch(): boolean {
	if (hostCall.evaluating !== 0)
		return false
	startBatch()
	return true
}

export function endInvocationBatch(isOpen: boolean): void {
	if (isOpen)
		endBatchDeferringFlush()
}

/**
 * Closes a batch level its caller opened inside its own {@link runRuntimeOperation} frame (the
 * batch of a `RuntimeMethod` invocation or of `loadState`), unless another Runtime operation encloses that frame: the level is
 * then left open, and the outermost frame's release closes it (see {@link releaseBatches}), exactly as it
 * closes the levels {@link writeDeferringFlush} opens.
 *
 * An enclosing operation may be a Property read whose computed is mid-evaluation: a Property may invoke a
 * write-free Method, and when alien-signals' own flush evaluates that Property (an effect's dirty check),
 * the flush runs at batch depth `0`, so the invocation's own batch is the outermost one. A plain `endBatch()`
 * would then reach depth `0` and call `flush()` while the computed is mid-`updateComputed`, with the effects
 * the write queued still waiting — the nested flush {@link writeDeferringFlush} documents, which leaves the
 * Property's other dependents marked clean with stale values and their subscribers unnotified.
 *
 * Leaving the level open does not depend on whether the invocation also committed a changed diagnostic
 * snapshot (whose {@link writeDeferringFlush} level used to be the only thing keeping depth above `0`), so
 * the flush timing of a nested invocation no longer depends on its diagnostics either.
 */
export function endBatchDeferringFlush(): void {
	if (operationDepth > 1)
		return
	beginOverflowRound()
	endBatch()
}

/** The fields of an alien-signals@3.2.1 node that {@link keepInReach} uses (see ALIEN-SIGNALS COUPLING in `./property`). */
interface AlienNode {
	readonly deps?: AlienLink | undefined
	readonly subs?: AlienLink | undefined
	flags: number
}

interface AlienLink {
	readonly dep: AlienNode
	readonly sub: AlienNode
	readonly nextDep: AlienLink | undefined
	readonly nextSub: AlienLink | undefined
}

/**
 * Called when the run of the effect `node` ends and a write made during it has made what the effect reads stale; for an
 * effect of the host, whose end Core does not see, when an operation in which it wrote ends.
 * alien-signals does not queue the effect for that write, and passes a later one through a stale computed only when that
 * is marked `Recursed`. It is after a write that arrived there once, but not after two arrived: two writes, or one
 * through two dependencies. Then no later write would reach the effect until something else reads the computed. So every
 * stale computed below the effect is marked here.
 */
export function keepInReach(node: AlienNode): void {
	const seen = new Set<AlienNode>()
	const waiting = [node]
	for (let reader = waiting.pop(); reader !== undefined; reader = waiting.pop()) {
		for (let link = reader.deps; link !== undefined; link = link.nextDep) {
			const { dep } = link
			if (dep.deps === undefined || (dep.flags & ALIEN_STALE) === 0 || seen.has(dep))
				continue
			seen.add(dep)
			dep.flags |= ALIEN_RECURSED
			waiting.push(dep)
		}
	}
}

/** What a diagnostic holds of the plugin's own values, which are compared by identity, like the value of a result. */
const PLUGIN_VALUES = new Set(['result', 'received', 'candidate', 'args'])

interface DiagnosticRecord {
	readonly cause?: DiagnosticRecord
}

/**
 * The diagnostics compared in the host call `number`, each with the one it was compared with and the answer. Every Property
 * of a failing chain can have a subscriber, and the causes of its diagnostic are those of the Properties below it.
 */
const compared = { number: 0, answers: new WeakMap<DiagnosticRecord, { readonly last: DiagnosticRecord, readonly isSame: boolean }>() }

/** Whether two diagnostics are equal. As long as the chain of their causes is, so in a loop (see `deepFreezeDiagnostic` in `./diagnostics`). */
function isSameDiagnostic(diagnostic: DiagnosticRecord, last: DiagnosticRecord): boolean {
	if (compared.number !== hostCall.number) {
		compared.number = hostCall.number
		compared.answers = new WeakMap()
	}
	const pairs: [DiagnosticRecord, DiagnosticRecord][] = []
	let isSame = true
	let current: DiagnosticRecord | undefined = diagnostic
	let other: DiagnosticRecord | undefined = last
	while (isSame && current !== other) {
		if (current === undefined || other === undefined) {
			isSame = false
			break
		}
		const known = compared.answers.get(current)
		if (known?.last === other) {
			isSame = known.isSame
			break
		}
		pairs.push([current, other])
		isSame = hasSameFields(current, other)
		current = current.cause
		other = other.cause
	}
	for (const [compareWith, seen] of pairs)
		compared.answers.set(compareWith, { last: seen, isSame })
	return isSame
}

/** Whether two diagnostics are equal but for their causes. */
function hasSameFields(diagnostic: object, last: object): boolean {
	const entries = Object.entries(diagnostic)
	return entries.length === Object.keys(last).length && entries.every(([key, value]) => {
		const other = (last as Record<string, unknown>)[key]
		return key === 'cause' || Object.is(value, other) || (!PLUGIN_VALUES.has(key) && jsonEqual(value, other))
	})
}

/** Whether two results of a Property are the same one, or both completed with the same value or with equal diagnostics. */
function isSameResult(value: unknown, seen: unknown): boolean {
	if (value === seen)
		return true
	const result = value as ExecutionResult<unknown, object> | null | undefined
	const last = seen as typeof result
	if (result?.ok === true)
		return last?.ok === true && Object.is(result.value, last.value)
	if (result?.ok !== false || last?.ok !== false)
		return false
	const { diagnostics } = result.failure
	const lastDiagnostics = last.failure.diagnostics
	return diagnostics.length === lastDiagnostics.length && diagnostics.every((diagnostic, index) => isSameDiagnostic(diagnostic, lastDiagnostics[index]!))
}

/**
 * Runs `create`, which creates the subscription of `listener` to a Property, as an operation. When that evaluates an overflow
 * again at its end, the subscription takes the new value as the one it began with: it never notifies before it is returned
 * for a value that no write changed.
 */
export function openSubscription<Value>(create: (listener: (value: Value) => void) => () => void, listener: (value: Value) => void): () => void {
	const outer = opening
	opening = null
	try {
		return runRuntimeOperation(create, listener)
	}
	finally {
		opening = outer
	}
}

/**
 * Creates a Runtime-owned public subscription: an alien `effect()` that tracks `read()`, skips the
 * bootstrap run, and invokes `listener` through {@link invokeListenerIsolated} on every actual
 * subsequent run. Returns an idempotent unsubscribe function registered with the Runtime's disposal
 * bookkeeping.
 *
 * `read()` itself can throw: a Property's tracked result read rethrows its `compute`'s exception (the
 * Property primitive caches that outcome instead of letting it escape the computed). Such a run is
 * isolated like a listener exception — the write that triggered it and every other subscriber are
 * unaffected — and only skips this subscription's notification. The tracked read had already linked the
 * effect to the Property before rethrowing, so the subscription stays live and resumes on the next
 * completed recompute. A bootstrap run that throws is isolated the same way. The exception is reported once
 * per synchronous turn however many subscriptions re-read it (see {@link reportTrackedReadException}).
 *
 * A caller whose `read()` can evaluate Properties (a Property's `subscribe()`) calls this inside a Runtime
 * operation, so that the inspection completions the bootstrap run produces are delivered after the effect's
 * first run has finished, not inside it, where alien-signals would not run the effect again for a write a
 * listener makes (issue #198). The other subscriptions only read signals, and need no operation.
 *
 * Within one host call into the Runtime (see {@link hostCall}) the listener is called at most
 * {@link MAX_NOTIFICATIONS_PER_CALL} times; `subject` and `owner` name what the subscription observes in the
 * report of the limit, whose text is built only when the limit is reached. A notification adds three comparisons
 * and an increment (and three assignments in the first notification of a call). The subscription stores the two
 * references it is given and one number besides what it stored before: `countedIn` replaces the bootstrap flag
 * (`-1` until the bootstrap run, then the host call the count belongs to; `0` matches no call, since
 * {@link hostCall} starts at `1`). Nothing is allocated unless the limit is reached.
 */
export function createTrackedSubscription<Value>(
	context: RuntimeContext,
	read: () => Value,
	listener: (value: Value) => void,
	subject: SubscriptionSubject,
	owner: SubscriptionOwner,
): () => void {
	let countedIn = -1
	let notifications = 0
	let seen: Value | undefined
	let seenChanges = 0
	let seenReevaluations = 0

	const begin = (): void => {
		countedIn = 0
		seenChanges = hostCall.changes
		seenReevaluations = hostCall.reevaluations
		if (subject === 'Property')
			opening = getActiveSub()!
	}
	const notify = (): void => {
		// Before it, an effect of the host may have read deep in a recursion.
		if (countedIn !== -1)
			beginOverflowRound()
		let value: Value
		try {
			value = read()
		}
		catch (error) {
			if (countedIn === -1)
				begin()
			reportTrackedReadException(error)
			beginOverflowRound()
			return
		}

		// The run may have no other cause than an overflow that was evaluated again, which is no news unless the value is.
		// The very result of a Property that it has seen never is: every evaluation makes another.
		const { changes, reevaluations } = hostCall
		const isNews = (value !== seen || subject !== 'Property') && (reevaluations === seenReevaluations || changes !== seenChanges || !isSameResult(value, seen))
		const isOnlyReevaluated = changes === seenChanges && reevaluations !== seenReevaluations
		seen = value
		seenChanges = changes
		seenReevaluations = reevaluations
		if (countedIn === -1) {
			begin()
			return
		}
		if (!isNews || (opening !== null && opening === getActiveSub() && isOnlyReevaluated)) {
			beginOverflowRound()
			return
		}
		// Every flush Core starts runs inside a Runtime operation; outside one there is no call to bound.
		if (operationDepth !== 0) {
			if (countedIn !== hostCall.number) {
				countedIn = hostCall.number
				notifications = 0
				hostCall.hasWork = true
			}
			if (++notifications > MAX_NOTIFICATIONS_PER_CALL) {
				if (notifications === MAX_NOTIFICATIONS_PER_CALL + 1)
					reportNotificationLimit(describeSubscription(subject, owner))
				return
			}
		}

		// What it is told now can be what an overflow made: the right value after that is news, too.
		if (opening !== null && opening === getActiveSub())
			opening = null
		invokeListenerIsolated(listener, value)
		beginOverflowRound()
	}
	const rawDispose = effect(() => {
		const node = getActiveSub() as AlienNode
		notify()
		if ((node.flags & ALIEN_STALE) === 0)
			return
		// Maybe not by a write: a read of the listener evaluated an overflow again that a Property below had caught. Once
		// only, since a listener that causes this on every notification would never come to an end.
		if (hostCall.reevaluations !== seenReevaluations)
			notify()
		keepInReach(node)
	})

	return context.registerSubscription(rawDispose)
}

/**
 * {@link createTrackedSubscription} for the Runtime diagnostics aggregate, whose `read()` re-runs after any commit
 * but whose value changes less often: a run whose value is the one last delivered (initially `initial`) neither
 * calls the listener nor counts towards the limit. A separate function with the same body, so that the other
 * subscriptions store and test nothing for this filter and the aggregate allocates no filter closure. Keep the two
 * bodies identical apart from the filter, and from what only a `read()` of a Property needs: the comparison of an
 * overflow that was evaluated again, and {@link keepInReach}. This one reads a plain signal.
 */
export function createDistinctTrackedSubscription<Value>(
	context: RuntimeContext,
	read: () => Value,
	listener: (value: Value) => void,
	initial: Value,
): () => void {
	let delivered = initial
	let countedIn = -1
	let notifications = 0

	const rawDispose = effect(() => {
		let value: Value
		try {
			value = read()
		}
		catch (error) {
			if (countedIn === -1)
				countedIn = 0
			reportTrackedReadException(error)
			beginOverflowRound()
			return
		}

		if (countedIn === -1) {
			countedIn = 0
			return
		}
		if (value === delivered)
			return
		if (operationDepth !== 0) {
			if (countedIn !== hostCall.number) {
				countedIn = hostCall.number
				notifications = 0
				hostCall.hasWork = true
			}
			if (++notifications > MAX_NOTIFICATIONS_PER_CALL) {
				if (notifications === MAX_NOTIFICATIONS_PER_CALL + 1)
					reportNotificationLimit('the diagnostics of the Runtime')
				return
			}
		}

		delivered = value
		invokeListenerIsolated(listener, value)
		beginOverflowRound()
	})

	return context.registerSubscription(rawDispose)
}
