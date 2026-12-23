import type {
	BlueprintDependencyReference,
	BlueprintNodeDiagnostic,
	BlueprintNodeDiagnosticLocation,
	RuntimeMethodDiagnostic,
	RuntimePropertyDiagnostic,
	RuntimeStateDiagnostic,
} from '@deviltea/widget-core'
import type {
	BlueprintInspection,
	BlueprintInspectionDependency,
	InspectionNodeId,
	RuntimeInspection,
	RuntimePropertyInspectionSnapshot,
	RuntimeWidgetInspection,
} from '@deviltea/widget-core/inspection'
import type {
	InspectorBlueprintSnapshot,
	InspectorDependency,
	InspectorDependencyReference,
	InspectorDiagnostic,
	InspectorDiagnosticLocation,
	InspectorRuntimeDiagnostic,
	InspectorRuntimeMemberSnapshot,
	InspectorRuntimeMethodSnapshot,
	InspectorRuntimePropertySnapshot,
	InspectorRuntimeWidgetSnapshot,
	InspectorSlot,
} from './protocol'
import type { InspectableValue, InspectableValueEncodingOptions } from './value'
import { INSPECTOR_PROTOCOL_VERSION } from './protocol'
import { encodeInspectableValue } from './value'

function wireNodeId(nodeId: InspectionNodeId): number {
	return nodeId
}

// Every DTO below is built by naming its fields. Spreading a Core object would let any field Core adds
// later reach the wire at whatever protocol minor is negotiated.

function projectDependencyTarget(target: BlueprintDependencyReference['target']): InspectorDependencyReference['target'] {
	switch (target.type) {
		case 'self':
			return { type: 'self' }
		case 'root':
			return { type: 'root' }
		case 'parent':
			return { type: 'parent', optional: target.optional }
		case 'widget':
			return { type: 'widget', widgetId: target.widgetId, optional: target.optional }
	}
}

function projectDependencyOperation(operation: BlueprintDependencyReference['operation']): InspectorDependencyReference['operation'] {
	switch (operation.type) {
		case 'state-get':
			return { type: 'state-get', key: operation.key }
		case 'state-set':
			return { type: 'state-set', key: operation.key }
		case 'property-get':
			return { type: 'property-get', name: operation.name }
		case 'method-invoke':
			return { type: 'method-invoke', name: operation.name }
	}
}

function projectDependencyReference(reference: BlueprintDependencyReference): InspectorDependencyReference {
	return {
		target: projectDependencyTarget(reference.target),
		operation: projectDependencyOperation(reference.operation),
	}
}

function projectDependency(dependency: BlueprintInspectionDependency): InspectorDependency {
	const base = {
		path: [...dependency.path],
		reference: projectDependencyReference(dependency.reference),
	}
	if (dependency.status === 'resolved') {
		return {
			...base,
			status: 'resolved',
			target: {
				nodeId: wireNodeId(dependency.target.nodeId),
				member: { type: dependency.target.member.type, name: dependency.target.member.name },
			},
		}
	}
	if (dependency.status === 'invalid') {
		return {
			...base,
			status: 'invalid',
			...(dependency.targetNodeId === undefined ? {} : { targetNodeId: wireNodeId(dependency.targetNodeId) }),
		}
	}
	return { ...base, status: 'absent' }
}

/** The first protocol minor that knows watchers: a peer below it gets the shapes of 1.0. */
const WATCHERS_MINOR = 1

/** `null` for a location the peer cannot be told: a node of another Blueprint, or a watcher below {@link WATCHERS_MINOR}. */
function projectDiagnosticLocation(
	inspection: BlueprintInspection,
	location: BlueprintNodeDiagnosticLocation,
	protocolMinor: number,
): InspectorDiagnosticLocation | null {
	const nodeId = inspection.getNodeId(location.node)
	if (nodeId === null)
		return null
	const wireId = wireNodeId(nodeId)
	switch (location.type) {
		case 'widget':
			return { type: 'widget', nodeId: wireId }
		case 'slot':
			return { type: 'slot', nodeId: wireId, slot: location.slot }
		case 'slot-child':
			return { type: 'slot-child', nodeId: wireId, slot: location.slot, index: location.index }
		case 'property':
			return { type: 'property', nodeId: wireId, name: location.name }
		case 'method':
			return { type: 'method', nodeId: wireId, name: location.name }
		case 'watcher':
			return protocolMinor < WATCHERS_MINOR ? null : { type: 'watcher', nodeId: wireId, name: location.name }
	}
}

function projectDiagnostic(
	inspection: BlueprintInspection,
	diagnostic: BlueprintNodeDiagnostic,
	encoding: InspectableValueEncodingOptions,
	protocolMinor: number,
): InspectorDiagnostic | null {
	const location = projectDiagnosticLocation(inspection, diagnostic.location, protocolMinor)
	if (location === null)
		return null

	const related = 'related' in diagnostic && diagnostic.related !== undefined
		? diagnostic.related
				.map(item => projectDiagnosticLocation(inspection, item, protocolMinor))
				.filter((item): item is InspectorDiagnosticLocation => item !== null)
		: undefined

	return {
		code: diagnostic.code,
		message: diagnostic.message,
		location,
		...(related === undefined ? {} : { related }),
		...('path' in diagnostic && diagnostic.path !== undefined
			? { path: diagnostic.path.map(segment => typeof segment === 'symbol' ? segment.description ?? 'Symbol()' : segment) as (string | number)[] }
			: {}),
		...('reason' in diagnostic && typeof diagnostic.reason === 'string' ? { reason: diagnostic.reason } : {}),
		...('details' in diagnostic && diagnostic.details !== undefined ? { details: encodeInspectableValue(diagnostic.details, encoding) } : {}),
		...('dependency' in diagnostic ? { dependency: projectDependencyReference(diagnostic.dependency) } : {}),
	}
}

function projectSourceSlots(sourceSlots: BlueprintInspection['nodes'][number]['sourceSlots']): readonly InspectorSlot[] {
	return sourceSlots.map(slot => ({
		name: slot.name,
		placement: slot.placement,
		children: slot.children.map(wireNodeId),
	}))
}

export function projectBlueprintSnapshot(
	runtimeId: string,
	inspection: BlueprintInspection,
	encoding: InspectableValueEncodingOptions,
	/** The minor the answer is in: watchers are left out below 1.1. */
	protocolMinor: number = INSPECTOR_PROTOCOL_VERSION.minor,
): InspectorBlueprintSnapshot {
	const withWatchers = protocolMinor >= WATCHERS_MINOR
	return {
		runtimeId,
		rootNodeId: wireNodeId(inspection.rootNodeId),
		nodes: inspection.nodes.map((node) => {
			const diagnostics = node.node.diagnostics
				.map(diagnostic => projectDiagnostic(inspection, diagnostic, encoding, protocolMinor))
				.filter((diagnostic): diagnostic is InspectorDiagnostic => diagnostic !== null)
			const base = {
				nodeId: wireNodeId(node.nodeId),
				resolved: node.resolved,
				sourceSlots: projectSourceSlots(node.sourceSlots),
				diagnostics,
			}
			if (!node.resolved)
				return base

			return {
				...base,
				widgetId: node.node.id,
				widgetType: node.node.type,
				capabilities: {
					config: node.capabilities.config,
					slots: node.capabilities.slots,
					state: node.capabilities.state,
					properties: node.capabilities.properties,
					methods: node.capabilities.methods,
					...(withWatchers ? { watchers: node.capabilities.watchers } : {}),
					events: node.capabilities.events,
				},
				events: node.events.map(event => ({ type: 'event' as const, name: event.name })),
				semanticSlots: node.semanticSlots.map(slot => ({
					name: slot.name,
					children: slot.children.map(wireNodeId),
				})),
				state: node.state.map(member => ({
					type: 'state' as const,
					name: member.name,
					authorWritable: member.authorWritable,
				})),
				properties: node.properties.map(member => ({
					type: 'property' as const,
					name: member.name,
					valueContractId: member.valueContractId,
					dependencies: member.dependencies.map(projectDependency),
				})),
				methods: node.methods.map(member => ({
					type: 'method' as const,
					name: member.name,
					transitivelyWrites: member.transitivelyWrites,
					transitivelyEmits: member.transitivelyEmits,
					dependencies: member.dependencies.map(projectDependency),
				})),
				...(withWatchers
					? {
							watchers: node.watchers.map(member => ({
								type: 'watcher' as const,
								name: member.name,
								immediate: member.immediate,
								dependencies: member.dependencies.map(dependency => ({ ...projectDependency(dependency), triggers: dependency.triggers })),
							})),
						}
					: {}),
			}
		}),
		invalidCycles: inspection.invalidCycles.map(cycle => ({
			members: cycle.members.map(member => ({
				nodeId: wireNodeId(member.nodeId),
				member: { type: member.member.type, name: member.member.name },
			})),
		})),
	}
}

/**
 * What a State, Property or Method can report. The Runtime diagnostics of watchers do not reach the wire: a watcher
 * is no Runtime member, and nothing can depend on one, so none is the cause of another diagnostic either.
 */
type RuntimeMemberDiagnostic = RuntimeStateDiagnostic | RuntimePropertyDiagnostic | RuntimeMethodDiagnostic

function projectRuntimeDiagnosticLocation(location: RuntimeMemberDiagnostic['location']): InspectorRuntimeDiagnostic['location'] {
	return {
		type: location.type,
		widgetId: location.widgetId,
		name: location.type === 'state' ? location.key : location.name,
	}
}

function projectRuntimeDiagnostic(diagnostic: RuntimeMemberDiagnostic, encoding: InspectableValueEncodingOptions): InspectorRuntimeDiagnostic {
	return {
		code: diagnostic.code,
		message: diagnostic.message,
		location: projectRuntimeDiagnosticLocation(diagnostic.location),
		...('path' in diagnostic && diagnostic.path !== undefined
			? { path: diagnostic.path.map(segment => typeof segment === 'symbol' ? segment.description ?? 'Symbol()' : segment) as (string | number)[] }
			: {}),
		...('reason' in diagnostic && typeof diagnostic.reason === 'string' ? { reason: diagnostic.reason } : {}),
		...('details' in diagnostic && diagnostic.details !== undefined ? { details: encodeInspectableValue(diagnostic.details, encoding) } : {}),
		...('dependency' in diagnostic ? { dependency: projectDependencyReference(diagnostic.dependency) } : {}),
		...('candidate' in diagnostic ? { candidate: encodeInspectableValue(diagnostic.candidate, encoding) } : {}),
		...('received' in diagnostic ? { received: encodeInspectableValue(diagnostic.received, encoding) } : {}),
		...('result' in diagnostic ? { result: encodeInspectableValue(diagnostic.result, encoding) } : {}),
		...('args' in diagnostic ? { args: diagnostic.args.map(value => encodeInspectableValue(value, encoding)) } : {}),
		...('related' in diagnostic ? { related: diagnostic.related.map(projectRuntimeDiagnosticLocation) } : {}),
		...('cause' in diagnostic ? { cause: projectRuntimeDiagnostic(diagnostic.cause, encoding) } : {}),
	}
}

function projectPropertySnapshot(name: string, snapshot: RuntimePropertyInspectionSnapshot<unknown>, encoding: InspectableValueEncodingOptions): InspectorRuntimePropertySnapshot {
	if (snapshot.status === 'never-evaluated')
		return { type: 'property', name, snapshot: { status: 'never-evaluated' } }

	return {
		type: 'property',
		name,
		snapshot: {
			status: 'completed',
			result: snapshot.result.ok
				? { ok: true, value: encodeInspectableValue(snapshot.result.value, encoding) }
				: { ok: false, diagnostics: snapshot.result.failure.diagnostics.map(diagnostic => projectRuntimeDiagnostic(diagnostic, encoding)) },
		},
	}
}

/**
 * Projects a Method's current diagnostic snapshot. Each diagnostic goes through the same
 * field-by-field projection as a Property failure, so `args`, `result`, `details`, `dependency`, `related` and
 * `cause` are named and every value is encoded within the Agent's value limits.
 */
export function projectRuntimeMethodSnapshot(
	name: string,
	diagnostics: readonly RuntimeMethodDiagnostic[],
	encoding: InspectableValueEncodingOptions,
): InspectorRuntimeMethodSnapshot {
	return {
		type: 'method',
		name,
		diagnostics: diagnostics.map(diagnostic => projectRuntimeDiagnostic(diagnostic, encoding)),
	}
}

export function projectRuntimeMemberSnapshot(
	widget: RuntimeWidgetInspection,
	member: { readonly type: 'state' | 'property', readonly name: string },
	encoding: InspectableValueEncodingOptions,
): InspectorRuntimeMemberSnapshot | null {
	if (member.type === 'state') {
		const inspection = widget.getState(member.name)
		if (inspection === null)
			return null
		return {
			type: 'state',
			name: member.name,
			value: encodeInspectableValue(inspection.getSnapshot().value, encoding),
		}
	}

	const inspection = widget.getProperty(member.name)
	return inspection === null ? null : projectPropertySnapshot(member.name, inspection.getSnapshot(), encoding)
}

export function projectRuntimeWidgetSnapshot(
	runtimeId: string,
	runtimeInspection: RuntimeInspection,
	nodeId: InspectionNodeId,
	encoding: InspectableValueEncodingOptions,
	/** Reads a Method's current diagnostics from the public Runtime, or `null` when the Method cannot be read. */
	readMethodDiagnostics: (name: string) => readonly RuntimeMethodDiagnostic[] | null,
): InspectorRuntimeWidgetSnapshot | null {
	const widget = runtimeInspection.getWidget(nodeId)
	if (widget === null || !widget.blueprintNode.resolved)
		return null

	const members: InspectorRuntimeMemberSnapshot[] = []
	for (const state of widget.blueprintNode.state) {
		const projected = projectRuntimeMemberSnapshot(widget, state, encoding)
		if (projected !== null)
			members.push(projected)
	}
	for (const property of widget.blueprintNode.properties) {
		const projected = projectRuntimeMemberSnapshot(widget, property, encoding)
		if (projected !== null)
			members.push(projected)
	}
	for (const method of widget.blueprintNode.methods) {
		const diagnostics = readMethodDiagnostics(method.name)
		if (diagnostics !== null)
			members.push(projectRuntimeMethodSnapshot(method.name, diagnostics, encoding))
	}

	return {
		ref: { runtimeId, nodeId: wireNodeId(nodeId) },
		widgetId: widget.blueprintNode.node.id,
		widgetType: widget.blueprintNode.node.type,
		members,
	}
}

export function projectEventArgs(args: readonly unknown[], encoding: InspectableValueEncodingOptions): readonly InspectableValue[] {
	return args.map(value => encodeInspectableValue(value, encoding))
}
