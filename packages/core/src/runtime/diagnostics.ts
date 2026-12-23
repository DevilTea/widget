/** Framework-owned Runtime diagnostic construction and snapshot helpers. */

import type {
	BlueprintDependencyReference,
	RelativeValueDiagnosticInput,
	RuntimeDependencyTargetFailedDiagnostic,
	RuntimeMethodArgsDiagnostic,
	RuntimeMethodDependencyDiagnostic,
	RuntimeMethodResultDiagnostic,
	RuntimePrimitiveDiagnosticLocation,
	RuntimePropertyDependencyDiagnostic,
	RuntimePropertyResultDiagnostic,
	RuntimeStateDiagnostic,
	RuntimeWatcherDependencyDiagnostic,
	RuntimeWatcherResultDiagnostic,
	RuntimeWidgetDiagnostic,
} from '../diagnostic'
import type { WidgetId, WidgetMemberKey } from '../types'
import { EMPTY_DIAGNOSTICS } from '../diagnostic'

export function toDiagnosticSnapshot<T>(diagnostics: readonly T[]): readonly T[] {
	return diagnostics.length === 0 ? EMPTY_DIAGNOSTICS : Object.freeze(diagnostics)
}

function freezeArray(value: unknown): void {
	if (Array.isArray(value))
		Object.freeze(value)
}

function freezeObject(value: unknown): void {
	if (typeof value === 'object' && value !== null)
		Object.freeze(value)
}

/**
 * `related` arrays this module has already frozen together with their entries. Diagnostics may share one
 * `related` array (every diagnostic of one dependency cycle does), and walking a shared array once per
 * diagnostic is quadratic in the cycle length. An array frozen by someone else is not enough to skip the
 * walk: its entries may still be unfrozen.
 */
const deeplyFrozenRelated = new WeakSet<object>()

function freezeRelated(related: unknown): void {
	if (!Array.isArray(related) || deeplyFrozenRelated.has(related))
		return
	for (const item of related)
		freezeObject(item)
	Object.freeze(related)
	deeplyFrozenRelated.add(related)
}

function freezeDependency(dependency: unknown): void {
	if (typeof dependency !== 'object' || dependency === null)
		return
	const record = dependency as Record<string, unknown>
	freezeObject(record.target)
	freezeObject(record.operation)
	Object.freeze(dependency)
}

/**
 * Freeze the framework-owned diagnostic record without executing or freezing arbitrary payload objects.
 *
 * A diagnostic's `cause` is not walked again. Only a wrapped dependency failure carries one, and its cause
 * is always a diagnostic of the dependency's own finalized snapshot (`wrapTargetFailure` in `./deps`), which
 * was deep-frozen when that snapshot was created: every State, Property and Method snapshot passes through
 * {@link freezeDiagnosticSnapshot}. Diagnostic records are only ever created and frozen here, and a record
 * is frozen after its parts, so a frozen cause is a deep-frozen cause. Re-walking it on every wrap cost
 * O(depth) per dependent and recursed once per level of a failing dependency chain (quadratic work, and a
 * stack overflow for a long chain).
 */
export function deepFreezeDiagnostic<T>(diagnostic: T): T {
	if (typeof diagnostic !== 'object' || diagnostic === null)
		return diagnostic

	const record = diagnostic as Record<string, unknown>
	freezeObject(record.location)
	freezeArray(record.path)
	freezeRelated(record.related)
	freezeDependency(record.dependency)
	Object.freeze(record)
	return diagnostic
}

export function freezeDiagnosticSnapshot<T>(diagnostics: readonly T[]): readonly T[] {
	for (const diagnostic of diagnostics)
		deepFreezeDiagnostic(diagnostic)
	return Object.freeze(diagnostics)
}

function stateLocation(widgetId: WidgetId, key: WidgetMemberKey) {
	return { type: 'state' as const, widgetId, key }
}

function propertyLocation(widgetId: WidgetId, name: WidgetMemberKey) {
	return { type: 'property' as const, widgetId, name }
}

function methodLocation(widgetId: WidgetId, name: WidgetMemberKey) {
	return { type: 'method' as const, widgetId, name }
}

function watcherLocation(widgetId: WidgetId, name: WidgetMemberKey) {
	return { type: 'watcher' as const, widgetId, name }
}

export function buildStateValidationDiagnostic(widgetId: WidgetId, key: WidgetMemberKey, candidate: unknown, input: RelativeValueDiagnosticInput): RuntimeStateDiagnostic {
	return {
		code: 'invalid-state-value',
		location: stateLocation(widgetId, key),
		candidate,
		message: input.message,
		...(input.path === undefined ? {} : { path: input.path }),
		...(input.reason === undefined ? {} : { reason: input.reason }),
		...(input.details === undefined ? {} : { details: input.details }),
	}
}

export function buildDefaultStateValidationDiagnostic(widgetId: WidgetId, key: WidgetMemberKey, candidate: unknown): RuntimeStateDiagnostic {
	return buildStateValidationDiagnostic(widgetId, key, candidate, { message: 'The candidate value failed state validation.' })
}

export function buildPropertyResultDiagnostic(widgetId: WidgetId, name: WidgetMemberKey, result: unknown, input: RelativeValueDiagnosticInput): RuntimePropertyResultDiagnostic {
	return {
		code: 'invalid-property-result',
		location: propertyLocation(widgetId, name),
		result,
		message: input.message,
		...(input.path === undefined ? {} : { path: input.path }),
		...(input.reason === undefined ? {} : { reason: input.reason }),
		...(input.details === undefined ? {} : { details: input.details }),
	}
}

export function buildMethodArgsDiagnostic(widgetId: WidgetId, name: WidgetMemberKey, args: readonly unknown[], input: RelativeValueDiagnosticInput): RuntimeMethodArgsDiagnostic {
	return {
		code: 'invalid-method-arguments',
		location: methodLocation(widgetId, name),
		args,
		message: input.message,
		...(input.path === undefined ? {} : { path: input.path }),
		...(input.reason === undefined ? {} : { reason: input.reason }),
		...(input.details === undefined ? {} : { details: input.details }),
	}
}

export function buildDefaultMethodArgsDiagnostic(widgetId: WidgetId, name: WidgetMemberKey, args: readonly unknown[]): RuntimeMethodArgsDiagnostic {
	return buildMethodArgsDiagnostic(widgetId, name, args, { message: 'The method arguments failed validation.' })
}

export function buildMethodResultDiagnostic(widgetId: WidgetId, name: WidgetMemberKey, result: unknown, input: RelativeValueDiagnosticInput): RuntimeMethodResultDiagnostic {
	return {
		code: 'invalid-method-result',
		location: methodLocation(widgetId, name),
		result,
		message: input.message,
		...(input.path === undefined ? {} : { path: input.path }),
		...(input.reason === undefined ? {} : { reason: input.reason }),
		...(input.details === undefined ? {} : { details: input.details }),
	}
}

/** A watcher returns nothing, so unlike a Method's the diagnostic carries no `result`. */
export function buildWatcherResultDiagnostic(widgetId: WidgetId, name: WidgetMemberKey, input: RelativeValueDiagnosticInput): RuntimeWatcherResultDiagnostic {
	return {
		code: 'invalid-watcher-result',
		location: watcherLocation(widgetId, name),
		message: input.message,
		...(input.path === undefined ? {} : { path: input.path }),
		...(input.reason === undefined ? {} : { reason: input.reason }),
		...(input.details === undefined ? {} : { details: input.details }),
	}
}

export interface ReceivedBox { readonly value: unknown }

export interface DependencyDiagnosticParams {
	readonly widgetId: WidgetId
	readonly name: WidgetMemberKey
	readonly dependency: BlueprintDependencyReference
	readonly message: string
	readonly received?: ReceivedBox
	readonly cause?: RuntimeWidgetDiagnostic
	readonly related: RuntimePrimitiveDiagnosticLocation
}

export function buildPropertyDependencyDiagnostic(params: DependencyDiagnosticParams): RuntimePropertyDependencyDiagnostic {
	const base = {
		location: propertyLocation(params.widgetId, params.name),
		dependency: params.dependency,
		related: [params.related] as const,
		message: params.message,
	}
	if (params.received !== undefined)
		return { ...base, code: 'dependency-value-rejected', received: params.received.value } as RuntimePropertyDependencyDiagnostic
	return { ...base, code: 'dependency-target-failed', cause: params.cause! } as RuntimeDependencyTargetFailedDiagnostic & { location: { type: 'property', widgetId: WidgetId, name: WidgetMemberKey } }
}

export function buildMethodDependencyDiagnostic(params: DependencyDiagnosticParams): RuntimeMethodDependencyDiagnostic {
	const base = {
		location: methodLocation(params.widgetId, params.name),
		dependency: params.dependency,
		related: [params.related] as const,
		message: params.message,
	}
	if (params.received !== undefined)
		return { ...base, code: 'dependency-value-rejected', received: params.received.value } as RuntimeMethodDependencyDiagnostic
	return { ...base, code: 'dependency-target-failed', cause: params.cause! } as RuntimeDependencyTargetFailedDiagnostic & { location: { type: 'method', widgetId: WidgetId, name: WidgetMemberKey } }
}

export function buildWatcherDependencyDiagnostic(params: DependencyDiagnosticParams): RuntimeWatcherDependencyDiagnostic {
	const base = {
		location: watcherLocation(params.widgetId, params.name),
		dependency: params.dependency,
		related: [params.related] as const,
		message: params.message,
	}
	if (params.received !== undefined)
		return { ...base, code: 'dependency-value-rejected', received: params.received.value } as RuntimeWatcherDependencyDiagnostic
	return { ...base, code: 'dependency-target-failed', cause: params.cause! } as RuntimeWatcherDependencyDiagnostic
}
