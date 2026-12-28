/**
 * Property tests of the LLM profile's value encoding and the flat/tree converters (AGENTS.md, "Flat and tree
 * converters"): `flatToTree(treeToFlat(tree))` deep-equals `tree`, config values that do not fit the declared shape
 * included, so a wrong document stays wrong; a tree the full schema accepts becomes a flat document the LLM schema
 * accepts; and a flat document the LLM schema accepts, as a model writes it, becomes a tree the full schema accepts. The shapes are generated, so no TypeScript program is built.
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

// Keys a model might confuse with the encoding (`key`, `value`, `entries`) or with the prototype.
const KEYS = ['a', 'b', 'key', 'value', 'entries', 'kind', '__proto__', 'a b'] as const

const leaf: fc.Arbitrary<Shape> = fc.oneof(
	fc.constantFrom<Shape>({ kind: 'string' }, { kind: 'number' }, { kind: 'boolean' }, { kind: 'null' }, { kind: 'unknown' }),
	fc.oneof(fc.string({ maxLength: 3 }), fc.integer({ min: -2, max: 2 }), fc.boolean())
		.map((value): Shape => ({ kind: 'literal', value })),
	fc.constantFrom<Shape>({ kind: 'ref', name: 'Pair' }, { kind: 'ref', name: 'Labels' }, { kind: 'ref', name: 'LabelList' }, { kind: 'ref', name: 'Side' }, { kind: 'ref', name: 'Block' }, { kind: 'ref', name: 'Tree' }, { kind: 'ref', name: 'Missing' }),
)

/** Whether `shape` or a shape inside it, named types included and JSON text not looked into, passes `test`. */
function some(shape: Shape, test: (shape: Shape) => boolean): boolean {
	if (test(shape))
		return true
	if (isOpaque(shape))
		return false
	const target = shape.kind === 'ref' ? types[shape.name]!.shape : shape
	switch (target.kind) {
		case 'array':
			return some(target.items, test)
		case 'record':
			return test(target) || some(target.value, test)
		case 'union':
			return test(target) || target.members.some(member => some(member, test))
		case 'object':
			return target.properties.some(entry => some(entry.shape, test)) || (target.additional !== undefined && some(target.additional, test))
		default:
			return false
	}
}

/**
 * Whether `shape` has a union in which the flat form of one member can be a value of another (a known limit): two array
 * members or two members that take objects, one of which holds a dictionary or JSON text, not told apart by a literal
 * `kind`. A value that fits its member still converts back, but one that fits none, or a member that takes any
 * key ({@link hasOpenMembers}), can look like the flat form of a value of another.
 */
function isAmbiguous(shape: Shape): boolean {
	return some(shape, (union) => {
		if (union.kind !== 'union')
			return false
		const members = membersOf(union)
		const arrays = members.filter(member => member.kind === 'array')
		const objects = members.filter(member => member.kind === 'object' || member.kind === 'record')
		const tags = objects.map(member => member.kind === 'object' ? member.properties.find(entry => entry.name === 'kind' && !entry.optional && entry.shape.kind === 'literal')?.shape : undefined)
		const tagged = tags.every(tag => tag !== undefined) && new Set(tags.map(tag => JSON.stringify(tag))).size === tags.length
		return [arrays, tagged ? [] : objects].some(group => group.length > 1 && group.some(member => some(member, inner => inner.kind === 'record' || isOpaque(inner))))
	})
}

/**
 * Whether `shape` has a union of a string and JSON text that can be of a number, a boolean or `null`: such text reads as the
 * string, so the value is written as it is. A `Tree` is an object.
 */
function hasStringOrText(shape: Shape): boolean {
	return some(shape, union => union.kind === 'union' && membersOf(union)
		.some(member => isOpaque(member) && !(member.kind === 'ref' && member.name === 'Tree')) && membersOf(union)
		.some(member => member.kind === 'string' || (member.kind === 'literal' && typeof member.value === 'string')))
}

/** Whether `shape` has an index signature, or a union of several dictionaries: they take any key, `entries` included. */
function hasOpenMembers(shape: Shape): boolean {
	return some(shape, inner => (inner.kind === 'object' && inner.additional !== undefined)
		|| (inner.kind === 'union' && membersOf(inner)
			.filter(member => member.kind === 'record').length > 1))
}

/**
 * Shapes the extractor produces. `closed` leaves out index signatures, which the LLM schema cannot state (a known limit).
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
			fc.array(tie('member'), { minLength: 2, maxLength: 3 })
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
			return fc.dictionary(fc.constantFrom(...KEYS), nested(shape.value), { maxKeys: limit })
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

/** Whether the full schema accepts `value` as the config. */
function isValid(shape: Shape, value: unknown): boolean {
	return validateSchema(emitFullSchema(system(shape)), { id: 'probe', type: 'Probe', config: value }).length === 0
}

/**
 * Whether `value` may convert back to `other` (both as JSON): where a flat form fits two members of a union and text fits a
 * third one, no way to write the value is left that only its own member has, and it becomes a valid value of the other.
 */
function mayBecome(shape: Shape, other: unknown): boolean {
	return isAmbiguous(shape) && some(shape, inner => inner.kind === 'string') && isValid(shape, other)
}

/** Whether `value` must convert back: always, but for the known limit {@link isAmbiguous} describes. */
function mustRoundTrip(shape: Shape, value: unknown): boolean {
	return !isAmbiguous(shape) || (!hasOpenMembers(shape) && isValid(shape, value))
}

/** A flat value of `shape` as a model writes it from the LLM schema. */
function flatArbitrary(shape: Shape, depth = 0): fc.Arbitrary<unknown> {
	if (isOpaque(shape)) {
		return fitsArbitrary(shape, false, depth)
			.map(value => JSON.stringify(value))
	}
	const target = shape.kind === 'ref' ? types[shape.name]!.shape : shape
	const limit = depth > 3 ? 0 : 2
	switch (target.kind) {
		case 'string':
			// Text that reads as JSON must stay text where it is declared as a string.
			return fc.oneof(fc.string({ maxLength: 3 }), fc.constantFrom('1', 'true', 'null', '[]', '{}', '"x"'))
		case 'array':
			return fc.array(flatArbitrary(target.items, depth + 1), { maxLength: limit })
		case 'record':
			return fc.uniqueArray(fc.record({ key: fc.constantFrom(...KEYS), value: flatArbitrary(target.value, depth + 1) }), { selector: entry => entry.key, maxLength: limit })
		case 'union':
			return fc.oneof(...membersOf(target)
				.map(member => member.kind === 'record'
					? flatArbitrary(member, depth)
							.map(entries => ({ entries }))
					: flatArbitrary(member, depth)))
		case 'object':
			return fc.tuple(...target.properties.map(entry => fc.tuple(fc.constant(entry), fc.boolean(), flatArbitrary(entry.shape, depth + 1))))
				.map(entries => Object.fromEntries(entries.filter(([entry, present]) => !entry.optional || present)
					.map(([entry, , value]) => [entry.name, value])))
		default:
			return fitsArbitrary(target, false, depth)
	}
}

describe('the LLM profile value encoding', () => {
	it('decodes every encoded value to the value, whether or not it fits the shape', async () => {
		await fc.assert(fc.property(fc.oneof(case_(false, true), case_(true, false)), ({ shape, value }) => {
			fc.pre(mustRoundTrip(shape, value))
			const { encode, decode } = createValueEncoding(system(shape))
			const encoded = encode(value, shape)
			// The flat form is JSON: it goes through a model or a file.
			const decoded = decode(asJson(encoded), shape)
			if (!mayBecome(shape, decoded)) {
				expect(JSON.stringify(decoded))
					.toBe(JSON.stringify(value))
			}
		}))
	})
})

describe('the flat/tree converters', () => {
	it('round-trip a document whatever its config holds', async () => {
		await fc.assert(fc.property(fc.oneof(case_(false, true), case_(true, false)), ({ shape, value }) => {
			fc.pre(mustRoundTrip(shape, value))
			const { treeToFlat, flatToTree } = createFlatConverter(system(shape))
			const tree = { id: 'probe', type: 'Probe', config: value }
			const back = flatToTree(asJson(treeToFlat(tree)) as never)
			if (!mayBecome(shape, (back as { config?: unknown }).config)) {
				expect(JSON.stringify(back))
					.toBe(JSON.stringify(tree))
			}
		}))
	})

	it('turn a tree the full schema accepts into a flat document the LLM schema accepts', async () => {
		await fc.assert(fc.property(case_(true, false), ({ shape, value }) => {
			// Of two values with one flat form that fits (`[{}]` and `[[]]` of `Record<string, string>[] | string[][]`), one is
			// written in another way, so that it converts back.
			fc.pre(!isAmbiguous(shape) && !hasStringOrText(shape) && isValid(shape, value))
			const ir = system(shape)
			const tree = { id: 'probe', type: 'Probe', config: value }
			expect(validateSchema(emitLlmSchema(ir), asJson(createFlatConverter(ir)
				.treeToFlat(tree))))
				.toEqual([])
		}))
	})

	it('turn a flat document the LLM schema accepts into a tree the full schema accepts, which converts back', async () => {
		const flatCase = shapeArbitrary(true)
			.chain(field => flatArbitrary(field)
				.map(value => ({ shape: { kind: 'object', properties: [property('field', field)] } satisfies Shape, value: asJson({ field: value }) })))
		await fc.assert(fc.property(flatCase, ({ shape, value }) => {
			const ir = system(shape)
			const { treeToFlat, flatToTree } = createFlatConverter(ir)
			const flat = { nodes: [{ id: 'probe', type: 'Probe', config: value }] }
			expect(validateSchema(emitLlmSchema(ir), flat))
				.toEqual([])
			const tree = flatToTree(flat)
			expect(validateSchema(emitFullSchema(ir), tree))
				.toEqual([])
			expect(JSON.stringify(flatToTree(asJson(treeToFlat(tree)) as never)))
				.toBe(JSON.stringify(tree))
		}))
	})
})
