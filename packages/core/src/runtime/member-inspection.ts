/**
 * The inspection functions of a State's and a Property's record: the retained fact and its listener registrations
 * (see `StatePrimitive` and `PropertyPrimitive`). In a module of their own that imports only types, so that the
 * `@deviltea/widget-core/inspection` subpath, which calls them, does not load the State and Property primitives.
 */

import type { PropertyInspectionSnapshot, PropertyPrimitive } from './property'
import type { StatePrimitive } from './state'

/** The retained inspection fact of `s`. */
export function readStateInspection(s: StatePrimitive): Readonly<{ value: unknown }> {
	return s.inspectionSnapshot ??= Object.freeze({ value: s.inspectionValue })
}

/** Registers an inspection listener of `s`; returns its unsubscribe. */
export function subscribeStateInspection(s: StatePrimitive, listener: (snapshot: Readonly<{ value: unknown }>) => void): () => void {
	const entry = { listener }
	if (s.inspectionListeners === null)
		s.inspectionListeners = []
	s.inspectionListeners.push(entry)
	return () => {
		if (s.inspectionListeners === null)
			return
		const index = s.inspectionListeners.indexOf(entry)
		if (index !== -1)
			s.inspectionListeners.splice(index, 1)
	}
}

/** The retained inspection fact of `p`. */
export function readPropertyInspection(p: PropertyPrimitive): PropertyInspectionSnapshot {
	return p.inspectionSnapshot ??= Object.freeze({ status: 'completed', result: p.lastPublishedResult! })
}

/** Registers an inspection listener of `p`; returns its unsubscribe. */
export function subscribePropertyInspection(p: PropertyPrimitive, listener: (snapshot: PropertyInspectionSnapshot) => void): () => void {
	const entry = { listener, active: true }
	if (p.inspectionListeners === null)
		p.inspectionListeners = []
	p.inspectionListeners.push(entry)
	return () => {
		entry.active = false
		if (p.inspectionListeners === null)
			return
		const index = p.inspectionListeners.indexOf(entry)
		if (index !== -1)
			p.inspectionListeners.splice(index, 1)
	}
}
