/**
 * Watchers at run time: one pass over them at the end of every host operation that changed a State some `on`
 * reads, inside that operation's alien-signals batch, so that State and Property subscribers are notified after
 * the pass and never see a partly settled Runtime.
 *
 * Nothing here is reactive. Dependency tracking, caching and State / Property notification stay with
 * alien-signals; this module only decides which watchers to look at, in which order. The order and the set of
 * watchers a State can affect come from the compiler (see `../blueprint/watchers`). `effect()` is not used for
 * this: its queue is not topological and is shared with the subscribers.
 *
 * Normative contract: DevilTea/widget Discussion #12, "Watchers, and `loadState()` in place of
 * `overrideStateDefaults`".
 */

import type { RuntimeWatcherDiagnostic } from '../diagnostic'
import type { CompiledDependency, CompiledWatcherMember, InternalNodeId } from '../internal/contract'
import type { RuntimeContext } from './context'
import type { PrimitiveRegistryEntry } from './deps'
import type { BuildResultDiagnostic, ExecutionParams } from './execution'
import { setActiveSub } from 'alien-signals'
import { beginOverflowRound, endInvocationBatch, hostCall, isRuntimeIdle, reportIsolatedException, reportTrackedReadException, runRuntimeOperation, startInvocationBatch } from './adapter'
import { callbackScope } from './context'
import { buildWatcherResultDiagnostic } from './diagnostics'
import { createExecution, execute } from './execution'
import { markUnheardForWatcher } from './overflow'

/**
 * How many passes one operation makes. One is enough unless host code writes State during a pass, which only a
 * State inspection listener can: it runs synchronously at the write. Such a listener could keep that up forever.
 * Internal, not configurable.
 */
const MAX_PASSES = 100

/** Whether a trigger has not changed: `===`, except that NaN equals itself: it would otherwise trigger at every operation. */
function isSameTrigger(value: unknown, previous: unknown): boolean {
	return value === previous || (Number.isNaN(value) && Number.isNaN(previous))
}

/** What a trigger that has no value compares as: a Property whose result is a failure, or whose `compute` throws. */
const FAILED = Symbol('failed')

/** Stands for "no exception reported": anything can be thrown, `undefined` included. */
const NONE = Symbol('none')

export interface WatcherPrimitive {
	readonly compiled: CompiledWatcherMember
	/** Tracked raw diagnostic-snapshot read. */
	readonly getDiagnostics: () => readonly RuntimeWatcherDiagnostic[]
	/** Runs `execute` once; its exception is the caller's to handle. */
	readonly run: () => void
}

const buildResultDiagnostic: BuildResultDiagnostic<RuntimeWatcherDiagnostic> = (watcher, _value, input) => buildWatcherResultDiagnostic(watcher.widgetId, watcher.name, input)

export function createWatcherPrimitive(context: RuntimeContext, compiled: CompiledWatcherMember, params: ExecutionParams): WatcherPrimitive {
	const execution = createExecution<RuntimeWatcherDiagnostic>(context, params, 'watcher', buildResultDiagnostic)
	return {
		compiled,
		// The signal itself, read by calling it without an argument.
		getDiagnostics: execution.diagnostics,
		run: () => void execute(execution, null),
	}
}

export class WatcherScheduler {
	/** Whether a pass is running: Events emitted meanwhile are queued (see {@link queueEvent}). */
	settling = false
	/** How many host operations are in progress, one inside the other: the outermost one runs the pass. */
	private operations = 0
	/** The watchers to look at in the next pass, one byte each, and whether there is any. */
	private readonly marked: Uint8Array
	private hasMarked = false
	/**
	 * How many are marked, and the range a pass scans: `[lowestMarked, highestMarked]` holds every mark between passes,
	 * so a write that marks one watcher costs as much as the watchers in that range, not as all of them. During a pass
	 * `lowestMarked` holds only the marks made behind the cursor (the next pass's); the marks ahead of it are the
	 * current pass's, below `highestMarked`.
	 */
	private markedCount = 0
	private lowestMarked: number
	private highestMarked = -1
	/** Whether the outermost operation in progress marked a watcher itself, rather than an earlier one that was cut off. */
	private markedNow = false
	private queuedEvents: (() => void)[] = []
	/** By watcher, the trigger values recorded last, and the exception reported for each that throws at the moment. */
	private readonly recorded: unknown[][]
	private readonly reported: unknown[][]

	/** `watchers` in the order they run. */
	constructor(
		private readonly context: RuntimeContext,
		private readonly registry: ReadonlyMap<InternalNodeId, PrimitiveRegistryEntry>,
		private readonly watchers: readonly WatcherPrimitive[],
	) {
		this.marked = new Uint8Array(watchers.length)
		this.lowestMarked = watchers.length
		this.recorded = watchers.map(({ compiled }) => compiled.on.map(() => null))
		this.reported = watchers.map(({ compiled }) => compiled.on.map(() => NONE))
	}

	/** A State that the `on` of these watchers reads has changed. */
	mark(indexes: readonly number[]): void {
		this.hasMarked = true
		this.markedNow = true
		for (const index of indexes) {
			if (this.marked[index] === 1)
				continue
			this.marked[index] = 1
			this.markedCount++
			if (index < this.lowestMarked)
				this.lowestMarked = index
			if (index > this.highestMarked)
				this.highestMarked = index
		}
	}

	/**
	 * Runs one operation (`set()`, a Method, `loadState()`, `widget.resetState()`) as one batch, with the pass before
	 * the batch closes. The pass runs also when `fn` throws, for what it had written; the caller still receives
	 * that exception, and one that delivering the watchers' Events raises then (the emit guard, or a stack
	 * overflow) is isolated. Inside another operation of this Runtime, or inside a pass, `fn` only adds to what is
	 * settled there. A read-only Method that a Property invokes comes here too, and settles nothing: reading must
	 * not write, even when an earlier operation left watchers marked. The Property may be one of another Runtime,
	 * which works with this one in its `compute`: what is written there settles as anywhere else.
	 */
	run<Result, Argument, Argument2 = undefined>(fn: (argument: Argument, argument2: Argument2) => Result, argument: Argument, argument2?: Argument2): Result {
		return runRuntimeOperation(() => {
			const isBatchOpen = startInvocationBatch()
			if (this.operations === 0)
				this.markedNow = false
			++this.operations
			let completed = false
			try {
				const result = fn(argument, argument2 as Argument2)
				completed = true
				return result
			}
			finally {
				// A plain update first: it still runs when the stack is exhausted.
				--this.operations
				try {
					if (this.hasMarked && this.operations === 0 && !this.settling && (this.markedNow || callbackScope.owner?.kind !== 'property'))
						this.settleAfter(completed)
				}
				finally {
					endInvocationBatch(isBatchOpen)
				}
			}
		})
	}

	/**
	 * Runs one operation like `run`, except that what it changes triggers no watcher (`loadState()` with
	 * `ignoreWatchers`): what inspection listeners write meanwhile belongs to it. A trigger that had changed before
	 * it, by an operation that is still in progress, keeps the value recorded last, so that the end of that operation
	 * compares it as usual. All others are recorded again, also when `fn` throws half way.
	 */
	runIgnored(fn: () => void): void {
		this.run(() => {
			const changedBefore = this.changedTriggers()
			let completed = false
			try {
				fn()
				completed = true
			}
			finally {
				this.finish(completed, () => this.detached(() => this.recordExcept(changedBefore)))
			}
		}, undefined)
	}

	/**
	 * Runs `runtime.resetState()`: no watcher runs, whatever `restore` and the inspection listeners it reaches
	 * write, and the triggers are recorded again.
	 */
	restore(restore: (writtenOnly: boolean) => void): void {
		const writtenOnly = isRuntimeIdle()
		runRuntimeOperation(() => {
			const isBatchOpen = startInvocationBatch()
			++this.operations
			try {
				restore(writtenOnly)
				this.detached(() => {
					for (let index = 0; index < this.watchers.length && !this.context.isDisposed(); index++)
						this.recordTriggers(index)
				})
				this.unmarkAll()
			}
			finally {
				--this.operations
				endInvocationBatch(isBatchOpen)
			}
		})
	}

	/**
	 * Records the triggers and runs the `immediate` watchers, once, when the Runtime is created. An exception of one
	 * leaves `createRuntime()`, like one of a `default`. Nobody can have subscribed yet, so the queued Events are
	 * dropped.
	 */
	initialize(): void {
		runRuntimeOperation(() => {
			const isBatchOpen = startInvocationBatch()
			this.settling = true
			try {
				this.detached(() => {
					this.watchers.forEach((watcher, index) => {
						this.recordTriggers(index)
						if (watcher.compiled.definition.immediate === true)
							watcher.run()
					})
				})
			}
			finally {
				this.settling = false
				this.queuedEvents = []
				this.unmarkAll()
				endInvocationBatch(isBatchOpen)
			}
		})
	}

	/** Keeps an Event emitted during a pass until the pass is over. */
	queueEvent(deliver: () => void): void {
		this.queuedEvents.push(deliver)
	}

	/** Clears every mark. Its callers visit every watcher anyway, and during a pass the range holds only some marks. */
	private unmarkAll(): void {
		this.marked.fill(0)
		this.markedCount = 0
		this.lowestMarked = this.marked.length
		this.highestMarked = -1
		this.hasMarked = false
	}

	/** For each marked watcher, the positions of the triggers that differ from the value recorded last. */
	private changedTriggers(): ReadonlyMap<number, ReadonlySet<number>> {
		const changed = new Map<number, ReadonlySet<number>>()
		if (!this.hasMarked)
			return changed
		this.detached(() => {
			for (let index = 0; index < this.marked.length && !this.context.isDisposed(); index++) {
				if (this.marked[index] === 0)
					continue
				const recorded = this.recorded[index]!
				const positions = new Set<number>()
				for (let position = 0; position < recorded.length; position++) {
					if (!isSameTrigger(this.readTrigger(index, position), recorded[position]))
						positions.add(position)
				}
				if (positions.size > 0)
					changed.set(index, positions)
			}
		})
		return changed
	}

	/** Records the triggers of every marked watcher again except those in `kept`, and unmarks the watchers without one. */
	private recordExcept(kept: ReadonlyMap<number, ReadonlySet<number>>): void {
		for (let index = 0; index < this.marked.length && !this.context.isDisposed(); index++) {
			if (this.marked[index] === 0)
				continue
			const positions = kept.get(index)
			// Before the read, like a pass: what a listener writes during it marks the watcher again.
			if (positions === undefined) {
				this.marked[index] = 0
				this.markedCount--
			}
			this.recordTriggers(index, positions)
		}
		// Otherwise the range can be wider than the marks, which only costs a longer scan.
		if (this.markedCount === 0)
			this.unmarkAll()
	}

	/** Settles an operation. */
	private settleAfter(completed: boolean): void {
		this.finish(completed, () => this.settle())
	}

	/** Runs what ends an operation. When its own exception is on the way to the host, none of this may replace it. */
	private finish(completed: boolean, fn: () => void): void {
		try {
			fn()
		}
		catch (error) {
			if (completed)
				throw error
			reportIsolatedException(error)
		}
	}

	/** Makes the pass, then delivers the Events its watchers emitted, in order. */
	private settle(): void {
		this.settling = true
		let events: (() => void)[]
		try {
			this.detached(() => this.runPasses())
		}
		finally {
			this.settling = false
			events = this.queuedEvents
			this.queuedEvents = []
		}
		if (events.length > 0)
			beginOverflowRound()
		for (const deliver of events) {
			if (this.context.isDisposed())
				return
			deliver()
		}
	}

	/**
	 * A watcher's writes only mark watchers after it, so one pass looks at everything they mark. What is left
	 * marked behind it was written by host code and takes another pass.
	 */
	private runPasses(): void {
		for (let pass = 0; this.hasMarked; pass++) {
			if (pass === MAX_PASSES) {
				reportIsolatedException(new RangeError(`The watchers of a Runtime ran for ${MAX_PASSES} passes within one operation, because State kept being written while they ran. They continue with the next operation. The usual cause is a State inspection listener that writes State.`))
				return
			}
			// Marks made from here on before the cursor are the next pass's, so its range starts afresh; marks after
			// the cursor raise `highestMarked`, which the loop reads at every step.
			let index = this.lowestMarked
			this.lowestMarked = this.marked.length
			try {
				for (; index <= this.highestMarked; index++) {
					if (this.marked[index] === 0)
						continue
					if (this.context.isDisposed())
						return
					this.marked[index] = 0
					this.markedCount--
					if (!this.recordTriggers(index))
						continue
					try {
						this.watchers[index]!.run()
					}
					catch (error) {
						// Nobody called the watcher: the writer of an unrelated State must not receive this.
						reportIsolatedException(error)
					}
				}
			}
			finally {
				// A pass cut off (a stack overflow) leaves what it had not reached in the range.
				if (index <= this.highestMarked && index < this.lowestMarked)
					this.lowestMarked = index
			}
			this.hasMarked = this.markedCount > 0
			if (!this.hasMarked) {
				this.lowestMarked = this.marked.length
				this.highestMarked = -1
			}
		}
	}

	/**
	 * Reads the triggers of a watcher, records them (except those at the positions in `kept`), and says whether one
	 * of these differs from the value recorded last.
	 */
	private recordTriggers(index: number, kept?: ReadonlySet<number>): boolean {
		const recorded = this.recorded[index]!
		let changed = false
		for (let position = 0; position < recorded.length; position++) {
			if (kept !== undefined && kept.has(position))
				continue
			const value = this.readTrigger(index, position)
			if (!isSameTrigger(value, recorded[position])) {
				recorded[position] = value
				changed = true
			}
		}
		return changed
	}

	private readTrigger(index: number, position: number): unknown {
		// What an earlier watcher of the pass, or an earlier trigger, overflowed, too.
		beginOverflowRound()
		if (hostCall.hasNewUnheard)
			markUnheardForWatcher(this.context)
		const leaf: CompiledDependency = this.watchers[index]!.compiled.on[position]!
		// An optional dependency without a target: `null`, as its read in `execute` gives.
		if (leaf.status !== 'resolved')
			return null
		const { operation } = leaf.reference
		const entry = this.registry.get(leaf.targetNodeId)!
		if (operation.type === 'state-get')
			return entry.state.get(operation.key)!.value()
		if (operation.type !== 'property-get')
			throw new Error(`widget-core: internal error — a ${operation.type} dependency reached the triggers of a watcher.`)
		try {
			const result = entry.properties.get(operation.name)!.getResult()
			this.reported[index]![position] = NONE
			return result.ok ? result.value : FAILED
		}
		catch (error) {
			// A Property keeps the exception of its `compute` and rethrows it at every read: report a new one only.
			const reported = this.reported[index]!
			if (reported[position] !== error) {
				reported[position] = error
				reportTrackedReadException(error)
			}
			return FAILED
		}
	}

	/** Runs `fn` as code of Core: whatever callback or reactive scope the operation was called from does not reach it. */
	private detached(fn: () => void): void {
		const previousOwner = callbackScope.owner
		callbackScope.owner = null
		const previousSub = setActiveSub(undefined)
		try {
			fn()
		}
		finally {
			// The plain assignment first: it still runs when the stack is exhausted.
			callbackScope.owner = previousOwner
			setActiveSub(previousSub)
		}
	}
}
