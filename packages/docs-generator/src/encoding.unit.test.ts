import type { Doc, JsonSchema, PluginIr, Shape, SystemIr } from './index'
import { describe, expect, it } from 'vitest'
import { createFlatConverter, createValueEncoding, emitFullSchema, emitLlmSchema, FlatConversionError, validateSchema } from './index'

const doc = (summary = ''): Doc => ({ summary, remarks: '' })
const property = (name: string, shape: Shape, optional = false, documentation = doc()) => ({ name, optional, shape, doc: documentation })
const text: Shape = { kind: 'string' }
const dictionary: Shape = { kind: 'record', value: text }

function plugin(type: string, rawShape: Shape | null, slots: string[] = []): PluginIr {
	return {
		type,
		interfacesName: null,
		doc: doc(`The ${type} widget.`),
		capabilities: { config: rawShape !== null, slots: slots.length > 0, state: false, properties: false, methods: false, watchers: false, events: false },
		config: rawShape === null ? null : { doc: doc('The config.'), rawText: 'Config', resolvedText: 'Config', rawShape, resolvedShape: rawShape, omittable: false },
		slots: slots.map(name => ({ name, doc: doc(), expected: null, contract: null, expectationText: 'WidgetChild' })),
		state: [],
		properties: [],
		methods: [],
		watchers: [],
		events: [],
		reasons: null,
		typeNames: [],
	}
}

function system(plugins: PluginIr[], types: SystemIr['types'] = {}): SystemIr {
	return { irVersion: 3, system: 'testSystem', module: 'test.ts', plugins, types, mismatches: [], prose: true, docsIssues: [], docsCount: { descriptions: 0, documented: 0 } }
}

/** `{ kind: 'text', labels: Record } | { kind: 'image', labels: string[], alt?: Record }`: both members are objects. */
const textBlock: Shape = { kind: 'object', properties: [property('kind', { kind: 'literal', value: 'text' }), property('labels', dictionary)] }
const imageBlock: Shape = { kind: 'object', properties: [property('kind', { kind: 'literal', value: 'image' }), property('labels', { kind: 'array', items: text }), property('alt', dictionary, true)] }
const blocks = system([plugin('Blocks', { kind: 'object', properties: [property('block', { kind: 'union', members: [textBlock, imageBlock] })] })])

describe('union members are chosen by discriminant and required keys', () => {
	it('encodes and decodes the member the literal discriminant names, not the first object member', () => {
		const { encode, decode } = createValueEncoding(blocks)
		const shape = blocks.plugins[0]!.config!.rawShape
		const image = { block: { kind: 'image', labels: ['a', 'b'], alt: { en: 'A picture' } } }
		const encodedImage = encode(image, shape)
		// With first-object-member matching, `labels` would have been treated as the text member's dictionary.
		expect(encodedImage)
			.toEqual({ block: { kind: 'image', labels: ['a', 'b'], alt: [{ key: 'en', value: 'A picture' }] } })
		expect(decode(encodedImage, shape))
			.toStrictEqual(image)

		const textValue = { block: { kind: 'text', labels: { en: 'Hello' } } }
		expect(encode(textValue, shape))
			.toEqual({ block: { kind: 'text', labels: [{ key: 'en', value: 'Hello' }] } })
		expect(decode(encode(textValue, shape), shape))
			.toStrictEqual(textValue)
	})

	it('chooses by required keys when no property is a discriminant', () => {
		const byName: Shape = { kind: 'object', properties: [property('name', text), property('labels', dictionary)] }
		const byId: Shape = { kind: 'object', properties: [property('id', text), property('labels', { kind: 'array', items: text })] }
		const ir = system([plugin('Pick', { kind: 'union', members: [byName, byId] })])
		const { encode } = createValueEncoding(ir)
		expect(encode({ id: 'x', labels: ['a'] }, ir.plugins[0]!.config!.rawShape))
			.toEqual({ id: 'x', labels: ['a'] })
		expect(encode({ name: 'x', labels: { en: 'a' } }, ir.plugins[0]!.config!.rawShape))
			.toEqual({ name: 'x', labels: [{ key: 'en', value: 'a' }] })
	})

	it.each<[string, Shape, unknown, unknown]>([
		// [union, its shape, a value of a later member, its flat form]
		['Record<string, string>[] | string[]', { kind: 'union', members: [{ kind: 'array', items: dictionary }, { kind: 'array', items: text }] }, ['1', 'true', 'x', '[]'], ['1', 'true', 'x', '[]']],
		['{ label: Record<string, string> } | { label: string }', { kind: 'union', members: [{ kind: 'object', properties: [property('label', dictionary)] }, { kind: 'object', properties: [property('label', text)] }] }, { label: '2026' }, { label: '2026' }],
		['string[] | Record<string, string>[]', { kind: 'union', members: [{ kind: 'array', items: text }, { kind: 'array', items: dictionary }] }, [{ en: 'Hello' }], [[{ key: 'en', value: 'Hello' }]]],
		['{ kind: "a" | null, v: Record<string, string> } | { kind: "b", v: string[] }', { kind: 'union', members: [
			{ kind: 'object', properties: [property('kind', { kind: 'union', members: [{ kind: 'literal', value: 'a' }, { kind: 'null' }] }), property('v', dictionary)] },
			{ kind: 'object', properties: [property('kind', { kind: 'literal', value: 'b' }), property('v', { kind: 'array', items: text })] },
		] }, { kind: 'b', v: [] }, { kind: 'b', v: [] }],
		['{ entries: string } | Record<string, string>', { kind: 'union', members: [{ kind: 'object', properties: [property('entries', text)] }, dictionary] }, { en: 'Hello' }, { entries: [{ key: 'en', value: 'Hello' }] }],
	])('tells the members of %s apart by the values inside, in both forms', (_type, shape, value, flat) => {
		const ir = system([plugin('Pick', { kind: 'object', properties: [property('field', shape)] })])
		const raw = ir.plugins[0]!.config!.rawShape
		const { encode, decode } = createValueEncoding(ir)
		const written = { nodes: [{ id: 'p', type: 'Pick', config: { field: flat } }] }
		expect(validateSchema(emitFullSchema(ir), { id: 'p', type: 'Pick', config: { field: value } }))
			.toEqual([])
		expect(validateSchema(emitLlmSchema(ir), written))
			.toEqual([])
		expect(encode({ field: value }, raw))
			.toStrictEqual({ field: flat })
		expect(decode({ field: flat }, raw))
			.toStrictEqual({ field: value })
	})

	it.each([true, false])('reads the JSON text of a recursive type beside a string, whichever comes first (the string: %s)', (isStringFirst) => {
		const tree: Shape = { kind: 'object', properties: [property('label', text), property('children', { kind: 'array', items: { kind: 'ref', name: 'Tree' } })] }
		const types: SystemIr['types'] = { Tree: { name: 'Tree', text: 'interface Tree {}', file: 'types.ts', shape: tree, doc: doc() } }
		const members: Shape[] = [text, { kind: 'ref', name: 'Tree' }]
		const shape: Shape = { kind: 'object', properties: [property('list', { kind: 'array', items: { kind: 'union', members: isStringFirst ? members : members.toReversed() } })] }
		const ir = system([plugin('Pick', shape)], types)
		const value = { list: [{ label: 'a', children: [] }, 'plain', '5', '[1]', '{"label":"a"}', '"quoted"'] }
		const flat = { list: ['{"label":"a","children":[]}', 'plain', '5', '[1]', '{"label":"a"}', '"quoted"'] }
		const { encode, decode } = createValueEncoding(ir)
		expect(encode(value, shape))
			.toStrictEqual(flat)
		expect(decode(flat, shape))
			.toStrictEqual(value)
		expect(validateSchema(emitLlmSchema(ir), { nodes: [{ id: 'p', type: 'Pick', config: flat }] }))
			.toEqual([])
	})

	it.each([true, false])('keeps strings beside an untyped value (the string comes first: %s)', (isStringFirst) => {
		const members: Shape[] = [text, { kind: 'unknown' }]
		const shape: Shape = { kind: 'union', members: isStringFirst ? members : members.toReversed() }
		const { encode, decode } = createValueEncoding(system([plugin('Pick', shape)]))
		for (const value of ['plain', '5', 'null', '[1]', '{"a":1}', '"quoted"', '"\\"twice\\""', '', { a: [1] }, ['x'], 5, null]) {
			expect(decode(JSON.parse(JSON.stringify(encode(value, shape))), shape))
				.toStrictEqual(value)
		}
		expect(decode('{"a":1}', shape))
			.toStrictEqual({ a: 1 })
	})

	it('writes a value whose own flat form would read as another member in a way that converts back', () => {
		// `[[]]` is also the flat form of `[{}]`.
		const tree: Shape = { kind: 'object', properties: [property('label', text), property('children', { kind: 'array', items: { kind: 'ref', name: 'Tree' } })] }
		const types: SystemIr['types'] = { Tree: { name: 'Tree', text: 'interface Tree {}', file: 'types.ts', shape: tree, doc: doc() } }
		const style: Shape = { kind: 'object', properties: [property('bold', { kind: 'boolean' }, true)] }
		for (const [shape, value] of [
			[{ kind: 'union', members: [text, style, { kind: 'ref', name: 'Tree' }] }, { label: 'a', children: [] }],
			[{ kind: 'union', members: [{ kind: 'array', items: dictionary }, { kind: 'array', items: { kind: 'array', items: text } }] }, [[]]],
		] as [Shape, unknown][]) {
			const { encode, decode } = createValueEncoding(system([plugin('Pick', shape)], types))
			expect(decode(JSON.parse(JSON.stringify(encode(value, shape))), shape))
				.toStrictEqual(value)
		}
	})

	it('leaves a value that fits no member unchanged', () => {
		const { encode, decode } = createValueEncoding(blocks)
		const shape = blocks.plugins[0]!.config!.rawShape
		const wrong = { block: { kind: 'video', labels: { en: 'x' } } }
		expect(encode(wrong, shape))
			.toStrictEqual(wrong)
		expect(decode(wrong, shape))
			.toStrictEqual(wrong)
	})

	it('round-trips a document through the flat form', () => {
		const { treeToFlat, flatToTree } = createFlatConverter(blocks)
		const tree = { id: 'a', type: 'Blocks', config: { block: { kind: 'image', labels: ['x'], alt: { en: 'y' } } } }
		expect(flatToTree(JSON.parse(JSON.stringify(treeToFlat(structuredClone(tree))))))
			.toStrictEqual(tree)
	})
})

describe('untyped and recursive values', () => {
	const recursive = system(
		[plugin('Tree', { kind: 'object', properties: [property('root', { kind: 'ref', name: 'Node' }), property('extra', { kind: 'unknown' }, true)] })],
		{ Node: { name: 'Node', text: 'interface Node { children: Node[] }', file: 'test.ts', doc: doc('A node.'), shape: { kind: 'object', properties: [property('children', { kind: 'array', items: { kind: 'ref', name: 'Node' } })] } } },
	)

	it('are JSON text in the flat form and the same value again in the tree', () => {
		const { encode, decode } = createValueEncoding(recursive)
		const shape = recursive.plugins[0]!.config!.rawShape
		const value = { root: { children: [{ children: [] }] }, extra: [1, 'two'] }
		const encoded = encode(value, shape)
		expect(encoded)
			.toEqual({ root: '{"children":[{"children":[]}]}', extra: '[1,"two"]' })
		expect(decode(encoded, shape))
			.toStrictEqual(value)
	})

	it('never become a recursive $ref in the LLM schema', () => {
		const schema = emitLlmSchema(recursive)
		expect(JSON.stringify(schema)).not.toContain('type_Node')
		expect(validateSchema(schema, { nodes: [{ id: 'a', type: 'Tree', config: { root: '{"children":[]}' } }] }))
			.toEqual([])
	})
})

it('the LLM schema leaves out a named type that only a recursive one names', () => {
	const named = (name: string, ...properties: ReturnType<typeof property>[]) => ({ name, text: '', file: 'test.ts', doc: doc(), shape: { kind: 'object', properties } as Shape })
	const ir = system(
		[plugin('Tree', { kind: 'object', properties: [property('root', { kind: 'ref', name: 'Node' }), property('box', { kind: 'ref', name: 'Box' })] })],
		{
			Node: named('Node', property('children', { kind: 'array', items: { kind: 'ref', name: 'Node' } }), property('style', { kind: 'ref', name: 'Style' })),
			Style: named('Style', property('color', { kind: 'string' })),
			Box: named('Box', property('size', { kind: 'ref', name: 'Size' })),
			Size: named('Size', property('width', { kind: 'number' })),
		},
	)
	expect(Object.keys(emitLlmSchema(ir).$defs as object)
		.filter(name => name.startsWith('type_')))
		.toEqual(['type_Box', 'type_Size'])
})

describe('a named type that only names a recursive or an untyped one', () => {
	const alias = (name: string, shape: Shape) => ({ name, text: '', file: 'test.ts', doc: doc(), shape })
	const ir = system(
		[plugin('Alias', { kind: 'object', properties: [property('maybe', { kind: 'ref', name: 'MaybeNode' }), property('any', { kind: 'ref', name: 'Anything' }), property('either', { kind: 'union', members: [{ kind: 'number' }, { kind: 'ref', name: 'MaybeNode' }] })] })],
		{
			Node: alias('Node', { kind: 'object', properties: [property('children', { kind: 'array', items: { kind: 'ref', name: 'Node' } })] }),
			MaybeNode: alias('MaybeNode', { kind: 'ref', name: 'Node' }),
			Anything: alias('Anything', { kind: 'unknown' }),
		},
	)

	it('is JSON text for the converters, as the LLM schema says', () => {
		const shape = ir.plugins[0]!.config!.rawShape
		const { encode, decode } = createValueEncoding(ir)
		const node = { children: [{ children: [] }] }
		const value = { maybe: node, any: { a: 1 }, either: node }
		const encoded = encode(value, shape)
		expect(encoded)
			.toEqual({ maybe: JSON.stringify(node), any: '{"a":1}', either: JSON.stringify(node) })
		expect(decode(encoded, shape))
			.toStrictEqual(value)
		expect(validateSchema(emitLlmSchema(ir), { nodes: [{ id: 'a', type: 'Alias', config: encoded }] }))
			.toEqual([])
		expect(validateSchema(emitFullSchema(ir), { id: 'a', type: 'Alias', config: value }))
			.toEqual([])
	})
})

describe('$defs keys', () => {
	const odd = system(
		[plugin('My Type/1', { kind: 'ref', name: 'Config<A>' }), plugin('My_Type_1', null)],
		{ 'Config<A>': { name: 'Config<A>', text: '', file: 'test.ts', doc: doc(), shape: { kind: 'object', properties: [property('a', text)] } } },
	)

	it('are restricted to [A-Za-z0-9_.-] and stay distinct', () => {
		for (const schema of [emitFullSchema(odd), emitLlmSchema(odd)]) {
			const keys = Object.keys(schema.$defs as object)
			expect(keys.every(key => /^[\w.-]+$/.test(key)), keys.join(', '))
				.toBe(true)
			expect(new Set(keys).size)
				.toBe(keys.length)
		}
		expect(Object.keys(emitFullSchema(odd).$defs as object))
			.toEqual(['widget', 'widget_My_Type_1', 'widget_My_Type_1_2', 'type_Config_A_'])
	})

	it('resolve, with the original type name still the value of "type"', () => {
		const full = emitFullSchema(odd)
		expect(validateSchema(full, { id: 'a', type: 'My Type/1', config: { a: 'x' } }))
			.toEqual([])
		expect(validateSchema(full, { id: 'a', type: 'My_Type_1' }))
			.toEqual([])
		expect(validateSchema(full, { id: 'a', type: 'My Type/1', config: { a: 1 } })).not.toEqual([])
		expect(validateSchema(emitLlmSchema(odd), { nodes: [{ id: 'a', type: 'My Type/1', config: { a: 'x' } }] }))
			.toEqual([])
	})
})

describe('widget references in the two schemas', () => {
	const referring = system([plugin('Referring', {
		kind: 'object',
		properties: [
			property('target', { kind: 'string', widgetRef: ['A', 'B'] }, true, doc('The widget to follow.')),
			property('others', { kind: 'array', items: { kind: 'string', widgetRef: ['A'] } }, false, doc('More widgets.')),
			property('count', { kind: 'number' }, true, doc('How many: at least 1.')),
		],
	})])
	const configOf = (schema: JsonSchema, node: string): Record<string, JsonSchema> =>
		((schema.$defs as Record<string, JsonSchema>)[node]!.properties as Record<string, JsonSchema>).config!.properties as Record<string, JsonSchema>

	it('are annotated strings in the full schema (`x-widgetRef`, which the Lab reads), with the sentence for readers; a constraint stays prose', () => {
		const config = configOf(emitFullSchema(referring), 'widget_Referring')
		expect(config.target)
			.toEqual({ 'type': 'string', 'x-widgetRef': ['A', 'B'], 'description': 'The widget to follow. Must be the id of a widget of type A | B in the same document.' })
		expect(config.others)
			.toEqual({ type: 'array', items: { 'type': 'string', 'x-widgetRef': ['A'], 'description': 'Must be the id of a widget of type A in the same document.' }, description: 'More widgets.' })
		expect(config.count)
			.toEqual({ type: 'number', description: 'How many: at least 1.' })
		expect(validateSchema(emitFullSchema(referring), { id: 'r', type: 'Referring', config: { target: 'a', others: [] } }))
			.toEqual([])
	})

	it('are prose in the LLM schema, the sentence before the optional note', () => {
		const config = configOf(emitLlmSchema(referring), 'node_Referring')
		expect(config.target)
			.toEqual({ type: 'string', description: 'The widget to follow. Must be the id of a widget of type A | B in the same document. Optional: leave the key out when unused.' })
		expect(config.others)
			.toEqual({ type: 'array', items: { type: 'string', description: 'Must be the id of a widget of type A in the same document.' }, description: 'More widgets.' })
	})
})

describe('validateSchema', () => {
	it('throws on a keyword it does not implement instead of passing', () => {
		expect(() => validateSchema({ type: 'object', patternProperties: {} }, {}))
			.toThrow('"patternProperties" is not implemented')
		expect(() => validateSchema({ properties: { a: { oneOf: [] } } }, { a: 1 }))
			.toThrow('"oneOf" is not implemented')
		expect(() => validateSchema({ $ref: 'https://example.test/schema' }, 1))
			.toThrow('Unsupported $ref')
	})

	it('checks multipleOf', () => {
		expect(validateSchema({ type: 'number', multipleOf: 0.1 }, 0.3))
			.toEqual([])
		expect(validateSchema({ type: 'number', multipleOf: 5 }, 12))
			.toEqual([': not a multiple of 5'])
	})

	it('compares const and enum as JSON values, whatever the key order', () => {
		expect(validateSchema({ const: { a: 1, b: [1, 2] } }, { b: [1, 2], a: 1 }))
			.toEqual([])
		expect(validateSchema({ enum: [{ a: 1, b: 2 }] }, { b: 2, a: 1 }))
			.toEqual([])
		expect(validateSchema({ const: { a: 1 } }, { a: 1, b: 2 }))
			.toEqual([': expected {"a":1}'])
		expect(validateSchema({ const: [1, 2] }, [2, 1]))
			.toEqual([': expected [1,2]'])
	})

	it('resolves $ref as a JSON Pointer with escapes', () => {
		const schema: JsonSchema = { $ref: '#/$defs/a~1b', $defs: { 'a/b': { type: 'string' } } }
		expect(validateSchema(schema, 'x'))
			.toEqual([])
		expect(validateSchema(schema, 1))
			.toEqual([': expected string, got number'])
		expect(validateSchema({ $ref: '#/$defs/missing', $defs: {} }, 1))
			.toEqual([': unresolved $ref #/$defs/missing'])
	})
})

describe('flatToTree', () => {
	it('refuses a root that names a slot', () => {
		const { flatToTree } = createFlatConverter(blocks)
		expect(() => flatToTree({ nodes: [{ id: 'a', type: 'Blocks', slot: 'steps' }] }))
			.toThrow(FlatConversionError)
		expect(() => flatToTree({ nodes: [{ id: 'a', type: 'Blocks', slot: 'steps' }] }))
			.toThrow('has the slot "steps" but no parent')
	})

	it('keeps slots: {} and an empty slot', () => {
		const ir = system([plugin('Box', null, ['items'])])
		const { treeToFlat, flatToTree } = createFlatConverter(ir)
		for (const tree of [{ id: 'a', type: 'Box', slots: {} }, { id: 'a', type: 'Box', slots: { items: [] } }, { id: 'a', type: 'Box' }]) {
			expect(flatToTree(JSON.parse(JSON.stringify(treeToFlat(structuredClone(tree))))))
				.toStrictEqual(tree)
		}
	})
})

describe('a named union that is a member of a union', () => {
	const list: Shape = { kind: 'array', items: text }
	const literal = (value: string): Shape => ({ kind: 'literal', value })
	const object = (...properties: ReturnType<typeof property>[]): Shape => ({ kind: 'object', properties })
	const named = (name: string, shape: Shape): SystemIr['types'][string] => ({ name, text: `type ${name} = ...`, file: 'types.ts', shape, doc: doc() })
	const types: SystemIr['types'] = {
		LocalizedText: named('LocalizedText', { kind: 'union', members: [text, dictionary] }),
		Style: named('Style', object(property('size', { kind: 'union', members: [literal('sm'), literal('lg')] }, true), property('text', text, true))),
		Plain: named('Plain', object(property('text', text, true), property('hidden', { kind: 'boolean' }, true))),
		HeadingKind: named('HeadingKind', { kind: 'union', members: [literal('h1'), literal('h2')] }),
		Block: named('Block', { kind: 'union', members: [
			object(property('kind', { kind: 'union', members: [{ kind: 'ref', name: 'HeadingKind' }, literal('p')] }), property('labels', dictionary)),
			object(property('kind', literal('image')), property('labels', list)),
		] }),
		Spacer: named('Spacer', object(property('kind', literal('spacer')), property('labels', { kind: 'number' }, true))),
	}
	const ref = (name: string): Shape => ({ kind: 'ref', name })

	/** Tree value, then its flat form: it must fit the LLM schema and convert back. */
	it.each<[string, Shape, unknown, unknown]>([
		['a dictionary with a key the object type also declares', { kind: 'union', members: [ref('Style'), ref('LocalizedText')] }, { size: 'Size', en: 'x' }, { entries: [{ key: 'size', value: 'Size' }, { key: 'en', value: 'x' }] }],
		['a dictionary beside an object type without required keys', { kind: 'union', members: [ref('Plain'), ref('LocalizedText')] }, { en: 'Hello' }, { entries: [{ key: 'en', value: 'Hello' }] }],
		['an object type of a named union, by its discriminant', { kind: 'union', members: [ref('Spacer'), ref('Block')] }, { kind: 'image', labels: ['a'] }, { kind: 'image', labels: ['a'] }],
		['an empty array that is no empty dictionary', ref('Block'), { kind: 'image', labels: [] }, { kind: 'image', labels: [] }],
		['a discriminant that holds a named union of literals', { kind: 'union', members: [ref('Spacer'), ref('Block')] }, { kind: 'h2', labels: { en: 'x' } }, { kind: 'h2', labels: [{ key: 'en', value: 'x' }] }],
	])('finds %s', (_name, shape, value, flatValue) => {
		const ir = system([plugin('Probe', object(property('field', shape)))], types)
		const tree = { id: 'a', type: 'Probe', config: { field: value } }
		const { treeToFlat, flatToTree } = createFlatConverter(ir)
		expect(validateSchema(emitFullSchema(ir), tree))
			.toEqual([])
		const flat = treeToFlat(tree)
		expect(flat.nodes[0]!.config)
			.toStrictEqual({ field: flatValue })
		expect(validateSchema(emitLlmSchema(ir), flat))
			.toEqual([])
		expect(flatToTree(flat))
			.toStrictEqual(tree)
	})
})

describe('the member of a union that an object value belongs to', () => {
	const size: Shape = { kind: 'object', properties: [property('size', { kind: 'number' }, true)] }

	it.each<[string, Shape[], unknown, unknown]>([
		['the one that declares every key, before a dictionary', [dictionary, size], { size: 1 }, { size: 1 }],
		['JSON text, before an object type that does not declare a key', [size, { kind: 'unknown' }], { other: 1 }, '{"other":1}'],
	])('is %s', (_name, members, value, flatValue) => {
		const shape: Shape = { kind: 'object', properties: [property('field', { kind: 'union', members })] }
		const ir = system([plugin('Probe', shape)])
		const flat = createFlatConverter(ir)
			.treeToFlat({ id: 'a', type: 'Probe', config: { field: value } })
		expect(flat.nodes[0]!.config)
			.toStrictEqual({ field: flatValue })
		expect(validateSchema(emitLlmSchema(ir), flat))
			.toEqual([])
	})

	const unknown: Shape = { kind: 'unknown' }
	const number: Shape = { kind: 'number' }
	const object = (...properties: ReturnType<typeof property>[]): Shape => ({ kind: 'object', properties })
	const list = (items: Shape): Shape => ({ kind: 'array', items })

	it.each<[string, Shape[], unknown, unknown]>([
		['declares every key of the items', [list(object(property('a', text))), list(object(property('a', text), property('b', dictionary)))], [{ a: 'x', b: { en: 'y' } }], [{ a: 'x', b: [{ key: 'en', value: 'y' }] }]],
		['has no required key that the items miss', [list(object(property('k', dictionary), property('b', text))), list(object(property('k', unknown)))], [{ k: { x: 'y' } }], [{ k: '{"x":"y"}' }]],
		['takes a string, for text that is JSON but no value of the recursive type of the other', [object(property('a', { kind: 'ref', name: 'Tree' })), object(property('a', text))], { a: '"x"' }, { a: '"x"' }],
	])('is the one that %s', (_name, members, value, flatValue) => {
		const shape: Shape = { kind: 'object', properties: [property('field', { kind: 'union', members })] }
		const ir = system([plugin('Probe', shape)], { Tree: { name: 'Tree', text: '', file: 'a.ts', doc: doc(), shape: object(property('children', list({ kind: 'ref', name: 'Tree' }))) } })
		const { flatToTree, treeToFlat } = createFlatConverter(ir)
		const tree = { id: 'a', type: 'Probe', config: { field: value } }
		const flat = treeToFlat(tree)
		expect(flat.nodes[0]!.config)
			.toStrictEqual({ field: flatValue })
		expect(validateSchema(emitLlmSchema(ir), flat))
			.toEqual([])
		expect(flatToTree(flat))
			.toStrictEqual(tree)
	})

	it('keeps a list wrong that stands where one member has a dictionary and the other a number', () => {
		const shape: Shape = { kind: 'union', members: [object(property('a', number)), object(property('a', dictionary))] }
		const { decode, encode } = createValueEncoding(system([plugin('Probe', shape)]))
		expect(decode(encode({ a: [] }, shape), shape))
			.toStrictEqual({ a: [] })
	})

	it('keeps that list wrong when the members differ only in a union inside them', () => {
		const inner = (value: Shape): Shape => object(property('p', { kind: 'union', members: [{ kind: 'null' }, object(property('a', value))] }))
		const shape: Shape = { kind: 'union', members: [inner(number), inner(dictionary)] }
		const { decode, encode } = createValueEncoding(system([plugin('Probe', shape)]))
		expect(decode(encode({ p: { a: [] } }, shape), shape))
			.toStrictEqual({ p: { a: [] } })
	})

	it('is found anew for an object that changed since the last conversion', () => {
		const inner = (value: Shape): Shape => object(property('p', { kind: 'union', members: [{ kind: 'null' }, object(property('a', value))] }))
		const shape: Shape = { kind: 'union', members: [inner(text), inner(dictionary)] }
		const { encode } = createValueEncoding(system([plugin('Probe', shape)]))
		const value: { p: { a: unknown } } = { p: { a: 'x' } }
		expect(encode(value, shape))
			.toStrictEqual({ p: { a: 'x' } })
		value.p.a = { en: 'x' }
		expect(encode(value, shape))
			.toStrictEqual({ p: { a: [{ key: 'en', value: 'x' }] } })
	})

	it('is given up in a time that does not double with each level, when no form converts back', () => {
		// `{ labels: [] }` has the flat form of `{ labels: {} }` (a known limit), so every level around it tries every member.
		const lost: Shape = { kind: 'union', members: [object(property('labels', dictionary)), object(property('labels', { kind: 'union', members: [text, list(text)] }))] }
		const types: SystemIr['types'] = {}
		let value: unknown = { labels: [] }
		for (let index = 0; index < 40; index++) {
			const inner: Shape = index === 0 ? lost : { kind: 'ref', name: `Level${index - 1}` }
			types[`Level${index}`] = { name: `Level${index}`, text: '', file: 'a.ts', doc: doc(), shape: { kind: 'union', members: [list(inner), list({ kind: 'union', members: [inner, { kind: 'null' }] })] } }
			value = [value]
		}
		const shape: Shape = { kind: 'ref', name: 'Level39' }
		const { encode } = createValueEncoding(system([plugin('Probe', shape)], types))
		expect(JSON.stringify(encode(value, shape)))
			.toBe(JSON.stringify(value))
	})

	it('of a nested union is reported with every reason while that is short, and else names each branch', () => {
		const union = (...members: Shape[]): Shape => ({ kind: 'union', members })
		const errorOf = (shape: Shape, value: unknown): string => validateSchema(emitFullSchema(system([plugin('Other', object()), plugin('Probe', object(property('field', shape)))])), { id: 'a', type: 'Probe', config: { field: value } })[0]!
		// The first branch, a plugin with another name, is as deep in the document as the union that explains the problem.
		const short = errorOf(union(list(union(text, { kind: 'null' })), list(union({ kind: 'number' }, { kind: 'boolean' }))), [[]])
		for (const type of ['string', 'null', 'number', 'boolean']) {
			expect(short, type)
				.toContain(`/config/field/0: expected ${type}, got array`)
		}
		const literals = (prefix: string, ...others: ReturnType<typeof property>[]): Shape => union(...Array.from({ length: 40 }, (_, index): Shape => object(property('kind', { kind: 'literal', value: `${prefix} ${index}` }), ...others)))
		const long = errorOf(union(list(literals('one')), list(literals('two'))), [{ kind: 'none' }])
		expect(long)
			.toContain('"one 39")')
		expect(long)
			.toContain(' | /config/field/0: matches no anyOf branch)')
		expect(long)
			.not.toContain('two')
		// The second branch got further into the value.
		const deeper = errorOf(union(literals('one', property('inner', object(property('kind', text)))), object(property('kind', text), property('inner', literals('two')))), { kind: 'none', inner: { kind: 'none' } })
		expect(deeper)
			.toContain('"two 39")')
		expect(deeper)
			.not.toContain('one')
	})

	it('has the flat form of the likeliest member where no form is read back as the value', () => {
		const shape: Shape = { kind: 'union', members: [
			object(property('labels', dictionary), property('names', dictionary)),
			object(property('labels', { kind: 'union', members: [text, list(text)] }), property('names', dictionary)),
		] }
		const { encode } = createValueEncoding(system([plugin('Probe', shape)]))
		// The known limit: `[]` is read as an empty dictionary. The rest still fits the LLM schema.
		expect(encode({ labels: [], names: { en: 'x' } }, shape))
			.toStrictEqual({ labels: [], names: [{ key: 'en', value: 'x' }] })
	})

	it('is found in a time that does not double with each level, a literal after the children or no literal at all', () => {
		// A rich text: `content` comes before `type`, as in a document with sorted keys.
		const block: Shape = { kind: 'ref', name: 'Block' }
		const types: SystemIr['types'] = { Block: { name: 'Block', text: '', file: 'a.ts', doc: doc(), shape: { kind: 'union', members: ['quote', 'list', 'item', 'cell', 'row', 'text'].map(type => object(property('type', { kind: 'literal', value: type }), property('content', list(block), true))) } } }
		// Forty named types, each of two lists of the one before that no literal tells apart.
		const level = (index: number): Shape => ({ kind: 'ref', name: `Level${index}` })
		for (let index = 0; index < 40; index++) {
			const inner = index === 0 ? dictionary : level(index - 1)
			types[`Level${index}`] = { name: `Level${index}`, text: '', file: 'a.ts', doc: doc(), shape: { kind: 'union', members: [list(inner), list({ kind: 'union', members: [inner, { kind: 'null' }] })] } }
		}
		const field = object(property('body', { kind: 'union', members: [text, block] }), property('nested', level(39)))
		const ir = system([plugin('Probe', field)], types)
		let body: unknown = { type: 'text' }
		let nested: unknown = { en: 'x' }
		// It fits no member at any level, so each is looked into.
		let wrong: unknown = 5
		for (let depth = 0; depth < 40; depth++) {
			body = { content: [body], type: 'item' }
			nested = [nested]
			wrong = [wrong]
		}
		const { flatToTree, treeToFlat } = createFlatConverter(ir)
		const tree = { id: 'a', type: 'Probe', config: { body, nested } }
		// With one more try per member and level this would not end.
		for (const document of [tree, { ...tree, config: { body, nested: wrong } }]) {
			expect(flatToTree(JSON.parse(JSON.stringify(treeToFlat(document))) as never))
				.toStrictEqual(document)
		}
		expect(validateSchema(emitFullSchema(ir), tree))
			.toEqual([])
	})

	it('of a nested union that nothing fits is reported in one short text, which names the deepest problem', () => {
		const block: Shape = { kind: 'ref', name: 'Block' }
		const types: SystemIr['types'] = { Block: { name: 'Block', text: '', file: 'a.ts', doc: doc(), shape: { kind: 'union', members: ['quote', 'list', 'item', 'cell', 'row', 'text'].map(type => object(property('type', { kind: 'literal', value: type }), property('content', list(block), true))) } } }
		const schema = emitFullSchema(system([plugin('Probe', object(property('body', block)))], types))
		const errorsOf = (depth: number): string[] => {
			let body: unknown = { type: 'txt' }
			for (let level = 0; level < depth; level++)
				body = { content: [body], type: 'item' }
			return validateSchema(schema, { id: 'a', type: 'Probe', config: { body } })
		}
		const [error, ...others] = errorsOf(20)
		expect(others)
			.toEqual([])
		expect(error!.length)
			.toBeLessThan(20_000)
		expect(error)
			.toContain(`/config/body${'/content/0'.repeat(20)}/type: expected "text"`)
		// The same where no two branches are of one type.
		const levels: SystemIr['types'] = {}
		let wrong: unknown = 5
		for (let index = 0; index < 14; index++) {
			const inner: Shape = index === 0 ? dictionary : { kind: 'ref', name: `Level${index - 1}` }
			levels[`Level${index}`] = { name: `Level${index}`, text: '', file: 'a.ts', doc: doc(), shape: { kind: 'union', members: [list(inner), list({ kind: 'union', members: [inner, { kind: 'null' }] })] } }
			wrong = [wrong]
		}
		const [nested] = validateSchema(emitFullSchema(system([plugin('Probe', object(property('nested', { kind: 'ref', name: 'Level13' })))], levels)), { id: 'a', type: 'Probe', config: { nested: wrong } })
		expect(nested!.length)
			.toBeLessThan(20_000)
		expect(nested)
			.toContain(`/config/nested${'/0'.repeat(14)}: expected object, got number`)
		// One level is told as before: the first problem of each branch.
		expect(errorsOf(0)[0])
			.toContain(['quote', 'list', 'item', 'cell', 'row', 'text'].map(type => `/config/body/type: expected "${type}"`)
				.join(' | '))
	})

	it('is no dictionary for { entries } with a key beside it, which would be lost', () => {
		const shape: Shape = { kind: 'union', members: [dictionary, { kind: 'null' }] }
		const { decode } = createValueEncoding(system([plugin('Probe', shape)]))
		const wrong = { entries: [{ key: 'a', value: 'b' }], other: 1 }
		expect(decode(wrong, shape))
			.toStrictEqual(wrong)
	})
})

describe('dictionaries keep a wrong value wrong', () => {
	const roundTrip = (shape: Shape, value: unknown): unknown => {
		const { encode, decode } = createValueEncoding(system([plugin('Probe', shape)]))
		return decode(JSON.parse(JSON.stringify(encode(value, shape))), shape)
	}

	it('keeps a list that would lose something as a dictionary: a repeated key, or more than a key and a value', () => {
		const shape: Shape = { kind: 'object', properties: [property('labels', dictionary)] }
		const { decode } = createValueEncoding(system([plugin('Probe', shape)]))
		for (const labels of [[{ key: 'en', value: 'a' }, { key: 'en', value: 'b' }], [{ key: 'en', value: 'a', note: 'b' }]]) {
			expect(decode({ labels }, shape))
				.toStrictEqual({ labels })
		}
	})

	it('writes a value that is not a dictionary as JSON text, so an array is not read as entries', () => {
		const { encode } = createValueEncoding(system([plugin('Probe', dictionary)]))
		expect(encode([{ key: 'a', value: 'b' }], dictionary))
			.toBe('[{"key":"a","value":"b"}]')
		for (const wrong of [[{ key: 'a', value: 'b' }], [], 'text', '{"a":"b"}', 3, null]) {
			expect(roundTrip(dictionary, wrong))
				.toStrictEqual(wrong)
		}
	})

	it('holds a dictionary in a union as { entries }, so empty containers and a wrong array survive', () => {
		const list: Shape = { kind: 'array', items: text }
		for (const members of [[dictionary, list], [list, dictionary], [dictionary, { kind: 'null' } satisfies Shape]]) {
			const shape: Shape = { kind: 'union', members }
			for (const value of [{}, [], { a: 'b' }, ['a'], [{ key: 'a', value: 'b' }], null]) {
				expect(roundTrip(shape, value))
					.toStrictEqual(value)
			}
		}
		const { encode } = createValueEncoding(system([plugin('Probe', { kind: 'union', members: [list, dictionary] })]))
		expect(encode({ a: 'b' }, { kind: 'union', members: [list, dictionary] }))
			.toStrictEqual({ entries: [{ key: 'a', value: 'b' }] })
	})

	it('keeps { entries } whole when it holds no entry list, so a model\'s wrong wrapper stays wrong', () => {
		const list: Shape = { kind: 'array', items: text }
		for (const members of [[list, dictionary], [dictionary, list], [dictionary, { kind: 'null' } satisfies Shape]]) {
			const shape: Shape = { kind: 'union', members }
			const { decode } = createValueEncoding(system([plugin('Probe', shape)]))
			for (const wrong of [{ entries: ['a'] }, { entries: [{ key: 'a' }] }, { entries: [{ key: 1, value: 'b' }] }]) {
				expect(decode(wrong, shape))
					.toStrictEqual(wrong)
			}
			expect(decode({ entries: [{ key: 'a', value: 'b' }] }, shape))
				.toStrictEqual({ a: 'b' })
		}
	})

	it('states the { entries } object in the LLM schema, and the flat form fits it', () => {
		const shape: Shape = { kind: 'object', properties: [property('labels', { kind: 'union', members: [{ kind: 'array', items: text }, dictionary] })] }
		const ir = system([plugin('Probe', shape)])
		const flat = createFlatConverter(ir)
			.treeToFlat({ id: 'a', type: 'Probe', config: { labels: { en: 'Hello' } } })
		expect(flat.nodes[0]!.config)
			.toStrictEqual({ labels: { entries: [{ key: 'en', value: 'Hello' }] } })
		expect(validateSchema(emitLlmSchema(ir), flat))
			.toEqual([])
		expect(validateSchema(emitLlmSchema(ir), { nodes: [{ id: 'a', type: 'Probe', config: { labels: [{ key: 'en', value: 'Hello' }] } }] }))
			.not
			.toEqual([])
	})

	it('decodes a dictionary in a union before an object type with an index signature', () => {
		// An index signature also takes `{ entries }`, the dictionary's flat form.
		const indexed: Shape = { kind: 'object', properties: [property('b', { kind: 'literal', value: 0 }, true)], additional: { kind: 'boolean' } }
		const shape: Shape = { kind: 'union', members: [indexed, { kind: 'record', value: { kind: 'null' } }] }
		expect(roundTrip(shape, { b: null }))
			.toStrictEqual({ b: null })
	})
})

const two: Shape = { kind: 'object', properties: [property('text', text, true), property('note', text, true)] }

it.each([
	['a dictionary that shares one key with an object type', [two, dictionary], { text: 'a', en: 'b' }, { entries: [{ key: 'text', value: 'a' }, { key: 'en', value: 'b' }] }],
	['one key of an object type with several, before a dictionary', [dictionary, two], { text: 'a' }, { text: 'a' }],
] as [string, Shape[], unknown, unknown][])('%s', (_name, members, value, flat) => {
	const shape: Shape = { kind: 'object', properties: [property('field', { kind: 'union', members })] }
	const ir = system([plugin('Probe', shape)])
	const document = createFlatConverter(ir)
		.treeToFlat({ id: 'a', type: 'Probe', config: { field: value } } as never)
	expect(document.nodes[0]!.config)
		.toStrictEqual({ field: flat })
	expect(validateSchema(emitLlmSchema(ir), document))
		.toEqual([])
})
it('decode never throws for, and keeps, what a model writes instead of an entry list', () => {
	const { decode } = createValueEncoding(system([plugin('Probe', dictionary)]))
	for (const wrong of [{ a: 'b' }, 5, null, true, [{ key: 'a' }], [null], [5], '{"a":"b"}']) {
		expect(decode(wrong, dictionary))
			.toStrictEqual(wrong)
	}
	const union: Shape = { kind: 'union', members: [dictionary, { kind: 'null' }] }
	for (const wrong of [{ entries: 5 }, { entries: null }, { entries: [null] }, { entries: { a: 'b' } }]) {
		expect(decode(wrong, union))
			.toStrictEqual(wrong)
	}
})
it('the { entries } object of the LLM schema is closed', () => {
	const ir = system([plugin('Probe', { kind: 'object', properties: [property('field', { kind: 'union', members: [dictionary, { kind: 'null' }] })] })])
	expect(validateSchema(emitLlmSchema(ir), { nodes: [{ id: 'a', type: 'Probe', config: { field: { entries: [], other: 1 } } }] })).not.toEqual([])
})
