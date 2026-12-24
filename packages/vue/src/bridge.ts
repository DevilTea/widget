/**
 * Lazy Runtime -> Vue value/callable bridge primitives.
 *
 * Normative source: diagnostic #13 checkpoint C/F/G. The Runtime is the sole source of truth: every ref
 * created here is a `customRef` with no authoritative mirrored cache, activates its underlying Runtime
 * subscription only on first `.value` read, and every listener only calls `trigger()` — it never
 * writes a locally cached value. `.value` getters always re-read the Runtime directly.
 */

import type { Ref } from 'vue'
import type { RuntimeMethodLike, RuntimePropertyLike, RuntimeStateLike } from './context'
import { customRef } from 'vue'
import { WidgetVueIntegrationError } from './errors'

export type RegisterCleanup = (cleanup: () => void) => void

/**
 * Collision-safe lazy keyed surface over the Runtime's declared `members` (the Runtime's own keyed
 * surface object, the authoritative member inventory). The surface is an ordinary, frozen,
 * null-prototype object whose own enumerable properties are exactly the declared members (including
 * `__proto__` / `constructor`), each an accessor that runs `materialize` at most once on first read
 * and caches the result by identity, so repeated access returns the exact same member wrapper. `in`,
 * `Object.keys`, `Reflect.ownKeys` and property descriptors reflect exactly the declared members: an
 * undeclared key is `undefined` and absent from `in`. Listing keys materializes nothing and never
 * reads or subscribes the Runtime (spread reads each member, which materializes its wrapper
 * passively). Being frozen, assigning to a member or adding/defining a property throws instead of
 * writing anywhere hidden, and `Object.freeze`/`seal`/`preventExtensions` on it are harmless.
 */
export function createLazyKeyedSurface<T>(members: object, materialize: (key: string) => T | undefined): Readonly<Record<string, T>> {
	const surface = Object.create(null) as Record<string, T>

	for (const key of Object.keys(members)) {
		let cached: T | undefined
		Object.defineProperty(surface, key, {
			get() {
				if (cached !== undefined)
					return cached

				const value = materialize(key)
				if (value !== undefined)
					cached = value

				return value
			},
			// No `set` key: it defaults to `undefined`, and V8 defines an accessor much more slowly (about
			// 1.5 times the cost here) when the descriptor names `set: undefined`. Known limit: the descriptor is an ordinary
			// object, so a `set` an application adds to `Object.prototype` would be read as the setter.
			enumerable: true,
			configurable: false,
		})
	}

	return Object.freeze(surface)
}

/**
 * Writable `Ref<T | null>` projection of a `RuntimeState`. Rejection explicitly `trigger()`s so
 * consumers (in particular `v-model`) re-read the authoritative Runtime value instead of keeping an
 * optimistically-assigned candidate.
 */
export function createStateRef(state: RuntimeStateLike, registerCleanup: RegisterCleanup): Ref<unknown> {
	let activated = false

	return customRef<unknown>((track, trigger) => ({
		get() {
			if (!activated) {
				activated = true
				registerCleanup(state.subscribe(() => trigger()))
			}
			track()
			return state.get()
		},
		set(candidate) {
			const result = state.set(candidate)
			if (!result.ok)
				trigger()
		},
	}))
}

/**
 * Readonly `Ref<T | null>` projection of a `RuntimeProperty`. `ExecutionResult.ok(value)`
 * projects to `value`; `failure` projects to `null` with no last-successful fallback.
 */
export function createPropertyRef(property: RuntimePropertyLike, registerCleanup: RegisterCleanup): Ref<unknown> {
	let activated = false

	return customRef<unknown>((track, trigger) => ({
		get() {
			if (!activated) {
				activated = true
				registerCleanup(property.subscribe(() => trigger()))
			}
			track()
			const result = property.get()
			return result.ok ? result.value : null
		},
		set() {
			throw new WidgetVueIntegrationError('readonly-projection-write', 'This Vue projection is read-only: properties cannot be written through `useProperties()`.')
		},
	}))
}

/**
 * Readonly `Ref<readonly Diagnostic[]>` projection shared by every `getDiagnostics()` / `subscribeDiagnostics()`
 * channel (state member, property member, method member, and the widget-level aggregate). Snapshot
 * objects/order are forwarded exactly as `@deviltea/widget-core` produced them.
 */
export function createDiagnosticsRef<Diagnostic>(
	getDiagnostics: () => readonly Diagnostic[],
	subscribeDiagnostics: (listener: (diagnostics: readonly Diagnostic[]) => void) => () => void,
	registerCleanup: RegisterCleanup,
): Ref<readonly Diagnostic[]> {
	let activated = false

	return customRef<readonly Diagnostic[]>((track, trigger) => ({
		get() {
			if (!activated) {
				activated = true
				registerCleanup(subscribeDiagnostics(() => trigger()))
			}
			track()
			return getDiagnostics()
		},
		set() {
			throw new WidgetVueIntegrationError('readonly-projection-write', 'This Vue projection is read-only: diagnostic snapshots cannot be written.')
		},
	}))
}

/**
 * Stable callable wrapper over a `RuntimeMethod`. Semantic ok projects to its value; semantic
 * failure projects to `null`. Implementation-contract exceptions and disposed-runtime errors propagate
 * unchanged — this wrapper never catches them. No subscription, no ref: methods are not reactive
 * values.
 */
export function createMethodWrapper(method: RuntimeMethodLike): (...args: readonly unknown[]) => unknown {
	return (...args: readonly unknown[]) => {
		const result = method(...args)
		return result.ok ? result.value : null
	}
}
