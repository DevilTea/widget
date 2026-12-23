/**
 * Resolves the argument of `runtime.loadState()` against the compiled Blueprint, before anything is written.
 *
 * The values are often stored data from an older Blueprint, so what does not fit is skipped, not an error: a
 * malformed record, an unknown widget or key, and a widget without State each give one Diagnostic, and every
 * other value is still set. Whether a value itself is acceptable is not decided here, but by the State's
 * `validate`, as for every `set()`.
 *
 * Normative contract: DevilTea/widget Discussion #12, "Watchers, and `loadState()` in place of
 * `overrideStateDefaults`", decision 9.
 */

import type { LoadStateDiagnostic } from '../diagnostic'
import type { CompiledBlueprint, InternalNodeId } from '../internal/contract'
import type { WidgetId, WidgetMemberKey } from '../types'
import { EMPTY_DIAGNOSTICS } from '../diagnostic'
import { readWidgetPluginDefinition } from '../plugin'
import { freezeDiagnosticSnapshot } from './diagnostics'

export interface StateCandidate {
	readonly nodeId: InternalNodeId
	readonly key: WidgetMemberKey
	readonly value: unknown
}

export interface StateValuesResolution {
	readonly candidates: readonly StateCandidate[]
	readonly diagnostics: readonly LoadStateDiagnostic[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function resolveStateValues(compiled: CompiledBlueprint, values: Readonly<Record<WidgetId, Readonly<Record<WidgetMemberKey, unknown>>>>): StateValuesResolution {
	const candidates: StateCandidate[] = []
	const diagnostics: LoadStateDiagnostic[] = []
	const skip = (code: Exclude<LoadStateDiagnostic['code'], 'invalid-state-values'>, path: readonly string[], message: string): void => {
		diagnostics.push({ code, location: { type: 'runtime' }, path, message })
	}

	if (!isRecord(values)) {
		return {
			candidates,
			diagnostics: freezeDiagnosticSnapshot([{ code: 'invalid-state-values', location: { type: 'runtime' }, message: 'The values are not a record of widget ids.' }]),
		}
	}

	for (const widgetId of Object.keys(values)) {
		const nodeId = compiled.nodeIdsByWidgetId.get(widgetId)?.[0]
		const node = nodeId === undefined ? undefined : compiled.nodes[nodeId]
		if (nodeId === undefined || node === undefined || !node.resolved) {
			skip('unknown-state-widget', [widgetId], `Unknown widget id "${widgetId}".`)
			continue
		}
		if (readWidgetPluginDefinition(node.plugin).state === null) {
			skip('unsupported-state-target', [widgetId], `Widget "${widgetId}" has no state capability.`)
			continue
		}
		const fragment: unknown = values[widgetId]
		if (!isRecord(fragment)) {
			skip('invalid-state-fragment', [widgetId], `The values of widget "${widgetId}" are not a record of State members.`)
			continue
		}
		for (const key of Object.keys(fragment)) {
			if (node.state.has(key))
				candidates.push({ nodeId, key, value: fragment[key] })
			else
				skip('unknown-state-member', [widgetId, key], `Unknown State member "${key}" on widget "${widgetId}".`)
		}
	}

	return { candidates, diagnostics: diagnostics.length === 0 ? EMPTY_DIAGNOSTICS : freezeDiagnosticSnapshot(diagnostics) }
}
