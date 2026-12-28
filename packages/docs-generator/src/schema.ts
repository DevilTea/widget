/**
 * Schema emitters. Both are JSON Schema Draft 2020-12, and both state the shape only: a constraint (a range, a
 * length, a pattern) is prose in the description, written by the plugin author, and `validate` enforces it.
 *
 * - `emitFullSchema`: the document as authored (a recursive tree), with one `$defs` entry per widget type and per
 *   named config type, and the reserved `meta` allowed on every node. A widget reference (`WidgetRef<Types>`) is a
 *   string with the annotation `x-widgetRef` (the plugin types it names) and a sentence in its description.
 * - `emitLlmSchema`: the conservative LLM profile. The tree is a flat node list, records are arrays of
 *   `{ key, value }` (a record that is a member of a union is `{ entries: [...] }` holding that array), every
 *   object closes with `additionalProperties: false`, and a widget reference is prose in `description`. Only
 *   `type`, `properties`, `required`, `items`, `enum`, `const`, `anyOf`, `$defs`/`$ref`, `additionalProperties`
 *   and `description` appear. An optional property is simply left out of `required`: there
 *   is no `null` union for optionality, which keeps the count of union-typed parameters low. The profile is meant
 *   for non-strict structured output.
 *
 * The schema only gets the structure roughly right: compiling the Blueprint and reading its diagnostics decides.
 */

import type { Doc, NamedType, PluginIr, Shape, SlotIr, SystemIr } from './ir'
import { addTypeNames, recursiveTypeNames, resolveShape, UNION_ENTRIES_KEY } from './encoding'

export { recursiveTypeNames }

export interface JsonSchema { [key: string]: unknown }

const DIALECT = 'https://json-schema.org/draft/2020-12/schema'

/** The annotation keyword of the full profile that lists the plugin types a widget reference names. */
export const WIDGET_REF_KEYWORD = 'x-widgetRef'

/** The LLM profile closes every object, so the other keys an index signature admits cannot be written there. */
const INDEX_SIGNATURE_NOTE = 'The type also allows keys not listed here, which this form cannot express: leave them out.'

/**
 * `$defs` keys for the widget types (`prefix_Type`) and named types (`type_Name`). A key is restricted to
 * `[A-Za-z0-9_.-]`, which providers require and which needs no JSON Pointer escaping; two names that sanitize to
 * the same key get a numeric suffix.
 */
function createDefKeys(): (prefix: string, name: string) => string {
	const byName = new Map<string, string>()
	const used = new Set<string>()
	return (prefix, name) => {
		const id = `${prefix}\0${name}`
		const existing = byName.get(id)
		if (existing !== undefined)
			return existing
		const base = `${prefix}_${name.replace(/[^\w.-]/g, '_')}`
		let key = base
		for (let suffix = 2; used.has(key); suffix++)
			key = `${base}_${suffix}`
		used.add(key)
		byName.set(id, key)
		return key
	}
}

/** The summary and remarks of `doc`, as one line of prose. */
export function describeDoc(doc: Doc): string {
	return [doc.summary, doc.remarks].filter(part => part !== '')
		.join(' ')
}

/** The sentence a widget reference adds to its description, prose for human and LLM readers (the Lab reads `x-widgetRef`, not this sentence). */
export function describeWidgetRef(types: readonly string[]): string {
	return `Must be the id of a widget of type ${types.join(' | ')} in the same document.`
}

/** The plugin types the value at a position names when it is a widget reference (through `| null`), or `null`. */
export function widgetRefOf(shape: Shape): string[] | null {
	if (shape.kind === 'string')
		return shape.widgetRef ?? null
	if (shape.kind === 'union') {
		const rest = shape.members.filter(member => member.kind !== 'null')
		return rest.length === 1 ? widgetRefOf(rest[0]!) : null
	}
	return null
}

/** Adds `text` in front of the description `schema` already has (the structural note an emitter wrote), keeping both. */
function describe(schema: JsonSchema, text: string): JsonSchema {
	const parts = [text, typeof schema.description === 'string' ? schema.description : ''].filter(part => part !== '')
	return parts.length === 0 ? schema : { ...schema, description: parts.join(' ') }
}

/** `schema` described by the docs of an array's items or a dictionary's values, when there are any. */
function withDoc(schema: JsonSchema, doc: Doc | undefined): JsonSchema {
	return doc === undefined ? schema : describe(schema, describeDoc(doc))
}

function literalEnum(members: readonly Shape[]): (string | number | boolean)[] | null {
	const values: (string | number | boolean)[] = []
	for (const member of members) {
		if (member.kind !== 'literal')
			return null
		values.push(member.value)
	}
	return values
}

/** Whether an array shape is the empty tuple `[]`: no value fits its items, and a schema cannot say so in an `anyOf` or an `enum` without entries. */
function isEmptyTuple(shape: Extract<Shape, { kind: 'array' }>): boolean {
	return shape.items.kind === 'union' && shape.items.members.length === 0
}

function jsonTypeOf(value: string | number | boolean): string {
	return typeof value === 'string' ? 'string' : typeof value === 'number' ? 'number' : 'boolean'
}

function pluginDescription(plugin: PluginIr): string {
	return describeDoc(plugin.doc)
}

/** What a slot expects, in words: the plugin types it names (or any widget) and the members a contract asks for. */
export function describeExpectation(slot: SlotIr): string {
	const types = slot.expected === null ? 'any widget' : slot.expected.join(' or ')
	return slot.contract === null ? `Expects ${types}.` : `Expects ${types} with the members ${slot.contract}.`
}

function slotDescription(slot: SlotIr): string {
	return [describeDoc(slot.doc), describeExpectation(slot)].filter(part => part !== '')
		.join(' ')
}

// -------------------------------------------------------------------------------------------------
// Full schema
// -------------------------------------------------------------------------------------------------

/** The full-profile schema of a value shape: named types as `$ref`s into `#/$defs/type_<Name>`, widget references annotated. */
function createFullShapeEmitter(ir: SystemIr, ref: (prefix: string, name: string) => JsonSchema): (shape: Shape) => JsonSchema {
	const fullShape = (shape: Shape): JsonSchema => {
		const copied = copiedTypeOf(ir, shape)
		if (copied !== undefined)
			return describe(fullShape(withoutCopyOf(shape)), describeDoc(copied.doc))
		switch (shape.kind) {
			case 'string':
				return shape.widgetRef === undefined
					? { type: 'string' }
					: { type: 'string', [WIDGET_REF_KEYWORD]: [...shape.widgetRef], description: describeWidgetRef(shape.widgetRef) }
			case 'number':
			case 'boolean':
			case 'null':
				return { type: shape.kind }
			case 'unknown':
				return {}
			case 'literal':
				return { const: shape.value }
			case 'array':
				return isEmptyTuple(shape)
					? { type: 'array', maxItems: 0 }
					: { type: 'array', items: withDoc(fullShape(shape.items), shape.itemsDoc) }
			case 'record':
				return { type: 'object', additionalProperties: withDoc(fullShape(shape.value), shape.valuesDoc) }
			case 'ref':
				return ir.types[shape.name] === undefined ? {} : ref('type', shape.name)
			case 'union': {
				const values = literalEnum(shape.members)
				return values !== null ? { enum: values } : { anyOf: shape.members.map(fullShape) }
			}
			case 'object':
				return {
					type: 'object',
					properties: Object.fromEntries(shape.properties.map(property => [property.name, describe(fullShape(property.shape), describeDoc(property.doc))])),
					required: shape.properties.filter(property => !property.optional)
						.map(property => property.name),
					// An index signature next to named properties types the other keys.
					additionalProperties: shape.additional === undefined ? false : withDoc(fullShape(shape.additional), shape.additionalDoc),
				}
		}
	}
	return fullShape
}

/**
 * The named type a shape is a copy of (`copyOf`: a place that documents the type in its own words, see `prose.ts`).
 * The emitters describe the copy with the type's own description, as the type's `$defs` entry would.
 */
function copiedTypeOf(ir: SystemIr, shape: Shape): NamedType | undefined {
	return shape.kind !== 'ref' && 'copyOf' in shape && shape.copyOf !== undefined ? ir.types[shape.copyOf] : undefined
}

function withoutCopyOf(shape: Shape): Shape {
	const { copyOf: _copyOf, ...rest } = shape as Shape & { copyOf?: string }
	return rest as Shape
}

/** The named types `shape` holds a copy of (`copyOf`), at any depth, in a stable order. */
export function copiedTypesOf(ir: SystemIr, shape: Shape): string[] {
	const names = new Set<string>()
	const visit = (node: Shape): void => {
		const copied = copiedTypeOf(ir, node)
		if (copied !== undefined)
			names.add(copied.name)
		partsOf(node)
			.forEach(visit)
	}
	visit(shape)
	return [...names]
}

/** The shapes directly inside `shape`, in the order they are written. */
function partsOf(shape: Shape): Shape[] {
	switch (shape.kind) {
		case 'array':
			return [shape.items]
		case 'record':
			return [shape.value]
		case 'union':
			return [...shape.members]
		case 'object':
			return [...shape.properties.map(property => property.shape), ...(shape.additional === undefined ? [] : [shape.additional])]
		default:
			return []
	}
}

/** The named types `shape` mentions, transitively, in a stable order: that of a depth-first walk, without its recursion. */
export function namedTypesOf(ir: SystemIr, shape: Shape): string[] {
	const seen = new Set<string>()
	const waiting = [shape]
	for (let node = waiting.pop(); node !== undefined; node = waiting.pop()) {
		if (node.kind !== 'ref') {
			waiting.push(...partsOf(node)
				.reverse())
		}
		else if (!seen.has(node.name) && ir.types[node.name] !== undefined) {
			seen.add(node.name)
			waiting.push(ir.types[node.name]!.shape)
		}
	}
	return [...seen]
}

/**
 * The JSON Schema (Draft 2020-12, full profile) of one plugin's authored config (`config.raw`): field descriptions
 * from `plugin.docs`, widget references annotated (`x-widgetRef`), a `null` alternative when the config may be left out, and a `$defs`
 * entry for each named type it reaches. `null` when the plugin has no config.
 */
export function emitConfigSchema(ir: SystemIr, plugin: PluginIr): JsonSchema | null {
	if (plugin.config === null)
		return null
	const key = createDefKeys()
	const fullShape = createFullShapeEmitter(ir, (prefix, name) => ({ $ref: `#/$defs/${key(prefix, name)}` }))
	const value = fullShape(plugin.config.rawShape)
	const defs: Record<string, JsonSchema> = {}
	for (const name of namedTypesOf(ir, plugin.config.rawShape)) {
		const type = ir.types[name]!
		defs[key('type', name)] = describe(fullShape(type.shape), describeDoc(type.doc))
	}
	const body = plugin.config.omittable ? { anyOf: [value, { type: 'null' }] } : value
	return {
		$schema: DIALECT,
		title: `${plugin.type} config`,
		...describe(body, describeDoc(plugin.config.doc)),
		...(Object.keys(defs).length === 0 ? {} : { $defs: defs }),
	}
}

export function emitFullSchema(ir: SystemIr): JsonSchema {
	const key = createDefKeys()
	const ref = (prefix: string, name: string): JsonSchema => ({ $ref: `#/$defs/${key(prefix, name)}` })
	const anyWidget: JsonSchema = { $ref: '#/$defs/widget' }
	const fullShape = createFullShapeEmitter(ir, ref)
	const children = (expected: readonly string[] | null): JsonSchema => {
		const known = expected?.filter(type => ir.plugins.some(plugin => plugin.type === type)) ?? []
		return known.length === 0 ? anyWidget : known.length === 1 ? ref('widget', known[0]!) : { anyOf: known.map(type => ref('widget', type)) }
	}

	const defs: Record<string, JsonSchema> = {
		widget: { anyOf: ir.plugins.map(plugin => ref('widget', plugin.type)) },
	}
	for (const plugin of ir.plugins) {
		const properties: Record<string, JsonSchema> = {
			id: { type: 'string', description: 'Unique within the document.' },
			type: { const: plugin.type },
			meta: { description: 'Reserved for tools: any JSON value, never interpreted by Core.' },
		}
		const required = ['id', 'type']
		if (plugin.config !== null) {
			const config = fullShape(plugin.config.rawShape)
			properties.config = describe(plugin.config.omittable ? { anyOf: [config, { type: 'null' }] } : config, describeDoc(plugin.config.doc))
			if (!plugin.config.omittable)
				required.push('config')
		}
		// A declared but empty slot set (`slots: never`) still accepts `slots: {}`.
		if (plugin.capabilities.slots) {
			properties.slots = {
				type: 'object',
				properties: Object.fromEntries(plugin.slots.map(slot => [slot.name, describe({ type: 'array', items: children(slot.expected) }, slotDescription(slot))])),
				additionalProperties: false,
			}
		}
		defs[key('widget', plugin.type)] = describe({ type: 'object', properties, required, additionalProperties: false }, pluginDescription(plugin))
	}
	for (const [name, type] of Object.entries(ir.types))
		defs[key('type', name)] = describe(fullShape(type.shape), describeDoc(type.doc))
	return {
		$schema: DIALECT,
		title: `${ir.system} document`,
		description: `A widget document of ${ir.system}: one root widget and its slot children. Structure only; compile the Blueprint for the authoritative diagnostics.`,
		$ref: '#/$defs/widget',
		$defs: defs,
	}
}

// -------------------------------------------------------------------------------------------------
// LLM profile
// -------------------------------------------------------------------------------------------------

const ENTRY_LIST_NOTE = 'A dictionary: in this schema it is written as a list of { "key", "value" } entries with unique keys, for example [{ "key": "a", "value": ... }], not as an object. Where the text above shows the object form, write the entry list instead.'

const UNION_ENTRIES_NOTE = `A dictionary, one of several alternatives here: write it as { "${UNION_ENTRIES_KEY}": [...] }, the object that holds its entry list, for example { "${UNION_ENTRIES_KEY}": [{ "key": "a", "value": ... }] }.`

export function emitLlmSchema(ir: SystemIr): JsonSchema {
	const recursive = recursiveTypeNames(ir)
	const key = createDefKeys()

	const llmShape = (shape: Shape): JsonSchema => {
		const copied = copiedTypeOf(ir, shape)
		if (copied !== undefined)
			return describe(llmShape(withoutCopyOf(shape)), describeDoc(copied.doc))
		switch (shape.kind) {
			case 'string':
				return shape.widgetRef === undefined ? { type: 'string' } : { type: 'string', description: describeWidgetRef(shape.widgetRef) }
			case 'number':
			case 'boolean':
			case 'null':
				return { type: shape.kind }
			case 'unknown':
				return { type: 'string', description: 'Any JSON value, written as JSON text (for example "{\\"a\\":1}").' }
			case 'literal':
				return { type: jsonTypeOf(shape.value), const: shape.value }
			case 'array':
				// The profile has no `maxItems`, and wants a type for the items.
				return isEmptyTuple(shape)
					? { type: 'array', items: { type: 'string' }, description: 'Always the empty list: [].' }
					: { type: 'array', items: withDoc(llmShape(shape.items), shape.itemsDoc) }
			case 'record':
				return {
					type: 'array',
					description: ENTRY_LIST_NOTE,
					items: {
						type: 'object',
						properties: { key: { type: 'string' }, value: withDoc(llmShape(shape.value), shape.valuesDoc) },
						required: ['key', 'value'],
						additionalProperties: false,
					},
				}
			case 'ref':
				return recursive.has(shape.name) || ir.types[shape.name] === undefined
					? { type: 'string', description: `A ${shape.name} value, written as JSON text.` }
					: { $ref: `#/$defs/${key('type', shape.name)}` }
			case 'union': {
				const values = literalEnum(shape.members)
				if (values !== null && new Set(values.map(jsonTypeOf)).size === 1)
					return { type: jsonTypeOf(values[0]!), enum: values }
				// A dictionary member is held by `{ entries }`: as a bare entry list it could not be told apart from an array.
				return {
					anyOf: shape.members.map(member => resolveShape(ir, recursive, member).kind === 'record'
						? {
								type: 'object',
								description: UNION_ENTRIES_NOTE,
								properties: { [UNION_ENTRIES_KEY]: llmShape(member) },
								required: [UNION_ENTRIES_KEY],
								additionalProperties: false,
							}
						: llmShape(member)),
				}
			}
			case 'object':
				return describe({
					type: 'object',
					properties: Object.fromEntries(shape.properties.map((property) => {
						// A widget reference written as the field itself: its sentence follows the field's prose, before the note.
						const reference = property.shape.kind === 'string' && property.shape.widgetRef !== undefined ? describeWidgetRef(property.shape.widgetRef) : ''
						// A copy's type description follows the field's prose, before the notes (`llmShape` would put it last).
						const copied = copiedTypeOf(ir, property.shape)
						const own = [describeDoc(property.doc), copied === undefined ? '' : describeDoc(copied.doc), reference, property.optional ? 'Optional: leave the key out when unused.' : ''].filter(part => part !== '')
							.join(' ')
						return [property.name, describe(reference === '' ? llmShape(copied === undefined ? property.shape : withoutCopyOf(property.shape)) : { type: 'string' }, own)]
					})),
					required: shape.properties.filter(property => !property.optional)
						.map(property => property.name),
					additionalProperties: false,
				}, shape.additional === undefined ? '' : INDEX_SIGNATURE_NOTE)
		}
	}

	const slotNames = [...new Set(ir.plugins.flatMap(plugin => plugin.slots.map(slot => slot.name)))]
	const defs: Record<string, JsonSchema> = {}
	for (const plugin of ir.plugins) {
		// A slot that names no plugin type (`WidgetChild`, a contract without `Types`) takes any widget.
		const accepting = ir.plugins.flatMap(parent => parent.slots
			.filter(slot => slot.expected === null || slot.expected.includes(plugin.type))
			.map(slot => `${parent.type}.${slot.name}`))
		const placement = accepting.length > 0
			? ` A ${plugin.type} may go into: ${accepting.join(', ')}.`
			: ` No slot takes a ${plugin.type}: it can only be the root.`
		const properties: Record<string, JsonSchema> = {
			id: { type: 'string', description: 'Unique within the document. Other nodes name it in "parent".' },
			type: { type: 'string', const: plugin.type },
			parent: { type: 'string', description: 'The id of the parent node. Leave the key out on the one root node.' },
			slot: {
				type: 'string',
				...(slotNames.length === 0 ? {} : { enum: slotNames }),
				description: `The parent's slot this node goes into. Leave the key out on the root node. Children of one slot keep the order they have in "nodes".${placement}`,
			},
		}
		const required = ['id', 'type']
		if (plugin.config !== null) {
			properties.config = describe(llmShape(plugin.config.rawShape), [describeDoc(plugin.config.doc), plugin.config.omittable ? 'Optional: leave the key out when unused.' : ''].filter(part => part !== '')
				.join(' '))
			if (!plugin.config.omittable)
				required.push('config')
		}
		if (plugin.slots.length > 0) {
			properties.slots = {
				type: 'array',
				items: { type: 'string', enum: plugin.slots.map(slot => slot.name) },
				description: 'Only needed to declare a slot that has no children; otherwise leave the key out. The slot names of this node, in order.',
			}
		}
		// `meta` is deliberately absent: a model never writes it (the converters still carry it), and every optional
		// property counts against the provider's optional-parameter limit.
		const slotText = plugin.slots.length > 0
			? `Slots: ${plugin.slots.map(slot => `${slot.name} (${slot.expected === null ? 'any widget' : slot.expected.join(', ')})${slot.doc.summary === '' ? '' : `: ${slot.doc.summary}`}`)
				.join('; ')}`
			: 'No slots: it cannot be a parent.'
		defs[key('node', plugin.type)] = describe({ type: 'object', properties, required, additionalProperties: false }, [pluginDescription(plugin), slotText].filter(part => part !== '')
			.join(' '))
	}

	const authored = new Set<string>()
	for (const plugin of ir.plugins) {
		if (plugin.config !== null)
			addTypeNames(plugin.config.rawShape, authored)
	}
	// Grows while it is walked.
	for (const name of authored) {
		const type = recursive.has(name) ? undefined : ir.types[name]
		if (type !== undefined)
			addTypeNames(type.shape, authored)
	}
	for (const [name, type] of Object.entries(ir.types)) {
		if (authored.has(name) && !recursive.has(name))
			defs[key('type', name)] = describe(llmShape(type.shape), describeDoc(type.doc))
	}
	return {
		$schema: DIALECT,
		title: `${ir.system} document (flat node list)`,
		description: 'A widget document as a flat list of nodes. Exactly one node has no parent (the root). Convert it to the tree, compile the Blueprint, and repair from its diagnostics.',
		type: 'object',
		properties: {
			nodes: {
				type: 'array',
				description: 'Every widget of the document, parents before their children.',
				items: { anyOf: ir.plugins.map(plugin => ({ $ref: `#/$defs/${key('node', plugin.type)}` })) },
			},
		},
		required: ['nodes'],
		additionalProperties: false,
		$defs: defs,
	}
}
