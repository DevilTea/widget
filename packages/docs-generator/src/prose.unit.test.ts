import type { DocsNode, PluginIr, RuntimeFacts, Shape, SystemIr } from './ir'
import { describe, expect, it } from 'vitest'
import { emitConfigSchema, emitFullSchema, emitLlmSchema, emitSkills } from './index'
import { emptyDoc } from './ir'
import { applyPluginDocs } from './prose'

// Small hand-built Systems for the cases that depend on the order in which the places of a type are reached; the
// fixture Systems cover the rest (`docs-generator.unit.test.ts`).

const string = (): Shape => ({ kind: 'string' })
const ref = (name: string): Shape => ({ kind: 'ref', name })
const object = (...properties: [string, Shape, boolean?][]): Shape => ({ kind: 'object', properties: properties.map(([name, shape, optional]) => ({ name, optional: optional === true, shape, doc: emptyDoc() })) })

interface PluginSpec {
	type: string
	raw: Shape
	docs: DocsNode
	types?: Record<string, DocsNode>
	/** A State member `value` of this shape, documented by `stateDocs`. */
	state?: { shape: Shape, docs: DocsNode }
}

/** A System of config-only plugins, in the order given, and the `plugin.docs` the runtime would report for it. */
function system(plugins: readonly PluginSpec[], types: Record<string, Shape>): { ir: SystemIr, facts: RuntimeFacts } {
	const capabilities = { config: true, slots: false, state: false, properties: false, methods: false, watchers: false, events: false }
	return {
		ir: {
			irVersion: 3,
			system: 'testSystem',
			module: 'system.ts',
			plugins: plugins.map((plugin): PluginIr => ({
				type: plugin.type,
				interfacesName: null,
				doc: emptyDoc(),
				capabilities: { ...capabilities, state: plugin.state !== undefined },
				config: { doc: emptyDoc(), rawText: 'Raw', resolvedText: 'Raw', rawShape: structuredClone(plugin.raw), resolvedShape: structuredClone(plugin.raw), omittable: false },
				slots: [],
				state: plugin.state === undefined ? [] : [{ name: 'value', typeText: 'Value', shape: structuredClone(plugin.state.shape), doc: emptyDoc(), authorWritable: false }],
				properties: [],
				methods: [],
				watchers: [],
				events: [],
				reasons: null,
				typeNames: Object.keys(types),
			})),
			types: Object.fromEntries(Object.entries(types)
				.map(([name, shape]) => [name, { name, text: `type ${name} = ...`, file: 'system.ts', shape: structuredClone(shape), doc: emptyDoc() }])),
			mismatches: [],
			prose: false,
			docsIssues: [],
			docsCount: { descriptions: 0, documented: 0 },
		},
		facts: {
			plugins: plugins.map(plugin => ({
				type: plugin.type,
				capabilities: { ...capabilities, state: plugin.state !== undefined },
				slots: null,
				state: plugin.state === undefined ? null : [{ name: 'value', authorWritable: false }],
				properties: null,
				events: null,
				docs: { description: `A ${plugin.type}.`, config: { description: 'The config.', raw: plugin.docs, resolved: plugin.docs }, slots: null, state: plugin.state === undefined ? null : { value: plugin.state.docs }, properties: null, methods: null, watchers: null, events: null, reasons: null, types: plugin.types ?? {} },
			})),
		},
	}
}

function applied(plugins: readonly PluginSpec[], types: Record<string, Shape>): SystemIr {
	const { ir, facts } = system(plugins, types)
	applyPluginDocs(ir, facts)
	return ir
}

describe('applyPluginDocs: the places of a named type', () => {
	// `Text` is documented by type docs that only `Option`'s type docs reach (`label: { ref: 'Text' }`), and inline by
	// `Heading`, which may come first.
	const types = { Text: { kind: 'record', value: string() } as Shape, Option: object(['label', ref('Text')]) }
	const textDocs: DocsNode = { description: 'A text per language.', values: { description: 'The text in that language.' } }
	const choice: PluginSpec = {
		type: 'Choice',
		raw: object(['option', ref('Option')]),
		docs: { fields: { option: { description: 'The option.', ref: 'Option' } } },
		types: { Option: { description: 'One option.', fields: { label: { description: 'The label.', ref: 'Text' } } }, Text: textDocs },
	}
	const heading: PluginSpec = {
		type: 'Heading',
		raw: object(['title', ref('Text')], ['subtitle', ref('Text')]),
		docs: { fields: {
			title: { description: 'The title.', values: { description: 'The title in that language.' } },
			subtitle: { description: 'The subtitle.', values: { description: 'The subtitle in that language.' } },
		} },
	}

	it('gives a type its type docs whichever place is reached first, and keeps each differing place in a copy', () => {
		const headingFirst = applied([heading, choice], types)
		const choiceFirst = applied([choice, heading], types)
		for (const ir of [headingFirst, choiceFirst]) {
			expect(ir.docsIssues)
				.toEqual([])
			expect(emitFullSchema(ir).$defs)
				.toMatchObject({ type_Text: { type: 'object', additionalProperties: { type: 'string', description: 'The text in that language.' }, description: 'A text per language.' } })
			const title = ((emitConfigSchema(ir, ir.plugins.find(plugin => plugin.type === 'Heading')!)!.properties as Record<string, unknown>).title)
			// The copy keeps the type's own description after the field's, and the place's values description.
			expect(title)
				.toEqual({ type: 'object', additionalProperties: { type: 'string', description: 'The title in that language.' }, description: 'The title. A text per language.' })
		}
		expect(headingFirst.types)
			.toEqual(choiceFirst.types)
	})

	it('takes a description of the type found after the type was applied', () => {
		// `Y` is documented by a field of Pick (no description of the type), and described as the items of a field of `X`,
		// which only List's docs reach: that description is found after `Y` was applied when Pick comes first.
		const shapes = { Y: object(['a', string()]), X: object(['list', { kind: 'array', items: ref('Y') }]) }
		const pick: PluginSpec = { type: 'Pick', raw: object(['y', ref('Y')]), docs: { fields: { y: { description: 'The y.', fields: { a: { description: 'The a.' } } } } } }
		const list: PluginSpec = { type: 'List', raw: ref('X'), docs: { fields: { list: { description: 'The list.', items: { description: 'A Y.', fields: { a: { description: 'The a.' } } } } } } }
		for (const order of [[pick, list], [list, pick]]) {
			const ir = applied(order, shapes)
			expect(ir.docsIssues)
				.toEqual([])
			expect(ir.types.Y!.doc.summary)
				.toBe('A Y.')
		}
	})

	it('does not copy a named member of a union that has no keys when its places agree', () => {
		// `Rule = Leaf | Names`: the union's docs reach `Names` (a named array) with its `items` only.
		const unionTypes = { Rule: { kind: 'union', members: [ref('Leaf'), ref('Names')] } as Shape, Leaf: object(['field', string()]), Names: { kind: 'array', items: string() } as Shape }
		const ir = applied([
			{ type: 'Form', raw: object(['rule', ref('Rule')]), docs: { fields: { rule: { description: 'The rule.', fields: { field: { description: 'The field.' } }, items: { description: 'A name.' } } } } },
			{ type: 'List', raw: object(['names', ref('Names')]), docs: { fields: { names: { description: 'The names.', items: { description: 'A name.' } } } } },
		], unionTypes)
		expect(ir.docsIssues)
			.toEqual([])
		expect(JSON.stringify(ir.plugins))
			.not
			.toContain('copyOf')
		expect(ir.types.Names!.shape)
			.toEqual({ kind: 'array', items: string(), itemsDoc: { summary: 'A name.', remarks: '' } })
	})

	it('applies type docs that a ref names on an unnamed value in place, not to a named type of that name', () => {
		const shapes = { Point: object(['x', string()]) }
		const ir = applied([
			{ type: 'Plot', raw: object(['p', ref('Point')]), docs: { fields: { p: { description: 'The point.', fields: { x: { description: 'The x.' } } } } } },
			{ type: 'Pair', raw: object(['q', object(['a', string()])]), docs: { fields: { q: { description: 'The pair.', ref: 'Point' } } }, types: { Point: { description: 'An anonymous pair.', fields: { a: { description: 'The a.' } } } } },
		], shapes)
		expect(ir.docsIssues)
			.toEqual([])
		expect(ir.types.Point!.doc.summary)
			.toBe('')
		expect((ir.types.Point!.shape as Extract<Shape, { kind: 'object' }>).properties[0]!.doc.summary)
			.toBe('The x.')
	})

	it('keeps a State place as the entry and reports two State places that differ, since a copy there shows nowhere', () => {
		const shapes = { Range: object(['from', string()]) }
		const state = (text: string) => ({ shape: ref('Range'), docs: { description: 'The range.', fields: { from: { description: text } } } })
		const config = (type: string, text: string): PluginSpec => ({ type, raw: object(['range', ref('Range')]), docs: { fields: { range: { description: 'The range.', fields: { from: { description: text } } } } } })
		// A config place that differs from the State place becomes a copy.
		const mixed = applied([config('Date', 'Date start.'), { ...config('Time', 'Time start.'), state: state('Time state start.') }], shapes)
		expect(mixed.docsIssues)
			.toEqual([])
		expect((mixed.types.Range!.shape as Extract<Shape, { kind: 'object' }>).properties[0]!.doc.summary)
			.toBe('Time state start.')
		expect(mixed.plugins[0]!.config!.rawShape)
			.toMatchObject({ properties: [{ shape: { kind: 'object', copyOf: 'Range' } }] })
		const twoStates = applied([{ ...config('Date', 'Start.'), state: state('Date start.') }, { ...config('Time', 'Start.'), state: state('Time start.') }], shapes)
		expect(twoStates.docsIssues.map(issue => [issue.kind, issue.where]))
			.toEqual([['docs-conflict', 'Time: state.value']])
	})

	it('lists the fields of a copy held as a dictionary\'s values in the authoring reference', () => {
		const shapes = { Label: object(['text', string()]) }
		const place = (type: string, text: string): PluginSpec => ({ type, raw: object(['byLocale', { kind: 'record', value: ref('Label') }]), docs: { fields: { byLocale: { description: 'Per locale.', values: { fields: { text: { description: text } } } } } } })
		const ir = applied([place('Title', 'Title text.'), place('Hint', 'Hint text.')], shapes)
		const files = emitSkills(ir, { fullSchema: '{}', llmSchema: '{}' })
		const reference = Object.entries(files)
			.find(([path]) => path.endsWith('source-json-authoring/references/hint.md'))![1]
		expect(reference)
			.toContain('`text`: Hint text.')
	})

	it('puts a copy\'s type description after the field\'s prose and before the notes in the LLM schema', () => {
		const shapes = { Span: object(['from', string()]) }
		const place = (type: string, text: string): PluginSpec => ({ type, raw: object(['range', ref('Span'), true]), docs: { fields: { range: { description: `${type} range.`, fields: { from: { description: text } } } } }, types: {} })
		const { ir, facts } = system([place('Date', 'Date start.'), place('Time', 'Time start.')], shapes)
		facts.plugins[1]!.docs!.config!.raw = { fields: { range: { description: 'Time range.', fields: { from: { description: 'Time start.' } } } } }
		facts.plugins.forEach(plugin => plugin.docs!.types.Span = { description: 'A span.', fields: { from: { description: 'The start.' } } })
		facts.plugins[0]!.docs!.config!.raw = { fields: { range: { description: 'Date range.', ref: 'Span' } } }
		applyPluginDocs(ir, facts)
		const range = JSON.stringify(emitLlmSchema(ir))
			.match(/"range":\{[\s\S]*?"description":"(Time range\.[^"]*)"/)![1]
		expect(range)
			.toBe('Time range. A span. Optional: leave the key out when unused.')
	})

	it('applies type docs reached only through type docs that an earlier pass did not apply', () => {
		// `Z`'s type docs are reached only through `Y`'s, which only `X`'s reach; Pick documents `Z` and `Y` inline first.
		const shapes = { X: object(['y', ref('Y')]), Y: object(['z', ref('Z')]), Z: object(['a', string()]) }
		const pick: PluginSpec = { type: 'Pick', raw: object(['z1', ref('Z')], ['z2', ref('Z')], ['y', ref('Y')]), docs: { fields: {
			z1: { description: 'The z1.', fields: { a: { description: 'A.' } } },
			z2: { description: 'The z2.', fields: { a: { description: 'B.' } } },
			y: { description: 'The y.', fields: { z: { description: 'The z.', fields: { a: { description: 'Y inline a.' } } } } },
		} } }
		const holder: PluginSpec = { type: 'Holder', raw: object(['x', ref('X')]), docs: { fields: { x: { description: 'The x.', ref: 'X' } } }, types: {
			X: { description: 'An X.', fields: { y: { description: 'The y.', ref: 'Y' } } },
			Y: { description: 'A Y.', fields: { z: { description: 'The z.', ref: 'Z' } } },
			Z: { description: 'A Z.', fields: { a: { description: 'The a.' } } },
		} }
		for (const order of [[pick, holder], [holder, pick]]) {
			const ir = applied(order, shapes)
			expect(ir.docsIssues)
				.toEqual([])
			expect((ir.types.Z!.shape as Extract<Shape, { kind: 'object' }>).properties[0]!.doc.summary)
				.toBe('The a.')
		}
	})

	it('gives the entry the docs of two configs that say the same, one of them by a `ref`', () => {
		const shapes = { Shelf: object(['cell', ref('Cell')]), Cell: object(['id', string()]) }
		const id = { id: { description: 'The id.' } }
		const spec = (type: string, cell: DocsNode): PluginSpec => ({ type, raw: object(['shelf', ref('Shelf')]), docs: { fields: { shelf: { description: 'The shelf.', fields: { cell: { description: 'The cell.', ...cell } } } } }, types: { Cell: { description: 'A cell.', fields: id } } })
		const [byRef, inline] = [spec('ByRef', { ref: 'Cell' }), spec('Inline', { fields: id })]
		for (const order of [[byRef, inline], [inline, byRef]]) {
			const ir = applied(order, shapes)
			expect([ir.docsIssues, (ir.types.Shelf!.shape as Extract<Shape, { kind: 'object' }>).properties[0]!.doc.summary, JSON.stringify(ir)
				.includes('copyOf')])
				.toEqual([[], 'The cell.', false])
		}
	})

	it.each(['array', 'record'] as const)('applies type docs that are referred to only inside an %s of a type that another place documents', (kind) => {
		const inside = kind === 'array' ? 'items' : 'values'
		const shapes = {
			Shelf: object(['cells', kind === 'array' ? { kind, items: ref('Cell') } : { kind, value: ref('Cell') }]),
			Cell: object(['id', string()]),
		}
		const id = { id: { description: 'The id.' } }
		const spec = (type: string, cell: DocsNode): PluginSpec => ({ type, raw: object(), docs: {}, state: { shape: ref('Shelf'), docs: { description: 'The shelf.', fields: { cells: { description: 'The cells.', [inside]: cell } } } }, types: { Cell: { description: 'A cell.', fields: id } } })
		const [byRef, inline] = [spec('ByRef', { ref: 'Cell' }), spec('Inline', { fields: id })]
		for (const order of [[byRef, inline], [inline, byRef]]) {
			const ir = applied(order, shapes)
			expect([ir.docsIssues, ir.types.Cell!.doc.summary])
				.toEqual([[], 'A cell.'])
		}
	})

	it('applies type docs that only those of a union refer to, which the types do not name', () => {
		const shapes = {
			Page: object(['intro', { kind: 'union', members: [ref('Text'), ref('Image')] }]),
			Text: object(['text', string()], ['author', ref('Author')]),
			Image: object(['source', string()]),
			Author: object(['name', string()]),
		}
		const text = { text: { description: 'The text.' }, source: { description: 'The source.' } }
		const typeDocs: Record<string, DocsNode> = {
			Block: { description: 'A block.', fields: { ...text, author: { description: 'The author.', ref: 'Author' } } },
			Author: { description: 'A person who writes.', fields: { name: { description: 'The name.' } } },
		}
		const page = (intro: DocsNode): PluginSpec['state'] => ({ shape: ref('Page'), docs: { description: 'The page.', fields: { intro: { description: 'The intro.', ...intro } } } })
		const byRef: PluginSpec = { type: 'ByRef', raw: object(), docs: {}, state: page({ ref: 'Block' }), types: typeDocs }
		const inline: PluginSpec = { type: 'Inline', raw: object(), docs: {}, state: page({ fields: { ...text, author: { description: 'The author.', fields: { name: { description: 'The name.' } } } } }) }
		for (const order of [[byRef, inline], [inline, byRef]]) {
			const ir = applied(order, shapes)
			expect([ir.docsIssues, ir.types.Author!.doc.summary])
				.toEqual([[], 'A person who writes.'])
		}
	})

	it('copies a type in the docs of a State value\'s named type, whose entry the outputs show', () => {
		// Sel's State `value: X` documents `X.y` (a `Y`) in its own words; `Y` is documented differently at Form's config.
		const shapes = { X: object(['y', ref('Y')]), Y: object(['a', string()]) }
		const form: PluginSpec = { type: 'Form', raw: object(['y1', ref('Y')], ['y2', ref('Y')]), docs: { fields: {
			y1: { description: 'The y1.', fields: { a: { description: 'A.' } } },
			y2: { description: 'The y2.', fields: { a: { description: 'B.' } } },
		} } }
		const sel: PluginSpec = { type: 'Sel', raw: object(), docs: {}, state: { shape: ref('X'), docs: { description: 'The value.', fields: { y: { description: 'The y.', fields: { a: { description: 'State a.' } } } } } } }
		for (const order of [[form, sel], [sel, form]]) {
			const ir = applied(order, shapes)
			expect(ir.docsIssues)
				.toEqual([])
			expect(JSON.stringify(emitFullSchema(ir)))
				.toContain('State a.')
		}
	})
})

describe('applyPluginDocs: one documentation for several types at a place', () => {
	const range = object(['min', string()], ['max', string()])
	const rangeDocs = { min: { description: 'The lowest.' }, max: { description: 'The highest.' } }
	const array = (items: Shape): Shape => ({ kind: 'array', items })
	const record = (value: Shape): Shape => ({ kind: 'record', value })
	const union = (...members: Shape[]): Shape => ({ kind: 'union', members })
	const issuesOf = (shape: Shape, docs: DocsNode, types: Record<string, Shape> = {}, typeDocs: Record<string, DocsNode> = {}): string[][] =>
		applied([{ type: 'Filter', raw: object(['f', shape]), docs: { fields: { f: { description: 'The f.', ...docs } } }, types: typeDocs }], types)
			.docsIssues
			.map(issue => [issue.kind, issue.where])
	/** `value` is text in one member of the union and a range in the other. */
	const value = (field: string, inside: DocsNode = {}): DocsNode => ({ fields: { value: { description: 'The value.', fields: { ...rangeDocs, ...(field === '' ? {} : { [field]: { description: 'A field.' } }) }, ...inside } } })
	const places: [string, Shape, (field: string) => DocsNode, string, Record<string, Shape>?][] = [
		['a key of two members', union(object(['value', string()]), object(['value', range])), value, 'fields.value.fields'],
		['a key of two named members', union(ref('Text'), ref('Span')), value, 'fields.value.fields', { Text: object(['value', string()]), Span: object(['value', range]) }],
		['a key of two members of a named type', ref('Either'), value, 'fields.value.fields', { Either: union(object(['value', string()]), object(['value', range])) }],
		['the items of two lists', union(array(string()), array(range)), field => ({ items: value(field).fields!.value! }), 'items.fields'],
		['the values of two dictionaries', union(record(string()), record(range)), field => ({ values: value(field).fields!.value! }), 'values.fields'],
		['the fixed keys and the values of one dictionary', { ...object(['id', string()]), additional: range } as Shape, field => ({ values: value(field).fields!.value! }), 'values.fields'],
		['a fixed key and the values of one dictionary', { ...object(['id', range]), additional: string() } as Shape, field => ({ values: value(field).fields!.value! }), 'values.fields'],
	]
	// The element's own description is about no named type here, which another check reports.
	const mismatches = (issues: string[][]): string[][] => issues.filter(([kind]) => kind !== 'unused-doc')

	it.each(places)('takes the fields of any member at %s, and reports a name that none has', (_place, shape, docs, path, types) => {
		expect(mismatches(issuesOf(shape, docs(''), types)))
			.toEqual([])
		expect(mismatches(issuesOf(shape, docs('mid'), types)))
			.toEqual(['raw', 'resolved'].map(key => ['name-mismatch', `Filter: config.${key}.fields.f.${path}.mid`]))
	})

	it('gives a named member of a union only what is about it, so that its docs agree with those of another place', () => {
		const spread = { items: { fields: rangeDocs }, values: { fields: rangeDocs } }
		const text = { value: { description: 'The value.' } }
		const cases: [string, Shape, Shape, DocsNode, DocsNode][] = [
			['a list of strings beside one of ranges', object(['value', array(string())]), object(['value', array(range)]), { fields: { value: { description: 'The value.', items: { fields: rangeDocs } } } }, { fields: text }],
			['a dictionary of strings beside one of ranges', object(['value', record(string())]), object(['value', record(range)]), { fields: { value: { description: 'The value.', values: { fields: rangeDocs } } } }, { fields: text }],
			['a list or an object beside another list', union(array(string()), object(['value', string()])), array(range), { fields: text, items: { fields: rangeDocs } }, { fields: text }],
			['a string beside a named range', object(['value', string()]), object(['value', ref('Range')]), { fields: { value: { description: 'The value.', ref: 'Range' } } }, { fields: text }],
			['an object beside a list and a dictionary', object(['value', string()]), union(array(range), record(range)), { fields: text, ...spread }, { fields: text }],
		]
		for (const [name, shape, other, docs, own] of cases) {
			const { docsIssues } = applied([
				// Two State values: where a config documents a type differently, it gets a copy.
				{ type: 'Filter', raw: object(), docs: {}, state: { shape: union(ref('Text'), other), docs: { description: 'The value.', ...docs } }, types: { Range: { description: 'A range.', fields: rangeDocs } } },
				{ type: 'Label', raw: object(), docs: {}, state: { shape: ref('Text'), docs: { description: 'The value.', ...own } } },
			], { Text: shape, Range: range })
			expect([name, docsIssues])
				.toEqual([name, []])
		}
	})

	it('checks the fields of type docs against the named type', () => {
		const docs = (...fields: string[]): Record<string, DocsNode> => ({ Row: { description: 'A row.', fields: Object.fromEntries(fields.map(field => [field, { description: 'A field.' }])) } })
		const types = { Row: object(['a', string()]) }
		expect(issuesOf(ref('Row'), { ref: 'Row' }, types, docs('a')))
			.toEqual([])
		expect(issuesOf(ref('Row'), { ref: 'Row' }, types, docs('a', 'old')))
			.toEqual([['name-mismatch', 'Filter: types.Row.fields.old']])
	})

	it('checks type docs that a `ref` names against every unnamed type there', () => {
		const shape = union(array(object(['a', string()])), array(object(['b', string()])))
		const docs = (...fields: string[]): Record<string, DocsNode> => ({ Row: { description: 'A row.', fields: Object.fromEntries(fields.map(field => [field, { description: 'A field.' }])) } })
		expect(issuesOf(shape, { items: { ref: 'Row' } }, {}, docs('a', 'b')))
			.toEqual([])
		expect(issuesOf(shape, { items: { ref: 'Row' } }, {}, docs('a', 'b', 'c')))
			.toEqual([['name-mismatch', 'Filter: types.Row.fields.c']])
	})

	it('comes to an end for type docs that name themselves inside a recursive type', () => {
		const types = { Tree: object(['rows', array(object(['tree', ref('Tree')]))]) }
		const rows: DocsNode = { fields: { rows: { description: 'The rows.', items: { ref: 'Row' } } } }
		expect(issuesOf(ref('Tree'), rows, types, { Row: { description: 'A row.', fields: { tree: { description: 'The tree.', ...rows } } } }))
			.toEqual([])
	})

	it('documents a recursive member of a union in the same words as its own type docs, which leave out what only another member has', () => {
		const next = (name: string): DocsNode => ({ description: 'The next.', ref: name })
		const list = (items: Shape, kind: 'items' | 'values'): Shape => kind === 'items' ? array(items) : record(items)
		for (const kind of ['items', 'values'] as const) {
			for (const inside of [{ ref: 'Tag' }, { fields: { id: { description: 'The id.' } } }] as DocsNode[]) {
				const types = {
					Tag: object(['id', string()]),
					Leaf: object(['tags', list(string(), kind)], ['next', ref('Leaf'), true]),
					Branch: object(['tags', list(ref('Tag'), kind)], ['next', ref('Entry'), true]),
					Entry: union(ref('Leaf'), ref('Branch')),
				}
				const typeDocs: Record<string, DocsNode> = {
					Tag: { description: 'A tag.', fields: { id: { description: 'The id.' } } },
					Leaf: { description: 'A leaf.', fields: { tags: { description: 'The tags.' }, next: next('Leaf') } },
					Entry: { description: 'An entry.', fields: { tags: { description: 'The tags.', [kind]: inside }, next: next('Entry') } },
				}
				const place = (name: string): PluginSpec => ({ type: `Of${name}`, raw: object(), docs: {}, state: { shape: ref(name), docs: { description: 'The value.', ref: name } }, types: typeDocs })
				for (const order of [['Leaf', 'Entry'], ['Entry', 'Leaf']]) {
					expect([kind, inside, order, applied(order.map(place), types).docsIssues])
						.toEqual([kind, inside, order, []])
				}
			}
		}
	})

	it('documents a recursive member of a union beside a place of its own', () => {
		// The union's docs of `value` hold the fields of the range, which `Text` does not have: no other docs of `Text`.
		const types = { Text: object(['value', string()], ['next', ref('Text'), true]), Span: object(['value', range]) }
		const next = { description: 'The next.' }
		const both: DocsNode = { fields: { ...value('').fields, next } }
		const { docsIssues } = applied([
			{ type: 'Filter', raw: object(['f', union(ref('Text'), ref('Span'))]), docs: { fields: { f: { description: 'The f.', ...both } } } },
			{ type: 'Label', raw: object(['text', ref('Text')]), docs: { fields: { text: { description: 'The text.', fields: { value: { description: 'The value.' }, next } } } } },
		], types)
		expect(docsIssues)
			.toEqual([])
	})
})
