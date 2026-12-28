/**
 * Fills the prose of the IR from `plugin.docs` (Core 0.4: the documentation written in the builder) and records what
 * `--check` reports about it (`ir.docsIssues`).
 *
 * The shapes come from the types; the docs are walked beside them:
 * - a docs node's `fields` document the properties of the object types at its position (every member of a union),
 *   `items` the element of an array, `values` the value of a dictionary (an object type with an index signature is a
 *   dictionary, as in Core);
 * - a named type has one entry in the schemas' `$defs`, so its docs are gathered from every place that documents it:
 *   the type docs a `ref` names (`defineTypeDocs`), and the inline docs at each place it is used. The entry holds the
 *   type docs, or the inline docs when every place agrees; a place whose inline docs differ keeps them in a copy of the
 *   type (`copyOf`), which replaces the reference there, in a config, a reason's `details` or another type's docs. A
 *   recursive type, or a place in State, Properties, Methods or Events, cannot hold a copy, so different inline docs
 *   there are a `docs-conflict`; so are two descriptions of a type. The named members of a union take the union's
 *   docs of their keys (`Condition = ... | ConditionTest`). The type's own description comes from its type docs, or from a
 *   docs position that holds the type itself (`config.raw`, `config.resolved`, `items`, `values`, a reason's
 *   `details`); a field, parameter or payload description describes that position, not the type;
 * - a `ref` must name type docs whose name is the type's name (`name-mismatch` otherwise), since that name is the
 *   type's `$defs` entry.
 *
 * Every `undocumented` marker (`null` in `plugin.docs`) is an `undocumented` issue with its plugin and docs path. A
 * member the types declare and the docs leave out (possible only for an untyped plugin), or a docs member the types
 * do not declare, is a `name-mismatch`; a field the types declare and documented docs leave out is a `missing-doc`.
 */

import type { Doc, DocsIssue, NamedType, PluginDocsData, PluginIr, PositionIr, RuntimeFacts, Shape, SystemIr } from './ir'
import { recursiveTypeNames } from './encoding'
import { docOfDescription, emptyDoc } from './ir'

/** The documentation of one value, as in `PluginDocsData`. */
interface DocsNode {
	description?: string | null
	fields?: Record<string, DocsNode | null>
	items?: DocsNode | null
	values?: DocsNode | null
	ref?: string
	/**
	 * Set by `projected`: the description of items or values is not about one named type alone, so it is that of the list or
	 * dictionary, of this one (`own`) or also of those of other members of a union (`shared`).
	 */
	container?: 'own' | 'shared'
}

/** A value of a named type. */
type NamedShape = Extract<Shape, { kind: 'ref' }>

/** Where a docs node was written: the plugin and its path in `plugin.docs`. */
interface Site {
	plugin: string
	path: string
}

function where(site: Site): string {
	return `${site.plugin}: ${site.path}`
}

function child(site: Site, segment: string): Site {
	return { plugin: site.plugin, path: site.path === '' ? segment : `${site.path}.${segment}` }
}

/** The nested docs of a named type, from one place, with what is needed to compare and apply them. */
interface Candidate {
	/** The type's own description from this place: `undefined` when this place does not describe the type itself. */
	description: string | null | undefined
	node: DocsNode
	/** Where the docs were written, for the messages. */
	site: Site
	/** The docs of the plugin that wrote them, whose type docs a `ref` in `node` names. */
	docs: PluginDocsData
	/** Whether the nested docs are waived (the description at this place is `undocumented`). */
	waived: boolean
	/** Whether they document one of several types that a value can have there, so that they may lack what this one has. */
	partial?: boolean
	/** All that a value can be there, where the docs are about more than this type (see `Parts.absorbed`). */
	whole?: Shape
	/** Type docs: their field names are checked against the type. Inline docs were checked where they were written. */
	checkKeys: boolean
	/** The name of the type docs, for the messages; `null` for inline docs. */
	typeDocs: string | null
	/**
	 * The reference to the type at this place, for inline docs: when they differ from the docs of the type's `$defs`
	 * entry, it becomes a copy of the type that holds them. `undefined` for type docs and a description alone.
	 */
	at?: NamedShape
	/** Of docs of an earlier pass (`LateDocs`), which have no `at`: whether their place can hold a copy of the type. */
	isCopyable?: boolean
}

/** A copy of a named type's shape, with empty docs and fresh references, to hold the docs of one place. */
function cloneShape(shape: Shape): Shape {
	// A copy inside the type (made for the docs of the type's entry) is the named type it copies.
	if (shape.kind !== 'ref' && 'copyOf' in shape && shape.copyOf !== undefined)
		return { kind: 'ref', name: shape.copyOf }
	switch (shape.kind) {
		case 'object': {
			const copy: Shape = { kind: 'object', properties: shape.properties.map(property => ({ name: property.name, optional: property.optional, shape: cloneShape(property.shape), doc: emptyDoc() })) }
			if (shape.additional !== undefined)
				copy.additional = cloneShape(shape.additional)
			return copy
		}
		case 'array':
			return { kind: 'array', items: cloneShape(shape.items) }
		case 'record':
			return { kind: 'record', value: cloneShape(shape.value) }
		case 'union':
			return { kind: 'union', members: shape.members.map(cloneShape) }
		case 'string':
			return shape.widgetRef === undefined ? { kind: 'string' } : { kind: 'string', widgetRef: [...shape.widgetRef] }
		default:
			return { ...shape }
	}
}

/** JSON with sorted object keys, so two docs values compare by content. */
function canonical(value: unknown): string {
	if (Array.isArray(value)) {
		return `[${value.map(canonical)
			.join(',')}]`
	}
	if (typeof value === 'object' && value !== null) {
		return `{${Object.keys(value)
			.filter(key => (value as Record<string, unknown>)[key] !== undefined)
			.sort()
			.map(key => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`)
			.join(',')}}`
	}
	return JSON.stringify(value)
}

function resetDocs(ir: SystemIr): void {
	const visit = (shape: Shape, seen: Set<Shape>): void => {
		if (seen.has(shape))
			return
		seen.add(shape)
		if (shape.kind !== 'ref' && 'copyOf' in shape && shape.copyOf !== undefined) {
			// A copy made by an earlier application: the place refers to its named type again.
			const name = shape.copyOf
			for (const key of Object.keys(shape))
				delete (shape as Record<string, unknown>)[key]
			Object.assign(shape, { kind: 'ref', name })
			return
		}
		if (shape.kind === 'object') {
			delete shape.additionalDoc
			for (const property of shape.properties) {
				property.doc = emptyDoc()
				visit(property.shape, seen)
			}
			if (shape.additional !== undefined)
				visit(shape.additional, seen)
		}
		else if (shape.kind === 'array') {
			delete shape.itemsDoc
			visit(shape.items, seen)
		}
		else if (shape.kind === 'record') {
			delete shape.valuesDoc
			visit(shape.value, seen)
		}
		else if (shape.kind === 'union') {
			shape.members.forEach(member => visit(member, seen))
		}
	}
	const seen = new Set<Shape>()
	for (const type of Object.values(ir.types)) {
		type.doc = emptyDoc()
		visit(type.shape, seen)
	}
	for (const plugin of ir.plugins) {
		plugin.doc = emptyDoc()
		if (plugin.config !== null) {
			plugin.config.doc = emptyDoc()
			visit(plugin.config.rawShape, seen)
			visit(plugin.config.resolvedShape, seen)
		}
		for (const slot of plugin.slots)
			slot.doc = emptyDoc()
		for (const member of [...plugin.state, ...plugin.properties]) {
			member.doc = emptyDoc()
			visit(member.shape, seen)
		}
		for (const method of plugin.methods) {
			method.doc = emptyDoc()
			method.returnsDoc = ''
			for (const param of method.params) {
				param.doc = ''
				visit(param.shape, seen)
			}
			visit(method.returnShape, seen)
		}
		for (const watcher of plugin.watchers)
			watcher.doc = emptyDoc()
		for (const event of plugin.events) {
			event.doc = emptyDoc()
			for (const item of event.payload) {
				item.doc = ''
				visit(item.shape, seen)
			}
		}
		for (const reason of plugin.reasons ?? []) {
			reason.doc = emptyDoc()
			if (reason.payload !== null)
				visit(reason.payload.shape, seen)
		}
	}
}

/** A description as one string (the parameters, returns and payload positions keep the whole text). */
function textOf(description: string | null | undefined): string {
	return typeof description === 'string' ? description.trim() : ''
}

interface DocsIds {
	/**
	 * A number that is the same for the same docs. Two documentations that were joined (`together`) can hold one node in many
	 * places, so its text can be exponentially longer than what there is of it.
	 */
	readonly idOf: (node: DocsNode | null | undefined) => number
	/** The same without the description. */
	readonly nestedIdOf: (node: DocsNode) => number
}

function createDocsIds(): DocsIds {
	const ids = new WeakMap<object, number>()
	const idsOfContent = new Map<string, number>()
	const idOfContent = (content: unknown): number => {
		const text = JSON.stringify(content)
		const id = idsOfContent.get(text) ?? idsOfContent.size
		idsOfContent.set(text, id)
		return id
	}
	const nestedParts = ({ ref, fields, items, values }: DocsNode): unknown[] => [
		ref,
		fields && Object.keys(fields)
			.sort()
			.map(key => [key, idOf(fields[key])]),
		idOf(items),
		idOf(values),
	]
	function idOf(node: DocsNode | null | undefined): number {
		if (node === null || node === undefined)
			return node === null ? -1 : -2
		const id = ids.get(node) ?? idOfContent([node.description, node.description === undefined, ...nestedParts(node)])
		ids.set(node, id)
		return id
	}
	return { idOf, nestedIdOf: node => idOfContent(nestedParts(node)) }
}

/**
 * Docs of recursive types that were found in the last pass when the entry of their type had been chosen, by the name of
 * the type. A recursive type has nothing but its entry, so it has to be chosen with them, in whatever order the types are reached.
 * So are docs that lack nothing, where the entry of another type was chosen from some that do.
 */
type LateDocs = ReadonlyMap<string, readonly Candidate[]>

/**
 * In how many passes late docs of one type are added. Joined docs can grow by a level in each, in all of their fields, without
 * end. Counted for each type, since those of one can show what another one lacks, through a chain of types of any length.
 */
const MAX_LATE_ROUNDS = 2

export function applyPluginDocs(ir: SystemIr, runtime: RuntimeFacts): void {
	// The first pass finds the named types that a `ref` documents with their own type docs; the second applies with those
	// type docs known before any type is applied, so the entry does not depend on the order places are reached in.
	// Repeated until no pass reaches new type docs (type docs applied first can reach deeper ones) or finds another member of
	// a union that the types do not name: both only grow, by named types, so this ends.
	let known = new Set<string>()
	const unlistedUnions = new Map<string, Set<string>>()
	const countUnlisted = (): number => [...unlistedUnions.values()].reduce((sum, names) => sum + names.size, 0)
	// Also repeated while docs of a recursive type that say more than its entry are found after that was chosen. What an entry
	// says can change what the docs of others reach, so that is not certain to end by itself.
	const late = new Map<string, Candidate[]>()
	const knownLate = new Set<string>()
	const ids = createDocsIds()
	const lateRounds = new Map<string, number>()
	for (;;) {
		const count = countUnlisted()
		const result = applyOnce(ir, runtime, known, unlistedUnions, late, ids)
		const isSettled = [...result.reached].every(name => known.has(name)) && countUnlisted() === count
		const found = [...result.late].filter(([name]) => (lateRounds.get(name) ?? 0) < MAX_LATE_ROUNDS)
			.flatMap(([name, list]) => list.map(candidate => ({ name, candidate, key: `${name} ${candidate.partial === true} ${ids.nestedIdOf(candidate.node)}` })))
			.filter(({ key }) => !knownLate.has(key))
		if (isSettled && found.length === 0)
			return
		for (const name of new Set(found.map(({ name }) => name)))
			lateRounds.set(name, (lateRounds.get(name) ?? 0) + 1)
		known = new Set([...known, ...result.reached])
		for (const { name, candidate, key } of found) {
			if (!knownLate.has(key))
				late.set(name, [...late.get(name) ?? [], candidate])
			knownLate.add(key)
		}
	}
}

/**
 * The references in the values of State, Properties, Methods and Events, outside any named type: the docs object and
 * the renderer reference show only the member's description there, so a copy's field docs would show nowhere.
 */
function memberReferences(ir: SystemIr): Set<Shape> {
	const references = new Set<Shape>()
	const visit = (shape: Shape): void => {
		if (shape.kind === 'ref')
			references.add(shape)
		else if (shape.kind === 'array')
			visit(shape.items)
		else if (shape.kind === 'record')
			visit(shape.value)
		else if (shape.kind === 'union')
			shape.members.forEach(visit)
		else if (shape.kind === 'object')
			[...shape.properties.map(property => property.shape), ...(shape.additional === undefined ? [] : [shape.additional])].forEach(visit)
	}
	for (const plugin of ir.plugins) {
		for (const member of [...plugin.state, ...plugin.properties])
			visit(member.shape)
		for (const method of plugin.methods) {
			method.params.forEach(param => visit(param.shape))
			visit(method.returnShape)
		}
		for (const event of plugin.events)
			event.payload.forEach(item => visit(item.shape))
	}
	return references
}

/**
 * One application of `plugin.docs`; returns the named types a `ref` `reached` with type docs of their own name, and the
 * docs that came too `late` for the entry of a type (see {@link LateDocs}) and say more than it (`lateBefore`: those of the passes before).
 *
 * `unlistedUnions`: the names of type docs that stand where the types list several named types and that no type here has,
 * each with those types: the docs of a union that the types do not name (see `checkFieldNames`, which adds to it).
 */
function applyOnce(ir: SystemIr, runtime: RuntimeFacts, typeDocsFirst: ReadonlySet<string>, unlistedUnions: Map<string, Set<string>>, lateBefore: LateDocs, { idOf, nestedIdOf }: DocsIds): { reached: Set<string>, late: LateDocs } {
	resetDocs(ir)
	const reachedTypeDocs = new Set<string>()
	const issues: DocsIssue[] = []
	const issue = (kind: DocsIssue['kind'], site: Site, message: string): void => {
		issues.push({ kind, where: where(site), message })
	}
	const docsOf = new Map<string, PluginDocsData | null>(runtime.plugins.map(plugin => [plugin.type, plugin.docs]))
	ir.prose = runtime.plugins.some(plugin => plugin.docs !== null)
	let descriptions = 0
	let documented = 0

	// --- every `undocumented` marker, and the count ----------------------------------------------------
	const countedTypes = new Map<string, { canonical: string, plugin: string }>()
	const walkNode = (node: DocsNode | null | undefined, site: Site, descriptionRequired: boolean): void => {
		if (node === undefined)
			return
		if (node === null) {
			descriptions++
			issue('undocumented', site, `${where(site)} is undocumented.`)
			return
		}
		if (node.description !== undefined || descriptionRequired) {
			descriptions++
			if (typeof node.description === 'string')
				documented++
			else
				issue('undocumented', site, `${where(site)} is undocumented.`)
		}
		for (const [key, field] of Object.entries(node.fields ?? {}))
			walkNode(field, child(child(site, 'fields'), key), true)
		walkNode(node.items, child(site, 'items'), false)
		walkNode(node.values, child(site, 'values'), false)
	}
	const walkDescription = (description: string | null, site: Site): void => {
		descriptions++
		if (description === null)
			issue('undocumented', site, `${where(site)} is undocumented.`)
		else
			documented++
	}
	const walkPositions = (positions: readonly (DocsNode | null)[] | undefined, site: Site): void => {
		positions?.forEach((position, index) => walkNode(position, child(site, String(index)), true))
	}
	for (const plugin of ir.plugins) {
		const docs = docsOf.get(plugin.type)
		if (docs === undefined || docs === null)
			continue
		const site: Site = { plugin: plugin.type, path: '' }
		walkDescription(docs.description, child(site, 'description'))
		if (docs.config !== null) {
			walkDescription(docs.config.description, child(site, 'config'))
			walkNode(docs.config.raw, child(site, 'config.raw'), false)
			walkNode(docs.config.resolved, child(site, 'config.resolved'), false)
		}
		for (const [name, slot] of Object.entries(docs.slots ?? {}))
			walkDescription(slot.description, child(site, `slots.${name}`))
		for (const [name, node] of Object.entries(docs.state ?? {}))
			walkNode(node, child(site, `state.${name}`), true)
		for (const [name, node] of Object.entries(docs.properties ?? {}))
			walkNode(node, child(site, `properties.${name}`), true)
		for (const [name, method] of Object.entries(docs.methods ?? {})) {
			const at = child(site, `methods.${name}`)
			walkDescription(method.description, at)
			walkPositions(method.params, child(at, 'params'))
			walkNode(method.returns, child(at, 'returns'), true)
		}
		for (const [name, watcher] of Object.entries(docs.watchers ?? {}))
			walkDescription(watcher.description, child(site, `watchers.${name}`))
		for (const [name, event] of Object.entries(docs.events ?? {})) {
			const at = child(site, `events.${name}`)
			walkDescription(event.description, at)
			walkPositions(event.payload, child(at, 'payload'))
		}
		for (const [name, reason] of Object.entries(docs.reasons ?? {})) {
			const at = child(site, `reasons.${name}`)
			walkDescription(reason.description, at)
			walkNode(reason.details, child(at, 'details'), false)
		}
		// Type docs are written once and may be referenced by several plugins: counted once, compared by content.
		for (const [name, node] of Object.entries(docs.types)) {
			const counted = countedTypes.get(name)
			const text = canonical(node)
			if (counted === undefined) {
				countedTypes.set(name, { canonical: text, plugin: plugin.type })
				walkNode(node, child(site, `types.${name}`), true)
			}
			else if (counted.canonical !== text) {
				issue('docs-conflict', child(site, `types.${name}`), `The type docs "${name}" of ${plugin.type} differ from those of ${counted.plugin}: one named type has one $defs entry, so give the two different names or make them identical.`)
			}
		}
	}

	// --- the prose, read beside the shapes ----------------------------------------------------------------
	const candidates = new Map<string, Candidate[]>()
	const chosen = new Map<string, Candidate>()
	/** Where docs that may lack fields added to an entry: what the entry was without them, for those that do not lack any. */
	const chosenAlone = new Map<string, Candidate>()
	/** The descriptions that `describeReferred` and `describeElements` found, for when every place is known: they are no docs of the type's parts. */
	const referred: [name: string, candidate: Candidate][] = []
	const queue: string[] = []
	/** Places found after their type was applied, to resolve against its entry. */
	const late: [string, Candidate][] = []
	const processed = new Set<string>()
	const addCandidate = (name: string, candidate: Candidate): void => {
		if (ir.types[name] === undefined)
			return
		const list = candidates.get(name)
		if (list === undefined) {
			candidates.set(name, [candidate])
			queue.push(name)
		}
		else {
			list.push(candidate)
		}
		if (processed.has(name))
			late.push([name, candidate])
	}

	/** The members of a value shape: a union's members (flattened), without `null`. */
	const membersOf = (shape: Shape): Shape[] => shape.kind === 'union'
		? shape.members.flatMap(membersOf)
		: shape.kind === 'null' ? [] : [shape]

	/** Whether a member of the value is untyped (`unknown`, or a type that has no shape here). */
	const isUntypedAt = (shape: Shape): boolean => membersOf(shape)
		.some(member => member.kind === 'unknown')

	/** What the docs at a position document, in every member of its type, named types followed. */
	interface Parts {
		/** Per key of the closed object types, the values it has. */
		readonly fields: ReadonlyMap<string, Shape>
		/** The items of the arrays, and the values of the dictionaries; `null` when there are none. */
		readonly items: Shape | null
		readonly values: Shape | null
		/**
		 * The parts (a key, or `ITEMS` or `VALUES`) that several members have and that are untyped in one: where a value is `unknown` in
		 * one member of a union, it is for Core in all, and only its description is asked for. The docs there may lack fields.
		 */
		readonly absorbed: ReadonlySet<string | symbol>
	}
	const ITEMS = Symbol('items')
	const VALUES = Symbol('values')
	const references = new Map<string, Shape>()
	/** The type of that name as a value, always as the same object. */
	const referenceTo = (name: string): Shape => {
		const reference = references.get(name) ?? { kind: 'ref', name }
		references.set(name, reference)
		return reference
	}
	/** The value as extracted: a copy of a named type (see `resolve`) is that type, and so is a reference that can become one. */
	const asExtracted = (shape: Shape): Shape => {
		if (shape.kind === 'ref')
			return referenceTo(shape.name)
		if ('copyOf' in shape && shape.copyOf !== undefined)
			return referenceTo(shape.copyOf)
		return shape.kind === 'union' ? { ...shape, members: shape.members.map(asExtracted) } : shape
	}
	const knownParts = new WeakMap<Shape, Parts>()
	/** Kept for each value: one that becomes a copy of its named type still has the parts of that. */
	const partsAt = (shape: Shape): Parts => {
		const known = knownParts.get(shape)
		if (known !== undefined)
			return known
		const fields = new Map<string, Shape[]>()
		const items: Shape[] = []
		const values: Shape[] = []
		const seen = new Set<string>()
		const visit = (member: Shape): void => {
			if (member.kind === 'object' && member.additional === undefined) {
				for (const property of member.properties) {
					const shapes = fields.get(property.name)
					const value = asExtracted(property.shape)
					if (shapes === undefined)
						fields.set(property.name, [value])
					else
						shapes.push(value)
				}
			}
			else if (member.kind === 'object') {
				values.push(asExtracted(member.additional!), ...member.properties.map(property => asExtracted(property.shape)))
			}
			else if (member.kind === 'array') {
				items.push(asExtracted(member.items))
			}
			else if (member.kind === 'record') {
				values.push(asExtracted(member.value))
			}
			else if (member.kind === 'ref' && ir.types[member.name] !== undefined && !seen.has(member.name)) {
				seen.add(member.name)
				membersOf(ir.types[member.name]!.shape)
					.forEach(visit)
			}
		}
		membersOf(shape)
			.forEach(visit)
		const isAbsorbed = (shapes: readonly Shape[]): boolean => shapes.length > 1 && shapes.some(isUntypedAt)
		const absorbed = new Set<string | symbol>([...fields.keys()].filter(key => isAbsorbed(fields.get(key)!)))
		if (isAbsorbed(items))
			absorbed.add(ITEMS)
		if (isAbsorbed(values))
			absorbed.add(VALUES)
		const together = (shapes: Shape[]): Shape | null => shapes.length === 0 ? null : shapes.length === 1 ? shapes[0]! : { kind: 'union', members: shapes }
		const parts: Parts = {
			fields: new Map([...fields].map(([key, shapes]) => [key, together(shapes)!])),
			items: together(items),
			values: together(values),
			absorbed,
		}
		knownParts.set(shape, parts)
		return parts
	}

	/** The members of a value shape that hold others, and are no named type. */
	const unnamedAt = (shape: Shape): Shape[] => membersOf(shape)
		.filter(member => member.kind === 'object' || member.kind === 'array' || member.kind === 'record')

	/** Whether an object is in the value, at any depth: only then do Core's types ask for docs below the description. */
	const hasObject = (shape: Shape, seen: Set<string> = new Set()): boolean => membersOf(shape)
		.some((member) => {
			if (member.kind === 'array')
				return hasObject(member.items, seen)
			if (member.kind === 'record')
				return hasObject(member.value, seen)
			if (member.kind !== 'ref')
				return member.kind === 'object'
			if (seen.has(member.name) || ir.types[member.name] === undefined)
				return false
			seen.add(member.name)
			return hasObject(ir.types[member.name]!.shape, seen)
		})

	/** Whether a named type is an object, a list or a dictionary, or has one among its members: docs can say something about its parts. */
	const canHaveNested = (member: NamedShape, seen: Set<string> = new Set()): boolean => {
		const type = ir.types[member.name]
		if (type === undefined || seen.has(member.name))
			return false
		seen.add(member.name)
		return unnamedAt(type.shape).length > 0 || membersOf(type.shape)
			.some(inner => inner.kind === 'ref' && canHaveNested(inner, seen))
	}

	/** Per union, the named types that it lists, as extracted: later one of them can be a copy (see `resolve`). */
	const listedIn = new Map(Object.entries(ir.types)
		.filter(([, { shape }]) => shape.kind === 'union')
		.map(([name, { shape }]) => [name, membersOf(shape)
			.flatMap(member => member.kind === 'ref' ? [member.name] : [])]))
	/** The values with an object in them that a union lists without a name, as text. */
	const unnamedIn = new Map([...listedIn.keys()].map(name => [name, membersOf(ir.types[name]!.shape)
		.filter(member => member.kind !== 'ref' && hasObject(member))
		.map(member => JSON.stringify(member))]))
	const isObjectType = (name: string): boolean => hasObject({ kind: 'ref', name })

	/** The named types with an object in them that a value of the type `name` can be, those of a union in it included. */
	const objectNamesIn = (name: string, seen: Set<string> = new Set()): Set<string> => {
		if (seen.has(name))
			return seen
		seen.add(name)
		for (const member of listedIn.get(name) ?? []) {
			if (isObjectType(member))
				objectNamesIn(member, seen)
		}
		return seen
	}

	/**
	 * Whether `name` is a union that has every value of one of the named types `members`: that is one of its members, or a
	 * smaller union (`Leaf = Text | Image` in `Block = Group | Text | Image`).
	 */
	const isUnionOf = (name: string, members: readonly NamedShape[]): boolean => {
		const listed = listedIn.get(name)
		if (listed === undefined) {
			return ir.types[name] === undefined && members.some(member => unlistedUnions.get(name)
				?.has(member.name))
		}
		const own = objectNamesIn(name)
		const ownUnnamed = new Set([...own].flatMap(other => unnamedIn.get(other) ?? []))
		return members.some((member) => {
			if (listed.includes(member.name))
				return true
			const smaller = listedIn.get(member.name)
			return smaller !== undefined && isObjectType(member.name)
				&& smaller.every(other => own.has(other) || !isObjectType(other)) && unnamedIn.get(member.name)!.every(other => ownUnnamed.has(other))
		})
	}

	const shapeIds = new WeakMap<Shape, number>()
	const idsOfContent = new Map<string, number>()
	/** The same number for the same value without a name, wherever it is written. */
	const shapeIdOf = (shape: Shape): number => {
		const known = shapeIds.get(shape)
		if (known !== undefined)
			return known
		const content = JSON.stringify(shape, (key, value) => key === 'doc' || key === 'itemsDoc' || key === 'valuesDoc' || key === 'additionalDoc'
			? undefined
			: typeof value === 'object' && value !== null && value.copyOf !== undefined ? { kind: 'ref', name: value.copyOf } : value)
		const id = idsOfContent.get(content) ?? idsOfContent.size
		idsOfContent.set(content, id)
		shapeIds.set(shape, id)
		return id
	}
	const shapeKeys = new WeakMap<Shape, string>()
	/** A text that is the same for the same values, in whatever order a union has them. Kept for each value, like its parts. */
	const shapeKeyOf = (shape: Shape): string => {
		const known = shapeKeys.get(shape)
		if (known !== undefined)
			return known
		const key = [...new Set(membersOf(shape)
			.map((member) => {
				if (member.kind === 'ref')
					return member.name
				return 'copyOf' in member && member.copyOf !== undefined ? member.copyOf : shapeIdOf(member)
			}))].sort()
			.join()
		shapeKeys.set(shape, key)
		return key
	}

	/**
	 * The docs of a union at the place of one named member: what that member has, at any depth (a union's docs document
	 * the keys of every member). `done`: what was projected already, by the docs and the shape, since joined documentations
	 * hold one node in many places (see `idOf`). `whole`: all that a value can be there. The description of items or values
	 * is left out where it is about a type that only the other members have, and otherwise kept as what it is there
	 * (`container`), since the rest of the docs no longer shows what else it is about. `partial`: the docs may lack
	 * fields, so a `ref` to a type that only the other members have is left out, too.
	 */
	const projected = (node: DocsNode, shape: Shape, whole?: Shape, partial = false, done: Map<string, DocsNode> = new Map()): DocsNode => {
		if (node.ref !== undefined) {
			const { ref: _ref, ...plain } = node
			return membersOf(shape)
				.some(member => member.kind === 'ref' || member.kind === 'object' || member.kind === 'array' || member.kind === 'record') && (!partial || whole === undefined || !isRefElsewhere(node, shape, whole))
				? node
				: plain
		}
		const { fields, items, values, ...rest } = node
		if (fields === undefined && items === undefined && values === undefined)
			return node
		const key = `${idOf(node)} ${shapeKeyOf(shape)} ${whole === undefined ? '' : shapeKeyOf(whole)}`
		const known = done.get(key)
		if (known !== undefined)
			return known
		const parts = partsAt(shape)
		const wholeParts = whole === undefined ? undefined : partsAt(whole)
		const inside = (field: DocsNode | null, value: Shape, whole: Shape | null | undefined): DocsNode | null => field === null ? null : projected(field, value, whole ?? undefined, partial, done)
		// Of a list of strings beside one of objects: nothing in `items` is about the strings.
		const element = (key: 'items' | 'values', docs: DocsNode | null | undefined, value: Shape | null): DocsNode => {
			const all = wholeParts?.[key]
			const told = docs === null || docs === undefined || value === null || all === null || all === undefined ? docs : describedAt(docs, value, all)
			const own = told === undefined || value === null ? undefined : inside(told, value, all)
			return own === undefined || (own !== null && Object.keys(own).length === 0) ? {} : { [key]: own }
		}
		const own = Object.entries(fields ?? {})
			.filter(([key]) => parts.fields.has(key))
		const result: DocsNode = {
			...rest,
			// A member without keys (a named array or dictionary) takes no `fields`.
			...(fields === undefined || parts.fields.size === 0 ? {} : { fields: Object.fromEntries(own.map(([key, field]) => [key, inside(field, parts.fields.get(key)!, wholeParts?.fields.get(key))])) }),
			...element('items', items, parts.items),
			...element('values', values, parts.values),
		}
		done.set(key, result)
		return result
	}

	/** The docs of the items or values `shape` of one member, which are `whole` in all members of a union, with the description that they have there. */
	function describedAt(node: DocsNode, shape: Shape, whole: Shape): DocsNode {
		if (typeof node.description !== 'string' || node.container === 'shared')
			return node
		const here = new Set(membersOf(shape)
			.map(shapeKeyOf))
		const about = aboutIn(node, membersOf(whole))
		if (about.some(member => here.has(shapeKeyOf(member))))
			return describedBy(node, membersOf(whole)) === null ? { ...node, container: about.every(member => here.has(shapeKeyOf(member))) ? 'own' : 'shared' } : node
		const { description: _description, ...rest } = node
		return rest
	}

	/** Whether nothing in the nested part of `node` is about the value it was `projected` to. */
	const saysNothing = (node: DocsNode): boolean => node.ref === undefined && Object.keys(node.fields ?? {}).length === 0 && node.items === undefined && node.values === undefined

	/** Whether the type docs can be meant for a member: it has an object in it, or they say something about its parts. */
	const canMean = (typeDocs: DocsNode, member: Shape): boolean => hasObject(member) || !saysNothing(projected(typeDocs, member))

	/** The types that a member stands for: those that it lists, if it is a union of types with an object in them. */
	const listedBy = (member: Shape): Shape[] => {
		if (member.kind !== 'ref')
			return [member]
		if (!listedIn.has(member.name))
			return [referenceTo(member.name)]
		const names = [...objectNamesIn(member.name)]
		const listed = [...names.filter(name => !listedIn.has(name))
			.map(referenceTo), ...names.flatMap(name => listedIn.has(name) ? unnamedAt(ir.types[name]!.shape) : [])]
		return listed.length === 0 ? [referenceTo(member.name)] : listed
	}

	/**
	 * The types that type docs of a name which no type there has are about; none when they are the docs of a union of
	 * them, which has no other way to be documented where they stand without its name.
	 */
	const mistakenFor = (ref: string, typeDocs: DocsNode, named: readonly NamedShape[]): NamedShape[] => {
		const meantFor = named.filter(member => canMean(typeDocs, member))
		return meantFor.every(member => isUnionOf(ref, [member])) ? [] : meantFor
	}

	/**
	 * What a `ref` at `shape` does, for docs that are applied and for those that are only compared. It documents `shape` in
	 * place (`isInPlace`), or each of the types `meant`, of which one with another name is a wrong name, and `unnamed`.
	 */
	const readRef = (ref: string, typeDocs: DocsNode, shape: Shape, partial: boolean): { isInPlace: boolean, meant: NamedShape[], unnamed: Shape[] } => {
		const named = membersOf(shape)
			.filter((member): member is NamedShape => member.kind === 'ref')
		const matching = named.filter(member => member.name === ref)
		const mistaken = matching.length > 0 || partial ? [] : mistakenFor(ref, typeDocs, named)
		// Of one of several types: the type docs are about the one of their name, if that is here. Beside an untyped value, those with
		// the name of no type can be meant for that, and are shown here, too.
		if (matching.length === 0 && (partial ? isUnionOf(ref, named) || (ir.types[ref] === undefined && named.some(member => canMean(typeDocs, member))) : mistaken.length === 0 && named.some(member => canMean(typeDocs, member))))
			return { isInPlace: true, meant: [], unnamed: [] }
		// A type without any object in it (a union of literals) has nothing to document. And one that is a member of the one
		// of their name has its docs from there.
		const meant = partial ? matching : matching.length === 0 ? mistaken : named.filter(member => member.name === ref || (hasObject(member) && !isUnionOf(ref, [member])))
		return { isInPlace: false, meant, unnamed: partial && matching.length > 0 ? [] : unnamedAt(shape) }
	}

	/** Whether a value can be the type of that name. */
	const hasNamed = (shape: Shape, name: string): boolean => membersOf(shape)
		.some(member => member.kind === 'ref' && member.name === name)

	/** Whether the type docs that `node` refers to are those of a type that a value can be in `whole`, but not in its part `shape`. */
	function isRefElsewhere({ ref }: DocsNode, shape: Shape, whole: Shape): boolean {
		return ref !== undefined && ir.types[ref] !== undefined && hasNamed(whole, ref) && !hasNamed(shape, ref)
	}

	/** Those of `members` that docs are about: the type a `ref` names, every one for a description alone, else those that have a part that is documented. */
	function aboutIn(node: DocsNode, members: readonly Shape[]): Shape[] {
		const referred = members.filter(member => member.kind === 'ref' && member.name === node.ref)
		return referred.length > 0 ? referred : saysNothing(node) ? [...members] : members.filter(member => !saysNothing(projected(node, member)))
	}

	/** Of the named types in `members`, the only one that docs with a description are about: that is its description. */
	function describedBy(node: DocsNode, members: readonly Shape[]): string | null {
		if (node.container !== undefined)
			return null
		const about = aboutIn(node, members)
		const [first] = about
		return first?.kind === 'ref' && about.every(member => member.kind === 'ref' && member.name === first.name) ? first.name : null
	}

	/** Whether the description of items or values, which are `whole` in all members of a union, is about those in `shape` alone. */
	function isDescribedIn(node: DocsNode, shape: Shape, whole: Shape): boolean {
		const here = new Set(membersOf(shape)
			.map(shapeKeyOf))
		return aboutIn(node, membersOf(whole))
			.every(member => here.has(shapeKeyOf(member)))
	}

	const lacking = new WeakMap<PluginDocsData, Map<string, boolean>>()
	/**
	 * Whether docs of the type `name` lack something that they may lack, since they are about one of several types (`partial`) or
	 * since the value is `unknown` there in another member of a union (`Parts.absorbed`). They count only beside others.
	 */
	const isLacking = (name: string, candidate: Candidate): boolean => {
		if (candidate.partial === true || candidate.whole === undefined)
			return candidate.partial === true
		// The same type docs can be found at every place of a union, for each of its types.
		const results = lacking.get(candidate.docs) ?? new Map<string, boolean>()
		lacking.set(candidate.docs, results)
		const own = `${name} ${idOf(candidate.node)} ${shapeKeyOf(candidate.whole)}`
		const known = results.get(own)
		if (known !== undefined)
			return known
		const seen = new Set<string>()
		const lacks = (node: DocsNode | null | undefined, shape: Shape | null, whole: Shape | null, mayLack: boolean): boolean => {
			if (node === null || shape === null || whole === null || !hasObject(shape))
				return false
			if (node === undefined)
				return mayLack
			const key = `${mayLack} ${idOf(node)} ${shapeKeyOf(shape)} ${shapeKeyOf(whole)}`
			if (seen.has(key))
				return false
			seen.add(key)
			if (node.ref !== undefined) {
				const isNamed = membersOf(shape)
					.some(member => member.kind === 'ref' && member.name === node.ref)
				return !isNamed && lacks(candidate.docs.types[node.ref] ?? null, shape, whole, mayLack)
			}
			const own = partsAt(shape)
			const { fields, items, values, absorbed } = partsAt(whole)
			// Where a member of the type itself is untyped there, nothing more is asked for in its own docs either.
			const mayLackAt = (key: string | symbol): boolean => !own.absorbed.has(key) && (mayLack || absorbed.has(key))
			return [...own.fields].some(([key, value]) => (mayLack && node.fields?.[key] === undefined) || lacks(node.fields?.[key], value, fields.get(key) ?? null, mayLackAt(key)))
				|| lacks(node.items, own.items, items, mayLackAt(ITEMS)) || lacks(node.values, own.values, values, mayLackAt(VALUES))
		}
		const result = lacks(candidate.node, referenceTo(name), candidate.whole, false)
		results.set(own, result)
		return result
	}

	const wrongName = (site: Site, ref: string, name: string): void => {
		issue('name-mismatch', child(site, 'ref'), `${where(site)} refers to the type docs "${ref}", but the type there is ${name}: the type docs name is the type's $defs entry, so it must be the type's name.`)
	}

	/**
	 * Whether type docs refer to themselves where their type has no shape: `type Flow = Step<string>`, where `Step<T>` refers to
	 * itself. That part of it is untyped, so the types say nothing about the `ref`.
	 */
	const isOwnRef = (ref: string, shape: Shape, site: Site): boolean => site.path.startsWith(`types.${ref}.`) && !hasNamed(shape, ref)
		&& ir.types[ref] !== undefined && (isUntypedAt(shape) || isUntypedAt(ir.types[ref]!.shape))
		&& unnamedAt(shape).length === 0 && !isUnionOf(ref, membersOf(shape)
		.filter((member): member is NamedShape => member.kind === 'ref'))

	/**
	 * Reports the field names in `node`, at any depth, that the type at `site` does not have. One node documents a
	 * position in every member of a union (`value` of `{ value: string } | { value: Range }`, the items of
	 * `string[] | Row[]`), as in Core's types, so a name is checked against all of them together. `partial` as in `apply`:
	 * a `ref` must name one of them, too.
	 */
	const checkFieldNames = (node: DocsNode | null | undefined, shape: Shape, site: Site, plugin: PluginDocsData, partial = false, entered: Map<string, Set<Shape>> = new Map()): void => {
		if (node === null || node === undefined)
			return
		if (node.ref !== undefined) {
			// The type docs of a named type are checked against that type (see `addCandidate`).
			const typeDocs = plugin.types[node.ref]
			const unnamed = unnamedAt(shape)
			const named = membersOf(shape)
				.filter((member): member is NamedShape => member.kind === 'ref')
			if (named.some(member => member.name === node.ref) || (partial && isUnionOf(node.ref, named)))
				return
			const objects = named.filter(member => canHaveNested(member))
			// Where docs are about one of several types, those of a union say something about two at least.
			const isAbout = (member: Shape): boolean => !partial || !saysNothing(projected(typeDocs!, member))
			const several = [...objects, ...unnamed]
			const isUnlisted = typeDocs !== undefined && ir.types[node.ref] === undefined && objects.length > 0 && several.length > 1
				&& new Set(several.flatMap(listedBy)
					.filter(isAbout)).size > 1
			if (isUnlisted)
				unlistedUnions.set(node.ref, new Set([...unlistedUnions.get(node.ref) ?? [], ...objects.map(member => member.name)]))
			// Of one of several types: `apply` cannot tell a wrong name from that of another one.
			if (partial && typeDocs !== undefined && named.length > 0 && !isUnlisted && !unnamed.some(member => isAbout(member) || saysNothing(typeDocs))) {
				issue('name-mismatch', child(site, 'ref'), `${where(site)} refers to the type docs "${node.ref}", but the types there are ${named.map(member => member.name)
					.join(' and ')}: the type docs name is the type's $defs entry, so it must be the type's name.`)
				return
			}
			if (isOwnRef(node.ref, shape, site))
				return
			// Beside a value that the type docs can be meant for, `apply` passes over a type without an object.
			if (!partial && typeDocs !== undefined && unnamed.length === 0 && !isUntypedAt(shape) && !named.some(member => canMean(typeDocs, member)))
				named.forEach(member => wrongName(site, node.ref!, member.name))
			// Type docs with the name of another type are not meant for that value.
			if (!partial && isUntypedAt(shape) && unnamed.length === 0 && ir.types[node.ref] !== undefined && !isUnionOf(node.ref, named))
				named.forEach(member => wrongName(site, node.ref!, member.name))
			const known = entered.get(node.ref) ?? new Set()
			// Those of a type that is elsewhere can stand where members of it are written out, and are about all of them there.
			const isElsewhere = ir.types[node.ref] !== undefined && objects.length > 0
			const checked: Shape[] = isUnlisted || isElsewhere ? [...unnamed, ...objects] : unnamed
			if (isElsewhere)
				checked.push(referenceTo(node.ref))
			if (typeDocs === undefined || checked.every(member => known.has(member)))
				return
			entered.set(node.ref, new Set([...known, ...checked]))
			checkFieldNames(typeDocs, { kind: 'union', members: checked }, { plugin: site.plugin, path: `types.${node.ref}` }, plugin, false, entered)
			return
		}
		if (node.fields === undefined && (node.items ?? node.values ?? null) === null)
			return
		const parts = partsAt(shape)
		for (const [key, field] of Object.entries(node.fields ?? {})) {
			const at = child(child(site, 'fields'), key)
			const value = parts.fields.get(key)
			if (value !== undefined)
				checkFieldNames(field, value, at, plugin, partial, entered)
			// Core may know a type that is untyped here.
			else if (!isUntypedAt(shape))
				issue('name-mismatch', at, `${where(at)} documents a field the type does not have.`)
		}
		if (parts.items !== null)
			checkFieldNames(node.items, parts.items, child(site, 'items'), plugin, partial, entered)
		if (parts.values !== null)
			checkFieldNames(node.values, parts.values, child(site, 'values'), plugin, partial, entered)
	}

	/** The type docs that `node` refers to, written in its place. */
	const inPlace = (node: DocsNode, plugin: PluginDocsData): DocsNode => {
		const { ref: name, ...rest } = node
		if (name === undefined)
			return node
		const typeDocs = plugin.types[name]
		return typeDocs === undefined ? node : { ...typeDocs, ...rest }
	}

	/** The same, without the description of the type docs: that is not about the place. */
	const inPlaceUndescribed = (node: DocsNode, plugin: PluginDocsData): DocsNode => {
		const whole = inPlace(node, plugin)
		if (whole === node)
			return node
		const { description: _description, ...rest } = whole
		return node.description === undefined ? rest : { ...rest, description: node.description }
	}

	/**
	 * Two documentations of one value as one. Of a text that both have, the first one, or both (`keepsBoth`). Type docs
	 * that only one of them refers to are written in place, and the same two are joined only once (they can refer to
	 * themselves, or to each other).
	 */
	const together = (first: DocsNode | null | undefined, second: DocsNode | null | undefined, keepsBoth: boolean, plugin: PluginDocsData, joined: Map<string, DocsNode | null> = new Map()): DocsNode | null => {
		if (first === null || first === undefined || second === null || second === undefined)
			return first ?? second ?? null
		const pair = `${idOf(first)} ${idOf(second)}`
		if (joined.has(pair))
			return joined.get(pair)!
		const texts = [...new Set([textOf(first.description), textOf(second.description)])].filter(Boolean)
		const text = texts.length === 0 ? undefined : keepsBoth ? texts.join('\n\n') : texts[0]
		const description = first.description === null || second.description === null ? null : text
		if (first.ref !== second.ref) {
			const [one, other] = [inPlaceUndescribed(first, plugin), inPlaceUndescribed(second, plugin)]
			if (one === first && other === second)
				return first
			// Until they are joined, for where one of them refers to itself.
			joined.set(pair, first.ref === undefined ? second : first)
			const whole = together(one, other, keepsBoth, plugin, joined)
			joined.set(pair, whole)
			return whole
		}
		const node: DocsNode = { ...first, ...second, description }
		if (description === undefined)
			delete node.description
		// Of the text that is left.
		if ((textOf(first.description) === '' || (textOf(second.description) !== '' && keepsBoth && second.container !== undefined) ? second : first).container === undefined)
			delete node.container
		if (first.fields !== undefined && second.fields !== undefined)
			node.fields = Object.fromEntries([...new Set([...Object.keys(first.fields), ...Object.keys(second.fields)])].map(key => [key, together(first.fields![key], second.fields![key], keepsBoth, plugin, joined)]))
		for (const key of ['items', 'values'] as const) {
			if (first[key] !== undefined && second[key] !== undefined)
				node[key] = together(first[key], second[key], keepsBoth, plugin, joined)
		}
		joined.set(pair, node)
		return node
	}

	/**
	 * Applies the nested docs `node` to the value `shape` at `site`. `waived`: the description there is `undocumented`, so
	 * nested docs may be left out. `describesType`: the node's description describes the value's type itself.
	 * `checkKeys`: report the field names the shape does not have, here and below (see `checkFieldNames`).
	 * `elementOf`: for an array's items or a dictionary's values, the type there that the description is about; `null` when it was
	 * kept on the container (`elementDoc`).
	 * `partial`: the docs document one of several types that a value can have there, so they may lack fields at any depth.
	 * `whole`: all that a value can be there, where `shape` is a part of it.
	 */
	const apply = (node: DocsNode | null | undefined, shape: Shape, site: Site, options: { waived: boolean, partial?: boolean, whole?: Shape, describesType: boolean, checkKeys: boolean, plugin: PluginDocsData, elementOf?: string | null }): void => {
		if (node === null || node === undefined)
			return
		if (options.checkKeys)
			checkFieldNames(node, shape, site, options.plugin, options.partial)
		const { partial = false, whole = shape } = options
		const waived = options.waived || partial || node.description === null
		// A description at a position that holds a value's type (`raw`, `resolved`, `items`, `values`, `details`) describes
		// that type: it goes to the one named type there (beside its type docs, if a `ref` names them, where a different
		// text is a `docs-conflict`), or to the items or values description. Anything else no output can show: reported.
		const typeNames = membersOf(shape)
			.filter((member): member is NamedShape => member.kind === 'ref')
		if (options.describesType && typeof node.description === 'string') {
			const name = options.elementOf === undefined ? typeNames.length === 1 ? typeNames[0]!.name : null : options.elementOf
			// Of one of several types: the description is this one's only when they refer to it (without a `ref`, see `describeElements`).
			if (name !== null && (!partial || node.ref === name))
				addCandidate(name, { description: node.description, node: {}, site, docs: options.plugin, waived: false, checkKeys: false, typeDocs: null })
			else if (options.elementOf === undefined && !partial)
				issue('unused-doc', site, `${where(site)} describes a value that is not one named type, so no output shows this description: write it on the field that holds the value, or in the type docs of a named type.`)
		}
		if (node.ref !== undefined) {
			const typeDocs = options.plugin.types[node.ref]
			if (typeDocs === undefined) {
				issue('name-mismatch', child(site, 'ref'), `${where(site)} refers to the type docs "${node.ref}", which the plugin's docs do not have.`)
				return
			}
			if (isOwnRef(node.ref, shape, site))
				return
			const { isInPlace, meant, unnamed } = readRef(node.ref, typeDocs, shape, partial)
			if (isInPlace) {
				// The description of the union is not that of the member.
				apply({ ...inPlace(node, options.plugin), description: node.description }, shape, site, { ...options, checkKeys: false })
				return
			}
			for (const member of meant) {
				if (member.name !== node.ref)
					wrongName(site, node.ref, member.name)
				else
					reachedTypeDocs.add(member.name)
				addCandidate(member.name, { description: typeDocs.description, node: typeDocs, docs: options.plugin, site: { plugin: site.plugin, path: `types.${node.ref}` }, waived: typeDocs.description === null, whole: member.name === node.ref ? undefined : whole, checkKeys: true, typeDocs: node.ref })
			}
			// An unnamed type documented by type docs: they apply in place.
			if (unnamed.length > 0)
				applyInline(typeDocs, { kind: 'union', members: unnamed }, { plugin: site.plugin, path: `types.${node.ref}` }, { waived: partial || typeDocs.description === null, partial, whole, plugin: options.plugin })
			return
		}
		const members = membersOf(shape)
		const named = members.filter((member): member is NamedShape => member.kind === 'ref')
		for (const member of named) {
			const own = projected(node, member, whole, partial)
			// They say nothing about this one.
			if (partial && saysNothing(own))
				continue
			addCandidate(member.name, {
				// A `null` (undocumented) description is the type's too; a string one was added above.
				description: options.describesType && named.length === 1 && node.description === null ? null : undefined,
				node: own,
				site,
				docs: options.plugin,
				waived,
				partial,
				whole,
				checkKeys: false,
				typeDocs: null,
				at: member,
			})
		}
		applyInline(node, shape, site, { waived, partial, whole, plugin: options.plugin })
	}

	/**
	 * The named members of a union inside a named type or a copy (`Condition = ... | ConditionTest`): the docs of the
	 * union document their keys too, so each takes them, like a named member at a place does (`apply`).
	 */
	const applyNamedMembers = (node: DocsNode, shape: Shape, { site, docs, waived, partial = false, whole = shape }: Candidate): void => {
		// Also of a type that is only another one (`Rows & { readonly length: 2 }`).
		if (shape.kind !== 'union' && shape.kind !== 'ref')
			return
		for (const member of membersOf(shape)) {
			if (member.kind !== 'ref')
				continue
			const own = projected(node, member, whole, partial)
			if (!partial || !saysNothing(own))
				addCandidate(member.name, { description: undefined, node: own, site, docs, waived, partial, whole, checkKeys: false, typeDocs: null, at: member })
		}
	}

	/**
	 * The description of an array's items or a dictionary's values: that of the one named type it is about (`elementOf`), else kept
	 * on the container (`doc`), unless that type is only in the lists of other members. `whole`: all that an element can be there.
	 */
	const elementDoc = (node: DocsNode | null | undefined, element: Shape, whole: Shape | undefined): { doc?: Doc, elementOf: string | null } => {
		if (node === null || node === undefined || typeof node.description !== 'string')
			return { elementOf: null }
		const name = describedBy(node, membersOf(whole ?? element))
		if (name === null)
			return { doc: docOfDescription(node.description), elementOf: null }
		return { elementOf: hasNamed(element, name) ? name : null }
	}

	function applyInline(node: DocsNode, shape: Shape, site: Site, options: { waived: boolean, partial?: boolean, whole?: Shape, plugin: PluginDocsData }): void {
		const { partial = false } = options
		const { fields, items, values, absorbed } = partsAt(options.whole ?? shape)
		const members = membersOf(shape)
		const fieldSite = child(site, 'fields')
		const reported = new Set<string>()
		const inItems = { waived: options.waived, partial: partial || absorbed.has(ITEMS), whole: items ?? undefined }
		const inValues = { waived: options.waived, partial: partial || absorbed.has(VALUES), whole: values ?? undefined }
		for (const member of members) {
			if (member.kind === 'object') {
				if (member.additional !== undefined) {
					// An index signature beside fixed keys: a dictionary, documented by its `values` (as in Core). The fixed keys
					// are values of the dictionary too, so they take the same docs.
					if (node.values !== null && node.values !== undefined) {
						for (const property of member.properties) {
							property.doc = docOfDescription(node.values.description)
							// Core asks for what a value of any key has: a fixed one may have more, and other types.
							apply(node.values, property.shape, child(site, 'values'), { ...inValues, partial: true, describesType: false, checkKeys: false, plugin: options.plugin })
						}
					}
					const { doc, elementOf } = elementDoc(node.values, member.additional, inValues.whole)
					if (doc !== undefined)
						member.additionalDoc = doc
					apply(node.values, member.additional, child(site, 'values'), { ...inValues, describesType: true, checkKeys: false, plugin: options.plugin, elementOf })
					continue
				}
				for (const property of member.properties) {
					const entry = node.fields?.[property.name]
					const at = child(fieldSite, property.name)
					if (entry === undefined) {
						if (!options.waived && !reported.has(property.name)) {
							reported.add(property.name)
							issue('missing-doc', at, `${where(at)} is missing: the type declares the field "${property.name}".`)
						}
						continue
					}
					if (entry === null)
						continue
					property.doc = docOfDescription(entry.description)
					apply(entry, property.shape, at, { waived: false, partial: partial || absorbed.has(property.name), whole: fields.get(property.name), describesType: false, checkKeys: false, plugin: options.plugin })
				}
			}
			else if (member.kind === 'array') {
				const { doc, elementOf } = elementDoc(node.items, member.items, inItems.whole)
				if (doc !== undefined)
					member.itemsDoc = doc
				apply(node.items, member.items, child(site, 'items'), { ...inItems, describesType: true, checkKeys: false, plugin: options.plugin, elementOf })
			}
			else if (member.kind === 'record') {
				const { doc, elementOf } = elementDoc(node.values, member.value, inValues.whole)
				if (doc !== undefined)
					member.valuesDoc = doc
				apply(node.values, member.value, child(site, 'values'), { ...inValues, describesType: true, checkKeys: false, plugin: options.plugin, elementOf })
			}
		}
	}

	/**
	 * Gives every type below `shape` that `node` names the type docs of their description. Joined with docs that are written in
	 * place, no `ref` is left that would.
	 */
	const describeReferred = (node: DocsNode | null | undefined, shape: Shape | null, site: Site, plugin: PluginDocsData, seen: Set<string> = new Set()): void => {
		if (node === null || node === undefined || shape === null)
			return
		const key = `${idOf(node)} ${shapeKeyOf(shape)}`
		if (seen.has(key))
			return
		seen.add(key)
		const { ref } = node
		if (ref !== undefined) {
			const typeDocs = plugin.types[ref]
			if (typeDocs === undefined)
				return
			const isNamed = membersOf(shape)
				.some(member => member.kind === 'ref' && member.name === ref)
			const at: Site = { plugin: site.plugin, path: `types.${ref}` }
			// Joined with others there is no `ref` that would lead to them, but the unions in them have to be known.
			if (isNamed)
				checkFieldNames(typeDocs, referenceTo(ref), at, plugin)
			if (isNamed && typeof typeDocs.description === 'string')
				referred.push([ref, { description: typeDocs.description, node: {}, site: at, docs: plugin, waived: false, checkKeys: false, typeDocs: null }])
			return describeReferred(typeDocs, isNamed ? referenceTo(ref) : shape, at, plugin, seen)
		}
		if ((node.fields ?? node.items ?? node.values ?? null) === null)
			return
		const parts = partsAt(shape)
		for (const [name, field] of Object.entries(node.fields ?? {}))
			describeReferred(field, parts.fields.get(name) ?? null, site, plugin, seen)
		describeReferred(node.items, parts.items, site, plugin, seen)
		describeReferred(node.values, parts.values, site, plugin, seen)
	}

	/**
	 * Gives the types of the items and values below `shape`, which is all that a value can be there, the descriptions that
	 * `node` has for these alone. `apply` does not where docs may lack fields: it sees one member of a union at a time, and
	 * the description can be about another one.
	 */
	const describeElements = (node: DocsNode | null | undefined, shape: Shape | null, site: Site, plugin: PluginDocsData, isElement = false, seen: Set<string> = new Set()): void => {
		if (node === null || node === undefined || shape === null)
			return
		const key = `${isElement} ${idOf(node)} ${shapeKeyOf(shape)}`
		if (seen.has(key))
			return
		seen.add(key)
		const members = membersOf(shape)
		if (node.ref !== undefined) {
			// Those of a type of their name are applied to it whole. A description beside the `ref` has to be that of the type, too.
			if (members.some(member => member.kind === 'ref' && member.name === node.ref)) {
				if (isElement && typeof node.description === 'string')
					referred.push([node.ref, { description: node.description, node: {}, site, docs: plugin, waived: false, checkKeys: false, typeDocs: null }])
			}
			else {
				describeElements(plugin.types[node.ref], shape, { plugin: site.plugin, path: `types.${node.ref}` }, plugin, false, seen)
			}
			return
		}
		const described = isElement && typeof node.description === 'string' ? describedBy(node, members) : null
		if (described !== null && ir.types[described] !== undefined)
			referred.push([described, { description: node.description, node: {}, site, docs: plugin, waived: false, checkKeys: false, typeDocs: null }])
		const parts = partsAt(shape)
		for (const [name, field] of Object.entries(node.fields ?? {}))
			describeElements(field, parts.fields.get(name) ?? null, child(child(site, 'fields'), name), plugin, false, seen)
		describeElements(node.items, parts.items, child(site, 'items'), plugin, true, seen)
		describeElements(node.values, parts.values, child(site, 'values'), plugin, true, seen)
	}

	/** Applies the docs of a place, or of the whole of a type, at which `shape` is all that a value can be. */
	const applyWhole = (node: DocsNode | null | undefined, shape: Shape, site: Site, options: Omit<Parameters<typeof apply>[3], 'checkKeys'>): void => {
		apply(node, shape, site, { ...options, checkKeys: true })
		describeElements(node, shape, site, options.plugin)
	}

	/** The docs of a rest parameter, which are those of one value, applied to it. */
	const applyRest = (entry: DocsNode, shape: Shape, whole: Shape, site: Site, partial: boolean, plugin: PluginDocsData): void => {
		const options = { waived: false, partial, describesType: false, checkKeys: false, plugin }
		if (shape.kind === 'array')
			return apply(entry, shape.items, site, { ...options, whole })
		// A list with a name, whose items have their docs in its entry, or a union of lists.
		const { description, ...items } = entry
		apply({ description, items }, shape, site, { ...options, whole: { kind: 'array', items: whole } })
	}

	/** The lists that the type of a rest parameter allows: more than one for a union of tuples, also under a name. */
	const listsOf = (shape: Shape): Shape[] => {
		const members = membersOf(shape)
		const [only] = members
		return members.length === 1 && only!.kind === 'ref' && ir.types[only!.name] !== undefined ? listsOf(ir.types[only!.name]!.shape) : members
	}

	/**
	 * The parameters of a Method that has a rest parameter, by the rule of Core's `PositionDocs`: one entry for each
	 * parameter before the first one that is optional or the rest parameter, then one or more, each for a value of any of
	 * the others. So each of those takes the fields that any of these entries documents: first those of its own entries, all
	 * their texts for a field that several document, then what only the others say.
	 */
	const applyRestPositions = (docs: readonly (DocsNode | null)[] | undefined, positions: readonly PositionIr<{ optional: boolean }>[], site: Site, waived: boolean, plugin: PluginDocsData): void => {
		const restAt = positions.findIndex(position => position.rest)
		const lead = positions.findIndex(position => position.rest || position.optional)
		const valueOf = ({ shape, rest }: PositionIr<unknown>): Shape => rest === true ? partsAt(shape).items ?? shape : shape
		const others: Shape = { kind: 'union', members: positions.slice(lead)
			.map(valueOf) }
		const lists = listsOf(positions[restAt]!.shape)
		// An entry of a union of tuples documents what one of them has there, and one of `any` or `unknown` a value alone.
		const partial = lists.length > 1 || membersOf(others)
			.some(member => member.kind === 'unknown')
		const extra = Math.max(0, (docs?.length ?? 0) - positions.length)
		interface Entry { entry: DocsNode, at: Site, position: PositionIr<unknown> }
		const entries: Entry[] = []
		const namesIn = (shape: Shape): (string | null)[] => membersOf(shape)
			.map(member => member.kind === 'ref' ? member.name : null)
		for (let index = 0; index < Math.max(docs?.length ?? 0, lead + 1); index++) {
			const entry = docs?.[index]
			const at = child(site, String(index))
			if (entry === undefined) {
				// One of the tuples can be the empty one, which takes none.
				if (!waived && (index < restAt || lists.length === 1))
					issue('missing-doc', at, `${where(at)} is missing: the types need ${lead + 1} entries or more.`)
				continue
			}
			if (entry === null)
				continue
			const position = positions[index <= restAt ? index : Math.max(restAt, index - extra)]!
			if (index < lead) {
				position.doc = textOf(entry.description)
				applyWhole(entry, position.shape, at, { waived: false, describesType: false, plugin })
				continue
			}
			checkFieldNames(entry, others, at, plugin, partial)
			entries.push({ entry, at, position })
			describeReferred(entry, others, at, plugin)
		}
		for (const position of positions.slice(lead)) {
			const own = entries.filter(entry => entry.position === position)
			position.doc = [...new Set(own.map(({ entry }) => textOf(entry.description)))].filter(Boolean)
				.join('\n\n')
			const names = namesIn(valueOf(position))
			const isOfAnother = ({ entry }: Entry): boolean => entry.ref !== undefined && !names.includes(entry.ref) && namesIn(others)
				.includes(entry.ref)
			// The type docs of the type of another position say nothing about this one, unless there are no others.
			const isLent = entries.every(isOfAnother)
			const about = isLent ? entries : entries.filter(entry => !isOfAnother(entry))
			const applyAll = (list: readonly Entry[], isPartial: boolean): void => {
				// Type docs of another name: also those of a union that this type is one of.
				const usable = (entry: DocsNode): DocsNode => entry.ref === undefined || names.includes(entry.ref) || positions.length - lead === 1 ? entry : inPlace(entry, plugin)
				let node: DocsNode | null = null
				for (const { entry } of list.filter(({ position: at }) => at === position))
					node = together(node, usable(entry), true, plugin)
				for (const { entry } of list)
					node = together(node, usable(entry), false, plugin)
				if (node === null)
					return
				const { at } = list.find(({ position: at }) => at === position) ?? list[0]!
				// With several parameters, an entry can be about the value of another one.
				if (list.length === entries.length)
					describeElements(node, others, at, plugin)
				if (position.rest === true)
					applyRest(node, position.shape, others, at, isPartial, plugin)
				else
					apply(node, position.shape, at, { waived: false, partial: isPartial, whole: others, describesType: false, checkKeys: false, plugin })
			}
			// Several type docs, each of one of the types here: each is about its own, and what is left about the others.
			const referred = [...new Set(about.map(({ entry }) => entry.ref))].filter(name => name !== undefined && names.includes(name))
			if (referred.length < 2) {
				applyAll(about, partial || isLent)
				continue
			}
			for (const name of referred)
				applyAll(about.filter(({ entry }) => entry.ref === name), true)
			applyAll(about.filter(({ entry }) => !referred.includes(entry.ref)), true)
		}
	}

	/** One entry per position: the parameters of a Method, the payload of an Event (of a union of tuples, `shortest` or more). */
	const applyPositions = (
		docs: readonly (DocsNode | null)[] | undefined,
		positions: readonly { shape: Shape, doc: string }[],
		site: Site,
		waived: boolean,
		plugin: PluginDocsData,
		shortest?: number,
	): void => {
		positions.forEach((position, index) => {
			const entry = docs?.[index]
			const at = child(site, String(index))
			if (entry === undefined) {
				if (!waived && index < (shortest ?? positions.length))
					issue('missing-doc', at, `${where(at)} is missing: the types declare ${positions.length} position(s).`)
				return
			}
			if (entry === null)
				return
			position.doc = textOf(entry.description)
			// Of a union of tuples, the docs are those of one of them.
			applyWhole(entry, position.shape, at, { waived: false, partial: shortest !== undefined, describesType: false, plugin })
		})
		if (docs !== undefined && docs.length > positions.length)
			issue('name-mismatch', site, `${where(site)} has ${docs.length} entries, but the types declare ${positions.length} position(s).`)
	}

	const compareSection = (plugin: PluginIr, section: string, fromTypes: readonly string[] | null, fromDocs: Record<string, unknown> | null): void => {
		const site: Site = { plugin: plugin.type, path: section }
		if (fromTypes === null && fromDocs === null)
			return
		if (fromTypes === null || fromDocs === null) {
			issue('name-mismatch', site, `${where(site)}: the types ${fromTypes === null ? 'do not declare' : 'declare'} it, but plugin.docs ${fromDocs === null ? 'has no section' : 'has one'}.`)
			return
		}
		const names = Object.keys(fromDocs)
		const missing = fromTypes.filter(name => !names.includes(name))
		const extra = names.filter(name => !fromTypes.includes(name))
		if (missing.length > 0)
			issue('name-mismatch', site, `${where(site)}: declared in the types but not in plugin.docs: ${missing.join(', ')}.`)
		if (extra.length > 0)
			issue('name-mismatch', site, `${where(site)}: in plugin.docs but not declared in the types: ${extra.join(', ')}.`)
	}

	for (const plugin of ir.plugins) {
		const docs = docsOf.get(plugin.type)
		const site: Site = { plugin: plugin.type, path: '' }
		if (docs === undefined)
			continue
		if (docs === null) {
			if (ir.prose)
				issue('missing-doc', site, `${plugin.type} has no plugin.docs (a plugin built with a Core before 0.4?).`)
			continue
		}
		plugin.doc = docOfDescription(docs.description)
		const options = (waived: boolean, describesType: boolean) => ({ waived, describesType, plugin: docs })

		compareSection(plugin, 'config', plugin.config === null ? null : [], docs.config === null ? null : {})
		if (plugin.config !== null && docs.config !== null) {
			plugin.config.doc = docOfDescription(docs.config.description)
			const waived = docs.config.description === null
			for (const key of ['raw', 'resolved'] as const) {
				const node = docs.config[key]
				const at = child(site, `config.${key}`)
				if (node === undefined && !waived)
					issue('missing-doc', at, `${where(at)} is missing.`)
				applyWhole(node, key === 'raw' ? plugin.config.rawShape : plugin.config.resolvedShape, at, options(waived, true))
			}
		}

		compareSection(plugin, 'slots', plugin.capabilities.slots ? plugin.slots.map(slot => slot.name) : null, docs.slots)
		for (const slot of plugin.slots)
			slot.doc = docOfDescription(docs.slots?.[slot.name]?.description)

		compareSection(plugin, 'state', plugin.capabilities.state ? plugin.state.map(member => member.name) : null, docs.state)
		compareSection(plugin, 'properties', plugin.capabilities.properties ? plugin.properties.map(member => member.name) : null, docs.properties)
		for (const [section, members] of [['state', plugin.state], ['properties', plugin.properties]] as const) {
			for (const member of members) {
				const node = (section === 'state' ? docs.state : docs.properties)?.[member.name]
				if (node === undefined)
					continue
				member.doc = docOfDescription(node.description)
				applyWhole(node, member.shape, child(site, `${section}.${member.name}`), options(false, false))
			}
		}

		compareSection(plugin, 'methods', plugin.capabilities.methods ? plugin.methods.map(method => method.name) : null, docs.methods)
		for (const method of plugin.methods) {
			const entry = docs.methods?.[method.name]
			if (entry === undefined)
				continue
			const at = child(site, `methods.${method.name}`)
			const waived = entry.description === null
			method.doc = docOfDescription(entry.description)
			const applyParams = method.params.some(param => param.rest) ? applyRestPositions : applyPositions
			applyParams(entry.params, method.params, child(at, 'params'), waived, docs)
			const returnsValue = !['void', 'undefined', 'never'].includes(method.returnText)
			if (entry.returns === undefined) {
				if (returnsValue && !waived)
					issue('missing-doc', child(at, 'returns'), `${where(child(at, 'returns'))} is missing: the Method returns ${method.returnText}.`)
			}
			else if (entry.returns !== null) {
				method.returnsDoc = textOf(entry.returns.description)
				applyWhole(entry.returns, method.returnShape, child(at, 'returns'), options(false, false))
			}
		}

		compareSection(plugin, 'watchers', plugin.capabilities.watchers ? plugin.watchers.map(watcher => watcher.name) : null, docs.watchers)
		for (const watcher of plugin.watchers)
			watcher.doc = docOfDescription(docs.watchers?.[watcher.name]?.description)

		compareSection(plugin, 'events', plugin.capabilities.events ? plugin.events.map(event => event.name) : null, docs.events)
		for (const event of plugin.events) {
			const entry = docs.events?.[event.name]
			if (entry === undefined)
				continue
			event.doc = docOfDescription(entry.description)
			applyPositions(entry.payload, event.payload, child(site, `events.${event.name}.payload`), entry.description === null, docs, event.shortest)
		}

		compareSection(plugin, 'reasons', plugin.reasons === null ? null : plugin.reasons.map(reason => reason.name), docs.reasons)
		for (const reason of plugin.reasons ?? []) {
			const entry = docs.reasons?.[reason.name]
			if (entry === undefined)
				continue
			reason.doc = docOfDescription(entry.description)
			const at = child(site, `reasons.${reason.name}.details`)
			if (reason.payload !== null) {
				if (entry.details === undefined && entry.description !== null)
					issue('missing-doc', at, `${where(at)} is missing: the reason has a payload.`)
				applyWhole(entry.details, reason.payload.shape, at, options(entry.description === null, true))
			}
		}
	}

	// --- the named types: one entry each, from every place that documents it -----------------------------
	// A place whose docs say nothing below the description (a dictionary of strings documented by its description only)
	// adds nothing to the entry and is not compared. Type docs come first, then the places in the order they were read.
	const hasNested = (candidate: Candidate): boolean => candidate.node.fields !== undefined || candidate.node.items !== undefined || candidate.node.values !== undefined
	const preferred = (list: readonly Candidate[]): Candidate => list.find(candidate => candidate.typeDocs !== null) ?? list.find(hasNested) ?? list[0]!
	// A recursive type cannot be copied into a place (the copy would hold the type again), so its places must agree.
	const recursive = recursiveTypeNames(ir)
	const copied = new Set<Candidate>()
	const uncopyable = memberReferences(ir)
	const copyable = (candidate: Candidate): boolean => candidate.isCopyable ?? (candidate.at !== undefined && !uncopyable.has(candidate.at))
	/** Its docs without type docs that only its own plugin has, for a use with those of another one. */
	const inOwnWords = ({ node, docs }: Candidate): DocsNode => inPlace(node, docs)
	/** The docs of the first one, with the type docs of all their plugins. */
	const docsOfAll = (list: readonly PluginDocsData[]): PluginDocsData => {
		if (list.every(docs => docs === list[0]))
			return list[0]!
		return { ...list[0]!, types: Object.assign({}, ...list.map(({ types }) => types)
			.reverse()) }
	}
	/** Whether both document a part of a recursive type in `shape`, at any depth, and not in the same words. */
	const contradicts = (first: DocsNode, second: DocsNode, shape: Shape, docs: PluginDocsData): boolean => {
		const compared = new Set<string>()
		const differ = (one: DocsNode | null | undefined, other: DocsNode | null | undefined, shape: Shape | null, isBelow: boolean): boolean => {
			if (one === null || one === undefined || other === null || other === undefined || shape === null || (one.ref !== undefined && one.ref === other.ref))
				return false
			const isRecursive = isBelow || membersOf(shape)
				.some(member => member.kind === 'ref' && recursive.has(member.name))
			const pair = `${isRecursive} ${idOf(one)} ${idOf(other)} ${shapeKeyOf(shape)}`
			if (compared.has(pair))
				return false
			compared.add(pair)
			const [mine, theirs] = [inPlace(one, docs), inPlace(other, docs)]
			const parts = partsAt(shape)
			const inPart = (mine: DocsNode | null | undefined, theirs: DocsNode | null | undefined, part: Shape | null): boolean => {
				const texts = [textOf(mine?.description), textOf(theirs?.description)]
				return (isRecursive && texts[0] !== '' && texts[1] !== '' && texts[0] !== texts[1]) || differ(mine, theirs, part, isRecursive)
			}
			return Object.keys(mine.fields ?? {})
				.some(key => inPart(mine.fields![key], theirs.fields?.[key], parts.fields.get(key) ?? null)) || inPart(mine.items, theirs.items, parts.items) || inPart(mine.values, theirs.values, parts.values)
		}
		return differ(first, second, shape, false)
	}
	/**
	 * Several documentations of a type that may lack fields as one, with the type docs of all their plugins. One that
	 * contradicts the others about a recursive type is left out: it is a `docs-conflict`, and with each choice of words there
	 * would be other joined docs of that type, exponentially many.
	 */
	const mergeOf = (name: string, list: readonly Candidate[]): Candidate => {
		const docs = docsOfAll(list.map(candidate => candidate.docs))
		// What the docs of a place that has to have all lack is missing.
		const first = list.find(candidate => candidate.partial !== true) ?? list[0]!
		if (list.every(candidate => candidate.docs === first.docs && nestedIdOf(candidate.node) === nestedIdOf(first.node)))
			return first
		return { ...first, docs, node: list.map(candidate => candidate.node)
			.reduce((all, node) => contradicts(all, node, referenceTo(name), docs) ? all : together(all, node, false, docs)!) }
	}
	/**
	 * Whether the entry of the type `name` says all that the candidate does about it, in the same words. What the docs of a
	 * larger union say about its other members is about no value here.
	 */
	const covers = (name: string, entry: Candidate, candidate: Candidate): boolean => {
		const compared = new Set<string>()
		const nothing: DocsNode = {}
		// Docs that are missing in one say all that the other's do when those are only about another member (the items of a list
		// of objects, beside one of strings).
		const says = (own: DocsNode | null | undefined, other: DocsNode | null | undefined, shape: Shape | null, whole: Shape | null): boolean => {
			const one = own ?? nothing
			if (other === null || other === undefined || (one.ref !== undefined && one.ref === other.ref))
				return true
			// Each pair is compared once: types can refer to themselves, and joined docs hold one node in many places.
			const pair = `${idOf(one)} ${idOf(other)} ${shape === null ? '' : shapeKeyOf(shape)} ${whole === null ? '' : shapeKeyOf(whole)}`
			if (compared.has(pair))
				return true
			compared.add(pair)
			if (candidate.partial === true && shape !== null && whole !== null && isRefElsewhere(other, shape, whole))
				return true
			if (one.ref !== undefined || other.ref !== undefined) {
				const [own, theirs] = [inPlace(one, entry.docs), inPlace(other, candidate.docs)]
				if (own === one && theirs === other)
					return false
				return says(own, theirs, shape, whole)
			}
			// The description of items or values that is about one named type is a description of that type, and is compared with the others of it.
			// One that is about types of another member of a union says nothing here.
			const isOfOther = (theirs: DocsNode | null | undefined, part: Shape | null, wholePart: Shape | null): boolean =>
				theirs !== null && theirs !== undefined && part !== null && wholePart !== null
				&& (describedBy(theirs, membersOf(wholePart)) !== null || (candidate.partial === true && (theirs.container === 'shared' || !isDescribedIn(theirs, part, wholePart))))
			const isSaid = (own: DocsNode | null | undefined, theirs: DocsNode | null | undefined, part: Shape | null, wholePart: Shape | null, isElement = false): boolean =>
				(textOf(theirs?.description) === '' || textOf(own?.description) === textOf(theirs?.description) || (isElement && isOfOther(theirs, part, wholePart))) && says(own, theirs, part, wholePart)
			const parts = shape === null ? null : partsAt(shape)
			const wholeParts = whole === null ? null : partsAt(whole)
			return Object.keys(other.fields ?? {})
				.every(key => (parts !== null && !parts.fields.has(key)) || isSaid(one.fields?.[key], other.fields![key], parts?.fields.get(key) ?? null, wholeParts?.fields.get(key) ?? null))
				&& (['items', 'values'] as const).every(key => parts?.[key] === null || isSaid(one[key], other[key], parts?.[key] ?? null, wholeParts?.[key] ?? null, true))
		}
		return says(entry.node, candidate.node, ir.types[name]!.shape, candidate.whole ?? ir.types[name]!.shape)
	}
	/** Of documentations of the type `name`, the one that says all that the others do, if there is one, else the first; none of none. */
	const fullest = (name: string, list: readonly Candidate[]): Candidate[] => {
		let best = list[0]
		for (const candidate of list) {
			if (best !== undefined && nestedIdOf(best.node) !== nestedIdOf(candidate.node) && !covers(name, best, candidate) && covers(name, candidate, best))
				best = candidate
		}
		return best === undefined ? [] : [best]
	}
	/**
	 * Inline docs that differ from the docs of the type's entry belong to their place: the reference there becomes a
	 * copy of the type that holds them (a plugin documents a type it shares with others in its own words).
	 */
	const resolve = (name: string, candidate: Candidate): void => {
		const at = candidate.at
		if (at === undefined || at.kind !== 'ref' || !hasNested(candidate) || recursive.has(name))
			return
		// A place that cannot hold a copy is in a member's value, so it was found before any type was applied: the first
		// one is the entry when places differ, and one that differs from the entry is a `docs-conflict` (below).
		if (!copyable(candidate))
			return
		const entry = chosen.get(name)
		if (entry !== undefined && (nestedIdOf(entry.node) === nestedIdOf(candidate.node) || (covers(name, entry, candidate) && (isLacking(name, candidate) || covers(name, candidate, entry)))))
			return
		const copy = cloneShape(ir.types[name]!.shape)
		if (copy.kind !== 'object' && copy.kind !== 'array' && copy.kind !== 'record' && copy.kind !== 'union')
			return
		copy.copyOf = name
		for (const key of Object.keys(at))
			delete (at as Record<string, unknown>)[key]
		Object.assign(at, copy)
		copied.add(candidate)
		// What docs that may lack fields do not say is in the entry.
		const isFilled = entry !== undefined && isLacking(name, candidate)
		const plugin = isFilled ? docsOfAll([candidate.docs, entry.docs]) : candidate.docs
		const node = isFilled ? together(candidate.node, inOwnWords(entry), false, plugin)! : candidate.node
		applyNamedMembers(node, at as Shape, { ...candidate, docs: plugin })
		applyInline(node, at as Shape, candidate.site, { waived: candidate.waived, partial: candidate.partial, whole: candidate.whole, plugin })
	}
	// The type docs a `ref` reached at a type of their name (in the first pass), before any type is applied: the entry
	// does not depend on whether a place or the type docs were reached first.
	for (const plugin of ir.plugins) {
		const docs = docsOf.get(plugin.type)
		for (const [name, typeDocs] of Object.entries(docs?.types ?? {})) {
			if (typeDocsFirst.has(name) && ir.types[name] !== undefined && !candidates.get(name)
				?.some(candidate => candidate.typeDocs !== null)) {
				addCandidate(name, { description: typeDocs.description, node: typeDocs, docs: docs!, site: { plugin: plugin.type, path: `types.${name}` }, waived: typeDocs.description === null, checkKeys: true, typeDocs: name })
			}
		}
	}
	// The worklist grows while it runs: applying a type's docs reaches the named types inside it, and a place that
	// documents a type already applied is resolved against that type's entry when it is found.
	let resolved = 0
	let index = 0
	while (index < queue.length || resolved < late.length) {
		if (resolved < late.length) {
			const [name, candidate] = late[resolved++]!
			resolve(name, candidate)
			continue
		}
		const name = queue[index++]!
		processed.add(name)
		const list = [...candidates.get(name)!, ...(lateBefore.get(name) ?? [])]
		const type: NamedType = ir.types[name]!
		// The entry holds the type docs, or the inline docs when every place agrees; otherwise no place's docs.
		const nested = list.filter(candidate => candidate.typeDocs === null && hasNested(candidate))
		// Docs that may lack fields count only where there are no others, and then together.
		const complete = nested.filter(candidate => !isLacking(name, candidate))
		const inline = complete.length > 0 || nested.length === 0
			? complete
			: [mergeOf(name, nested)]
		const agreed = inline.every(candidate => nestedIdOf(candidate.node) === nestedIdOf(inline[0]!.node) || (covers(name, inline[0]!, candidate) && covers(name, candidate, inline[0]!)))
		const hasTypeDocs = list.some(candidate => candidate.typeDocs !== null)
		const isShared = hasTypeDocs || recursive.has(name)
		// A place that cannot hold a copy (a State, Property, Method or Event) is the entry, and the others are compared with it.
		const fixed = nested.filter(candidate => recursive.has(name) || !copyable(candidate))
		const base = fullest(name, fixed.filter(candidate => !isLacking(name, candidate)))
		// So are those that may lack fields, with what the first of all the others says. What another place there says comes first.
		const others = hasTypeDocs ? [] : fixed.filter(candidate => isLacking(name, candidate) && (complete.length === 0 || !(agreed ? inline : base).some(one => covers(name, one, candidate))))
		const joined = [...base, ...others, ...(agreed && base.length === 0 ? inline : [])]
		const pick = others.length > 0
			? joined.length === 1 ? joined[0]! : mergeOf(name, joined)
			: isShared || agreed ? preferred([...list.filter(candidate => candidate.typeDocs !== null), ...fullest(name, inline), ...list]) : base[0]
		if (pick !== undefined) {
			chosen.set(name, pick)
			if (others.length > 0 && base.length > 0)
				chosenAlone.set(name, base[0]!)
			const { docs: plugin } = pick
			if (pick.checkKeys)
				checkFieldNames(pick.node, type.shape, pick.site, plugin)
			applyNamedMembers(pick.node, type.shape, pick)
			applyInline(pick.node, type.shape, pick.site, { waived: pick.waived, partial: pick.partial, whole: pick.whole, plugin })
			if (pick.checkKeys)
				describeElements(pick.node, type.shape, pick.site, plugin)
		}
		for (const candidate of [...candidates.get(name)!])
			resolve(name, candidate)
	}
	for (const [name, candidate] of referred)
		candidates.set(name, [...candidates.get(name) ?? [], candidate])
	/** What a documentation of the type is compared with. A place that can hold a copy got one, unless the entry says all that it does. */
	const entryFor = (name: string, candidate: Candidate): Candidate | undefined => (isLacking(name, candidate) || (copyable(candidate) && !recursive.has(name)) ? undefined : chosenAlone.get(name)) ?? chosen.get(name)
	const lateDocs = new Map<string, Candidate[]>()
	for (const [name, candidate] of late) {
		const entry = entryFor(name, candidate)
		// Of another type only those that lack nothing, where the entry had to do with docs that do.
		const isWanted = recursive.has(name) || (entry !== undefined && entry.typeDocs === null && isLacking(name, entry) && !isLacking(name, candidate))
		if (isWanted && candidate.typeDocs === null && hasNested(candidate) && (entry === undefined || !covers(name, entry, candidate)))
			lateDocs.set(name, [...lateDocs.get(name) ?? [], { ...candidate, description: undefined, at: undefined, isCopyable: copyable(candidate) }])
	}
	// The type's own description, once every place is known: from its type docs, or from a place that holds the type.
	for (const [name, list] of candidates) {
		const description = (list.find(candidate => candidate.typeDocs !== null && candidate.description !== undefined) ?? list.find(candidate => candidate.description !== undefined))?.description
		ir.types[name]!.doc = docOfDescription(description)
	}
	// Conflicts: the places of a recursive type must say the same, since it has one $defs entry; so must the
	// descriptions of every type.
	const passed = new Map<PluginDocsData, Set<string>>()
	/**
	 * Goes through docs that were only compared as `apply` goes through those that an entry takes. Reports the wrong names there,
	 * so that the order of the plugins does not matter, and finds the type docs that they refer to, and those that these refer to:
	 * the entries have them from the next pass on. All at once, since between them a pass would write copies into copies.
	 */
	const compared = new Map<string, DocsNode>()
	const extracted = new WeakMap<Shape, Shape>()
	/** `asExtracted`, always as the same object: no place becomes a copy any more. */
	const extractedOnce = (shape: Shape): Shape => {
		const known = extracted.get(shape) ?? asExtracted(shape)
		extracted.set(shape, known)
		return known
	}
	const walkCompared = (node: DocsNode | null | undefined, applied: Shape, site: Site, partial: boolean, plugin: PluginDocsData, whole: Shape = applied): void => {
		if (node === null || node === undefined)
			return
		// A copy that another place has here by now is still a value of its type.
		const shape = extractedOnce(applied)
		const known = passed.get(plugin) ?? new Set()
		passed.set(plugin, known)
		const key = `${partial} ${idOf(node)} ${shapeKeyOf(shape)} ${shapeKeyOf(extractedOnce(whole))}`
		if (known.has(key))
			return
		known.add(key)
		if (node.ref !== undefined) {
			const typeDocs = plugin.types[node.ref]
			if (typeDocs === undefined || isOwnRef(node.ref, shape, site))
				return
			const at: Site = { plugin: site.plugin, path: `types.${node.ref}` }
			const { isInPlace, meant, unnamed } = readRef(node.ref, typeDocs, shape, partial)
			if (isInPlace) {
				walkCompared(inPlace(node, plugin), shape, site, partial, plugin, whole)
				return
			}
			for (const member of meant) {
				if (member.name === node.ref) {
					reachedTypeDocs.add(member.name)
					walkCompared(typeDocs, member, at, false, plugin)
				}
				else {
					wrongName(site, node.ref, member.name)
				}
			}
			if (unnamed.length > 0)
				walkCompared(typeDocs, { kind: 'union', members: unnamed }, at, partial, plugin, whole)
			return
		}
		const { fields, items, values, absorbed } = partsAt(whole)
		const walkFields = ({ properties }: Extract<Shape, { kind: 'object' }>): void => properties.forEach(property => walkCompared(node.fields?.[property.name], property.shape, child(child(site, 'fields'), property.name), partial || absorbed.has(property.name), plugin, fields.get(property.name)))
		const walkValues = (value: Shape, isPartial: boolean): void => walkCompared(node.values, value, child(site, 'values'), isPartial || absorbed.has(VALUES), plugin, values ?? undefined)
		for (const member of membersOf(shape)) {
			if (member.kind === 'ref') {
				const own = projected(node, member, undefined, false, compared)
				const type = ir.types[member.name]
				if (type !== undefined && !saysNothing(own))
					walkCompared(own, type.shape, site, partial, plugin, whole)
			}
			else if (member.kind === 'array') {
				walkCompared(node.items, member.items, child(site, 'items'), partial || absorbed.has(ITEMS), plugin, items ?? undefined)
			}
			else if (member.kind === 'record') {
				walkValues(member.value, partial)
			}
			else if (member.kind === 'object' && member.additional === undefined) {
				walkFields(member)
			}
			else if (member.kind === 'object') {
				// The fixed keys of a dictionary, as in `applyInline`.
				member.properties.forEach(property => walkValues(property.shape, true))
				walkValues(member.additional!, partial)
			}
		}
	}
	const sameTypeDocs = (a: Candidate, b: Candidate): boolean => a.typeDocs !== null && a.typeDocs === b.typeDocs
	for (const [name, list] of candidates) {
		const reported = new Set<string>()
		for (const candidate of list) {
			const pick = entryFor(name, candidate)
			// Also docs that were joined with others: a wrong name does not show in what they are together.
			if (candidate !== chosen.get(name))
				walkCompared(candidate.node, referenceTo(name), candidate.site, candidate.partial === true, candidate.docs, candidate.whole)
			if (pick === undefined || candidate === pick || copied.has(candidate) || sameTypeDocs(candidate, pick) || reported.has(where(candidate.site)))
				continue
			if (hasNested(candidate) && nestedIdOf(candidate.node) !== nestedIdOf(pick.node) && !covers(name, pick, candidate)) {
				reported.add(where(candidate.site))
				issue('docs-conflict', candidate.site, `${where(candidate.site)} documents ${name} differently from ${where(pick.site)}, and ${name} has one $defs entry: document it once with defineTypeDocs and refer to it with ref.`)
			}
		}
		const describing = list.filter(candidate => typeof candidate.description === 'string')
		const first = describing.find(candidate => candidate.typeDocs !== null) ?? describing[0]
		for (const candidate of describing) {
			if (first === undefined || candidate === first || sameTypeDocs(candidate, first) || reported.has(where(candidate.site)))
				continue
			if (candidate.description !== first.description) {
				reported.add(where(candidate.site))
				issue('docs-conflict', candidate.site, `${where(candidate.site)} describes ${name} differently from ${where(first.site)}, and ${name} has one $defs entry.`)
			}
		}
	}

	// One report per place: a named type reached from several places reports a problem in its docs once.
	const unique = new Map<string, DocsIssue>()
	for (const entry of issues) {
		const key = `${entry.kind}\0${entry.where}\0${entry.message}`
		if (!unique.has(key))
			unique.set(key, entry)
	}
	ir.docsIssues = [...unique.values()]
	ir.docsCount = { descriptions, documented }
	return { reached: reachedTypeDocs, late: lateDocs }
}
