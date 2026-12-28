import type { DepsReuse, ReuseRecords } from './blueprint/reuse'
import type { WidgetSystemBlueprint } from './internal/contract'
import type { AnyWidgetPluginTuple } from './plugin'
import type { SourcePatch, SourcePatchOperationFailure } from './source-patch'
import type { WidgetSystem } from './system'
import { compileBlueprint } from './blueprint/index'
import { invokeListenerIsolated } from './runtime/adapter'
import { applySourcePatch } from './source-patch'
import { isCoreWidgetSystem } from './system'

export interface WidgetDocumentSnapshot<Plugins extends AnyWidgetPluginTuple = AnyWidgetPluginTuple> {
	readonly revision: number
	readonly blueprint: WidgetSystemBlueprint<Plugins>
}

/**
 * What a committed `applyPatch` changed, passed to every listener beside the new snapshot: the snapshot it
 * replaced and the exact patch that produced the new one (the same array that was applied, not a copy).
 * Only an actual change commits; a no-op patch notifies nobody.
 */
export interface WidgetDocumentCommit<Plugins extends AnyWidgetPluginTuple = AnyWidgetPluginTuple> {
	readonly previous: WidgetDocumentSnapshot<Plugins>
	readonly patch: SourcePatch
}

export type WidgetDocumentListener<Plugins extends AnyWidgetPluginTuple = AnyWidgetPluginTuple>
	= (snapshot: WidgetDocumentSnapshot<Plugins>, commit: WidgetDocumentCommit<Plugins>) => void

export interface ApplyPatchOptions {
	readonly expectedRevision: number
}

export interface ReentrantApplyFailure {
	readonly code: 'reentrant-apply'
	readonly message: string
}

export interface DocumentRevisionConflictFailure {
	readonly code: 'document-revision-conflict'
	readonly expectedRevision: number
	readonly actualRevision: number
	readonly message: string
}

export type ApplyPatchFailure = SourcePatchOperationFailure | ReentrantApplyFailure | DocumentRevisionConflictFailure

type Result<Success extends object, Failure>
	= | ({ readonly ok: true } & Success)
		| { readonly ok: false, readonly failure: Failure }

export type ApplyPatchResult = Result<{ readonly changed: boolean }, ApplyPatchFailure>

export interface WidgetDocument<Plugins extends AnyWidgetPluginTuple = AnyWidgetPluginTuple> {
	getSnapshot: () => WidgetDocumentSnapshot<Plugins>
	applyPatch: (patch: SourcePatch, options?: ApplyPatchOptions) => ApplyPatchResult
	subscribe: (listener: WidgetDocumentListener<Plugins>) => () => void
}

interface Subscriber<Plugins extends AnyWidgetPluginTuple> {
	readonly listener: WidgetDocumentListener<Plugins>
}

export interface CreateWidgetDocumentOptions<Plugins extends AnyWidgetPluginTuple> {
	readonly system: WidgetSystem<Plugins>
	readonly source: unknown
}

/**
 * Creates a revisioned source + Blueprint coordinator.
 *
 * Ownership: `options.source` is retained by reference as revision 0's `blueprint.source`, and Core
 * never mutates it. Handing it over transfers ownership, so it must not be mutated afterwards. Patches
 * are copy-on-write: each new revision shares untouched subtrees with the previous one, so any revision
 * can share structure with this original input, and mutating the input corrupts later revisions too.
 * A host that keeps its own editable model should pass a copy (for example `structuredClone`).
 */
export function createWidgetDocument<const Plugins extends AnyWidgetPluginTuple>(
	options: CreateWidgetDocumentOptions<Plugins>,
): WidgetDocument<Plugins> {
	// A System that Core made compiles with the records of the previous compile, so a patch reuses the `registerDeps`
	// results its change did not reach (`blueprint/reuse.ts`). Any other object keeps its own `createBlueprint`.
	const { system } = options
	const reusing = isCoreWidgetSystem(system)
	let records: ReuseRecords | null = null
	let pendingRecords: ReuseRecords | null = null
	function compile(source: unknown): WidgetSystemBlueprint<Plugins> {
		if (!reusing)
			return system.createBlueprint(source)
		const reuse: DepsReuse = { previous: records, next: null }
		const compiled = compileBlueprint(system, source, false, reuse)
		pendingRecords = reuse.next
		return compiled
	}

	let blueprint = compile(options.source)
	records = pendingRecords
	let snapshot: WidgetDocumentSnapshot<Plugins> = Object.freeze({ revision: 0, blueprint })
	let phase: 'idle' | 'applying' | 'notifying' = 'idle'
	const subscribers: Subscriber<Plugins>[] = []

	function getSnapshot(): WidgetDocumentSnapshot<Plugins> {
		return snapshot
	}

	function applyPatch(patch: SourcePatch, applyOptions?: ApplyPatchOptions): ApplyPatchResult {
		if (phase !== 'idle') {
			return {
				ok: false,
				failure: Object.freeze({
					code: 'reentrant-apply',
					message: 'WidgetDocument.applyPatch() cannot be called while the Document is applying or notifying.',
				}),
			}
		}

		if (applyOptions !== undefined && applyOptions.expectedRevision !== snapshot.revision) {
			return {
				ok: false,
				failure: Object.freeze({
					code: 'document-revision-conflict',
					expectedRevision: applyOptions.expectedRevision,
					actualRevision: snapshot.revision,
					message: 'WidgetDocument revision does not match expectedRevision.',
				}),
			}
		}

		phase = 'applying'
		try {
			const result = applySourcePatch(blueprint.source, patch)
			if (!result.ok)
				return { ok: false, failure: result.failure }
			if (!result.value.changed)
				return { ok: true, changed: false }

			// Compilation is deliberately inside the atomic boundary but happens only once after all
			// mechanical operations have succeeded. A callback contract violation throws and leaves the old
			// snapshot committed because the assignment below has not happened yet.
			const nextBlueprint = compile(result.value.source)
			const previous = snapshot
			blueprint = nextBlueprint
			records = pendingRecords
			snapshot = Object.freeze({ revision: snapshot.revision + 1, blueprint: nextBlueprint })
			const committed = snapshot
			const commit: WidgetDocumentCommit<Plugins> = Object.freeze({ previous, patch })

			phase = 'notifying'
			const audience = subscribers.slice()
			for (const subscriber of audience)
				invokeListenerIsolated(() => subscriber.listener(committed, commit), undefined)

			return { ok: true, changed: true }
		}
		finally {
			phase = 'idle'
		}
	}

	function subscribe(listener: WidgetDocumentListener<Plugins>): () => void {
		const subscriber: Subscriber<Plugins> = { listener }
		subscribers.push(subscriber)
		let active = true
		return () => {
			if (!active)
				return
			active = false
			const index = subscribers.indexOf(subscriber)
			if (index >= 0)
				subscribers.splice(index, 1)
		}
	}

	return Object.freeze({ getSnapshot, applyPatch, subscribe })
}
