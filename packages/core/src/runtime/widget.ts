/**
 * RuntimeWidget assembly.
 *
 * Distributed by plugin type; exposes `state`/`properties`/`methods`/`events` exactly when the plugin
 * declares that capability (declaration presence, so an explicitly empty capability still yields an
 * empty surface). Identity/static fields (`id`, `type`, `blueprintNode`)
 * stay readable after Runtime disposal because they are plain immutable references, not live
 * operations. `getDiagnostics`/`subscribeDiagnostics` are unconditional — every widget aggregates to its own
 * diagnostic surface regardless of declared capabilities, per diagnostic #10 amendment "RuntimeWidget aggregate
 * diagnostic surface" — and are live operations, so they throw `WidgetSystemRuntimeDisposedError` after
 * Runtime disposal like every other live query/subscription. A widget with the state capability also
 * gets `resetState()`, the widget-scoped form of the Runtime's (same shared implementation).
 *
 * Member names are not restricted (`constructor`/`__proto__` stay legitimate keys), so every surface
 * keyed by an arbitrary member name is built on a null-prototype record rather than plain `{}` —
 * bracket-assigning a `"__proto__"` key into an ordinary object mutates its prototype instead of
 * creating an own member.
 *
 * Normative contract: DevilTea/widget Discussion #12, Core composition architecture topic. Historical source (migrated): diagnostic #10 consolidated handoff §20, amendment "builder/member-key" (special
 * JavaScript names stay safe via `Map`/null-prototype storage rather than ordinary object semantics),
 * amendment "RuntimeWidget aggregate diagnostic surface".
 */

import type { CompiledResolvedWidgetNode } from '../internal/contract'
import type { RuntimeContext } from './context'
import type { PrimitiveRegistryEntry } from './deps'
import type { StateLedger } from './state'
import { readWidgetPluginDefinition } from '../plugin'
import { isRuntimeIdle } from './adapter'
import { createRuntimeWidgetDiagnosticsAggregate } from './aggregate'
import { restoreInitialState } from './state'

/** `stateStart` and `stateEnd` bound the ledger ordinals of this widget's State members. */
export function buildRuntimeWidget(context: RuntimeContext, node: CompiledResolvedWidgetNode, entry: PrimitiveRegistryEntry, ledger: StateLedger, stateStart: number, stateEnd: number): unknown {
	const diagnosticsAggregate = createRuntimeWidgetDiagnosticsAggregate(context, entry, node.id)

	const widget: Record<string, unknown> = {
		id: node.id,
		type: node.type,
		blueprintNode: node.publicNode,
		getDiagnostics: diagnosticsAggregate.getDiagnostics,
		subscribeDiagnostics: diagnosticsAggregate.subscribeDiagnostics,
	}

	const definition = readWidgetPluginDefinition(node.plugin)

	if (definition.state !== null) {
		const stateSurface: Record<string, unknown> = Object.create(null)
		for (const key of entry.state.keys())
			stateSurface[key] = entry.state.get(key)!.public
		widget.state = Object.freeze(stateSurface)
		widget.resetState = () => {
			if (context.watchers === null)
				restoreInitialState(context, ledger, stateStart, stateEnd)
			else
				context.watchers.run(writtenOnly => restoreInitialState(context, ledger, stateStart, stateEnd, writtenOnly), isRuntimeIdle())
		}
	}

	if (definition.properties !== null) {
		const propertiesSurface: Record<string, unknown> = Object.create(null)
		for (const name of entry.properties.keys())
			propertiesSurface[name] = entry.properties.get(name)!.public
		widget.properties = Object.freeze(propertiesSurface)
	}

	if (definition.methods !== null) {
		const methodsSurface: Record<string, unknown> = Object.create(null)
		for (const name of entry.methods.keys())
			methodsSurface[name] = entry.methods.get(name)!.public
		widget.methods = Object.freeze(methodsSurface)
	}

	if (definition.events !== null) {
		const eventsSurface: Record<string, unknown> = Object.create(null)
		for (const name of entry.events.keys())
			eventsSurface[name] = entry.events.get(name)!.public
		widget.events = Object.freeze(eventsSurface)
	}

	return Object.freeze(widget)
}
