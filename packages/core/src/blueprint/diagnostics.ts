/** Framework-owned Blueprint diagnostic construction helpers. */

import type {
	BlueprintConfigDiagnostic,
	BlueprintDefinitionDiagnostic,
	BlueprintDependencyDiagnostic,
	BlueprintDependencyDiagnosticLocation,
	BlueprintDependencyMember,
	BlueprintDependencyReference,
	BlueprintDiagnostic,
	BlueprintStructureDiagnostic,
	BlueprintStructureDiagnosticLocation,
	BlueprintWatcherDiagnosticLocation,
	BlueprintWidgetDiagnosticLocation,
	DiagnosticCollector,
	DiagnosticPath,
} from '../diagnostic'
import type { BlueprintWidgetNode, ResolvedBlueprintWidgetNode } from '../internal/contract'
import type { JsonValue, NonEmptyReadonlyArray, WidgetMemberKey } from '../types'
import { assertDiagnosticDetails, throwClosedCollector } from '../runtime/sync'

/**
 * A compile-time callback's collector. `close()` ends its plugin-facing lifetime once the callback has
 * returned or thrown; a later `addDiagnostic` / `hasAnyDiagnostic` call then throws.
 *
 * `pluginType` (`null` for the System-level validator), `description` and the optional `name` / `what`
 * name the callback for the error a non-JSON `details` throws, formatted only then (see
 * `assertDiagnosticDetails`).
 */
export function createCollector<Input>(pluginType: string | null, description: string, name?: string, what?: string): { readonly collector: DiagnosticCollector<Input>, readonly items: Input[], readonly close: () => void } {
	const items: Input[] = []
	let closed = false
	return {
		items,
		collector: {
			addDiagnostic: (diagnostic) => {
				if (closed)
					throwClosedCollector('addDiagnostic')
				assertDiagnosticDetails(diagnostic, pluginType, description, name, what)
				items.push(diagnostic)
			},
			hasAnyDiagnostic: () => {
				if (closed)
					throwClosedCollector('hasAnyDiagnostic')
				return items.length > 0
			},
		},
		close: () => {
			closed = true
		},
	}
}

export function toNonEmpty<T>(items: readonly T[]): NonEmptyReadonlyArray<T> | undefined {
	return items.length === 0 ? undefined : items as NonEmptyReadonlyArray<T>
}

export function widgetLocation(node: BlueprintWidgetNode): BlueprintWidgetDiagnosticLocation {
	return { type: 'widget', node }
}

const sharedWidgetLocations = new WeakMap<BlueprintWidgetNode, BlueprintWidgetDiagnosticLocation>()

/**
 * The one frozen `widget` location of a node, for `related` lists that mention many nodes (duplicate ids and
 * ambiguous dependency targets build K lists of K-1 locations each). Every list that names the node holds this
 * same object, so a location is built and frozen once per node instead of once per list entry.
 */
export function sharedWidgetLocation(node: BlueprintWidgetNode): BlueprintWidgetDiagnosticLocation {
	let location = sharedWidgetLocations.get(node)
	if (location === undefined) {
		location = Object.freeze(widgetLocation(node))
		sharedWidgetLocations.set(node, location)
	}
	return location
}

export function slotLocation(node: ResolvedBlueprintWidgetNode, slot: WidgetMemberKey): BlueprintStructureDiagnosticLocation {
	return { type: 'slot', node, slot }
}

export function slotChildLocation(node: ResolvedBlueprintWidgetNode, slot: WidgetMemberKey, index: number): BlueprintStructureDiagnosticLocation {
	return { type: 'slot-child', node, slot, index }
}

export function propertyLocation(node: ResolvedBlueprintWidgetNode, name: WidgetMemberKey): BlueprintDependencyDiagnosticLocation {
	return { type: 'property', node, name }
}

export function methodLocation(node: ResolvedBlueprintWidgetNode, name: WidgetMemberKey): BlueprintDependencyDiagnosticLocation {
	return { type: 'method', node, name }
}

export function watcherLocation(node: ResolvedBlueprintWidgetNode, name: WidgetMemberKey): BlueprintWatcherDiagnosticLocation {
	return { type: 'watcher', node, name }
}

export function definitionDiagnostic(node: BlueprintWidgetNode, code: BlueprintDefinitionDiagnostic['code'], message: string, path?: DiagnosticPath, related?: readonly BlueprintWidgetDiagnosticLocation[]): BlueprintDiagnostic {
	const location = widgetLocation(node)
	return {
		code,
		location,
		message,
		...(path === undefined ? {} : { path }),
		...(toNonEmpty(related ?? []) === undefined ? {} : { related: toNonEmpty(related ?? []) }),
	} as BlueprintDiagnostic
}

export function configDiagnostic(node: ResolvedBlueprintWidgetNode, message: string, path?: DiagnosticPath, reason?: string, details?: JsonValue): BlueprintConfigDiagnostic {
	return {
		code: 'invalid-widget-config',
		location: widgetLocation(node),
		message,
		...(path === undefined ? {} : { path }),
		...(reason === undefined ? {} : { reason }),
		...(details === undefined ? {} : { details }),
	}
}

export function structureDiagnostic(node: ResolvedBlueprintWidgetNode, message: string, slot?: WidgetMemberKey, index?: number, related?: readonly BlueprintStructureDiagnosticLocation[], reason?: string, details?: JsonValue): BlueprintStructureDiagnostic {
	const location: BlueprintStructureDiagnosticLocation = slot === undefined
		? widgetLocation(node)
		: index === undefined ? slotLocation(node, slot) : slotChildLocation(node, slot, index)
	return {
		code: 'invalid-widget-structure',
		location,
		message,
		...(toNonEmpty(related ?? []) === undefined ? {} : { related: toNonEmpty(related ?? []) }),
		...(reason === undefined ? {} : { reason }),
		...(details === undefined ? {} : { details }),
	}
}

export function dependencyDiagnostic(node: ResolvedBlueprintWidgetNode, member: BlueprintDependencyMember, code: BlueprintDependencyDiagnostic['code'], message: string, dependency?: BlueprintDependencyReference, related?: readonly BlueprintDependencyDiagnosticLocation[]): BlueprintDependencyDiagnostic {
	const location: BlueprintDependencyDiagnosticLocation = { type: member.type, node, name: member.name }
	return {
		code,
		location,
		message,
		...(dependency === undefined ? {} : { dependency }),
		...(toNonEmpty(related ?? []) === undefined ? {} : { related: toNonEmpty(related ?? []) }),
	} as BlueprintDependencyDiagnostic
}

export function dedupeBy<T>(items: readonly T[], key: (item: T) => string): T[] {
	const seen = new Set<string>()
	const result: T[] = []
	for (const item of items) {
		const itemKey = key(item)
		if (!seen.has(itemKey)) {
			seen.add(itemKey)
			result.push(item)
		}
	}
	return result
}
