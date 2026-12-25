/**
 * Property tests of the LLM profile's value encoding and the flat/tree converters (AGENTS.md, "Flat and tree
 * converters"): `flatToTree(treeToFlat(tree))` deep-equals `tree`, config values that do not fit the declared shape
 * included, so a wrong document stays wrong; and a tree the full schema accepts becomes a flat document the LLM schema
 * accepts. The shapes are generated, so no TypeScript program is built.
 */
import type { Doc, NamedType, PluginIr, Shape, ShapeProperty, SystemIr } from './index'
import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { createFlatConverter, createValueEncoding, emitFullSchema, emitLlmSchema, validateSchema } from './index'

const doc: Doc = { summary: '', remarks: '' }

/**
 * Named types every generated shape may refer to: an object, a dictionary, unions (of an array and a dictionary, of
 * literals, of object types), which stay a `ref` in a union that names them, and a recursive type (JSON text in the flat
 * form). `Missing` has no declaration, like a type the extractor could not name.
 */
const types: Record<string, NamedType> = {
	Pair: named('Pair', { kind: 'object', properties: [property('first', { kind: 'string' }), property('second', { kind: 'number' }, true)] }),
	Labels: named('Labels', { kind: 'record', value: { kind: 'string' } }),
	LabelList: named('LabelList', { kind: 'union', members: [{ kind: 'array', items: { kind: 'string' } }, { kind: 'ref', name: 'Labels' }] }),
	Side: named('Side', { kind: 'union', members: [{ kind: 'literal', value: 'x' }, { kind: 'literal', value: 'y' }] }),
	Block: named('Block', { kind: 'union', members: [
		{ kind: 'object', properties: [property('kind', { kind: 'union', members: [{ kind: 'ref', name: 'Side' }, { kind: 'literal', value: 'z' }] }), property('a', { kind: 'ref', name: 'Labels' })] },
		{ kind: 'object', properties: [property('kind', { kind: 'literal', value: 'w' }), property('a', { kind: 'array', items: { kind: 'string' } })] },
	] }),
	Tree: named('Tree', { kind: 'object', properties: [property('label', { kind: 'string' }), property('children', { kind: 'array', items: { kind: 'ref', name: 'Tree' } })] }),
}

function named(name: string, shape: Shape): NamedType {
	return { name, text: `type ${name} = ...`, file: 'types.ts', shape, doc }
}

function property(name: string, shape: Shape, optional = false): ShapeProperty {
	return { name, optional, shape, doc }
}

function system(rawShape: Shape): SystemIr {
	const plugin: PluginIr = {
		type: 'Probe',
		interfacesName: null,
		doc,
		capabilities: { config: true, slots: false, state: false, properties: false, methods: false, watchers: false, events: false },
		config: { doc, rawText: 'Config', resolvedText: 'Config', rawShape, resolvedShape: rawShape, omittable: false },
		slots: [],
		state: [],
		properties: [],
		methods: [],
		watchers: [],
		events: [],
		reasons: null,
		typeNames: [],
	}
	return { irVersion: 3, system: 'probeSystem', module: 'probe.ts', plugins: [plugin], types, mismatches: [], prose: true, docsIssues: [], docsCount: { descriptions: 0, documented: 0 } }
}

/** Whether the flat form writes a value of `shape` as JSON text. */
const isOpaque = (shape: Shape): boolean => shape.kind === 'unknown' || (shape.kind === 'ref' && (shape.name === 'Tree' || shape.name === 'Missing'))

/** The members of a union with those of a named union in its place; any other shape is its own only member. */
function membersOf(shape: Shape): Shape[] {
	const target = shape.kind === 'ref' && !isOpaque(shape) ? types[shape.name]!.shape : shape
	return target.kind === 'union' ? target.members.flatMap(membersOf) : [target]
}

/** Whether a value of `shape` can be a string in the flat form, where JSON text is a string too. */
function isStringLike(shape: Shape): boolean {
	return membersOf(shape)
		.some(member => member.kind === 'string' || (member.kind === 'literal' && typeof member.value === 'string'))
}

// Keys a model might confuse with the encoding (`key`, `value`) or with the prototype. `entries` is left out: an
// object type with an `entries` key beside a dictionary in one union is a known limit (AGENTS.md, "Known limits").
const KEYS = ['a', 'b', 'key', 'value', 'kind', '__proto__', 'a b'] as const

const leaf: fc.Arbitrary<Shape> = fc.oneof(
	fc.constantFrom<Shape>({ kind: 'string' }, { kind: 'number' }, { kind: 'boolean' }, { kind: 'null' }, { kind: 'unknown' }),
	fc.oneof(fc.string({ maxLength: 3 }), fc.integer({ min: -2, max: 2 }), fc.boolean())
		.map((value): Shape => ({ kind: 'literal', value })),
	fc.constantFrom<Shape>({ kind: 'ref', name: 'Pair' }, { kind: 'ref', name: 'Labels' }, { kind: 'ref', name: 'LabelList' }, { kind: 'ref', name: 'Side' }, { kind: 'ref', name: 'Block' }, { kind: 'ref', name: 'Tree' }, { kind: 'ref', name: 'Missing' }),
)

/** The JSON containers a member's value can be, for the members a value is told apart by only shallowly. */
function containersOf(shape: Shape): ('array' | 'object')[] {
	return [...new Set(membersOf(shape)
		.flatMap(member => member.kind === 'array' ? ['array' as const] : member.kind === 'object' || member.kind === 'record' ? ['object' as const] : []))]
}

/**
 * Shapes the extractor produces. `closed` leaves out what the LLM schema cannot state for a value that fits (known
 * limits): an index signature, and a union whose members the encoder tells apart only shallowly (two array members,
 * two object members, or JSON text beside either): it converts their values back unchanged, but a value that fits a
 * later member only deeper down is encoded as an earlier one, which the LLM schema then rejects. A union of object
 * types told apart by a literal `kind` (a discriminated union, the common config union) is generated in both modes.
 */
function shapeArbitrary(closed: boolean): fc.Arbitrary<Shape> {
	const { shape } = fc.letrec<{ shape: Shape, member: Shape }>(tie => ({
		shape: fc.oneof(
			{ depthSize: 'small', withCrossShrink: true },
			leaf,
			tie('shape')
				.map((items): Shape => ({ kind: 'array', items })),
			tie('shape')
				.map((value): Shape => ({ kind: 'record', value })),
			fc.record({
				properties: fc.uniqueArray(fc.record({ name: fc.constantFrom(...KEYS), optional: fc.boolean(), shape: tie('shape') }), { selector: entry => entry.name, maxLength: 3 }),
				additional: closed ? fc.constant(undefined) : fc.option(tie('shape'), { nil: undefined }),
			})
				.map(({ properties, additional }): Shape => ({
					kind: 'object',
					properties: properties.map(entry => property(entry.name, entry.shape, entry.optional)),
					...(additional === undefined ? {} : { additional }),
				})),
			// A union of JSON text and a string member is a known limit: the flat form cannot tell them apart.
			fc.array(tie('member'), { minLength: 2, maxLength: 3 })
				.filter(members => !(members.some(isOpaque) && members.some(isStringLike)))
				.filter((members) => {
					const containers = members.flatMap(containersOf)
					return !closed || (new Set(containers).size === containers.length && !(containers.length > 0 && members.some(isOpaque)))
				})
				.map((members): Shape => ({ kind: 'union', members })),
			fc.uniqueArray(fc.constantFrom('x', 'y', 'z'), { minLength: 2, maxLength: 3 })
				.chain(tags => fc.tuple(...tags.map(tag => fc.uniqueArray(
					fc.record({ name: fc.constantFrom(...KEYS.filter(key => key !== 'kind')), optional: fc.boolean(), shape: tie('shape') }),
					{ selector: entry => entry.name, maxLength: 2 },
				)
					.map((properties): Shape => ({
						kind: 'object',
						properties: [property('kind', { kind: 'literal', value: tag }), ...properties.map(entry => property(entry.name, entry.shape, entry.optional))],
					})))))
				.map((members): Shape => ({ kind: 'union', members })),
		),
		// The extractor flattens a union in a union, unless it is a named one.
		member: tie('shape')
			.filter(member => member.kind !== 'union'),
	}))
	return shape
}

const json = fc.jsonValue({ maxDepth: 2 })
/** Values a model or an author gets wrong: entry lists and the union wrapper in the wrong place, empty containers. */
const wild: fc.Arbitrary<unknown> = fc.oneof(
	json,
	fc.constantFrom([], {}, '[]', '{}', 'null', '"x"'),
	fc.array(fc.record({ key: fc.string({ maxLength: 2 }), value: json }), { maxLength: 2 }),
	fc.record({ entries: fc.array(fc.record({ key: fc.string({ maxLength: 2 }), value: json }), { maxLength: 2 }) }),
)

/** A value of `shape`, or (with `misfits`) now and then a value that does not fit it, at any depth. */
function valueOf(shape: Shape, misfits: boolean, depth = 0): fc.Arbitrary<unknown> {
	const fitting = fitsArbitrary(shape, misfits, depth)
	return misfits ? fc.oneof({ weight: 4, arbitrary: fitting }, { weight: 1, arbitrary: wild }) : fitting
}

function fitsArbitrary(shape: Shape, misfits: boolean, depth: number): fc.Arbitrary<unknown> {
	const nested = (inner: Shape): fc.Arbitrary<unknown> => valueOf(inner, misfits, depth + 1)
	const limit = depth > 3 ? 0 : 2
	switch (shape.kind) {
		case 'string':
			return fc.string({ maxLength: 3 })
		case 'number':
			return fc.integer()
		case 'boolean':
			return fc.boolean()
		case 'null':
			return fc.constant(null)
		case 'unknown':
			return json
		case 'literal':
			return fc.constant(shape.value)
		case 'array':
			return fc.array(nested(shape.items), { maxLength: limit })
		case 'record':
			return fc.dictionary(fc.constantFrom(...KEYS, 'entries'), nested(shape.value), { maxKeys: limit })
		case 'union':
			return fc.oneof(...shape.members.map(member => fitsArbitrary(member, misfits, depth)))
		case 'object': {
			const additional = shape.additional
			return fc.tuple(
				fc.tuple(...shape.properties.map(entry => fc.tuple(fc.constant(entry), fc.boolean(), nested(entry.shape)))),
				additional === undefined ? fc.constant([]) : fc.array(fc.tuple(fc.constantFrom('x', 'y'), nested(additional)), { maxLength: limit }),
			)
				.map(([declared, extra]) => {
					const value: Record<string, unknown> = {}
					const set = (key: string, entry: unknown): void => {
						Object.defineProperty(value, key, { value: entry, enumerable: true, writable: true, configurable: true })
					}
					for (const [entry, present, entryValue] of declared) {
						if (!entry.optional || present)
							set(entry.name, entryValue)
					}
					for (const [key, entryValue] of extra) {
						if (!Object.hasOwn(value, key))
							set(key, entryValue)
					}
					return value
				})
		}
		case 'ref':
			return shape.name === 'Tree'
				? fc.constant({ label: 'root', children: [{ label: 'leaf', children: [] }] })
				: types[shape.name] === undefined ? json : fitsArbitrary(types[shape.name]!.shape, misfits, depth)
	}
}

/** A JSON document's value: what an author's file parses to (no `-0`, `__proto__` as an own key). */
const asJson = (value: unknown): unknown => JSON.parse(JSON.stringify(value)) as unknown

/** A shape with a value: of the shape or (with `misfits`) not quite. */
function case_(closed: boolean, misfits: boolean): fc.Arbitrary<{ shape: Shape, value: unknown }> {
	// Held by a field: a config that is `null` is no config, which the converters keep as it is.
	return shapeArbitrary(closed)
		.chain(field => valueOf(field, misfits)
			.map(value => ({
				shape: { kind: 'object', properties: [property('field', field)] } satisfies Shape,
				value: asJson({ field: value }),
			})))
}

describe('the LLM profile value encoding', () => {
	it('decodes every encoded value to the value, whether or not it fits the shape', async () => {
		await fc.assert(fc.property(case_(false, true), ({ shape, value }) => {
			const { encode, decode } = createValueEncoding(system(shape))
			const encoded = encode(value, shape)
			// The flat form is JSON: it goes through a model or a file.
			expect(JSON.stringify(decode(asJson(encoded), shape)))
				.toBe(JSON.stringify(value))
		}))
	})
})

describe('the flat/tree converters', () => {
	it('round-trip a document whatever its config holds', async () => {
		await fc.assert(fc.property(case_(false, true), ({ shape, value }) => {
			const { treeToFlat, flatToTree } = createFlatConverter(system(shape))
			const tree = { id: 'probe', type: 'Probe', config: value }
			expect(JSON.stringify(flatToTree(asJson(treeToFlat(tree)) as never)))
				.toBe(JSON.stringify(tree))
		}))
	})

	it('turn a tree the full schema accepts into a flat document the LLM schema accepts', async () => {
		await fc.assert(fc.property(case_(true, false), ({ shape, value }) => {
			const ir = system(shape)
			const tree = { id: 'probe', type: 'Probe', config: value }
			fc.pre(validateSchema(emitFullSchema(ir), tree).length === 0)
			expect(validateSchema(emitLlmSchema(ir), asJson(createFlatConverter(ir)
				.treeToFlat(tree))))
				.toEqual([])
		}))
	})
})
