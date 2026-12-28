/**
 * Synchronous semantic-boundary guard.
 *
 * Normative contract: DevilTea/widget Discussion #12, Core composition architecture topic. Historical source (migrated): diagnostic #10 amendment "synchronous core boundary and future async seams" /
 * consolidated handoff §16: a semantic callback returning a thenable is an implementation-contract
 * violation, not a Blueprint/Runtime Diagnostic and not an `ExecutionResult.failure`, so it throws.
 *
 * `PromiseLike` is a structural (duck-typed) contract, not a nominal one, and its `then` method may
 * live on an object *or* on a callable (a function value with a `.then` property is still thenable).
 * Checking `typeof value === 'object'` alone misses that callable case, so both representations are
 * treated as thenable candidates before inspecting `.then`.
 */

import { isJsonValue } from '../json'

export function assertSyncValue(value: unknown, description: string): void
/**
 * The same check for the description `${kind} "${name}"'s ${what}`, which is only built when the check
 * throws: hot paths pass its parts instead of allocating the string on every call.
 */
export function assertSyncValue(value: unknown, kind: string, name: string, what: string): void
export function assertSyncValue(value: unknown, description: string, name?: string, what?: string): void {
	if (
		((typeof value === 'object' && value !== null) || typeof value === 'function')
		&& 'then' in value
		&& typeof (value as { then?: unknown }).then === 'function'
	) {
		const subject = name === undefined ? description : `${description} "${name}"'s ${what}`
		throw new TypeError(`${subject} returned a thenable. The widget-core semantic boundary is synchronous only.`)
	}
}

/**
 * The `details` of a callback-authored diagnostic input must be a JSON value. Anything else is a contract
 * violation, thrown from the `addDiagnostic` call that carried it. A malformed input (not an object) is
 * left to whatever reads it.
 *
 * The error names the callback that called `addDiagnostic`: `pluginType` is the plugin that owns it
 * (`null` for the System-level validator), and the callback is `description`, or
 * `${kind} "${name}"'s ${what}` when `name` is given. Like {@link assertSyncValue}, the parts are only
 * formatted when the check throws, so a collector keeps them instead of building a label per operation.
 */
export function assertDiagnosticDetails(input: unknown, pluginType: string | null, description: string, name?: string, what?: string): void {
	if (typeof input !== 'object' || input === null)
		return
	const details = (input as { readonly details?: unknown }).details
	if (details !== undefined && !isJsonValue(details)) {
		const callback = name === undefined ? description : `${description} "${name}"'s ${what}`
		const subject = pluginType === null ? callback : `Widget plugin "${pluginType}": ${callback}`
		throw new TypeError(`${subject} called addDiagnostic with a "details" that is not a JSON value. This is a plugin implementation bug.`)
	}
}

/**
 * Callback-context lifetime guard: a callback's `addDiagnostic` / `hasAnyDiagnostic` belong to the
 * synchronous call that received them. Calling one after that callback returned or threw is an
 * implementation-contract violation (the operation's diagnostics are already final), so it throws.
 */
export function throwClosedCollector(method: 'addDiagnostic' | 'hasAnyDiagnostic'): never {
	throw new TypeError(`${method} was called after its callback returned. Diagnostics must be reported synchronously while the callback runs.`)
}

/**
 * The same lifetime guard for a callback's dependency callables (`deps.*`) and `emit` callables. They
 * are valid only while the callback that received them is the innermost running callback (see
 * `callbackScope` in `./context`): a call after it returned or threw, or from a listener or another
 * callback running inside it, is an implementation-contract violation and performs nothing.
 */
export function throwClosedCallbackMember(member: 'deps' | 'emit'): never {
	throw new TypeError(`${member === 'deps' ? 'A dependency' : 'An emit'} callable was called outside the callback that received it. Dependency and emit callables must be used synchronously while that callback runs, not after it returned and not from a listener or another callback running inside it.`)
}

/**
 * Thrown by every State write and every emit while a Property's `compute` runs. A `compute` has no side effects: the compiler
 * rejects a Property that depends on a Method that writes or emits, and this is the same rule for a `compute` that reaches a
 * Runtime some other way, by closure for example.
 */
export function throwWriteDuringCompute(widgetId: string, key: string): never {
	throw new TypeError(`State "${key}" of widget "${widgetId}" was written while the compute of a Property was running. A compute must not have side effects: write State from a Method, a watcher or the host.`)
}

/** The same as {@link throwWriteDuringCompute} for an emit. */
export function throwEmitDuringCompute(widgetId: string, name: string): never {
	throw new TypeError(`Event "${name}" of widget "${widgetId}" was emitted while the compute of a Property was running. A compute must not have side effects: emit from a Method or a watcher.`)
}
