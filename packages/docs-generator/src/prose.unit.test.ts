import type { DocsNode, PluginIr, RuntimeFacts, Shape, SystemIr } from './ir'
import { describe, expect, it } from 'vitest'
import { emitConfigSchema, emitFullSchema } from './index'
import { emptyDoc } from './ir'
import { applyPluginDocs } from './prose'

// Small hand-built Systems for the cases that depend on the order in which the places of a type are reached; the
// fixture Systems cover the rest (`docs-generator.unit.test.ts`).

const string = (): Shape => ({ kind: 'string' })
const ref = (name: string): Shape => ({ kind: 'ref', name })
const object = (...properties: [string, Shape][]): Shape => ({ kind: 'object', properties: properties.map(([name, shape]) => ({ name, optional: false, shape, doc: emptyDoc() })) })

interface PluginSpec {
	type: string
	raw: Shape
	docs: DocsNode
	types?: Record<string, DocsNode>
}

/** A System of config-only plugins, in the order given, and the `plugin.docs` the runtime would report for it. */
function system(plugins: readonly PluginSpec[], types: Record<string, Shape>): { ir: SystemIr, facts: RuntimeFacts } {
	const capabilities = { config: true, slots: false, state: false, properties: false, methods: false, events: false }
	return {
		ir: {
			irVersion: 3,
			system: 'testSystem',
			module: 'system.ts',
			plugins: plugins.map((plugin): PluginIr => ({
				type: plugin.type,
				interfacesName: null,
				doc: emptyDoc(),
				capabilities: { ...capabilities },
				config: { doc: emptyDoc(), rawText: 'Raw', resolvedText: 'Raw', rawShape: structuredClone(plugin.raw), resolvedShape: structuredClone(plugin.raw), omittable: false },
				slots: [],
				state: [],
				properties: [],
				methods: [],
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
				capabilities: { ...capabilities },
				slots: null,
				state: null,
				properties: null,
				events: null,
				docs: { description: `A ${plugin.type}.`, config: { description: 'The config.', raw: plugin.docs, resolved: plugin.docs }, slots: null, state: null, properties: null, methods: null, events: null, reasons: null, types: plugin.types ?? {} },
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
})
