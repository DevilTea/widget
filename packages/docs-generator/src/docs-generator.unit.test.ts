import type { JsonSchema, RuntimeFacts, Shape, SystemIr } from './index'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { inspectPlugin } from '@deviltea/widget-core/inspection'
import { beforeAll, describe, expect, it } from 'vitest'
import { surveySystem } from '../fixtures/survey-system'
import { shapesSystem } from './fixtures/shapes-system'
import { undocumentedSystem } from './fixtures/undocumented-system'
import { applyRuntimeFacts, checkIr, collectRuntimeFacts, createFlatConverter, emitConfigSchema, emitDocs, emitFullSchema, emitLlmSchema, emitSkills, extractIr, FlatConversionError, generateFiles, validateSchema } from './index'
import { applyPluginDocs } from './prose'
import { namedTypesOf } from './schema'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../../..')
const tsconfigPath = resolve(here, '../tsconfig.json')
const example = JSON.parse(readFileSync(resolve(here, '../fixtures/survey-example.json'), 'utf8')) as Record<string, unknown>

// Building a TypeScript program is the slow part; every test shares the two extractions.
let ir: SystemIr
let fixtureIr: SystemIr

beforeAll(() => {
	// The same options as `pnpm generate:example`, so the committed example can be compared.
	ir = extractIr({
		modulePath: resolve(here, '../fixtures/survey-system.ts'),
		exportName: 'surveySystem',
		tsconfigPath,
		runtime: collectRuntimeFacts(surveySystem, inspectPlugin as never),
		cwd: root,
	})
	fixtureIr = extractIr({
		modulePath: resolve(here, 'fixtures/undocumented-system.ts'),
		exportName: 'undocumentedSystem',
		tsconfigPath,
		runtime: collectRuntimeFacts(undocumentedSystem, inspectPlugin as never),
		cwd: root,
	})
}, 180_000)

/** Invalid variants of the example, each with the reason it is invalid. */
function invalidSources(): [string, unknown][] {
	const slots = example.slots as Record<string, unknown[]>
	return [
		['an unrecognized widget key', { ...example, extra: 1 }],
		['a title that is not per language', { ...example, config: { title: 'not per language' } }],
		['an unregistered type in a slot', { ...example, slots: { ...slots, questions: [{ id: 'x', type: 'Nope' }] } }],
		['an undeclared slot', { ...example, slots: { ...slots, other: [] } }],
		['a Rating in the footer, which expects Note', { ...example, slots: { ...slots, footer: [{ id: 'r', type: 'Rating', config: { question: { en: 'Q' } } }] } }],
		['a Note in the questions, which expect Rating or Choice', { ...example, slots: { ...slots, questions: [{ id: 'n', type: 'Note' }] } }],
	]
}

describe('extractIr on the fixture System', () => {
	it('lists the plugin types in registration order and agrees with the runtime', () => {
		expect(ir.irVersion)
			.toBe(3)
		expect(ir.plugins.map(plugin => plugin.type))
			.toEqual(['Survey', 'Rating', 'Choice', 'Note'])
		expect(ir.plugins.map(plugin => plugin.type))
			.toEqual(surveySystem.catalog.widgets.map(widget => widget.type))
		expect(ir.mismatches)
			.toEqual([])
		expect(ir.plugins.map(plugin => plugin.capabilities))
			.toEqual(surveySystem.catalog.widgets.map(widget => ({ ...widget.capabilities })))
	})

	it('reads the plugin summary and remarks from plugin.docs (the first paragraph, then the rest)', () => {
		expect(ir.plugins[0]!)
			.toMatchObject({
				interfacesName: 'SurveyInterfaces',
				doc: { summary: 'A survey: a header, the questions in order, and a footer note.', remarks: 'The root of a survey document. It counts the answered questions through the `questions` contract.' },
			})
	})

	it('reads slot records in all three forms, with their descriptions', () => {
		expect(ir.plugins[0]!.slots)
			.toEqual([
				{ name: 'header', doc: { summary: 'Anything shown above the questions.', remarks: '' }, expected: null, contract: null, expectationText: 'WidgetChild' },
				{
					name: 'questions',
					doc: { summary: 'The questions, in order.', remarks: 'Every question exposes whether it was answered.' },
					expected: ['Rating', 'Choice'],
					contract: '{ properties: { answered: boolean; }; }',
					expectationText: 'WidgetContract<{ properties: { answered: boolean } }, \'Rating\' | \'Choice\'>',
				},
				{ name: 'footer', doc: { summary: 'Closing notes shown under the questions.', remarks: '' }, expected: ['Note'], contract: null, expectationText: '\'Note\'' },
			])
		// A contract without `Types` names no plugin type: any widget with the members.
		expect(fixtureIr.plugins[0]!.slots.map(slot => [slot.name, slot.expected, slot.contract]))
			.toEqual([['items', null, null], ['labelled', null, '{ properties: { label: string; }; }']])
		// No slots capability: no slots, and the capability says so.
		expect(ir.plugins[1]!)
			.toMatchObject({ slots: [], capabilities: { slots: false } })
	})

	it('reads each reason with its payload type and docs; a void reason has no payload', () => {
		const survey = ir.plugins[0]!
		expect(survey.reasons!.map(reason => [reason.name, reason.payload?.typeText ?? null, reason.doc.summary]))
			.toEqual([
				['empty-title', null, 'The title has no language.'],
				['too-many-questions', '{ max: number; count: number; }', 'The `questions` slot holds more questions than `maxQuestions` allows.'],
			])
		expect(survey.reasons![1]!.payload!.shape)
			.toMatchObject({ kind: 'object', properties: [{ name: 'max', doc: { summary: 'The configured maximum.' } }, { name: 'count', doc: { summary: 'How many questions the slot holds.' } }] })
		expect(ir.plugins[3]!.reasons)
			.toBeNull()
	})

	it('reads the config docs, omittability, members, signatures and labelled payloads', () => {
		const [survey, rating, choice, note] = ir.plugins
		expect(survey!.config)
			.toMatchObject({ doc: { summary: 'How the survey is titled and where it is sent.' }, rawText: 'SurveyRawConfig', rawShape: { kind: 'ref', name: 'SurveyRawConfig' }, omittable: false })
		expect(note!.config)
			.toMatchObject({ doc: { summary: 'The text of the note.', remarks: 'Leave the config out for an empty note.' }, omittable: true })
		expect(rating!.state.map(member => [member.name, member.typeText, member.authorWritable]))
			.toEqual([['value', 'number | null', true]])
		expect(choice!.state.map(member => [member.name, member.authorWritable]))
			.toEqual([['selected', false]])
		expect(rating!.methods[0]!)
			.toMatchObject({ signature: 'rate(value: number): number', params: [{ name: 'value', doc: 'The value, from 1 to the scale.' }], returnsDoc: 'The chosen value.' })
		expect(survey!.events.map(event => [event.name, event.payload.map(item => [item.label, item.typeText, item.doc])]))
			.toEqual([['submitted', [['summary', 'SubmitSummary', 'How many questions were answered, of how many.']]]])
		// A docs position that holds a named type itself (`config.raw`) describes the type.
		expect(ir.types.SurveyRawConfig!)
			.toMatchObject({ doc: { summary: 'The raw config of a survey.' }, shape: { kind: 'object', properties: [{ name: 'title' }, { name: 'maxQuestions', optional: true, doc: { summary: 'The most questions the survey may hold: from 1 to 20; 10 when left out.' } }, { name: 'submitUrl', doc: { summary: 'Where the answers are sent: a URI.' } }] } })
		// Type docs (`defineTypeDocs` + `ref`): the type's own description, its remarks, and its fields.
		expect(ir.types.I18nText!)
			.toMatchObject({ file: 'packages/docs-generator/fixtures/survey-system.ts', shape: { kind: 'record', value: { kind: 'string' } }, doc: { summary: 'Text per language, keyed by language tag (`en`, `zh-TW`).', remarks: 'At least one language should be present; the renderer falls back to the first one.' } })
		expect(ir.types.ChoiceOption!.shape)
			.toMatchObject({ kind: 'object', properties: [{ name: 'id', doc: { summary: expect.stringContaining('unique within the question') } }, { name: 'label', doc: { summary: 'The label shown for the option.' } }] })
		// The resolved config carries its own field docs.
		expect(survey!.config!.resolvedShape)
			.toMatchObject({ kind: 'object', properties: [{ name: 'title' }, { name: 'maxQuestions' }, { name: 'submitUrl', doc: { summary: 'Where the answers are sent, or `null` when they are not sent anywhere.' } }] })
	})

	it('reads a WidgetRef as a string that names plugin types, without JSDoc', () => {
		const choice = ir.plugins[2]!
		const raw = choice.config!.rawShape as Extract<Shape, { kind: 'object' }>
		expect(raw.properties.find(property => property.name === 'followUp'))
			.toMatchObject({ optional: true, shape: { kind: 'string', widgetRef: ['Rating', 'Choice'] }, doc: { summary: 'A question shown once this one is answered.' } })
		// The resolved `string | null` is no reference.
		const resolved = choice.config!.resolvedShape as Extract<Shape, { kind: 'object' }>
		expect(resolved.properties.find(property => property.name === 'followUp')!.shape)
			.toEqual({ kind: 'union', members: [{ kind: 'string' }, { kind: 'null' }] })
		expect(Object.keys(ir.types)).not.toContain('WidgetRef')
	})

	it('records every name and capability the types and the runtime disagree on', () => {
		const copy = structuredClone(ir)
		const facts = collectRuntimeFacts(surveySystem, inspectPlugin as never)
		facts.plugins[1]!.state = [{ name: 'value', authorWritable: true }, { name: 'extra', authorWritable: false }]
		facts.plugins[0]!.slots = ['header', 'questions']
		facts.plugins[3]!.capabilities = { ...facts.plugins[3]!.capabilities, methods: true }
		copy.mismatches = []
		applyRuntimeFacts(copy, facts)
		expect(copy.mismatches)
			.toEqual([
				'Survey.slots: declared in the types but not at runtime: footer.',
				'Rating.state: declared at runtime but not in the types: extra.',
				'Note.methods: the types do not declare the capability but the runtime does.',
			])
		expect(checkIr(copy).problems.filter(problem => problem.kind === 'name-mismatch'))
			.toHaveLength(3)
	})
})

describe('emitFullSchema', () => {
	it('accepts the example and rejects each invalid variant, slot expectations included', () => {
		const schema = emitFullSchema(ir)
		expect(schema.$schema)
			.toBe('https://json-schema.org/draft/2020-12/schema')
		expect(validateSchema(schema, example))
			.toEqual([])
		for (const [label, source] of invalidSources())
			expect(validateSchema(schema, source), label).not.toEqual([])
	})

	it('describes each slot with its description and expectation', () => {
		const defs = emitFullSchema(ir).$defs as Record<string, JsonSchema>
		const slots = (defs.widget_Survey!.properties as Record<string, JsonSchema>).slots!.properties as Record<string, JsonSchema>
		expect(slots.questions)
			.toEqual({
				type: 'array',
				items: { anyOf: [{ $ref: '#/$defs/widget_Rating' }, { $ref: '#/$defs/widget_Choice' }] },
				description: 'The questions, in order. Every question exposes whether it was answered. Expects Rating or Choice with the members { properties: { answered: boolean; }; }.',
			})
		expect(slots.header)
			.toEqual({ type: 'array', items: { $ref: '#/$defs/widget' }, description: 'Anything shown above the questions. Expects any widget.' })
	})
})

describe('emitConfigSchema', () => {
	it('is the full-profile schema of config.raw, with field descriptions and only the named types it reaches', () => {
		const schema = emitConfigSchema(ir, ir.plugins[0]!)!
		expect(schema)
			.toMatchObject({
				$schema: 'https://json-schema.org/draft/2020-12/schema',
				title: 'Survey config',
				description: 'How the survey is titled and where it is sent.',
				$ref: '#/$defs/type_SurveyRawConfig',
			})
		const raw = (schema.$defs as Record<string, JsonSchema>).type_SurveyRawConfig!
		expect((raw.properties as Record<string, JsonSchema>).maxQuestions)
			.toEqual({ type: 'number', description: 'The most questions the survey may hold: from 1 to 20; 10 when left out.' })
		expect((raw.properties as Record<string, JsonSchema>).submitUrl)
			.toEqual({ type: 'string', description: 'Where the answers are sent: a URI.' })
		expect(Object.keys(schema.$defs as object))
			.toEqual(['type_SurveyRawConfig', 'type_I18nText'])
	})

	it('allows null for an omittable config, annotates a WidgetRef with its types and the sentence, and is null without a config', () => {
		expect(emitConfigSchema(ir, ir.plugins[3]!)!.anyOf)
			.toEqual([expect.objectContaining({ type: 'object' }), { type: 'null' }])
		const choice = emitConfigSchema(ir, ir.plugins[2]!)!
		const properties = choice.properties as Record<string, JsonSchema>
		expect(properties.followUp!.description)
			.toBe('A question shown once this one is answered. Must be the id of a widget of type Rating | Choice in the same document.')
		expect(properties.followUp!['x-widgetRef'])
			.toEqual(['Rating', 'Choice'])
		expect(properties.options)
			.toEqual({ type: 'array', items: { $ref: '#/$defs/type_ChoiceOption' }, description: 'The options, in the order shown: at least two.' })
		expect(emitConfigSchema(ir, { ...ir.plugins[3]!, config: null }))
			.toBeNull()
	})

	it('accepts the configs of the example and rejects a wrong one', () => {
		const configOf = (id: string): unknown => {
			const visit = (node: Record<string, unknown>): unknown => node.id === id
				? node.config ?? null
				: Object.values((node.slots ?? {}) as Record<string, Record<string, unknown>[]>)
						.flat()
						.map(visit)
						.find(found => found !== undefined)
			return visit(example)
		}
		const byType: Record<string, string> = { Survey: 'survey', Rating: 'overall', Choice: 'topics', Note: 'thanks' }
		for (const plugin of ir.plugins) {
			expect(validateSchema(emitConfigSchema(ir, plugin)!, configOf(byType[plugin.type]!)), plugin.type)
				.toEqual([])
		}
		expect(validateSchema(emitConfigSchema(ir, ir.plugins[1]!)!, { question: { en: 'Q' }, scale: 'five' })).not.toEqual([])
	})
})

const ALLOWED_KEYWORDS = new Set(['$schema', 'title', 'description', 'type', 'properties', 'required', 'items', 'enum', 'const', 'anyOf', '$defs', '$ref', 'additionalProperties'])

/** Every violation of the LLM profile in `schema`. */
function profileViolations(schema: JsonSchema): string[] {
	const violations: string[] = []
	const defs = (schema.$defs ?? {}) as Record<string, JsonSchema>
	const visit = (node: unknown, path: string, isPropertiesMap: boolean): void => {
		if (typeof node !== 'object' || node === null)
			return
		if (Array.isArray(node)) {
			node.forEach((item, index) => visit(item, `${path}/${index}`, false))
			return
		}
		const object = node as JsonSchema
		if (isPropertiesMap) {
			for (const [key, value] of Object.entries(object))
				visit(value, `${path}/${key}`, false)
			return
		}
		for (const key of Object.keys(object)) {
			if (!ALLOWED_KEYWORDS.has(key))
				violations.push(`${path}: forbidden keyword ${key}`)
		}
		if ('anyOf' in object && ('type' in object || 'properties' in object))
			violations.push(`${path}: anyOf mixed with type/properties`)
		if (object.type === 'object') {
			if (object.additionalProperties !== false)
				violations.push(`${path}: object without additionalProperties: false`)
			const required = (object.required ?? []) as string[]
			const properties = (object.properties ?? {}) as Record<string, JsonSchema>
			for (const key of required) {
				if (!Object.hasOwn(properties, key))
					violations.push(`${path}: required names the unknown property ${key}`)
			}
			// Optional means "not in required"; a null union on top of that is the strict-mode spelling the profile avoids.
			for (const [key, property] of Object.entries(properties)) {
				if (!required.includes(key) && Array.isArray(property.anyOf) && property.anyOf.some(member => (member as JsonSchema).type === 'null'))
					violations.push(`${path}: optional property ${key} is a null union`)
			}
		}
		if (Array.isArray(object.type))
			violations.push(`${path}: type is a list`)
		if (object.type === 'array' && object.items === undefined)
			violations.push(`${path}: array without items`)
		if (typeof object.$ref === 'string' && defs[object.$ref.replace('#/$defs/', '')] === undefined)
			violations.push(`${path}: unresolved ${object.$ref}`)
		visit(object.properties, `${path}/properties`, true)
		visit(object.$defs, `${path}/$defs`, true)
		visit(object.items, `${path}/items`, false)
		visit(object.anyOf, `${path}/anyOf`, false)
	}
	visit(schema, '#', false)

	// No recursion: following $ref from any definition never comes back to it.
	const refsOf = (node: unknown, into: Set<string>): void => {
		if (typeof node !== 'object' || node === null)
			return
		if (Array.isArray(node)) {
			node.forEach(item => refsOf(item, into))
			return
		}
		for (const [key, value] of Object.entries(node)) {
			if (key === '$ref' && typeof value === 'string')
				into.add(value.replace('#/$defs/', ''))
			else
				refsOf(value, into)
		}
	}
	for (const name of Object.keys(defs)) {
		const seen = new Set<string>()
		const queue = [name]
		while (queue.length > 0) {
			const direct = new Set<string>()
			refsOf(defs[queue.pop()!], direct)
			for (const next of direct) {
				if (next === name) {
					violations.push(`#/$defs/${name}: recursive`)
					queue.length = 0
					break
				}
				if (!seen.has(next)) {
					seen.add(next)
					queue.push(next)
				}
			}
		}
	}
	return violations
}

describe('types that say how strings and keys are used', () => {
	it('are the string, number and dictionary their values are', () => {
		const directory = mkdtempSync(join(tmpdir(), 'widget-docs-extract-'))
		try {
			writeFileSync(join(directory, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, module: 'esnext', moduleResolution: 'bundler', target: 'esnext', skipLibCheck: true, types: [], paths: { '@deviltea/widget-core': [resolve(root, 'packages/core/dist/index.d.mts')] } } }))
			writeFileSync(join(directory, 'system.ts'), [
				'import type { WidgetPlugin, WidgetSystem } from \'@deviltea/widget-core\'',
				// eslint-disable-next-line no-template-curly-in-string -- the text of a TypeScript template literal type
				'interface Config { tone: \'info\' | \'warn\' | (string & {}), id: string & { readonly brand: \'Id\' }, size: number & {}, flag: boolean & {}, tags: string[] & { readonly brand: \'Tags\' }, rows: Record<number, string>, data: Record<`data-${string}`, number>, users: Record<string & { readonly brand: \'User\' }, boolean>, symbols: { [key: symbol]: string }, built: { a: Date, b: ReadonlyMap<string, number>, c: Set<string> | null, d: Uint8Array, e: TypeError, f: Clock, g: Date & { readonly brand: \'Day\' } }, plain: { name: string, message: string }, pair: [string, number] & { readonly brand: \'Pair\' }, own: Error, path: Path, row: { id: string } & { readonly [brand]: \'Row\' }, frozen: { a: Readonly<Date>, b: Readonly<Map<string, number>>, c: Immutable<Date>, d: Immutable<ReadonlyMap<string, number>>, e: Immutable<TypeError>, f: Immutable<{ a: string }>, g: Pick<Date, \'getTime\'> }, span: Span, attributes: { id: string, [key: `data-${string}`]: string, [key: `on-${string}`]: { action: string }, [key: `x-${string}`]: string } }',
				'type Immutable<T> = { readonly [K in keyof T]: T[K] }',
				'interface Error { code: string }',
				'interface Path extends ReadonlyArray<string> {}',
				'declare const brand: unique symbol',
				'declare class Span { from: number; private a; protected b: string; #c }',
				'interface Clock extends Date { zone: string }',
				'export declare const system: WidgetSystem<readonly [WidgetPlugin<\'Probe\', { config: { raw: Config, resolved: Config } }>]>',
				'',
			].join('\n'))
			const probe = extractIr({ modulePath: join(directory, 'system.ts'), exportName: 'system', tsconfigPath: join(directory, 'tsconfig.json'), cwd: directory })
			const shapeOf = (name: string) => {
				const shape = probe.types.Config!.shape
				return shape.kind === 'object' ? shape.properties.find(property => property.name === name)!.shape : null
			}
			const fieldsOf = (name: string) => {
				const shape = shapeOf(name)
				return shape?.kind === 'object' ? shape.properties.map(property => property.shape) : null
			}
			expect(shapeOf('tone'))
				.toEqual({ kind: 'union', members: [{ kind: 'literal', value: 'info' }, { kind: 'literal', value: 'warn' }, { kind: 'string' }] })
			expect([shapeOf('id'), shapeOf('size'), shapeOf('flag'), shapeOf('tags')])
				.toEqual([{ kind: 'string' }, { kind: 'number' }, { kind: 'boolean' }, { kind: 'array', items: { kind: 'string' } }])
			expect([shapeOf('rows'), shapeOf('data'), shapeOf('users')])
				.toEqual([{ kind: 'record', value: { kind: 'string' } }, { kind: 'record', value: { kind: 'number' } }, { kind: 'record', value: { kind: 'boolean' } }])
			// Core documents these by their description only: their members are methods.
			expect(fieldsOf('built'))
				.toEqual([{ kind: 'unknown' }, { kind: 'unknown' }, { kind: 'union', members: [{ kind: 'unknown' }, { kind: 'null' }] }, { kind: 'unknown' }, { kind: 'unknown' }, { kind: 'ref', name: 'Clock' }, { kind: 'unknown' }])
			expect(probe.types.Clock!.shape)
				.toEqual({ kind: 'unknown' })
			expect(shapeOf('plain'))
				.toMatchObject({ kind: 'object', properties: [{ name: 'name' }, { name: 'message' }] })
			expect([shapeOf('pair'), probe.types.Path!.shape])
				.toEqual([{ kind: 'array', items: { kind: 'union', members: [{ kind: 'string' }, { kind: 'number' }] } }, { kind: 'array', items: { kind: 'string' } }])
			// Of the same name as a built-in one.
			expect(probe.types.Error!.shape)
				.toMatchObject({ kind: 'object', properties: [{ name: 'code' }] })
			expect(fieldsOf('frozen'))
				.toMatchObject([{ kind: 'unknown' }, { kind: 'unknown' }, { kind: 'unknown' }, { kind: 'unknown' }, { kind: 'unknown' }, { kind: 'object', properties: [{ name: 'a' }] }, { kind: 'object', properties: [{ name: 'getTime' }] }])
			// What nobody can write a value, or its documentation, for.
			expect([shapeOf('row'), shapeOf('span')])
				.toMatchObject([{ kind: 'object', properties: [{ name: 'id' }] }, { kind: 'object', properties: [{ name: 'from' }] }])
			expect([shapeOf('row'), shapeOf('span')].map(shape => shape?.kind === 'object' ? shape.properties.length : 0))
				.toEqual([1, 1])
			expect(shapeOf('attributes'))
				.toMatchObject({ properties: [{ name: 'id' }], additional: { kind: 'union', members: [{ kind: 'string' }, { kind: 'object', properties: [{ name: 'action' }] }] } })
			// No key of a JSON value is a symbol.
			expect(shapeOf('symbols'))
				.toEqual({ kind: 'object', properties: [] })
		}
		finally {
			rmSync(directory, { recursive: true, force: true })
		}
	}, 120_000)
})

describe('the shape of a named type', () => {
	const deep = Array.from({ length: 12 })
		.fill('{ in: ')
		.join('')
	it.each([
		['a recursive one', 'type Shared = number | Shared[]', 'Shared | null', { kind: 'union', members: [{ kind: 'number' }, { kind: 'array', items: { kind: 'ref', name: 'Shared' } }] }],
		['one that names a recursive type of type arguments', 'interface Tree<T> { children: Tree<T>[], value: T }\ninterface Rule { node?: Tree<Rule> }\ninterface Shared { tree: Tree<Rule> }', 'Rule', { kind: 'object', properties: [expect.objectContaining({ name: 'tree', shape: { kind: 'unknown' } })] }],
		['one that names two types which name each other', 'interface Left<T> { right: Right<T>, value: T }\ninterface Right<T> { left?: Left<T>, own: string }\ninterface Shared { left: Left<string>, right: Right<string> }', 'Right<string>', { kind: 'object', properties: ['left', 'right'].map(name => expect.objectContaining({ name, shape: { kind: 'unknown' } })) }],
		['one that is reached deep inside another type', 'interface Shared { a: { b: { c: { d: { e: string } } } } }', `${deep}Shared${' }'.repeat(12)}`, expect.objectContaining({ kind: 'object' })],
	])('does not depend on where the type is reached first, %s', (_name, declaration, elsewhere, expected) => {
		const directory = mkdtempSync(join(tmpdir(), 'widget-docs-extract-'))
		try {
			writeFileSync(join(directory, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, module: 'esnext', moduleResolution: 'bundler', target: 'esnext', skipLibCheck: true, types: [], paths: { '@deviltea/widget-core': [resolve(root, 'packages/core/dist/index.d.mts')] } } }))
			const shapes = [['Shared', elsewhere], [elsewhere, 'Shared']].map(([first, second], index) => {
				writeFileSync(join(directory, `system${index}.ts`), [
					'import type { WidgetPlugin, WidgetSystem } from \'@deviltea/widget-core\'',
					declaration,
					`export declare const system: WidgetSystem<readonly [WidgetPlugin<'First', { state: { of: ${first} } }>, WidgetPlugin<'Second', { state: { of: ${second} } }>]>`,
					'',
				].join('\n'))
				return extractIr({ modulePath: join(directory, `system${index}.ts`), exportName: 'system', tsconfigPath: join(directory, 'tsconfig.json'), cwd: directory }).types.Shared!.shape
			})
			expect(shapes[0])
				.toEqual(expected)
			expect(shapes[1])
				.toEqual(shapes[0])
		}
		finally {
			rmSync(directory, { recursive: true, force: true })
		}
	}, 120_000)
})

describe('types from elsewhere', () => {
	function extractState(members: Record<string, string>, declarations: readonly string[] = [], lib?: string[]): SystemIr {
		return extractInterfaces(`{ state: { ${Object.entries(members)
			.map(([name, type]) => `${name}: ${type}`)
			.join(', ')} } }`, declarations, lib)
	}

	function extractInterfaces(interfaces: string, declarations: readonly string[] = [], lib?: string[]): SystemIr {
		const directory = mkdtempSync(join(tmpdir(), 'widget-docs-extract-'))
		try {
			writeFileSync(join(directory, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, module: 'esnext', moduleResolution: 'bundler', target: 'esnext', ...(lib === undefined ? {} : { lib }), skipLibCheck: true, types: [], paths: { '@deviltea/widget-core': [resolve(root, 'packages/core/dist/index.d.mts')] } } }))
			writeFileSync(join(directory, 'system.ts'), [
				'import type { WidgetPlugin, WidgetSystem } from \'@deviltea/widget-core\'',
				...declarations,
				`export declare const system: WidgetSystem<readonly [WidgetPlugin<'Probe', ${interfaces}>]>`,
				'',
			].join('\n'))
			return extractIr({ modulePath: join(directory, 'system.ts'), exportName: 'system', tsconfigPath: join(directory, 'tsconfig.json'), cwd: directory })
		}
		finally {
			rmSync(directory, { recursive: true, force: true })
		}
	}

	// `IsBuiltInLeaf` of Core: assignable to `Error`, with a `stack`.
	it('is an error exactly where Core takes no documentation of the fields', () => {
		const errors = ['TypeError', '{ name: string, message: string, stack?: string }', 'Omit<Error, \'cause\'>', '{ [K in keyof Error]: string }', 'Error & { status: number }']
		const others = ['Partial<Error>', '{ [K in keyof Error]-?: boolean }', '{ name: string, message: string }', '{ stack: string }']
		const members = Object.fromEntries([...errors, ...others].map((type, index) => [`m${index}`, type]))
		expect(extractState(members).plugins[0]!.state.map(({ shape }) => shape.kind))
			.toEqual([...errors.map(() => 'unknown'), ...others.map(() => 'object')])
	}, 120_000)

	it('is a built-in object exactly where Core takes no documentation of the fields', () => {
		const built = ['Function', 'CallableFunction', 'NewableFunction', 'Readonly<Function>', 'Function & { readonly tag?: 1 }', '((value: string) => void) & { unit: string }', 'URLSearchParams', 'Task', 'Query', 'Store', 'Date & { zone: string }', 'Readonly<Date>', 'bigint & { readonly brand: \'Id\' }']
		const others = ['Pick<Function, \'name\'>', 'Partial<Date>', 'Pick<Date, \'getTime\'>', '{ then: string }', '{ get: (key: string) => string }']
		const members = Object.fromEntries([...built, ...others].map((type, index) => [`m${index}`, type]))
		const ir = extractState(members, [
			'interface Task extends PromiseLike<string> { cancel: () => void }',
			'interface Query { then: <A, B>(ok?: ((value: string) => A | PromiseLike<A>) | null, no?: ((reason: unknown) => B | PromiseLike<B>) | null) => PromiseLike<A | B>, page: number }',
			'declare class Store implements ReadonlyMap<string, number> { label: string; size: number; forEach: ReadonlyMap<string, number>[\'forEach\']; get(key: string): number | undefined; has(key: string): boolean; entries(): MapIterator<[string, number]>; keys(): MapIterator<string>; values(): MapIterator<number>; [Symbol.iterator](): MapIterator<[string, number]> }',
		], ['esnext', 'dom', 'dom.iterable'])
		const kindOf = ({ shape }: { shape: Shape }): string => shape.kind === 'ref' ? ir.types[shape.name]!.shape.kind : shape.kind
		expect(ir.plugins[0]!.state.map(kindOf))
			.toEqual([...built.map(() => 'unknown'), ...others.map(() => 'object')])
	}, 120_000)

	it('are read with a `lib` that does not have every built-in object', () => {
		const [date, own] = extractState({ date: 'Date', own: '{ at: number }' }, [], ['es2019']).plugins[0]!.state
		expect([date!.shape.kind, own!.shape.kind])
			.toEqual(['unknown', 'object'])
	}, 120_000)

	it('gives the empty tuple schemas without an empty `anyOf`, and no part in reading the items of another list', () => {
		const ir = extractState({ value: '{ empty: [], either: [] | [string, string] }' })
		const plugin = ir.plugins[0]!
		const rawShape = plugin.state[0]!.shape
		const withConfig: SystemIr = { ...ir, plugins: [{ ...plugin, capabilities: { ...plugin.capabilities, config: true }, config: { doc: plugin.doc, rawText: 'Raw', resolvedText: 'Raw', rawShape, resolvedShape: rawShape, omittable: false } }] }
		const [full, llm] = [emitFullSchema(withConfig), emitLlmSchema(withConfig)]
		expect(JSON.stringify([full, llm])).not.toContain('[]}')
		expect(profileViolations(llm))
			.toEqual([])
		const { flatToTree, treeToFlat } = createFlatConverter(withConfig)
		for (const either of [[], ['1', 'null']]) {
			const tree = { id: 'a', type: 'Probe', config: { empty: [], either } }
			const flat = { nodes: [{ id: 'a', type: 'Probe', config: { empty: [], either } }] }
			expect([validateSchema(full, tree), validateSchema(llm, flat)])
				.toEqual([[], []])
			expect([flatToTree(flat), treeToFlat(tree)])
				.toEqual([tree, flat])
		}
		expect(validateSchema(full, { id: 'a', type: 'Probe', config: { empty: [1], either: [] } })).not.toEqual([])
	}, 120_000)

	it('are read once each, however often they name one another', () => {
		const [element, event] = extractState({ element: 'HTMLElement | null', event: 'MouseEvent' }, [], ['esnext', 'dom']).plugins[0]!.state
		expect([element!.shape, event!.shape])
			.toEqual([{ kind: 'union', members: [{ kind: 'unknown' }, { kind: 'null' }] }, { kind: 'unknown' }])
	}, 120_000)

	it('keep the name of a union beside `null` wherever a member writes it', () => {
		const ir = extractInterfaces([
			'{ state: { a: Either | null }',
			'properties: { b: Either | null }',
			'methods: { c: (first: Either | null, second?: Either) => Either | null }',
			'events: { d: [Either | null], e: [labelled: Either | null] }',
			'reasons: { f: Either | null } }',
		].join(', '), ['interface Text { text: string }', 'interface Span { from: number }', 'type Either = Text | Span'])
		const { state, properties, methods, events, reasons } = ir.plugins[0]!
		const nullable = { kind: 'union', members: [{ kind: 'ref', name: 'Either' }, { kind: 'null' }] }
		expect([...state, ...properties, ...methods[0]!.params.slice(0, 1), ...events.flatMap(({ payload }) => payload), reasons![0]!.payload!].map(({ shape }) => shape))
			.toEqual(Array.from({ length: 6 })
				.fill(nullable))
		expect([methods[0]!.returnShape, methods[0]!.params[1]!.shape])
			.toEqual([nullable, { kind: 'ref', name: 'Either' }])
	}, 120_000)

	it('keep the name of a union that is an item, a value or an element beside `null`', () => {
		const { plugins: [plugin], types } = extractState({
			items: '(Either | null)[]',
			values: 'Record<string, Either | null>',
			tuple: '[Either | null]',
			optional: '[Either?]',
			generic: 'Maybe<Either>[]',
			condition: 'Condition',
		}, [
			'interface Text { text: string }',
			'interface Span { from: number }',
			'type Either = Text | Span',
			'type Maybe<Value> = Value | null',
			'interface Group { conditions: (Condition | null)[] }',
			'type Condition = Either | Group',
		])
		const either = { kind: 'ref', name: 'Either' }
		const nullable = { kind: 'union', members: [{ kind: 'null' }, either] }
		expect(plugin!.state.map(({ shape }) => shape))
			.toEqual([
				{ kind: 'array', items: nullable },
				{ kind: 'record', value: nullable },
				{ kind: 'array', items: nullable },
				{ kind: 'array', items: either },
				{ kind: 'array', items: nullable },
				{ kind: 'ref', name: 'Condition' },
			])
		expect(types.Group!.shape)
			.toMatchObject({ properties: [{ shape: { items: { members: [{ kind: 'null' }, { kind: 'ref', name: 'Condition' }] } } }] })
		// The members of a union that has a name itself are not looked for.
		expect(types.Condition!.shape)
			.toEqual({ kind: 'union', members: ['Text', 'Span', 'Group'].map(name => ({ kind: 'ref', name })) })
	}, 120_000)

	it('of a union hold what the type has, not what another member takes in', () => {
		const row: Shape = { kind: 'ref', name: 'Row' }
		const cases: [type: string, shape: Shape][] = [
			['Row | unknown', { kind: 'unknown' }],
			['Row | Anything', { kind: 'unknown' }],
			['{ row: Row | any }', { kind: 'object', properties: [{ name: 'row', optional: false, shape: { kind: 'unknown' }, doc: { summary: '', remarks: '' } }] }],
			['string | never', { kind: 'string' }],
			['Row | Nothing', row],
			['Row | Row', row],
			['\'a\' | string', { kind: 'string' }],
			['Row | Either | null', { kind: 'union', members: [{ kind: 'ref', name: 'Either' }, { kind: 'null' }] }],
			['(Row | string)', { kind: 'union', members: [row, { kind: 'string' }] }],
		]
		const { state } = extractState(Object.fromEntries(cases.map(([type], index) => [`m${index}`, type])), ['interface Row { id: string }', 'interface Span { from: number }', 'type Either = Row | Span', 'type Anything = any', 'type Nothing = undefined']).plugins[0]!
		for (const [index, [type, shape]] of cases.entries()) {
			expect(state[index]!.shape, type)
				.toMatchObject(shape)
		}
	}, 120_000)

	describe('of a Method and an Event', () => {
		const types = ['interface Row { id: string }', 'type Rows = Row[]', 'interface List extends Array<Row> {}', 'interface Column { width: number }', 'type Nothing = undefined']
		const text = (description: string) => ({ description })
		const row = (description: string) => ({ description, fields: { id: text('The id.') } })
		const both = (description: string) => ({ description, fields: { id: text('The id.'), width: text('The width.') } })
		/** The problems that `--check` reports for these docs of the Methods and Events of one plugin, and what became of them. */
		function document(ir: SystemIr, methods: Record<string, object>, events: Record<string, object[]> = {}, typeDocs: Record<string, object> = {}, properties: Record<string, object> | null = null, config: object | null = null, others: readonly object[] = []) {
			const copy = structuredClone(ir)
			applyPluginDocs(copy, { plugins: [{
				type: 'Probe',
				capabilities: ir.plugins[0]!.capabilities,
				slots: null,
				state: null,
				properties: null,
				events: null,
				docs: {
					description: 'A probe.',
					config,
					slots: null,
					state: null,
					properties,
					watchers: null,
					reasons: null,
					types: typeDocs,
					methods: Object.keys(methods).length === 0
						? null
						: Object.fromEntries(Object.entries(methods)
								.map(([name, docs]) => [name, { description: 'A Method.', ...docs }])),
					events: Object.keys(events).length === 0
						? null
						: Object.fromEntries(Object.entries(events)
								.map(([name, payload]) => [name, { description: 'An Event.', payload }])),
				},
			}, ...others] } as never)
			return { copy, problems: copy.docsIssues.map(({ kind, where }) => `${kind} ${where.replace('Probe: ', '')}`) }
		}

		it('take the docs of a rest parameter as Core does', () => {
			const ir = extractInterfaces(`{ methods: { ${[
				'add: (...rows: Row[]) => void',
				'tag: (name: string, ...tags: string[]) => void',
				'pair: (...both: [first: string, second?: Row]) => void',
				'named: (...rows: Rows) => void',
				'list: (...rows: List) => void',
				'late: (level?: Row, ...rest: Column[]) => void',
				'first: (...args: [...rest: string[], last: number]) => void',
				'either: (...args: [a: string] | [b: number, c: Row]) => void',
				'mixed: (...args: [first: string, ...rest: (string | Row)[]]) => void',
			].join(', ')} } }`, types)
			expect(ir.plugins[0]!.methods.map(({ signature }) => signature))
				.toEqual([
					'add(...rows: Row[]): void',
					'tag(name: string, ...tags: string[]): void',
					'pair(first: string, second?: Row | undefined): void',
					'named(...rows: Rows): void',
					'list(...rows: List): void',
					'late(level?: Row | undefined, ...rest: Column[]): void',
					'first(...rest: string[], last: number): void',
					'either(...args: [a: string] | [b: number, c: Row]): void',
					'mixed(first: string, ...rest: (string | Row)[]): void',
				])
			const params = (docs: Record<string, object[]>) => Object.fromEntries(Object.entries(docs)
				.map(([name, entries]) => [name, { params: entries }]))
			const { copy, problems } = document(ir, params({
				add: [row('A row.'), row('Another row.')],
				tag: [text('The name.'), text('The first tag.'), text('Another tag.'), text('Another tag.')],
				pair: [text('The first.'), row('The second.')],
				named: [row('A row.')],
				list: [row('A row.')],
				late: [both('A level or a column.')],
				first: [text('A value.'), text('Another.'), text('The last one.')],
				either: [text('The first.'), row('A row.')],
				mixed: [text('The first.'), row('A row or a text.')],
			}))
			expect(problems)
				.toEqual([])
			expect(copy.plugins[0]!.methods.map(method => method.params.map(({ doc }) => doc)))
				.toEqual([
					['A row.\n\nAnother row.'],
					['The name.', 'The first tag.\n\nAnother tag.'],
					['The first.', 'The second.'],
					['A row.'],
					['A row.'],
					['A level or a column.', ''],
					['A value.\n\nAnother.', 'The last one.'],
					['The first.\n\nA row.'],
					['The first.', 'A row or a text.'],
				])
			expect(generateFiles(copy)['skills/system-renderer-implementation/references/probe.md'])
				.toContain('- `...tags: string[]`: The first tag.')
			expect(copy.types.Row!.shape)
				.toMatchObject({ properties: [{ doc: { summary: 'The id.' } }] })
			expect(document(ir, params({
				add: [],
				tag: [text('The name.')],
				pair: [text('The first.'), row('The second.'), text('A third.')],
				named: [row('A row.'), { description: 'Another.', fields: { key: text('A key.') } }],
				list: [row('A row.')],
				late: [{ description: 'A level.', fields: { ...both('').fields, key: text('A key.') } }],
				first: [text('A value.')],
				either: [text('The first.')],
				mixed: [text('The first.'), row('A row or a text.')],
			})).problems)
				.toEqual([
					'missing-doc methods.add.params.0',
					'missing-doc methods.tag.params.1',
					'name-mismatch methods.pair.params',
					'name-mismatch methods.named.params.1.fields.key',
					'name-mismatch methods.late.params.0.fields.key',
				])
		}, 120_000)

		/** The text of every field in the shapes of the plugin's members and of the named types. */
		const fieldTexts = (ir: SystemIr): string[] => {
			const texts: string[] = []
			JSON.stringify([ir.plugins, ir.types], (key, value) => {
				if (key === 'properties' && Array.isArray(value)) {
					texts.push(...value.map(property => property.doc?.summary)
						.filter(Boolean))
				}
				return value
			})
			return [...new Set(texts)].sort()
		}
		const width = (description: string) => ({ description, fields: { width: text('The width.') } })

		it('take the docs of a rest parameter whose type is a union of tuples, also under a name, and show every text', () => {
			const ir = extractInterfaces(`{ methods: { ${[
				'named: (...args: Args) => void',
				'both: (...args: [row: Row] | [row: Row, column: Column]) => void',
				'late: (level?: Row, ...rest: Column[]) => void',
				'none: (...args: [] | [reason: string]) => void',
				'more: (name: string, ...args: [] | [reason: string]) => void',
				'deep: (...args: [move: { to: { x: number } }] | [move: { to: { from: number } }]) => void',
				'open: (at?: { place: string }, ...rest: any[]) => void',
			].join(', ')} } }`, [...types, 'type Args = [row: Row] | [column: Column]'])
			const { copy, problems } = document(ir, {
				named: { params: [row('A row.')] },
				both: { params: [row('A row.'), width('A column.')] },
				late: { params: [both('A level or a column.')] },
				none: {},
				more: { params: [text('The name.')] },
				deep: { params: [{ description: 'A move.', fields: { to: { description: 'Where to.', fields: { x: text('Across.') } } } }] },
				open: { params: [text('Anything.')] },
			})
			expect(problems)
				.toEqual([])
			expect(fieldTexts(copy))
				.toEqual(['Across.', 'The id.', 'The width.', 'Where to.'])
			expect(document(ir, { none: { params: [text('Why.')] }, more: {} }).problems.filter(problem => /none|more/.test(problem)))
				.toEqual(['missing-doc methods.more.params.0'])
		}, 120_000)

		it('join what several entries of a rest parameter say about a field, and take type docs that one of them names', () => {
			const ir = extractInterfaces('{ methods: { add: (...rows: { id: string }[]) => void, put: (label?: string, ...rest: Either[]) => void } }', [...types, 'type Either = Row | Column'])
			const { copy, problems } = document(ir, {
				add: { params: [row('First.'), { description: 'Then.', fields: { id: text('Another id.') } }] },
				put: { params: [{ description: 'A label or a value.', ref: 'Either' }] },
			}, {}, { Either: { description: 'Either.', fields: { id: text('Of a row.'), width: text('Of a column.') } } })
			expect(problems)
				.toEqual([])
			expect(copy.plugins[0]!.methods[0]!.params[0]!.shape)
				.toMatchObject({ items: { properties: [{ doc: { summary: 'The id.', remarks: 'Another id.' } }] } })
			expect(fieldTexts(copy))
				.toEqual(expect.arrayContaining(['Of a column.', 'Of a row.']))
		}, 120_000)

		it('of one tuple of several do not contradict the whole docs of a type at another place, unless a text differs', () => {
			const ir = extractInterfaces('{ methods: { put: (row: Wide) => void }, events: { moved: [at: Row] | [at: Wide] } }', [...types, 'interface Wide { id: string, more: string }'])
			const put = { params: [{ description: 'A row.', fields: { id: text('The id.'), more: text('More.') } }] }
			const { copy, problems } = document(ir, { put }, { moved: [row('Where.')] })
			expect([problems, fieldTexts(copy)])
				.toEqual([[], ['More.', 'The id.']])
			expect(document(ir, { put }, { moved: [{ description: 'Where.', fields: { id: text('Another id.') } }] }).problems)
				.toEqual(['docs-conflict events.moved.payload.0'])
			// Type docs that name one of the types there are about that one.
			expect(document(ir, { put }, { moved: [{ description: 'Where.', ref: 'Row' }] }, { Row: row('A row.') }).problems)
				.toEqual([])
		}, 120_000)

		it('of a generic Method are those of what its type parameter extends', () => {
			const ir = extractInterfaces('{ methods: { keep: <T extends Row>(row: T, ...others: T[]) => T, any: <T>(value: T) => void } }', types)
			expect(ir.plugins[0]!.methods.map(({ params, returnShape }) => [...params.map(({ shape }) => shape), returnShape]))
				.toEqual([
					[{ kind: 'ref', name: 'Row' }, { kind: 'array', items: { kind: 'ref', name: 'Row' } }, { kind: 'ref', name: 'Row' }],
					[{ kind: 'unknown' }, { kind: 'unknown' }],
				])
			expect(document(ir, { keep: { params: [row('A row.'), row('Others.')], returns: row('The row.') }, any: { params: [text('A value.')] } }).problems)
				.toEqual([])
		}, 120_000)

		it('reach a type behind an alias that adds nothing to it', () => {
			const ir = extractInterfaces('{ properties: { a: MaybeRow, b: (MaybeRow | null)[], c: Two } }', [...types, 'type MaybeRow = Row | undefined', 'type Columns = Column[]', 'type Two = Columns & { readonly length: 2 }'])
			expect(Object.keys(ir.types))
				.not.toContain('MaybeRow')
			const { copy, problems } = document(ir, {}, {}, {}, { a: row('A.'), b: { description: 'B.', items: { fields: { id: text('The id.') } } }, c: { description: 'C.', items: { fields: { width: text('The width.') } } } })
			expect([problems, fieldTexts(copy)])
				.toEqual([[], expect.arrayContaining(['The id.', 'The width.'])])
		}, 120_000)

		it('of a dictionary with fixed keys describe any value of it, and those of an enum object its names', () => {
			const ir = extractInterfaces('{ properties: { wide: { row: Row & { more: string }, [key: string]: Row }, open: { row: { more: string }, [key: string]: any }, levels: typeof Level } }', [...types, 'enum Level { Low, High }'])
			const docs = {
				wide: { description: 'Wide.', values: { fields: { id: text('The id.') } } },
				open: { description: 'Open.', values: text('Any value.') },
				levels: { description: 'Levels.', fields: { Low: text('Low.'), High: text('High.') } },
			}
			expect(document(ir, {}, {}, {}, docs).problems)
				.toEqual([])
			expect(document(ir, {}, {}, {}, { ...docs, wide: { description: 'Wide.', values: { fields: { key: text('No such key.') } } } }).problems)
				.toEqual(expect.arrayContaining(['name-mismatch properties.wide.values.fields.key']))
		}, 120_000)

		it('of one tuple of several are about its own types, with the description of its items and the type docs that it names', () => {
			const ir = extractInterfaces(`{ methods: { ${[
				'put: (...args: [names: string[]] | [rows: Row[]]) => void',
				'at: (...args: [at: Row] | [at: Column]) => void',
			].join(', ')} }, events: { ${[
				'listed: [names: string[]] | [rows: Row[]]',
				'nested: [at: { x: Row }] | [at: { x: Column }]',
				'open: [at: Row] | [at: { label: string }]',
			].join(', ')} } }`, types)
			const names = { description: 'Names.', items: text('A name.') }
			const at = { description: 'Where.', ref: 'Row' }
			const { copy, problems } = document(ir, { put: { params: [names] }, at: { params: [at] } }, { listed: [names], nested: [{ description: 'A move.', fields: { x: at } }], open: [at] }, { Row: row('A row.') })
			expect([problems, copy.types.Row!.doc.summary, fieldTexts(copy)])
				.toEqual([[], 'A row.', ['The id.', 'Where.']])
			expect(document(ir, { put: { params: [names] }, at: { params: [row('Where.')] } }, { listed: [names], nested: [{ description: 'A move.', fields: { x: row('Where.') } }], open: [row('Where.')] }).copy.types.Row!.doc.summary)
				.toBe('')
			// Of none of them.
			expect(document(ir, { put: { params: [names] }, at: { params: [{ description: 'Where.', ref: 'Other' }] } }, { listed: [names], nested: [{ description: 'A move.', fields: { x: { description: 'Where.', ref: 'Other' } } }], open: [at] }, { Row: row('A row.'), Other: row('Another one.') }).problems)
				.toEqual(['name-mismatch methods.at.params.0.ref', 'name-mismatch events.nested.payload.0.fields.x.ref'])
		}, 120_000)

		it('of a rest parameter are each about the types that they name, also of types that refer to themselves', () => {
			const own = ['children', 'before', 'after', 'header', 'footer', 'aside']
			const fieldsOf = (type: string) => `interface ${type} { label: string, ${own.map(key => `${key}: ${type}[]`)
				.join(', ')} }`
			const treeOf = (type: string) => ({ description: `A ${type}.`, fields: { label: text(`The label of a ${type}.`), ...Object.fromEntries(own.map(key => [key, { description: `The ${key} of a ${type}.`, items: { ref: type } }])) } })
			const ir = extractInterfaces(`{ methods: { ${[
				'open: (node?: Folder, ...more: Node[]) => void',
				'either: (...nodes: (Folder | Node)[]) => void',
				'tuples: (...args: [at: Folder] | [name: string, at: Node]) => void',
			].join(', ')} } }`, [fieldsOf('Folder'), fieldsOf('Node')])
			const both = { params: [{ description: 'One.', ref: 'Folder' }, { description: 'More.', ref: 'Node' }] }
			const { copy, problems } = document(ir, { open: both, either: both, tuples: both }, {}, { Folder: treeOf('Folder'), Node: treeOf('Node') })
			expect(problems)
				.toEqual([])
			for (const name of ['Folder', 'Node']) {
				expect([copy.types[name]!.doc.summary, ...(copy.types[name]!.shape as any).properties.map((property: any) => property.doc.summary)])
					.toEqual([`A ${name}.`, `The label of a ${name}.`, ...own.map(key => `The ${key} of a ${name}.`)])
			}
			// Alone, with one entry for both parameters, and with two entries for three.
			const [open, one, three] = [`(node?: Folder, ...more: Node[]) => void`, `(node?: Folder, ...more: Node[]) => void`, `(node?: Folder, other?: Node, ...more: Leaf[]) => void`]
				.map((type, index) => {
					const params = index === 1 ? both.params.slice(0, 1) : both.params
					return document(extractInterfaces(`{ methods: { open: ${type} } }`, [fieldsOf('Folder'), fieldsOf('Node'), fieldsOf('Leaf')]), { open: { params } }, {}, { Folder: treeOf('Folder'), Node: treeOf('Node') })
				})
			expect([open!.problems, one!.problems, three!.problems])
				.toEqual([[], [], []])
			expect([open!.copy.types.Folder!.doc.summary, open!.copy.types.Node!.doc.summary])
				.toEqual(['A Folder.', 'A Node.'])
			const plain = document(extractInterfaces('{ methods: { open: (row?: Row, ...more: Column[]) => void } }', types), { open: { params: [{ description: 'One.', ref: 'Row' }, { description: 'More.', ref: 'Column' }] } }, {}, { Row: row('A row.'), Column: { description: 'A column.', fields: { width: text('The width.') } } })
			expect([plain.problems, plain.copy.types.Row!.doc.summary, plain.copy.types.Column!.doc.summary])
				.toEqual([[], 'A row.', 'A column.'])
		}, 120_000)

		it('of a union of types that refer to themselves are those of its members', () => {
			const ir = extractInterfaces('{ methods: { open: (entry: Entry) => void, add: (folder: Folder) => void, list: (cards: Card[]) => void } }', [
				'interface Folder { label: string, children: Folder[] }',
				'interface Panel { title: string, children: Panel[] }',
				'type Entry = Folder | Panel',
				'interface Front { label: string, one: Front, others: Back[] }',
				'interface Back { label: string, one: Back, others: Front[] }',
				'type Card = Front | Back',
			])
			const typeDocs = {
				Entry: { description: 'An entry.', fields: { label: text('The label.'), title: text('The title.'), children: { description: 'What is in it.', items: { ref: 'Entry' } } } },
				Folder: { description: 'A folder.', fields: { label: text('The label.'), children: { description: 'What is in it.', items: { ref: 'Folder' } } } },
				Card: { description: 'A card.', fields: { label: text('The label.'), one: { description: 'One like it.', ref: 'Card' }, others: { description: 'The others.', items: { ref: 'Card' } } } },
			}
			const methods = (entry: string, folder: string) => ({ open: { params: [{ description: 'It.', ref: entry }] }, add: { params: [{ description: 'It.', ref: folder }] }, list: { params: [{ description: 'Cards.', items: { ref: 'Card' } }] } })
			const { copy, problems } = document(ir, methods('Entry', 'Folder'), {}, typeDocs)
			expect(problems)
				.toEqual([])
			expect(Object.fromEntries(Object.entries(copy.types)
				.map(([name, { doc, shape }]) => [name, [doc.summary, ...(shape.kind === 'object' ? shape.properties.map(property => property.doc.summary) : [])]])))
				.toEqual({
					Entry: ['An entry.'],
					Folder: ['A folder.', 'The label.', 'What is in it.'],
					Panel: ['', 'The title.', 'What is in it.'],
					Card: ['A card.'],
					Front: ['', 'The label.', 'One like it.', 'The others.'],
					Back: ['', 'The label.', 'One like it.', 'The others.'],
				})
			expect(document(ir, methods('Entry', 'Folder'), {}, { ...typeDocs, Folder: { ...typeDocs.Folder, fields: { ...typeDocs.Folder.fields, label: text('Another label.') } } }).problems)
				.toEqual(['docs-conflict types.Entry'])
		}, 120_000)

		it('of one tuple of several contradict the whole docs of a type where a text in a list or a dictionary differs', () => {
			const ir = extractInterfaces('{ methods: { put: (sheet: Sheet) => void }, events: { moved: [] | [sheet: Sheet] } }', ['interface Sheet { rows: { id: string }[], byName: Record<string, { id: string }> }'])
			const sheet = (inList: string, inDictionary: string) => ({ description: 'A sheet.', fields: { rows: { description: 'Rows.', items: { fields: { id: text(inList) } } }, byName: { description: 'By name.', values: { fields: { id: text(inDictionary) } } } } })
			const problemsOf = (inList: string, inDictionary: string) => document(ir, { put: { params: [sheet('The id.', 'The id.')] } }, { moved: [sheet(inList, inDictionary)] }).problems
			expect([problemsOf('The id.', 'The id.'), problemsOf('Another id.', 'The id.'), problemsOf('The id.', 'Another id.')])
				.toEqual([[], ['docs-conflict events.moved.payload.0'], ['docs-conflict events.moved.payload.0']])
		}, 120_000)

		it('of a value that can also be a named literal, or `unknown`, are those that Core asks for', () => {
			const ir = extractInterfaces(`{ properties: { ${[
				'tone: Tone | Row',
				'cells: { cell: Tone | Row | null }[]',
				'either: { kind: \'row\', value: Row } | { kind: \'raw\', value: unknown }',
				'list: Row[] | unknown[]',
				'main: { main: Wide, [key: string]: Row }',
			].join(', ')} } }`, [...types, 'type Tone = \'info\' | \'warn\'', 'interface Wide { id: string, more: string }'])
			const docs = {
				tone: { description: 'A tone or a row.', ref: 'Row' },
				cells: { description: 'Cells.', items: { fields: { cell: { description: 'A cell.', ref: 'Row' } } } },
				either: { description: 'Either.', fields: { kind: text('Which.'), value: text('The value.') } },
				list: { description: 'A list.', items: text('An item.') },
				main: { description: 'By name.', values: { ref: 'Row' } },
			}
			const { copy, problems } = document(ir, {}, {}, { Row: row('A row.') }, docs)
			expect([problems, copy.types.Tone!.doc.summary])
				.toEqual([[], ''])
			expect(document(ir, {}, {}, { Column: { description: 'A column.', fields: { width: text('The width.') } } }, { ...docs, tone: { description: 'A tone or a row.', ref: 'Column' }, cells: { description: 'Cells.', items: { fields: { cell: row('A cell.') } } }, main: { description: 'By name.', values: row('A row.') } }).problems)
				.toEqual(expect.arrayContaining(['name-mismatch properties.tone.ref']))
		}, 120_000)

		it('of a type that is mapped over the type parameter of a generic Method are not checked', () => {
			const ir = extractInterfaces(`{ methods: { ${[
				'patch: <T extends Row | Column>(patch: Partial<T>) => void',
				'freeze: <T extends { kind: \'a\', id: string } | { kind: \'b\', at: number }>(item: Readonly<T>) => void',
				'record: <K extends \'a\' | \'b\'>(rows: Record<K, Row>) => void',
				'own: <K extends \'a\' | \'b\'>(rows: { [P in K]: Row }) => void',
				'known: <T extends Row>(patch: Partial<T>) => void',
			].join(', ')} } }`, types)
			expect(ir.plugins[0]!.methods.map(({ params }) => params[0]!.shape.kind))
				.toEqual(['unknown', 'unknown', 'unknown', 'unknown', 'object'])
			const rows = { params: [{ description: 'Rows.', fields: { a: row('First.'), b: row('Second.') } }] }
			expect(document(ir, {
				patch: { params: [both('A patch.')] },
				freeze: { params: [{ description: 'An item.', fields: { kind: text('Which.'), id: text('The id.'), at: text('Where.') } }] },
				record: rows,
				own: rows,
				known: { params: [row('A patch.')] },
			}).problems)
				.toEqual([])
		}, 120_000)

		it('that lack fields keep the reference to a type whose entry says the same, and are read with the type docs of their own plugin', () => {
			const inline = extractInterfaces('{ config: { raw: { rows: { main: Wide, [key: string]: Row }, wide: Wide }, resolved: { wide: Wide } } }', [...types, 'interface Wide { id: string, more: string }'])
			const wide = { description: 'Wide.', fields: { id: text('The id.'), more: text('More.') } }
			const config = (id: string) => ({ description: 'A config.', raw: { fields: { rows: { description: 'Rows.', values: { fields: { id: text(id) } } }, wide } }, resolved: { fields: { wide } } })
			const mainOf = (ir: SystemIr): any => (ir.plugins[0]!.config!.rawShape as any).properties[0].shape.properties[0].shape
			const same = document(inline, {}, {}, {}, null, config('The id.'))
			expect([same.problems, mainOf(same.copy)])
				.toEqual([[], { kind: 'ref', name: 'Wide' }])
			const other = document(inline, {}, {}, {}, null, config('Another id.'))
			expect([other.problems, mainOf(other.copy).properties.map((property: any) => property.doc.summary)])
				.toEqual([[], ['Another id.', 'More.']])

			const ir = extractInterfaces('{ events: { moved: [at: Outer] | [at: Slim] } }', ['interface Inner { x: number }', 'interface Outer { a: string, inner: Inner }', 'interface Slim { a: string }'])
			ir.plugins.push({ ...structuredClone(ir.plugins[0]!), type: 'Other' })
			const others = (payload: object, typeDocs: object) => [{ type: 'Other', docs: { description: 'Another one.', config: null, slots: null, state: null, properties: null, methods: null, watchers: null, reasons: null, types: typeDocs, events: { moved: { description: 'An Event.', payload: [payload] } } } }]
			const slim = { description: 'Where.', fields: { a: text('The a.') } }
			const outer = { description: 'Where.', fields: { a: text('The a.'), inner: { description: 'The inner.', ref: 'Inner' } } }
			const { copy, problems } = document(ir, {}, { moved: [slim] }, {}, null, null, others(outer, { Inner: { description: 'An inner.', fields: { x: text('The x.') } } }))
			expect([problems, copy.types.Inner!.doc.summary, fieldTexts(copy)])
				.toEqual([[], 'An inner.', ['The a.', 'The inner.', 'The x.']])
		}, 120_000)

		it('of a mapped type are checked where its type parameter has a type, also behind a generic interface', () => {
			const generic = [
				...types,
				'interface Change<T> { kind: string, set: { [K in keyof T]?: T[K] } }',
				'interface Standard<T> { set: Partial<T> }',
				'interface Holder<T> { it: { [K in keyof T]: T[K] } }',
				'type Styled<T extends Row | Column> = { over: { [K in keyof T]: T[K] | null } }',
			]
			const keysOf = (shape: any): string[] | string => shape.kind === 'object' ? shape.properties.map(({ name }: { name: string }) => name) : shape.kind
			const inner = (shape: any) => keysOf(shape.properties.at(-1).shape)
			const concrete = extractInterfaces('{ properties: { a: Change<Both>, b: Standard<Both>, c: Holder<Both>, d: Styled<Both> } }', [...generic, 'interface Both { id: string, width: number }'])
			expect(concrete.plugins[0]!.properties.map(({ shape }) => inner(shape.kind === 'ref' ? concrete.types[shape.name]!.shape : shape)))
				.toEqual([['id', 'width'], ['id', 'width'], ['id', 'width'], ['id', 'width']])
			const open = extractInterfaces(`{ methods: { ${[
				...['Change', 'Standard', 'Holder', 'Styled'].map(name => `${name.toLowerCase()}: <X extends Row | Column>(value: ${name}<X>) => void`),
				'ends: <X extends Row | Column>(value: Record<\'from\' | \'to\', X>) => void',
			].join(', ')} } }`, generic)
			expect(open.plugins[0]!.methods.map(({ params }) => params[0]!.shape)
				.map((shape, index) => index === 4 ? keysOf(shape) : inner(shape)))
				.toEqual(['unknown', 'unknown', 'unknown', 'unknown', ['from', 'to']])
		}, 120_000)

		it('of types that refer to themselves can be joined where one says in place what the other refers to', () => {
			const declarations = ['interface Folder { name: string, owner: User }', 'interface User { login: string, home: Folder }', 'interface Place { folder: Folder }']
			const user = (rest: object) => ({ login: text('The login.'), home: { description: 'The home.', ...rest } })
			const folder = (rest: object) => ({ name: text('Its name.'), owner: { description: 'Who owns it.', ...rest } })
			const typeDocs = {
				Folder: { description: 'A folder.', fields: folder({ fields: user({ ref: 'Folder' }) }) },
				User: { description: 'A user.', fields: user({ fields: folder({ ref: 'User' }) }) },
				Place: { description: 'A place.', fields: { folder: { description: 'The folder.', ref: 'Folder' } } },
			}
			const texts = ['Its name.', 'The home.', 'The login.', 'Who owns it.']
			const both = [{ description: 'One.', ref: 'Folder' }, { description: 'More.', ref: 'User' }]
			for (const entries of [both, both.toReversed()]) {
				const rest = document(extractInterfaces('{ methods: { open: (...nodes: (Folder | User)[]) => void } }', declarations), { open: { params: entries } }, {}, typeDocs)
				expect([rest.problems, fieldTexts(rest.copy)])
					.toEqual([[], texts])
			}
			// The docs of the values beside the entry of `Place`.
			const values = document(
				extractInterfaces('{ config: { raw: { place: Place }, resolved: { first: Place, [key: string]: Place } } }', declarations),
				{},
				{},
				typeDocs,
				null,
				{ description: 'A config.', raw: { fields: { place: { description: 'A place.', ref: 'Place' } } }, resolved: { values: { fields: { folder: { description: 'The folder.', fields: folder({ ref: 'User' }) } } } } },
			)
			expect([values.problems, fieldTexts(values.copy)])
				.toEqual([[], ['A place.', 'Its name.', 'The folder.', ...texts.slice(1)]])
		}, 120_000)

		it('of types with many references to the next one are joined in a time that does not grow with the paths', () => {
			const depth = 40
			const indexes = Array.from({ length: depth }, (_, index) => index)
			const declarations = [
				...['A', 'B'].flatMap(name => [...indexes.map(index => `interface ${name}${index} { left?: ${name}${index + 1}, right?: ${name}${index + 1} }`), `interface ${name}${depth} { end: string }`]),
				...[...indexes, depth].map(index => `type Either${index} = A${index} | B${index}`),
			]
			const node = (ref: string) => ({ description: 'A node.', fields: { left: { description: 'Left.', ref }, right: { description: 'Right.', ref } } })
			const typeDocs = Object.fromEntries(['A', 'Either'].flatMap(name => [
				...indexes.map((index): [string, object] => [`${name}${index}`, node(`${name}${index + 1}`)]),
				[`${name}${depth}`, { description: 'A node.', fields: { end: text('The end.') } }],
			]))
			const ir = extractInterfaces(`{ events: { a: [] | [node: A0], either: [] | [node: Either0] }, methods: { open: (...nodes: Either0[]) => void } }`, declarations)
			const { copy, problems } = document(ir, { open: { params: [node('A1'), node('Either1')] } }, { a: [node('A1')], either: [node('Either1')] }, typeDocs)
			expect([problems, fieldTexts(copy)])
				.toEqual([[], ['Left.', 'Right.', 'The end.']])
		}, 120_000)

		it('of a union document its members also where the types do not name it, or name a smaller one', () => {
			const cell = { description: 'A cell.', fields: { id: text('The id.'), width: text('The width.') } }
			const cells = [...types, 'type Cell = Row | Column', 'interface Tree { label: string, children: Tree[] }', 'interface Pane { title: string, parent?: Entry, children: Pane[] }', 'type Entry = Tree | Pane', 'type Leaf = Row | Column', 'interface Group { content: Block[] }', 'interface Figure { content: Leaf[] }', 'type Block = Group | Figure | Row | Column']
			const at = (interfaces: string) => extractInterfaces(interfaces, cells)
			const entry = { description: 'An entry.', fields: { label: text('The label.'), title: text('The title.'), parent: { description: 'The parent.', ref: 'Entry' }, children: { description: 'The children.', items: { ref: 'Entry' } } } }
			const entryTexts = ['The children.', 'The label.', 'The parent.', 'The title.']
			// `Cell` is no type of the first ones, and `Entry` only one of a member.
			const unnamed = document(at('{ properties: { cell: Row | Column, list: Row[] | Column[], pair: [from: Row, to: Column] } }'), {}, {}, { Cell: cell }, {
				cell: { description: 'It.', ref: 'Cell' },
				list: { description: 'Them.', items: { ref: 'Cell' } },
				pair: { description: 'Both.', items: { ref: 'Cell' } },
			})
			expect([unnamed.problems, fieldTexts(unnamed.copy)])
				.toEqual([[], ['Both.', 'It.', 'The id.', 'The width.', 'Them.']])
			const wrong = document(at('{ properties: { cell: Row | Column } }'), {}, {}, { Cell: { ...cell, fields: { ...cell.fields, wide: text('Wide.') } } }, { cell: { description: 'It.', ref: 'Cell' } })
			expect(wrong.problems)
				.toEqual(['name-mismatch types.Cell.fields.wide'])
			// Beside one of its members.
			const beside = document(at('{ properties: { cell: Cell, span: [from: Row, to: Cell] }, events: { opened: [cell: Row | Column] | [options: { deep: boolean }, at: number] } }'), {}, { opened: [{ description: 'It.', ref: 'Cell' }] }, { Cell: cell, Row: row('A row.') }, {
				cell: { description: 'It.', ref: 'Cell' },
				span: { description: 'Both.', items: { ref: 'Cell' } },
			})
			expect(beside.problems)
				.toEqual([])
			// A smaller union inside it.
			const block = document(at('{ properties: { block: Block } }'), {}, {}, { Block: { description: 'A block.', fields: { ...cell.fields, content: { description: 'What is in it.', items: { ref: 'Block' } } } } }, { block: { description: 'It.', ref: 'Block' } })
			expect([block.problems, fieldTexts(block.copy)])
				.toEqual([[], ['It.', 'The id.', 'The width.', 'What is in it.']])
			const parts = extractInterfaces('{ properties: { all: All, some: Some, other: Other, tone: Tone, whole: Whole } }', [...types, 'type Whole = Part | Column', 'type Part = Row | { deep: boolean }', 'type Tone = \'a\' | \'b\'', 'type Some = Row | { deep: boolean } | \'none\'', 'type Other = Row | { wide: boolean }', 'type All = Row | Column | { deep: boolean }'])
			const all = { description: 'It.', ref: 'All' }
			expect(document(parts, {}, {}, { All: { ...cell, fields: { ...cell.fields, deep: text('How deep.') } } }, { all, some: all, other: all, tone: all }).problems
				.filter(problem => problem.endsWith('.ref')))
				.toEqual(['name-mismatch properties.other.ref', 'name-mismatch properties.tone.ref'])
			expect(document(parts, {}, {}, { Whole: { ...cell, fields: { ...cell.fields, deep: text('How deep.') } } }, { whole: { description: 'It.', ref: 'Whole' }, some: { description: 'It.', ref: 'Whole' }, all: { description: null }, other: { description: null }, tone: { description: null } }).problems
				.filter(problem => !problem.startsWith('undocumented')))
				.toEqual([])
			expect(document(at('{ properties: { row: Row } }'), {}, {}, { Cell: cell }, { row: { description: 'It.', ref: 'Cell' } }).problems)
				.toEqual(expect.arrayContaining(['name-mismatch properties.row.ref']))
			// A member that holds the members of the union without its name.
			const kids = document(extractInterfaces('{ properties: { entry: Entry } }', ['interface Tree { label: string, children: (Tree | Pane | string)[] }', 'interface Pane { title: string }', 'type Entry = Tree | Pane']), {}, {}, { Entry: { description: 'An entry.', fields: { label: entry.fields.label, title: entry.fields.title, children: entry.fields.children } }, Tree: { description: 'A tree.', fields: { label: entry.fields.label, children: entry.fields.children } } }, { entry: { description: 'It.', ref: 'Entry' } })
			expect([kids.problems, fieldTexts(kids.copy)])
				.toEqual([[], ['It.', 'The children.', 'The label.', 'The title.']])
			// Docs that are joined with others keep what their members have from the union.
			for (const interfaces of ['{ events: { opened: [] | [entry: Tree | Pane] } }', '{ events: { opened: [] | [entry: Entry | string] } }', '{ events: { opened: [entry: Tree | Pane] | [name: string, at: number] } }']) {
				const { copy, problems } = document(at(interfaces), {}, { opened: [{ description: 'It.', ref: 'Entry' }] }, { Entry: entry })
				expect([problems, fieldTexts(copy)])
					.toEqual([[], entryTexts])
			}
			// Also with those of a plugin that has no type docs, whichever comes first.
			const ir = at('{ events: { opened: [] | [entry: Tree | Pane] } }')
			ir.plugins.push({ ...structuredClone(ir.plugins[0]!), type: 'Other' })
			const own = (label: string) => ({ description: 'It.', fields: { label: text(label), title: text('The title.') } })
			const other = (payload: object, typeDocs: object) => [{ type: 'Other', docs: { description: 'Another one.', config: null, slots: null, state: null, properties: null, methods: null, watchers: null, reasons: null, types: typeDocs, events: { opened: { description: 'An Event.', payload: [payload] } } } }]
			const byRef = { description: 'It.', ref: 'Entry' }
			for (const { copy, problems } of [
				document(ir, {}, { opened: [byRef] }, { Entry: entry }, null, null, other(own('The label.'), {})),
				document(ir, {}, { opened: [own('The label.')] }, {}, null, null, other(byRef, { Entry: entry })),
			]) {
				expect([problems, fieldTexts(copy)])
					.toEqual([[], entryTexts])
			}
			expect(document(ir, {}, { opened: [byRef] }, { Entry: entry }, null, null, other(own('Another label.'), {})).problems)
				.toEqual(['docs-conflict Other: events.opened.payload.0'])
		}, 120_000)

		it('of a union are about a member that has a copy with other docs in another union', () => {
			const declarations = [...types, 'type Cell = Row | Column', 'interface Slot { cell?: Row | null }', 'interface Box { cell: Cell }', 'type Place = Slot | Box']
			const ir = extractInterfaces('{ properties: { row: Row, cell: Cell, place: Place } }', declarations)
			const place = { description: 'A place.', fields: { cell: { description: 'What is there.', ref: 'Cell' } } }
			const cell = { description: 'A cell.', fields: { id: text('The id of the cell.'), width: text('The width.') } }
			for (const members of [['cell', 'place', 'row'], ['row', 'place', 'cell'], ['place', 'row', 'cell']]) {
				const docs: Record<string, object> = { row: { description: 'A row.', ref: 'Row' }, cell: { description: 'A cell.', ref: 'Cell' }, place: { description: 'A place.', ref: 'Place' } }
				const { problems } = document(ir, {}, {}, { Row: row('A row.'), Cell: cell, Place: place }, Object.fromEntries(members.map(name => [name, docs[name]!])))
				expect(problems)
					.toEqual([])
			}
		}, 120_000)

		it('that lack fields are completed by the entry with the type docs of its own plugin', () => {
			const ir = extractInterfaces('{ config: { raw: { place?: Place, places?: { first: Place, [key: string]: Base } }, resolved: {} } }', ['interface Base { name: string }', 'interface Folder { path: string }', 'interface Place { name: string, folder: Folder }'])
			ir.plugins.push({ ...structuredClone(ir.plugins[0]!), type: 'Other' })
			const place = { description: 'A place.', fields: { name: text('Its name.'), folder: { description: 'The folder.', ref: 'Folder' } } }
			const folder = { description: 'A folder.', fields: { path: text('Its path.') } }
			const first = { description: 'A config.', raw: { fields: { place, places: { description: null } } }, resolved: { description: null } }
			const other = { description: 'A config.', raw: { fields: { place: { description: null }, places: { description: 'By name.', values: { fields: { name: text('Another name.') } } } } }, resolved: { description: null } }
			const { copy, problems } = document(ir, {}, {}, { Folder: folder }, null, first, [{ type: 'Other', docs: { description: 'Another one.', config: other, slots: null, state: null, properties: null, methods: null, events: null, watchers: null, reasons: null, types: {} } }])
			expect(problems.filter(problem => !problem.startsWith('undocumented')))
				.toEqual([])
			const placeAt = (copy.plugins[1]!.config!.rawShape as any).properties[1].shape.properties[0].shape
			expect([placeAt.copyOf, placeAt.properties.map((property: any) => property.doc.summary), copy.types.Folder!.doc.summary])
				.toEqual(['Place', ['Another name.', 'The folder.'], 'A folder.'])
		}, 120_000)

		it('that lack fields conflict where one says something else in place than the type docs that the other refers to', () => {
			const ir = extractInterfaces('{ events: { a: [] | [shelf: Shelf], b: [] | [shelf: Shelf] } }', [...types, 'interface Shelf { main: Row }'])
			const shelf = (main: object) => [{ description: 'It.', fields: { main: { description: 'The main one.', ...main } } }]
			const problems = (id: string) => document(ir, {}, { a: shelf({ fields: { id: text(id) } }), b: shelf({ ref: 'Row' }) }, { Row: row('A row.') }).problems
			expect([problems('The id.'), problems('Another id.')])
				.toEqual([[], ['docs-conflict events.b.payload.0']])
		}, 120_000)

		it('that lack fields and are about a union are completed by its entry, with the type docs of its own plugin', () => {
			const ir = extractInterfaces('{ config: { raw: { place?: Place, places?: { first: Place, [key: string]: Base } }, resolved: {} } }', ['interface Base { name: string }', 'interface Folder { path: string }', 'interface Room { name: string, folder: Folder }', 'interface Hall { name: string, size: number }', 'type Place = Room | Hall'])
			ir.plugins.push({ ...structuredClone(ir.plugins[0]!), type: 'Other' })
			const place = { description: 'A place.', fields: { name: text('Its name.'), size: text('Its size.'), folder: { description: 'The folder.', ref: 'Folder' } } }
			const first = { description: 'A config.', raw: { fields: { place, places: { description: null } } }, resolved: { description: null } }
			const other = { description: 'A config.', raw: { fields: { place: { description: null }, places: { description: 'By name.', values: { fields: { name: text('Another name.') } } } } }, resolved: { description: null } }
			const { copy, problems } = document(ir, {}, {}, { Folder: { description: 'A folder.', fields: { path: text('Its path.') } } }, null, first, [{ type: 'Other', docs: { description: 'Another one.', config: other, slots: null, state: null, properties: null, methods: null, events: null, watchers: null, reasons: null, types: {} } }])
			expect([problems.filter(problem => !problem.startsWith('undocumented')), fieldTexts(copy)])
				.toEqual([[], ['A place.', 'Another name.', 'By name.', 'Its name.', 'Its path.', 'Its size.', 'The folder.']])
		}, 120_000)

		it('do not conflict where one of them says less about a type that refers to itself, in the same words', () => {
			const ir = extractInterfaces('{ properties: { a: Folder, b: Entry } }', ['interface Folder { label: string, target: Folder | null }', 'interface Link { target: Row }', 'interface Row { id: string }', 'type Entry = Folder | Link'])
			const folder = (label: string) => ({ label: text(label), target: { description: 'What it stands for.', ref: 'Folder' } })
			const entry = (label: string) => ({ description: 'An entry.', fields: { label: text('The label.'), target: { description: 'What it stands for.', fields: { ...folder(label), id: text('The id.') } } } })
			const problems = (label: string) => document(ir, {}, {}, { Folder: { description: 'A folder.', fields: folder('The label.') }, Entry: entry(label) }, { a: { description: 'A.', ref: 'Folder' }, b: { description: 'B.', ref: 'Entry' } }).problems
			expect([problems('The label.'), problems('Another label.')])
				.toEqual([[], ['docs-conflict types.Entry']])
		}, 120_000)

		it('do not conflict where one of them says less in the same words, in any order, and the fuller ones are shown', () => {
			const ir = extractInterfaces('{ properties: { a: Shelf, b: Shelf, c: Shelf } }', ['interface Shelf { tags: string[] }'])
			const less = { description: 'It.', fields: { tags: text('The tags.') } }
			const more = (tag: string) => ({ description: 'It.', fields: { tags: { ...text('The tags.'), items: text(tag) } } })
			const orders = [[less, less, more('One tag.')], [less, more('One tag.'), less], [more('One tag.'), less, less]]
			for (const [a, b, c] of orders) {
				const { copy, problems } = document(ir, {}, {}, {}, { a: a!, b: b!, c: c! })
				expect([problems, JSON.stringify(copy.types)
					.includes('One tag.')])
					.toEqual([[], true])
			}
			expect(document(ir, {}, {}, {}, { a: less, b: more('One tag.'), c: more('Another tag.') }).problems)
				.toEqual(['docs-conflict properties.c'])
			// A type that refers to itself has one entry for every place.
			const recursive = extractInterfaces('{ config: { raw: { a: Shelf, b: Shelf }, resolved: {} } }', ['interface Shelf { tags: string[], next: Shelf | null }'])
			const chained = (docs: { fields: object }) => ({ ...docs, fields: { ...docs.fields, next: text('The next one.') } })
			for (const [a, b] of [[less, more('One tag.')], [more('One tag.'), less]]) {
				const { copy, problems } = document(recursive, {}, {}, {}, null, { description: 'A config.', raw: { fields: { a: chained(a!), b: chained(b!) } }, resolved: { description: null } })
				expect([problems.filter(problem => !problem.startsWith('undocumented')), JSON.stringify(copy.types)
					.includes('One tag.')])
					.toEqual([[], true])
			}
			// Type docs are the entry also where another place says more.
			expect(document(ir, {}, {}, { Shelf: less }, { a: { description: 'It.', ref: 'Shelf' }, b: less, c: more('One tag.') }).problems)
				.toEqual(['docs-conflict properties.c'])
		}, 120_000)

		it('that lack fields are shown beside other docs of the type, or conflict with them where only one can be', () => {
			const problems = (payload: string, second: string) => {
				const ir = extractInterfaces(`{ config: { raw: { first: Row, second: Row }, resolved: {} }, events: { opened: ${payload} } }`, types)
				const { copy, problems } = document(ir, {}, { opened: [{ description: 'The row.', fields: { id: text('The id of the opened row.') } }] }, {}, null, { description: 'A config.', raw: { fields: { first: row('First.'), second: { description: 'Second.', fields: { id: text(second) } } } }, resolved: { description: null } })
				return [problems.filter(problem => !problem.startsWith('undocumented')), copy.types.Row!.shape.kind === 'object' && copy.types.Row!.shape.properties[0]!.doc.summary]
			}
			for (const payload of ['[row: Row]', '[] | [row: Row]']) {
				for (const second of ['The id of the second.', 'The id.']) {
					expect(problems(payload, second), payload)
						.toEqual([[], 'The id of the opened row.'])
				}
			}
			// What they leave out is from the others, where those agree.
			const cells = extractInterfaces('{ config: { raw: { first: Cell, second: Cell }, resolved: {} }, events: { opened: [] | [cell: Cell] } }', ['interface Cell { id: string, width: number }'])
			const cell = { ...text('A cell.'), fields: { id: text('The id.'), width: text('The width.') } }
			const filled = document(cells, {}, { opened: [{ ...text('The cell.'), fields: { id: text('The id of the opened cell.') } }] }, {}, null, { ...text('A config.'), raw: { fields: { first: cell, second: cell } }, resolved: { description: null } })
			expect([filled.problems.filter(problem => !problem.startsWith('undocumented')), (filled.copy.types.Cell!.shape as any).properties.map((property: any) => property.doc.summary)])
				.toEqual([[], ['The id of the opened cell.', 'The width.']])
			// Beside docs that cannot be kept apart from them, also where they only say more.
			const ir = extractInterfaces('{ properties: { shelf: Shelf }, events: { opened: [] | [shelf: Shelf] } }', ['interface Shelf { tags: string[] }'])
			const shelf = (items: object) => ({ ...text('It.'), fields: { tags: { ...text('The tags.'), ...items } } })
			const said = (property: object, event: object) => document(ir, {}, { opened: [shelf(event)] }, {}, { shelf: shelf(property) }).problems
			expect([said({}, { items: text('One tag.') }), said({ items: text('One tag.') }, {}), said({ items: text('A tag.') }, { items: text('One tag.') })])
				.toEqual([[], [], ['docs-conflict events.opened.payload.0']])
		}, 120_000)

		it('that lack fields hide neither what another one says nor a conflict of others', () => {
			const ir = extractInterfaces('{ config: { raw: { first: Shelf, second: Shelf }, resolved: {} }, properties: { a: Shelf, b: Shelf }, events: { c: [] | [shelf: Shelf], d: [] | [shelf: Shelf] } }', ['interface Shelf { tags: string[], names: string[], notes: string[] }'])
			const said = (tags: string | null, names: string | null, notes: string | null, id = '') => ({ ...text('It.'), fields: Object.fromEntries(Object.entries({ tags, names, notes })
				.map(([key, items]) => [key, { ...text(`The ${key}${id}.`), ...(items === null ? {} : { items: text(items) }) }])) })
			const run = (properties: Record<string, object> | null, events: Record<string, object[]>, raw: object | null = null) => {
				const { copy, problems } = document(ir, {}, events, {}, properties, raw && { description: 'A config.', raw: { fields: raw }, resolved: { description: null } })
				return [problems.filter(problem => problem.startsWith('docs-conflict')), ['One tag.', 'One name.', 'One note.'].filter(one => JSON.stringify(copy.types)
					.includes(one))]
			}
			const [tags, names, both] = [said('One tag.', null, null), said(null, 'One name.', null), said('One tag.', null, 'One note.')]
			expect([run({ a: tags, b: names }, { c: [both] })[0], run({ a: names, b: tags }, { c: [both] })[0]])
				.toEqual([['docs-conflict properties.b'], ['docs-conflict properties.b']])
			expect([run({ a: tags, b: tags }, { c: [both] }), run({ a: said(null, null, null), b: tags }, { c: [both], d: [names] })])
				.toEqual([[[], ['One tag.', 'One note.']], [[], ['One tag.', 'One name.', 'One note.']]])
			// Also beside configs that differ, which keep their own words.
			const raw = { first: said(null, null, null, ' of the first'), second: said(null, null, null, ' of the second') }
			for (const events of [{ c: [tags], d: [names] }, { c: [names], d: [tags] }]) {
				expect(run(null, events, raw))
					.toEqual([[], ['One tag.', 'One name.']])
			}
		}, 120_000)

		it('count the type docs that they refer to where another place says the same without them', () => {
			const ir = extractInterfaces('{ properties: { a: Line, b: Line } }', ['interface Cell { id: string }', 'interface Line { cell: Cell }'])
			const cell = { description: 'A cell of the table.', fields: { id: text('The id.') } }
			const [inline, ref] = [{ fields: cell.fields }, { ref: 'Cell' }].map(rest => ({ ...text('It.'), fields: { cell: { ...text('The cell.'), ...rest } } }))
			for (const [a, b] of [[inline!, ref!], [ref!, inline!]]) {
				const { copy, problems } = document(ir, {}, {}, { Cell: cell }, { a: a!, b: b! })
				expect([problems, copy.types.Cell!.doc.summary])
					.toEqual([[], 'A cell of the table.'])
			}
		}, 120_000)

		it('count the type docs that they refer to where a copy joins them with those of the entry', () => {
			const ir = extractInterfaces('{ config: { raw: { whole: Outer, held: { outer: Outer } | { outer: unknown, id: string } }, resolved: {} } }', ['interface Inner { tags: string[] }', 'interface Outer { name: string, inner: Inner }'])
			const inner = (items: object) => ({ fields: { tags: { ...text('The tags.'), ...items } } })
			const typeDocs = { Inner: { description: 'What is inside.', ...inner({}) }, Outer: { description: 'What is outside.', fields: { name: text('The name.'), inner: { ...text('The inner one.'), ...inner({ items: text('One tag.') }) } } } }
			const held = { ...text('It.'), fields: { id: text('The id.'), outer: { ...text('The outer one.'), fields: { name: text('Its name here.'), inner: { ...text('The inner one.'), ref: 'Inner' } } } } }
			const { copy, problems } = document(ir, {}, {}, typeDocs, null, { description: 'A config.', raw: { fields: { whole: { ...text('It.'), ref: 'Outer' }, held } }, resolved: { description: null } })
			expect([problems.filter(problem => !problem.startsWith('undocumented')), copy.types.Inner!.doc.summary, JSON.stringify(copy.plugins)
				.includes('Its name here.')])
				.toEqual([[], 'What is inside.', true])
		}, 120_000)

		it('of a recursive type say as much in whatever order the types are reached', () => {
			const types = ['interface Leaf { tags: string[], next: Both | null }', 'interface Cell { id: string }', 'type Both = Leaf | Cell']
			const next = { ...text('The next.'), ref: 'Both' }
			const typeDocs = { Both: { description: 'A both.', fields: { id: text('The id.'), tags: { ...text('The tags.'), items: text('One tag.') }, next } } }
			const leaf = { ...text('It.'), fields: { tags: text('The tags.'), next } }
			const both = { ...text('It.'), ref: 'Both' }
			const shownIn = ({ copy, problems }: ReturnType<typeof document>) => [problems, JSON.stringify(copy.types.Leaf)
				.includes('One tag.')]
			for (const [members, docs] of [['leaf: Leaf, both: Both', { leaf, both }], ['both: Both, leaf: Leaf', { both, leaf }]] as const) {
				expect(shownIn(document(extractInterfaces(`{ properties: { ${members} } }`, types), {}, {}, typeDocs, docs)))
					.toEqual([[], true])
			}
			const [part, full] = [[{ ...text('It.'), fields: { id: text('The id.') } }], [both]]
			for (const [members, events] of [['part: [x: Cell] | [x: Leaf, at: number], full: [x: Both]', { part, full }], ['full: [x: Both], part: [x: Cell] | [x: Leaf, at: number]', { full, part }]] as const) {
				expect(shownIn(document(extractInterfaces(`{ events: { ${members} } }`, types), {}, events as never, typeDocs)))
					.toEqual([[], true])
			}
			// Other words are a conflict in both orders.
			const other = { ...leaf, fields: { ...leaf.fields, tags: text('Its tags.') } }
			for (const [members, docs] of [['leaf: Leaf, both: Both', { leaf: other, both }], ['both: Both, leaf: Leaf', { both, leaf: other }]] as const) {
				expect(document(extractInterfaces(`{ properties: { ${members} } }`, types), {}, {}, typeDocs, docs).problems.map(problem => problem.split(' ')[0]))
					.toEqual(['docs-conflict'])
			}
		}, 120_000)

		it('of a recursive type that write out several of its fields come to an end, and are named by a path that they have', () => {
			const either = 'Text | Group | null'
			const types = [`interface Text { text: string, next: ${either}, prev: ${either}, down: ${either} }`, `interface Group { title: string, next: ${either}, prev: ${either}, down: ${either} }`]
			const node = { ref: 'Node' }
			const fields = (below: object) => ({ text: text('The text.'), title: text('The title.'), next: { ...text('Next.'), ...below }, prev: { ...text('Before.'), ...below }, down: { ...text('Below.'), ...below } })
			const other = [{ type: 'Other', docs: { description: 'Another one.', config: null, slots: null, state: null, properties: null, methods: null, watchers: null, reasons: null, types: {}, events: { opened: { description: 'An Event.', payload: [{ ...text('It.'), fields: { ...fields({}), text: text('Other words.') } }] } } } }]
			for (const below of [{ fields: fields(node) }, node]) {
				const typeDocs = { Node: { description: 'A node.', fields: fields(below) } }
				const ir = extractInterfaces('{ events: { opened: [] | [node: Text | Group] } }', types)
				expect(document(ir, {}, { opened: [{ ...text('It.'), ...node }] }, typeDocs).problems)
					.toEqual([])
				ir.plugins.push({ ...structuredClone(ir.plugins[0]!), type: 'Other' })
				const { problems } = document(ir, {}, { opened: [{ ...text('It.'), ...node }] }, typeDocs, null, null, other)
				expect(problems.length)
					.toBeGreaterThan(0)
				expect(problems.filter(problem => /(?:\.fields\.\w+){4}/.test(problem)))
					.toEqual([])
			}
		}, 120_000)

		it('of a union are checked in the same way whether its type is elsewhere or not, and beside a list or a dictionary of texts', () => {
			const types = ['interface Text { text: string }', 'interface Picture { url: string }', 'type Block = Text | Picture | { divider: boolean }', 'type Names = string[]', 'interface Part { body: Text }', 'interface Panel { body: { main: Text } }', 'type Item = Part | Panel']
			const problemsOf = (members: string, typeDocs: Record<string, object>, docs: Record<string, object>) => document(extractInterfaces(`{ properties: { ${members} } }`, types), {}, {}, typeDocs, docs).problems
			const block = { ...text('It.'), ref: 'Block' }
			const typeDocs = { Block: { description: 'A block.', fields: { text: text('The text.'), url: text('The url.'), divider: text('Whether it divides.') } } }
			const written = 'out: Text | Picture | { divider: boolean }'
			expect([problemsOf(written, typeDocs, { out: block }), problemsOf(`${written}, block: Block`, typeDocs, { out: block, block })])
				.toEqual([[], []])
			const body = { ...text('What it holds.') }
			const main = { ...text('The main one.'), fields: { text: text('The text.') } }
			const below = { Body: { description: 'A body.', fields: { text: text('The text.'), main } }, Item: { description: 'An item.', fields: { body: { ...body, ref: 'Body' } } } }
			const inline = { ...text('It.'), fields: { body: { ...body, fields: { text: text('The text.'), main } } } }
			const item = { ...text('It.'), ref: 'Item' }
			for (const [members, docs] of [['a: Part | Panel, b: Item', { a: item, b: inline }], ['b: Item, a: Part | Panel', { b: inline, a: item }]] as const) {
				expect(problemsOf(members, below, docs))
					.toEqual([])
			}
			for (const type of ['Text | string[]', 'Text | Record<string, string>', 'Text | Names']) {
				const cells = (...names: string[]) => ({ Cells: { description: 'Cells.', fields: Object.fromEntries(names.map(name => [name, text('A field.')])) } })
				expect([type, problemsOf(`cell: ${type}`, cells('text'), { cell: { ...text('It.'), ref: 'Cells' } }), problemsOf(`cell: ${type}`, cells('text', 'wide'), { cell: { ...text('It.'), ref: 'Cells' } })])
					.toEqual([type, [], ['name-mismatch types.Cells.fields.wide']])
			}
		}, 120_000)

		it('of another name are reported also where docs are only compared with those of the type', () => {
			const types = ['interface Row { id: string }', 'interface Box { row: Row }']
			const fields = (ref: string) => ({ row: { ...text('Its row.'), ref } })
			for (const [first, second] of [['Row', 'Cell'], ['Cell', 'Row']] as const) {
				const properties = { first: { ...text('It.'), fields: fields(first) }, second: { ...text('It.'), fields: fields(second) } }
				const { problems } = document(extractInterfaces('{ properties: { first: Box, second: Box } }', types), {}, {}, { Row: row('A row.'), Cell: row('A row.') }, properties)
				expect([first, problems])
					.toEqual([first, [`name-mismatch properties.${first === 'Cell' ? 'first' : 'second'}.fields.row.ref`]])
			}
		}, 120_000)

		it('of another name are reported in any order beside a type of that name, and not for the fixed keys of a dictionary', () => {
			const types = ['interface Row { id: string }', 'interface Cell { id: string }', 'interface Box { item: Row | Cell }', 'interface Table { [name: string]: { id: string }, key: Cell }']
			const inline = { ...text('It.'), fields: { item: { ...text('The item.'), fields: { id: text('The id.') } } } }
			const byName = { ...text('It.'), fields: { item: { ...text('The item.'), ref: 'Row' } } }
			for (const [first, second] of [[inline, byName], [byName, inline]] as const) {
				const { problems } = document(extractInterfaces('{ properties: { first: Box, second: Box } }', types), {}, {}, { Row: row('A row.') }, { first, second })
				expect(problems)
					.toEqual([`name-mismatch properties.${first === byName ? 'first' : 'second'}.fields.item.ref`])
			}
			const table = { ...text('It.'), values: { ref: 'Row' } }
			expect(document(extractInterfaces('{ properties: { row: Row, first: Table, second: Table } }', types), {}, {}, { Row: row('A row.') }, { row: { ...text('It.'), ref: 'Row' }, first: table, second: table }).problems)
				.toEqual([])
		}, 120_000)

		it('of a type that refer to others are found where they are only compared, below a type that became a copy', () => {
			const types = ['interface Row { id: string }', 'interface Box { row: Row }', 'interface Shelf { box: Box }']
			const shelf = (by: object) => ({ ...text('It.'), fields: { box: { ...text('The box.'), fields: { row: { ...text('The row.'), ...by } } } } })
			const byName = shelf({ ref: 'Row' })
			const inline = shelf({ fields: { id: text('The id.') } })
			for (const [first, second] of [[inline, byName], [byName, inline]] as const) {
				const { copy, problems } = document(extractInterfaces('{ properties: { first: Shelf, second: Shelf, other: Row } }', types), {}, {}, { Row: row('A row.') }, { first, second, other: { ...text('It.'), fields: { id: text('Another id.') } } })
				expect([problems, copy.types.Row!.doc.summary])
					.toEqual([['docs-conflict properties.other'], 'A row.'])
			}
		}, 120_000)

		it('beside a value without a shape are shown, with descriptions of items and under another name', () => {
			const types = ['type Size = \'sm\' | \'lg\'', 'interface Row { id: string, sizes: Size[] }']
			for (const other of ['() => void', 'Date', 'unknown']) {
				const value = (type: string) => `{ op: 'in', value: ${type} } | { op: 'is', value: ${other} }`
				const ir = extractInterfaces(`{ properties: { list: ${value('Size[]')}, second: Filter, third: Filter } }`, [...types, `type Filter = ${value('Row')}`])
				const docsOf = (docs: object) => ({ ...text('It.'), fields: { op: text('Which.'), value: { ...text('The value.'), ...docs } } })
				const list = docsOf({ items: text('One size.') })
				const fields = { id: text('The id.'), sizes: { ...text('The sizes.'), items: text('One size.') } }
				for (const docs of [{ fields }, { ref: 'Cell' }]) {
					const { copy, problems } = document(ir, {}, {}, 'ref' in docs ? { Cell: { ...text('A cell.'), fields } } : {}, { list, second: docsOf(docs), third: docsOf(docs) })
					expect([other, docs, problems, copy.types.Size!.doc.summary, fieldTexts(copy)
						.includes('The id.')])
						.toEqual([other, docs, [], 'One size.', true])
				}
				// Also with the text in one place alone, below a named type, or in the docs of a type.
				for (const [docs, typeDocs] of [[docsOf({ fields }), {}], [{ ...text('It.'), ref: 'Filter' }, { Filter: { ...text('A filter.'), fields: { op: text('Which.'), value: { ...text('The value.'), fields } } } }]] as const) {
					const alone = document(extractInterfaces('{ properties: { second: Filter } }', [...types, `type Filter = ${value('Row')}`]), {}, {}, typeDocs, { second: docs })
					expect([other, alone.problems, alone.copy.types.Size!.doc.summary])
						.toEqual([other, [], 'One size.'])
				}
			}
		}, 120_000)

		it('of a type beside another one without a shape do not count as docs of it when they say nothing about it', () => {
			const types = ['type Names = string[]', 'interface Row { id: string }']
			const docs = { names: { ...text('The names.'), items: text('One name.') }, more: text('More names.'), cell: { ...text('The cell.'), items: { fields: { id: text('The id.') } } } }
			for (const other of ['boolean[]', 'Date[]', '(() => void)[]']) {
				const ir = extractInterfaces('{ properties: { all: All, row: Row } }', [...types, `interface All { names: Names, more: Names, cell: Names | Row[] | ${other} }`])
				const { copy, problems } = document(ir, {}, {}, { All: { ...text('It.'), fields: docs } }, { all: { ...text('It.'), ref: 'All' }, row: row('It.') })
				const all = copy.types.All!.shape
				expect([other, problems, copy.types.Names!.shape.kind === 'array' && copy.types.Names!.shape.itemsDoc?.summary, all.kind === 'object' && all.properties.slice(0, 2)
					.map(property => property.shape)])
					.toEqual([other, [], 'One name.', [{ kind: 'ref', name: 'Names' }, { kind: 'ref', name: 'Names' }]])
			}
		}, 120_000)

		it('beside a value without a shape are no reason to leave out what other docs of the type miss, in any order', () => {
			const types = ['interface RowCell { value: { id: string, size: string } }', 'interface RawCell { value: unknown }']
			const cell = { ...text('It.'), fields: { value: { ...text('The value.'), fields: { id: text('The id.') } } } }
			for (const [members, missing] of [
				['beside: RowCell | RawCell', []],
				['whole: RowCell, beside: RowCell | RawCell', ['missing-doc properties.whole.fields.value.fields.size']],
				['beside: RowCell | RawCell, whole: RowCell', ['missing-doc properties.whole.fields.value.fields.size']],
			] as const) {
				const { problems } = document(extractInterfaces(`{ properties: { ${members} } }`, types), {}, {}, {}, { beside: cell, ...(missing.length > 0 ? { whole: cell } : {}) })
				expect([members, problems])
					.toEqual([members, missing])
			}
			// Also where they are joined with those of one of several payloads.
			const joined = document(extractInterfaces('{ properties: { whole: RowCell }, events: { sent: [] | [beside: RowCell | RawCell] } }', [types[0]!.replace('size', 'color: string, size'), types[1]!]), {}, { sent: [{ ...text('It.'), fields: { value: { ...text('The value.'), fields: { color: text('The color.') } } } }] }, {}, { whole: cell })
			expect(joined.problems)
				.toEqual(['missing-doc properties.whole.fields.value.fields.size'])
		}, 120_000)

		it('beside a value without a shape are taken for a type without an object, for lists and dictionaries, and for a rest parameter', () => {
			const types = ['type Size = \'sm\' | \'lg\'', 'type Names = string[]', 'interface Row { id: string }', 'type Rows = Row[]', 'type AnyRows = unknown[]', 'type Dict = Record<string, Row>', 'type AnyDict = Record<string, unknown>']
			// Type docs with the name of no type can be meant for the value without a shape.
			for (const type of ['Size', 'Names', 'Size | null', 'Row']) {
				const ir = extractInterfaces(`{ properties: { cell: { kind: 'row', value: ${type} } | { kind: 'raw', value: unknown } } }`, types)
				const { problems } = document(ir, {}, {}, { AnyValue: text('Any value.') }, { cell: { ...text('It.'), fields: { kind: text('Which.'), value: { ...text('The value.'), ref: 'AnyValue' } } } })
				expect([type, problems])
					.toEqual([type, []])
			}
			for (const [type, docs] of [['Rows | AnyRows', { items: text('One.') }], ['Dict | AnyDict', { values: text('One.') }]] as const) {
				const { problems } = document(extractInterfaces(`{ properties: { all: ${type} } }`, types), {}, {}, {}, { all: { ...text('It.'), ...docs } })
				expect([type, problems])
					.toEqual([type, []])
			}
			const filter = { ...text('The filter.'), fields: { op: text('Which.'), value: { ...text('The value.'), items: text('One size.') } } }
			for (const [signature, params] of [
				['(...filters: Filter[]) => void', [filter]],
				['(name: string, ...filters: Filter[]) => void', [text('The name.'), filter]],
				['(filter?: Filter, ...names: string[]) => void', [filter]],
			] as const) {
				const ir = extractInterfaces(`{ methods: { add: ${signature} } }`, [...types, 'type Filter = { op: \'in\', value: Size[] } | { op: \'is\', value: () => void }'])
				const { copy, problems } = document(ir, { add: { params: [...params], returns: { description: 'Nothing.' } } })
				expect([signature, problems.filter(problem => !problem.includes('returns')), copy.types.Size!.doc.summary])
					.toEqual([signature, [], 'One size.'])
			}
		}, 120_000)

		it('of another name are reported below type docs in place, and where docs that lack fields complete them', () => {
			const types = ['interface Row { id: string }', 'interface Panel { title: string }', 'interface Holder { cell: Row, box: { row: Row } }']
			const panel = { ...text('A panel.'), fields: { id: text('The id.') } }
			const cell = (docs: object) => ({ ...text('The cell.'), ...docs })
			const inline = { fields: { id: text('The id.') } }
			const holder = (docs: object, box: object = { fields: { row: cell(inline) } }) => ({ ...text('It.'), fields: { cell: cell(docs), box: { ...text('The box.'), ...box } } })
			for (const payload of ['[holder: Holder]', '[] | [holder: Holder]']) {
				const ir = extractInterfaces(`{ properties: { first: Holder, panel: Panel }, events: { moved: ${payload} } }`, types)
				const { problems } = document(ir, {}, { moved: [holder(inline)] }, { Panel: { ...text('A panel.'), fields: { title: text('The title.') } } }, { first: holder({ ref: 'Panel' }), panel: { ...text('It.'), ref: 'Panel' } })
				expect([payload, problems.filter(problem => problem.includes('ref'))])
					.toEqual([payload, ['name-mismatch properties.first.fields.cell.ref']])
			}
			const ir = extractInterfaces('{ properties: { first: Holder, second: Holder } }', types)
			const { problems } = document(ir, {}, {}, { Wrong: panel, Box: { ...text('A box.'), fields: { row: cell({ ref: 'Wrong' }) } } }, { first: holder(inline), second: holder(inline, { ref: 'Box' }) })
			expect(problems)
				.toEqual(['name-mismatch types.Box.fields.row.ref'])
		}, 120_000)

		it('beside a value without a shape can leave out fields at any depth, in place and with a ref', () => {
			const types = ['interface Row { id: string }', 'interface First { inner: Row }', 'interface Second { inner: unknown }', 'interface A { value: First }', 'interface B { value: Second }']
			const value = { ...text('The value.'), fields: { inner: text('What is in it.') } }
			const typeDocs = { Value: { ...text('A value.'), fields: { inner: text('What is in it.') } } }
			for (const type of ['{ value: { inner: Row } } | { value: { inner: unknown } }', '{ value: First } | { value: Second }', 'A | B', '{ value: { inner: Row }[] } | { value: { inner: unknown }[] }', '{ value: Record<string, First> } | { value: Record<string, Second> }']) {
				const inElement = (docs: object): object => type.includes('[]') ? { ...text('The values.'), items: docs } : type.includes('Record') ? { ...text('The values.'), values: docs } : docs
				for (const docs of [value, { ...text('The value.'), ref: 'Value' }]) {
					for (const members of [`first: ${type}`, `first: ${type}, second: ${type}`]) {
						const place = { ...text('It.'), fields: { value: inElement(docs) } }
						const { problems } = document(extractInterfaces(`{ properties: { ${members} } }`, types), {}, {}, 'ref' in docs ? typeDocs : {}, { first: place, ...(members.includes('second') ? { second: place } : {}) })
						expect([members, docs, problems])
							.toEqual([members, docs, []])
					}
				}
			}
			const { problems } = document(extractInterfaces('{ properties: { deeper: { value: { first: First } } | { value: { first: Second } } } }', types), {}, {}, { Value: { ...text('A value.'), fields: { first: value } } }, { deeper: { ...text('It.'), fields: { value: { ...text('The value.'), ref: 'Value' } } } })
			expect(problems)
				.toEqual([])
		}, 120_000)

		it('that refer to themselves come to an end beside a value without a shape', () => {
			const at = '{ row: number, of: Item | Raw } | { cell: number, of: Item | Raw }'
			for (const [types, type, typeDocs] of [
				[['interface Row { id: string }', `interface Item { at?: ${at}, value: Row }`, `interface Raw { at?: ${at}, value: unknown }`], 'Item | Raw', { Node: { ...text('A node.'), fields: { at: { ...text('Where.'), fields: { row: text('The row.'), cell: text('The cell.'), of: { ...text('Of what.'), ref: 'Node' } } }, value: text('The value.') } } }],
				[['interface Leaf { value: unknown }', 'interface Box { children: (Leaf | Box)[] | Record<string, Leaf | Box> }'], 'Leaf | Box', { Node: { ...text('A node.'), fields: { value: text('The value.'), children: { ...text('What is in it.'), items: { ref: 'Node' }, values: { ref: 'Node' } } } } }],
			] as const) {
				const ir = extractInterfaces(`{ properties: { root: ${type}, other: ${type} } }`, types)
				const { problems } = document(ir, {}, {}, typeDocs, { root: { ...text('It.'), ref: 'Node' }, other: { ...text('It.'), fields: typeDocs.Node.fields } })
				expect([type, problems])
					.toEqual([type, []])
			}
		}, 120_000)

		it('of a type with a field without a shape are the entry, or part of it, like others', () => {
			const types = ['interface Note { text: string, tags: string[], extra: unknown }', 'interface Row { id: string }']
			const fields = { text: text('The text shown.'), tags: text('The tags.'), extra: text('More.') }
			const id = text('The id.')
			// A config keeps its own words; the entry has those of the Property.
			const config = { description: 'A config.', resolved: { description: null }, raw: { fields: { note: { ...text('The note.'), fields: { ...fields, text: text('The text to write.') } } } } }
			const own = document(extractInterfaces('{ config: { raw: { note: Note }, resolved: {} }, properties: { it: Note | Row } }', types), {}, {}, {}, { it: { ...text('It.'), fields: { ...fields, id } } }, config)
			expect([own.problems.filter(problem => !problem.startsWith('undocumented')), ...['The text shown.', 'The text to write.'].map(shown => fieldTexts(own.copy)
				.includes(shown))])
				.toEqual([[], true, true])
			// One that says more is no contradiction.
			for (const members of ['first: Note, second: Note | Row', 'second: Note | Row, first: Note']) {
				const { copy, problems } = document(extractInterfaces(`{ properties: { ${members} } }`, types), {}, {}, {}, { first: { ...text('It.'), fields }, second: { ...text('It.'), fields: { ...fields, id, tags: { ...text('The tags.'), items: text('One tag.') } } } })
				expect([members, problems, JSON.stringify(copy.types.Note!.shape)
					.includes('One tag.')])
					.toEqual([members, [], true])
			}
		}, 120_000)

		it('beside a value without a shape can leave out fields where that value is one of another parameter, or of a union that a ref names', () => {
			const types = ['interface Row { id: string }', 'interface Move { what: Row }', 'interface Note { what: unknown }', 'type Item = Note | Move', 'interface List { first: Item }', 'interface Grid { first: Move }']
			const item = { ...text('It.'), fields: { what: text('What.') } }
			for (const signature of ['(first?: Move, ...notes: Note[]) => void', '(first?: Move, second?: Note, ...rest: string[]) => void', '(...all: (Move | Note)[]) => void']) {
				for (const params of [[item], [item, item]]) {
					const { problems } = document(extractInterfaces(`{ methods: { add: ${signature} } }`, types), { add: { params, returns: { description: 'Nothing.' } } })
					expect([signature, params.length, problems.filter(problem => !problem.includes('returns'))])
						.toEqual([signature, params.length, []])
				}
			}
			for (const type of ['List | Grid', '{ first: Item } | { first: Move }']) {
				const { problems } = document(extractInterfaces(`{ properties: { it: ${type} } }`, types), {}, {}, { Item: item }, { it: { ...text('It.'), fields: { first: { ...text('The first.'), ref: 'Item' } } } })
				expect([type, problems])
					.toEqual([type, []])
			}
		}, 120_000)

		it('of the items of one list are not about those of the list in another tuple', () => {
			const types = ['interface Panel { id: string, title: string }', 'interface Row { id: string }', 'type Rows = Row[]']
			const panels = { ...text('What was picked.'), items: { ...text('A panel.'), fields: { id: text('The id.'), title: text('The title.') } } }
			const picked = document(extractInterfaces('{ properties: { row: Row }, events: { picked: [panels: Panel[]] | [rows: Row[]] } }', types), {}, { picked: [panels] }, { Row: row('A row.') }, { row: { ...text('It.'), ref: 'Row' } })
			expect([picked.problems, picked.copy.types.Panel!.doc.summary, picked.copy.types.Row!.doc.summary])
				.toEqual([[], '', 'A row.'])
			// Rows have an `id`, too, so the text can be about both lists: it stays there.
			expect(picked.copy.plugins[0]!.events[0]!.payload[0]!.shape)
				.toMatchObject({ members: [{ kind: 'array', itemsDoc: { summary: 'A panel.' } }, { kind: 'array', itemsDoc: { summary: 'A panel.' } }] })
			const named = document(extractInterfaces('{ properties: { rows: Rows }, events: { picked: [names: string[]] | [rows: Rows] } }', types), {}, { picked: [{ ...text('What was picked.'), items: text('One name.') }] }, { Row: row('A row.'), Rows: { ...text('Some rows.'), items: { ref: 'Row' } } }, { rows: { ...text('It.'), ref: 'Rows' } })
			expect([named.problems, named.copy.types.Row!.doc.summary])
				.toEqual([[], 'A row.'])
		}, 120_000)

		it('of a recursive type say nothing about the one like it in another tuple', () => {
			const types = ['interface Branch { nodes: Branch[] }', 'interface Tree { id: string, nodes: Tree[] }']
			const [id, nodes] = [text('The id.'), text('The nodes.')]
			const tree = { ...text('A tree.'), fields: { id, nodes: { ...nodes, items: { ...text('A tree.'), fields: { id, nodes: { ...nodes, items: { ref: 'Tree' } } } } } } }
			const trees = { ...text('Trees.'), items: { fields: { nodes: { ...nodes, items: { ref: 'Tree' } } } } }
			const { copy, problems } = document(extractInterfaces('{ events: { picked: [branches: Branch[]] | [trees: Tree[]] } }', types), {}, { picked: [trees] }, { Tree: tree })
			expect([problems, copy.types.Tree!.doc.summary, copy.types.Branch!.doc.summary])
				.toEqual([[], 'A tree.', ''])
		}, 120_000)

		it('of a union that the types do not name are found behind each of the entries of a rest parameter', () => {
			const types = ['interface Row { id: string }', 'interface Column { width: string }', 'interface Cell { holds: Row | Column }', 'interface Table { cells: Cell[] }']
			const holds = { ...text('What it holds.'), ref: 'Content' }
			const typeDocs = {
				Content: { ...text('A content.'), fields: { id: text('The id.'), width: text('The width.') } },
				Cell: { ...text('A cell.'), fields: { holds } },
				Table: { ...text('A table.'), fields: { cells: { ...text('The cells.'), items: { fields: { holds } } } } },
			}
			const first = { ...text('The first.'), ref: 'Table' }
			const others = { ...text('The others.'), fields: { cells: { ...text('The cells.'), items: { ref: 'Cell' } } } }
			for (const params of [[first], [first, others], [others, first]]) {
				const { problems } = document(extractInterfaces('{ methods: { add: (...tables: Table[]) => void } }', types), { add: { params, returns: { description: 'Nothing.' } } }, {}, typeDocs)
				expect(problems.filter(problem => !problem.includes('returns')))
					.toEqual([])
			}
		}, 120_000)

		it('with the name of another type are reported beside a value without a shape', () => {
			const types = ['interface Row { id: string }', 'interface Panel { title: string }', 'type Size = \'small\' | \'large\'']
			const panel = { ...text('A panel.'), fields: { title: text('The title.') } }
			for (const [type, docs] of [['Panel', panel], ['Size', text('A size.')]] as const) {
				for (const other of ['() => void', 'Date', 'unknown']) {
					for (const name of ['Row', 'Anything']) {
						const { problems } = document(extractInterfaces(`{ properties: { row: Row, cell: { kind: 'one', value: ${type} } | { kind: 'other', value: ${other} } } }`, types), {}, {}, { [name]: docs }, { row: row('It.'), cell: { ...text('It.'), fields: { kind: text('Which.'), value: { ...text('The value.'), ref: name } } } })
						expect([type, other, name, problems])
							.toEqual([type, other, name, name === 'Row' ? ['name-mismatch properties.cell.fields.value.ref'] : []])
					}
				}
			}
		}, 120_000)

		it('with the name of the union of a type beside a value without a shape are meant for it', () => {
			const types = ['interface Folder { value: Folder | Leaf }', 'interface Leaf { value: Date }', 'type Entry = Folder | Leaf']
			const entry = { ...text('An entry.'), fields: { value: { ...text('What it holds.'), ref: 'Entry' } } }
			const cell = { ...text('A cell.'), fields: { kind: text('Which.'), ...entry.fields } }
			expect(document(extractInterfaces('{ properties: { it: Entry, cell: { kind: 1, value: Folder | Leaf } | { kind: 2, value: Date } } }', types), {}, {}, { Entry: entry }, { it: { ...text('It.'), ref: 'Entry' }, cell }).problems)
				.toEqual([])
		}, 120_000)

		// With all of the docs compared again at each of the places, this took minutes.
		it('of a union written out in each of its many types are compared once for each type', () => {
			const names = Array.from({ length: 150 }, (_, index) => `Block${index}`)
			const all = (): object => ({ kind: 'union', members: names.map(name => ({ kind: 'ref', name })) })
			const doc = { summary: '', remarks: '' }
			const property = (name: string, shape: object): object => ({ name, optional: false, shape, doc })
			const ir: any = extractInterfaces('{ properties: { it: string } }')
			ir.plugins[0].properties[0].shape = { kind: 'ref', name: 'Block' }
			ir.types = Object.fromEntries(['Block', ...names].map(name => [name, { name, text: '', file: 'system.ts', doc, shape: name === 'Block'
				? all()
				: { kind: 'object', properties: [property('id', { kind: 'string' }), property('blocks', { kind: 'array', items: all() })] } }]))
			const block = { ...text('A block.'), fields: { id: text('The id.'), blocks: { ...text('The blocks.'), items: { ref: 'Block' } } } }
			const { copy, problems } = document(ir, {}, {}, { Block: block }, { it: { ...text('It.'), ref: 'Block' } })
			expect([problems, new Set(names.map(name => (copy.types[name]!.shape as any).properties[1].doc.summary))])
				.toEqual([[], new Set(['The blocks.'])])
		}, 60_000)

		it('of the items of one named type are its description, and no other docs of the list', () => {
			const types = ['interface Row { id: string }', 'type Rows = Row[]', 'type Table = { kind: \'one\', rows: Row[] } | { kind: \'two\', rows: Row[] }']
			for (const members of ['whole: Rows, more: Rows', 'more: Rows, whole: Rows']) {
				const { copy, problems } = document(extractInterfaces(`{ properties: { ${members} } }`, types), {}, {}, { Rows: text('Some rows.') }, { whole: { ...text('It.'), ref: 'Rows' }, more: { ...text('It.'), items: text('A row.') } })
				expect([members, problems, copy.types.Row!.doc.summary])
					.toEqual([members, [], 'A row.'])
			}
			const fields = { kind: text('Which.'), rows: { ...text('The rows.'), items: { fields: { id: text('The id.') } } } }
			const described = { ...fields, rows: { ...fields.rows, items: row('A row.') } }
			const { copy, problems } = document(extractInterfaces('{ properties: { first: Table, second: Table } }', types), {}, {}, { Table: { ...text('A table.'), fields } }, { first: { ...text('It.'), ref: 'Table' }, second: { ...text('It.'), fields: described } })
			expect([problems, copy.types.Row!.doc.summary])
				.toEqual([[], 'A row.'])
		}, 120_000)

		it('of the items or values in several types of a union stay on the lists there, and those about one of them go to that type', () => {
			const types = ['interface Row { id: string }', 'interface Panel { title: string }', 'interface Table { cells: Row[] }', 'interface Board { cells: Panel[] }', 'interface Names { cells: string[] }', 'type View = Table | Board']
			const [id, title] = [text('The id.'), text('The title.')]
			const cells = (docs: object): object => ({ cells: { ...text('The cells.'), items: docs } })
			const rows = { ...text('Some rows.'), items: { ...text('A row.'), fields: { id } } }
			const described = (type: string, docs: object, more = ''): unknown[] => {
				const { copy, problems } = document(extractInterfaces(`{ properties: { view: ${type}, rows: Row[]${more} } }`, types), {}, {}, {}, { view: { ...text('It.'), fields: cells(docs) }, rows, ...(more === '' ? {} : { names: { ...text('Names.'), fields: cells(text('A name.')) } }) })
				return [problems, Object.fromEntries(Object.entries(copy.types)
					.flatMap(([name, { shape, doc }]) => shape.kind !== 'object' ? [] : [[name, (shape.properties[0]!.shape as any).itemsDoc?.summary ?? doc.summary]]))]
			}
			for (const type of ['Table | Board', 'View']) {
				expect([type, ...described(type, { ...text('A row, or a panel.'), fields: { id, title } })])
					.toEqual([type, [], { Table: 'A row, or a panel.', Board: 'A row, or a panel.', Row: 'A row.', Panel: '' }])
			}
			expect(described('Table | Names', { ...text('A row.'), fields: { id } }, ', names: Names'))
				.toEqual([[], { Table: '', Names: 'A name.', Row: 'A row.' }])
		}, 120_000)

		it('of the items in several types and of those in one do not conflict, whichever is read first', () => {
			const types = ['interface Row { id: string }', 'interface Panel { title: string }', 'interface Table { cells: Row[] }', 'interface Board { cells: Panel[] }']
			const [id, title] = [text('The id.'), text('The title.')]
			const cells = (docs: object): object => ({ fields: { cells: { ...text('The cells.'), items: docs } } })
			const table = { ...text('A table.'), ...cells({ ...text('A row.'), fields: { id } }) }
			const either = { ...text('One of them.'), ...cells({ ...text('A row, or a panel.'), fields: { id, title } }) }
			const members = ['table: Table', 'first: Table | Board']
			for (const properties of [members, [...members].reverse()]) {
				const ir = extractInterfaces(`{ properties: { ${properties.join(', ')} }, events: { alone: [Table], moved: [Table | Board] | [string], opened: [Table | Board] | [number] } }`, types)
				const { copy, problems } = document(ir, {}, { alone: [table], moved: [either], opened: [either] }, {}, { table, first: either })
				expect([properties, problems, copy.types.Row!.doc.summary])
					.toEqual([properties, [], 'A row.'])
			}
			for (const [first, second] of [[table, either], [either, table]] as const) {
				const name = (docs: object): string => docs === table ? 'Table' : 'Table | Board'
				const { copy, problems } = document(extractInterfaces(`{ events: { a: [${name(first)}] | [string], b: [${name(second)}] | [string] } }`, types), {}, { a: [first], b: [second] })
				expect([name(first), problems, copy.types.Row!.doc.summary])
					.toEqual([name(first), [], 'A row.'])
			}
		}, 120_000)

		it('of a type in a union do not conflict with those of the union in a field that both have', () => {
			const types = ['interface Folder { children: Folder[] }', 'interface Shelf { children: Entry[] }', 'type Entry = Folder | Shelf']
			const typeDocs = (name: string, described: boolean): object => ({ ...text(`A ${name}.`), fields: { children: { ...text('What is in it.'), items: { ...(described ? text(`A ${name}.`) : {}), ref: name } } } })
			for (const properties of ['folder: Folder, entry: Entry', 'entry: Entry, folder: Folder']) {
				const { problems } = document(extractInterfaces(`{ properties: { ${properties} } }`, types), {}, {}, { Folder: typeDocs('Folder', true), Entry: typeDocs('Entry', true) }, { folder: { ...text('The folder.'), ref: 'Folder' }, entry: { ...text('The entry.'), ref: 'Entry' } })
				expect([properties, problems])
					.toEqual([properties, []])
			}
		}, 120_000)

		it('of the items of one list are not those of a list beside it that they are not about', () => {
			const types = ['interface Row { id: string }']
			const rows = { ...text('The rows, or their ids.'), items: { ...text('A row.'), fields: { id: text('The id.') } } }
			for (const type of ['Row[] | string[]', 'string[] | Row[]']) {
				const { copy, problems } = document(extractInterfaces(`{ properties: { rows: ${type} } }`, types), {}, {}, {}, { rows })
				expect([type, problems, copy.types.Row!.doc.summary, JSON.stringify(copy.plugins[0]!.properties)
					.includes('A row.')])
					.toEqual([type, [], 'A row.', false])
			}
		}, 120_000)

		it('of the items of a type that also holds itself do not become its description', () => {
			const types = ['interface Part { tags: string[], name: string }', 'interface Box { tags: (Part | string)[], name: string, open: boolean }']
			const name = text('The name.')
			const fields = { tags: { ...text('The tags.'), items: text('One tag.') }, name }
			const box = { ...text('The box.'), fields: { tags: { ...text('The tags.'), items: { fields } }, name, open: text('Whether it is open.') } }
			for (const properties of ['box: Box, parts: Part[]', 'parts: Part[], box: Box']) {
				const { copy, problems } = document(extractInterfaces(`{ properties: { ${properties} }, events: { picked: [Box] | [Part] } }`, types), {}, { picked: [{ ...text('The box or the part.'), fields }] }, {}, { box, parts: { ...text('The parts.'), items: { fields } } })
				expect([properties, problems, copy.types.Part!.doc.summary])
					.toEqual([properties, [], ''])
			}
		}, 120_000)

		it('beside a reference in items or values have to be the description of that type', () => {
			const types = ['interface Item { id: string }', 'interface Inner { list: Item[] }', 'interface Keyed { list: Record<string, Item> }']
			const item = { ...text('An item.'), fields: { id: text('The id.') } }
			for (const [holder, key] of [['Inner', 'items'], ['Keyed', 'values']] as const) {
				for (const said of ['An item.', 'Something else.']) {
					const list = (docs: object): object => ({ ...text('It.'), fields: { list: { ...text('The list.'), [key]: docs } } })
					const docs = { one: list({ ref: 'Item' }), other: list({ ...text(said), ref: 'Item' }) }
					for (const properties of [`one: ${holder}, other: ${holder}`, `other: ${holder}, one: ${holder}`]) {
						const { copy, problems } = document(extractInterfaces(`{ properties: { ${properties} } }`, types), {}, {}, { Item: item }, docs)
						expect([properties, said, problems, copy.types.Item!.doc.summary])
							.toEqual([properties, said, said === 'An item.' ? [] : [`docs-conflict properties.other.fields.list.${key}`], 'An item.'])
					}
				}
			}
		}, 120_000)

		it('of the items in several types stay there beside a value without a shape', () => {
			for (const panel of ['string[]', 'number[]']) {
				const types = ['interface Row { tags: string[] }', `interface Panel { tags: ${panel}, title: string }`, 'type Cell = { kind: \'item\', content: Row | Panel } | { kind: \'other\', content: unknown }']
				const { copy, problems } = document(extractInterfaces('{ properties: { cell: Cell } }', types), {}, {}, {}, { cell: { ...text('A cell.'), fields: { kind: text('Which.'), content: { ...text('What is in it.'), fields: { tags: { ...text('The tags.'), items: text('One tag.') }, title: text('The title.') } } } } })
				expect([panel, problems, ['Row', 'Panel'].map(name => (copy.types[name]!.shape as any).properties[0].shape.itemsDoc?.summary)])
					.toEqual([panel, [], ['One tag.', 'One tag.']])
			}
		}, 120_000)

		it('of items or values of several types stay on the list or dictionary, and those about one of them go to that type', () => {
			const types = ['type Size = \'sm\' | \'lg\'', 'type Color = \'red\' | \'blue\'', 'interface Row { id: string }', 'interface Col { name: string }', 'type Rows = (Size | Color)[]', 'interface Holder { rows: Rows }']
			const id = { id: text('The id.') }
			const name = { name: text('The name.') }
			const shown = (type: string, key: 'items' | 'values', docs: object, typeDocs: Record<string, any> = {}): unknown[] => {
				const { copy, problems } = document(extractInterfaces(`{ properties: { it: { value: ${type} }, sizes: Size[], holder: Holder } }`, types), {}, {}, typeDocs, {
					it: { ...text('It.'), fields: { value: { ...text('The value.'), [key]: { ...text('One of them.'), ...docs } } } },
					sizes: { ...text('Sizes.'), items: text('A size.') },
					holder: { ...text('A holder.'), fields: { rows: { ...text('The rows.'), items: text('A size or a color.') } } },
				})
				const value = (copy.plugins[0]!.properties[0]!.shape as any).properties[0].shape
				const lists: any[] = value.kind === 'union' ? value.members : [value]
				return [problems, lists.map(list => (list.itemsDoc ?? list.valuesDoc ?? list.additionalDoc)?.summary ?? null), Object.entries(copy.types)
					.filter(([, { doc }]) => doc.summary === 'One of them.')
					.map(([type]) => type), copy.types.Size!.doc.summary, (copy.types.Rows!.shape as any).itemsDoc.summary]
			}
			const kept = ['A size.', 'A size or a color.']
			for (const type of ['(Size | Color)[]', '(Size | number)[]', '(Size | Color | null)[]', '[Size, Color]', '[Size, number]']) {
				expect([type, ...shown(type, 'items', {})])
					.toEqual([type, [], ['One of them.'], [], ...kept])
			}
			for (const type of ['Record<string, Size | Color>', '{ first: Size, [key: string]: Size | Color }']) {
				expect([type, ...shown(type, 'values', {})])
					.toEqual([type, [], ['One of them.'], [], ...kept])
			}
			// Each list alone has one type.
			expect(shown('Size[] | string[]', 'items', {}))
				.toEqual([[], ['One of them.', 'One of them.'], [], ...kept])
			expect(shown('(Row | Col)[]', 'items', { fields: { ...id, ...name } }))
				.toEqual([[], ['One of them.'], [], ...kept])
			expect(shown('(Row | Size)[]', 'items', { fields: id }))
				.toEqual([[], [null], ['Row'], ...kept])
			expect(shown('(Row | Size)[]', 'items', { ref: 'Row' }, { Row: { ...text('One of them.'), fields: id } }))
				.toEqual([[], [null], ['Row'], ...kept])
			expect(shown('Row[] | string[]', 'items', { fields: id }))
				.toEqual([[], [null, null], ['Row'], ...kept])
		}, 120_000)

		it('of the items of one type in a named list of several are its description, and no other docs of the list', () => {
			const types = ['interface Row { id: string }', 'type Mixed = (Row | number)[]', 'type Holder = { mixed: (Row | number)[] } | { other: Mixed }']
			const fields = { id: text('The id.') }
			const holder = (items: object): object => ({ mixed: { ...text('The items.'), items }, other: { ...text('The others.'), items } })
			const { copy, problems } = document(extractInterfaces('{ properties: { first: Holder, second: Holder } }', types), {}, {}, { Holder: { ...text('A holder.'), fields: holder({ fields }) } }, { first: { ...text('It.'), ref: 'Holder' }, second: { ...text('It.'), fields: holder({ ...text('A row.'), fields }) } })
			expect([problems, copy.types.Row!.doc.summary])
				.toEqual([[], 'A row.'])
		}, 120_000)

		it('that lack nothing are the entry also when they are found after some that can lack fields', () => {
			const types = ['interface Full { value: { id: string } }', 'interface Raw { value: unknown }', 'interface Box { full: Full }']
			const value = text('The value.')
			const typeDocs = { Box: { ...text('A box.'), fields: { full: { ...text('What is in it.'), fields: { value: { ...value, fields: { id: text('The id.') } } } } } } }
			for (const members of ['either: Full | Raw, box: Box', 'box: Box, either: Full | Raw']) {
				const { copy, problems } = document(extractInterfaces(`{ properties: { ${members} } }`, types), {}, {}, typeDocs, { either: { ...text('It.'), fields: { value } }, box: { ...text('It.'), ref: 'Box' } })
				expect([members, problems, fieldTexts(copy), (copy.types.Box!.shape as any).properties[0].shape])
					.toEqual([members, [], expect.arrayContaining(['The id.', 'The value.']), { kind: 'ref', name: 'Full' }])
			}
		}, 120_000)

		describe('from several plugins', () => {
			interface Part { name: string, interfaces: string, docs: { config?: object, events?: Record<string, object[]>, properties?: Record<string, object>, types?: Record<string, object> } }
			/** The System of these plugins, in this order. */
			const documentAll = (types: readonly string[], parts: readonly Part[]): { copy: SystemIr, problems: string[] } => {
				const irs = parts.map(({ interfaces }) => extractInterfaces(interfaces, types))
				const copy: SystemIr = { ...irs[0]!, plugins: irs.map((ir, index) => ({ ...ir.plugins[0]!, type: parts[index]!.name })), types: Object.assign({}, ...irs.map(ir => ir.types)) }
				applyPluginDocs(copy, { plugins: parts.map(({ name, docs }) => ({
					type: name,
					docs: {
						description: 'A plugin.',
						config: null,
						slots: null,
						state: null,
						properties: null,
						methods: null,
						watchers: null,
						reasons: null,
						types: {},
						...docs,
						events: docs.events === undefined
							? null
							: Object.fromEntries(Object.entries(docs.events)
									.map(([name, payload]) => [name, { description: 'An Event.', payload }])),
					},
				})) } as never)
				return { copy, problems: copy.docsIssues.map(({ kind, where }) => `${kind} ${where}`) }
			}
			const config = (fields: object): object => ({ description: 'A config.', raw: { fields }, resolved: { fields } })
			const orders = <Value>([first, ...rest]: readonly Value[]): Value[][] => first === undefined
				? [[]]
				: orders(rest)
						.flatMap(order => Array.from({ length: order.length + 1 }, (_, at) => [...order.slice(0, at), first, ...order.slice(at)]))

			it('stay in a copy in a config, in any order, where the first docs of the type can lack fields', () => {
				const types = ['interface Cell { text: string }', 'interface Row { cell: Cell }', 'interface Table { first: Row }']
				const first = { ...text('The first row.'), fields: { cell: { ...text('The cell of the first row.'), fields: { text: text('Its text.') } } } }
				const table = { name: 'Table', interfaces: '{ config: { raw: { table: Table }, resolved: { table: Table } } }', docs: { config: config({ table: { ...text('The table.'), fields: { first } } }) } }
				for (const other of ['{ key: string, cell: unknown }', '{ cell: unknown }']) {
					const fields = { cell: text('The cell, or what stands for it.'), ...(other.includes('key') ? { key: text('The key.') } : {}) }
					const picker = { name: 'Picker', interfaces: `{ events: { picked: [target: Row | ${other}] } }`, docs: { events: { picked: [{ ...text('What was picked.'), fields }] } } }
					for (const parts of orders([table, picker])) {
						const { copy, problems } = documentAll(types, parts)
						expect([parts.map(({ name }) => name), problems, fieldTexts(copy)])
							.toEqual([parts.map(({ name }) => name), [], expect.arrayContaining(['The cell of the first row.', 'Its text.'])])
					}
				}
			}, 120_000)

			it('of the items of a list in one tuple are not those of a named list in another', () => {
				const types = ['interface Row { id: string }', 'interface Column { width: string }', 'type Rows = Row[]', 'interface Table { rows: Rows }', 'interface Sheet { rows: Column[] }']
				const width = { width: text('The width.') }
				const rows = { ...text('The rows.'), items: row('A row.') }
				const columns = { ...text('What was picked.'), items: { ...text('A column.'), fields: width } }
				for (const [payload, docs] of [
					['[rows: Rows] | [columns: Column[]]', columns],
					['[table: Table] | [sheet: Sheet]', { ...text('What was picked.'), fields: { rows: { ...text('The rows.'), items: columns.items } } }],
				] as const) {
					const editor = { name: 'Editor', interfaces: `{ events: { picked: ${payload} } }`, docs: { events: { picked: [docs] } } }
					for (const place of [
						{ name: 'Shown', interfaces: '{ config: { raw: { rows: Rows, table: Table }, resolved: { rows: Rows, table: Table } } }', docs: { config: config({ rows, table: { ...text('The table.'), fields: { rows } } }) } },
						{ name: 'Shown', interfaces: '{ properties: { rows: Rows, table: Table } }', docs: { properties: { rows, table: { ...text('The table.'), fields: { rows } } } } },
					]) {
						for (const parts of orders<Part>([place, editor])) {
							const { copy, problems } = documentAll(types, parts)
							expect([payload, problems, copy.types.Row!.doc.summary])
								.toEqual([payload, [], 'A row.'])
						}
					}
				}
			}, 120_000)

			it('agree with the entry where two of them together say all that they do', () => {
				const types = ['interface Row { id: string, tags: string[] }']
				const id = text('The id.')
				const full = { fields: { id, tags: { ...text('The tags.'), items: text('One tag.') } } }
				const table = { name: 'Table', interfaces: '{ config: { raw: { row: Row }, resolved: { row: Row } } }', docs: { config: config({ row: { ...text('The row.'), ...full } }) } }
				const editor = { name: 'Editor', interfaces: '{ events: { picked: [row: Row] | [id: string] } }', docs: { events: { picked: [{ ...text('The row, or its id.'), ...full }] } } }
				const view = { name: 'View', interfaces: '{ properties: { row: Row } }', docs: { properties: { row: { ...text('The row shown.'), fields: { id, tags: text('The tags.') } } } } }
				for (const parts of orders<Part>([table, editor, view])) {
					const { copy, problems } = documentAll(types, parts)
					expect([parts.map(({ name }) => name), problems, (copy.types.Row!.shape as any).properties[1].shape.itemsDoc.summary])
						.toEqual([parts.map(({ name }) => name), [], 'One tag.'])
				}
			}, 120_000)

			it('of a part that is untyped in another member lack nothing in the copy for another plugin', () => {
				const types = ['interface Late { of: Inner | { at: unknown, id: string } }', 'interface Inner { at: { deep: string }, id: string }']
				const late = (words: string): object => ({ row: { ...text('The row.'), fields: { of: { ...text(`${words} of.`), fields: { id: text(`${words} id.`), at: text(`${words} at.`) } } } } })
				const interfaces = '{ config: { raw: { row: Late }, resolved: { row: Late } } }'
				const { copy, problems } = documentAll(types, ['One', 'Other'].map(name => ({ name, interfaces, docs: { config: config(late(name)) } })))
				expect([problems, fieldTexts(copy)])
					.toEqual([[], expect.arrayContaining(['One at.', 'Other at.'])])
			}, 120_000)
		})

		it('with a ref to a type of another tuple are not about the type of this one', () => {
			const types = ['interface Row { id: string }', 'interface Column { id: string, width: string }', 'interface RowBox { content: Row }', 'interface ColumnBox { content: Column }']
			const typeDocs = { Row: row('A row.'), Column: { ...text('A column.'), fields: { id: text('The id of the column.'), width: text('The width.') } } }
			const content = (ref: string): object => ({ ...text('The box.'), fields: { content: { ...text('What is in it.'), ref } } })
			for (const ref of ['Row', 'Column']) {
				const { copy, problems } = document(extractInterfaces('{ properties: { box: RowBox }, events: { moved: [box: RowBox] | [box: ColumnBox] } }', types), {}, { moved: [content(ref)] }, typeDocs, { box: content('Row') })
				expect([ref, problems, copy.types.Row!.doc.summary, copy.types[ref]!.doc.summary])
					.toEqual([ref, [], 'A row.', typeDocs[ref as 'Row'].description])
			}
		}, 120_000)

		it('of a list whose items have parts in common are not those of one of them', () => {
			const types = ['interface Row { id: string }', 'interface Panel { id: string, title: string }']
			const items = { ...text('A row, or a panel.'), fields: { id: text('The id.'), title: text('The title.') } }
			const panel = { ...text('A panel.'), fields: items.fields }
			for (const payload of ['[items: (Row | Panel)[]]', '[items: (Row | Panel)[]] | [id: string]', '[items: Record<string, Row | Panel>] | [id: string]']) {
				const docs = payload.includes('Record') ? { values: items } : { items }
				const { copy, problems } = document(extractInterfaces(`{ properties: { panel: Panel }, events: { moved: ${payload} } }`, types), {}, { moved: [{ ...text('What was moved.'), ...docs }] }, { Panel: panel }, { panel: { ...text('It.'), ref: 'Panel' } })
				const shape: any = copy.plugins[0]!.events[0]!.payload[0]!.shape
				const list = shape.kind === 'union' ? shape.members.find((member: any) => member.kind !== 'string') : shape
				expect([payload, problems, copy.types.Panel!.doc.summary, copy.types.Row!.doc.summary, (list.itemsDoc ?? list.valuesDoc).summary])
					.toEqual([payload, [], 'A panel.', '', 'A row, or a panel.'])
			}
		}, 120_000)

		it('of a type without a shape for its recursion can refer to themselves there', () => {
			const types = ['type End = \'done\' | \'cancelled\'', 'type Step<T> = { kind: \'last\', value: T, next: End } | { kind: \'step\', value: T, next: Step<T> }', 'type Flow = Step<string>', 'interface Other { id: string }']
			const flow = (ref: string): object => ({ ...text('A flow.'), fields: { kind: text('Which.'), value: text('The value.'), next: { ...text('The next step, or how it ended.'), ref } } })
			const problems = (ref: string): string[] => document(extractInterfaces('{ properties: { flow: Flow, other: Other } }', types), {}, {}, { Flow: flow(ref), Other: { ...text('Another.'), fields: { id: text('The id.') } } }, { flow: { ...text('It.'), ref: 'Flow' }, other: { ...text('It.'), ref: 'Other' } }).problems
			expect([problems('Flow'), problems('Other')])
				.toEqual([[], ['name-mismatch types.Flow.fields.next.ref']])
			// Also beside a named type with fields, which the type docs are not about, and from a list as well.
			for (const end of ['{ why: string }', '{ kind: \'end\', value: string }']) {
				const { problems } = document(extractInterfaces('{ properties: { flow: Flow, flows: Flow[] } }', [`interface End ${end}`, types[1]!, types[2]!]), {}, {}, { Flow: flow('Flow') }, { flow: { ...text('It.'), ref: 'Flow' }, flows: { ...text('Them.'), items: { ref: 'Flow' } } })
				expect([end, problems.filter(problem => !problem.startsWith('missing-doc'))])
					.toEqual([end, []])
			}
		}, 120_000)

		it('of a rest parameter beside an untyped value can leave out fields', () => {
			const { problems } = document(extractInterfaces('{ methods: { add: (first?: { cell: unknown }, ...more: Row[]) => void } }', ['interface Cell { id: string }', 'interface Row { cell: Cell }']), { add: { params: [{ ...text('One.'), fields: { cell: text('The cell.') } }], returns: { description: 'Nothing.' } } })
			expect(problems.filter(problem => !problem.includes('returns')))
				.toEqual([])
		}, 120_000)

		it('that leave out what the type has without a shape in one member lack nothing', () => {
			const types = ['interface Full { value: { id: string }, more: { inner: { id: string } } | { inner: unknown } }', 'interface Raw { value: unknown }', 'interface Box { full: Full | { more: { inner: unknown } } }']
			const value = text('The value.')
			const more = { ...text('More.'), fields: { inner: text('What is in it.') } }
			const typeDocs = { Box: { ...text('A box.'), fields: { full: { ...text('The full one.'), fields: { value: { ...value, fields: { id: text('The id.') } }, more } } } } }
			for (const members of ['either: Full | Raw, box: Box', 'box: Box, either: Full | Raw']) {
				const { copy, problems } = document(extractInterfaces(`{ properties: { ${members} } }`, types), {}, {}, typeDocs, { either: { ...text('It.'), fields: { value, more } }, box: { ...text('It.'), ref: 'Box' } })
				expect([members, problems, (copy.types.Full!.shape as any).properties[0].shape.properties[0].doc.summary, (copy.types.Box!.shape as any).properties[0].shape.members.map((member: any) => member.kind)
					.sort()])
					.toEqual([members, [], 'The id.', ['object', 'ref']])
			}
		}, 120_000)

		it('named beside a value without a shape leave the place its description, and give the type its own', () => {
			const types = ['interface Row { id: string }', 'interface First { inner: Row }', 'interface Second { inner: unknown }']
			const own = document(extractInterfaces('{ properties: { it: { value: First } | { value: Second } } }', types), {}, {}, { Value: { ...text('A value.'), fields: { inner: text('What is in it.') } } }, { it: { ...text('It.'), fields: { value: { ...text('The value.'), ref: 'Value' } } } })
			expect([own.problems, fieldTexts(own.copy)])
				.toEqual([[], expect.arrayContaining(['The value.', 'What is in it.'])])
			for (const type of ['{ value: First | { inner: unknown } } | { value: string }', '{ value: First } | { value: { inner: unknown } }']) {
				const { copy, problems } = document(extractInterfaces(`{ properties: { it: ${type} } }`, types), {}, {}, { First: { ...text('A first.'), fields: { inner: { ...text('What is in it.'), fields: { id: text('The id.') } } } } }, { it: { ...text('It.'), fields: { value: { ...text('The value.'), ref: 'First' } } } })
				expect([type, problems, copy.types.First!.doc.summary, fieldTexts(copy)])
					.toEqual([type, [], 'A first.', expect.arrayContaining(['The value.', 'The id.'])])
			}
		}, 120_000)

		it('that can lack fields still have to have the others, and are reported at each place', () => {
			const types = ['interface Full { value: { id: string }, other: string }', 'interface Raw { value: unknown }', 'interface Row { id: string }', 'interface Holder { list: List }', 'type List = unknown[] | Row[]']
			const docs = { ...text('It.'), fields: { value: text('The value.') } }
			const lacking = document(extractInterfaces('{ methods: { add: (...all: [] | [it: Full]) => void }, events: { sent: [either: Full | Raw] } }', types), { add: { params: [docs], returns: { description: 'Nothing.' } } }, { sent: [docs] })
			expect(lacking.problems.filter(problem => !problem.includes('returns')))
				.toEqual(['missing-doc events.sent.payload.0.fields.other'])
			// The same wrong name twice, instead of docs of the rows.
			const holder = { ...text('It.'), fields: { list: { ...text('The list.'), ref: 'Row' } } }
			const wrong = document(extractInterfaces('{ properties: { first: Holder, second: Holder } }', types), {}, {}, { Row: row('A row.') }, { first: holder, second: holder })
			expect(wrong.problems.filter(problem => problem.includes('.ref')))
				.toEqual(['name-mismatch properties.first.fields.list.ref', 'name-mismatch properties.second.fields.list.ref'])
		}, 120_000)

		it('that say more than type docs with a description alone, or describe a type otherwise where they are joined, conflict with them', () => {
			const names = ['type Names = string[]', 'type Dict = Record<string, string>']
			for (const [type, more] of [['Names', { items: text('One name.') }], ['Dict', { values: text('One value.') }]] as const) {
				for (const members of [`more: ${type}, whole: ${type}`, `whole: ${type}, more: ${type}`]) {
					const { problems } = document(extractInterfaces(`{ properties: { ${members} } }`, names), {}, {}, { [type]: text('Some of them.') }, { more: { ...text('It.'), ...more }, whole: { ...text('It.'), ref: type } })
					expect([members, problems])
						.toEqual([members, ['docs-conflict properties.more']])
				}
			}
			const types = ['interface Row { id: string }', 'type Rows = Row[]']
			const ir = extractInterfaces('{ properties: { whole: Rows }, events: { sent: [] | [rows: Rows] } }', types)
			const joined = document(ir, {}, { sent: [{ ...text('The rows.'), items: { ...text('A row of the event.'), fields: { id: text('The id.') } } }] }, { Row: row('A row.') }, { whole: { ...text('It.'), items: { ref: 'Row' } } })
			expect(joined.problems)
				.toEqual(['docs-conflict events.sent.payload.0.items'])
			// The description of type docs that only the docs of a rest parameter name, beside those of another parameter.
			const add = document(extractInterfaces('{ methods: { add: (first?: Row, ...more: Date[]) => void } }', types), { add: { params: [{ ...text('The first.'), fields: { id: text('The id.') } }, { ...text('The others.'), ref: 'Row' }], returns: { description: 'Nothing.' } } }, {}, { Row: row('A row.') })
			expect(add.copy.types.Row!.doc.summary)
				.toBe('A row.')
		}, 120_000)

		it('of the items of a tuple that repeats a type are about that type', () => {
			const types = ['interface Row { id: string }', 'interface Cell { width: number }']
			for (const tuple of ['[Row, Row]', '[Row, ...Row[]]', 'readonly [Row, Row | null]', '[Row, Row, Row]']) {
				const ir = extractInterfaces(`{ properties: { pair: ${tuple} }, events: { moved: [] | [pair: ${tuple}] } }`, types)
				const pair = { ...text('Both.'), items: row('A row of the pair.') }
				const { copy, problems } = document(ir, {}, { moved: [pair] }, {}, { pair })
				expect([tuple, problems, copy.types.Row!.doc.summary])
					.toEqual([tuple, [], 'A row of the pair.'])
			}
			const itemsOf = (type: string) => (extractInterfaces(`{ properties: { pair: ${type} } }`, types).plugins[0]!.properties[0]!.shape as any).items
			expect([itemsOf('[Row, Row]'), itemsOf('[string, string]').kind, itemsOf('[Row, Cell, Row]').members.length, itemsOf('[Row, string | null]').members.length])
				.toEqual([{ kind: 'ref', name: 'Row' }, 'string', 2, 2])
		}, 120_000)

		it('of another name are not reported beside `unknown`, where they can be about that', () => {
			const types = ['interface Row { id: string }', 'interface Box { cell: { kind: \'row\', value: Row } | { kind: \'raw\', value: unknown } }']
			const boxOf = (ref: string) => ({ ...text('It.'), fields: { cell: { ...text('The cell.'), fields: { kind: text('Which.'), value: { ...text('The value.'), ref } } } } })
			for (const [first, second] of [['Row', 'Cell'], ['Cell', 'Row']] as const) {
				const { problems } = document(extractInterfaces('{ properties: { first: Box, second: Box } }', types), {}, {}, { Row: row('A row.'), Cell: row('A row.') }, { first: boxOf(first), second: boxOf(second) })
				expect([first, problems])
					.toEqual([first, []])
			}
			// The members can have names, and the union, too.
			const named = ['interface Row { id: string }', 'interface RowCell { kind: \'row\', value: Row }', 'interface RawCell { kind: \'raw\', value: unknown }', 'type Cell = RowCell | RawCell']
			for (const type of ['RowCell | RawCell', 'Cell', 'RawCell | { kind: \'row\', value: Row }']) {
				for (const value of [{ ref: 'Anything' }, {}, { fields: { width: text('How wide.') } }]) {
					const cell = { ...text('It.'), fields: { kind: text('Which.'), value: { ...text('The value.'), ...value } } }
					const ir = extractInterfaces(`{ properties: { first: ${type}, second: ${type}, row: Row } }`, named)
					const { copy, problems } = document(ir, {}, {}, { Anything: text('Any value.') }, { first: cell, second: cell, row: row('It.') })
					expect([type, value, problems, fieldTexts(copy)
						.includes('The value.')])
						.toEqual([type, value, [], true])
				}
			}
		}, 120_000)

		it('of a type that refers to itself inside another type agree with those of a payload that may lack fields', () => {
			const types = ['interface Tree { tags?: string[], next?: Link }', 'interface Link { to?: Tree }', 'interface Holder { tree: Tree }', 'interface End { end: string }', 'type Either = Tree | End']
			const ir = extractInterfaces('{ properties: { either: Either, holder: Holder }, events: { opened: [] | [tree: Tree] } }', types)
			// Its docs say nothing about a `Tree`, whose fields are optional.
			const either = { ...text('It.'), fields: { end: text('The end.') } }
			const tags = text('The tags.')
			const next = { ...text('The next.'), ref: 'Link' }
			for (const [inHolder, inEvent] of [[{ tags }, { next }], [{ tags, next }, { tags }], [{ tags, next }, { next }]]) {
				const holder = { ...text('It.'), fields: { tree: { ...text('The tree.'), fields: inHolder } } }
				const { copy, problems } = document(ir, {}, { opened: [{ ...text('It.'), fields: inEvent }] }, { Link: { description: 'A link.', fields: { to: text('Where to.') } } }, { either, holder })
				expect([inEvent, problems, fieldTexts(copy)])
					.toEqual([inEvent, [], expect.arrayContaining(['The tags.', 'The next.'])])
			}
		}, 120_000)

		it('with a description alone describe the only type of the items in a payload that is a union of tuples', () => {
			const about = text('The names of one row.')
			for (const [list, element, docs] of [
				['string[]', 'Names[]', { items: about }],
				['Record<string, string>', 'Names[]', { items: about }],
				['\'small\' | \'large\'', 'Record<string, Names>', { values: about }],
				['string[]', '{ list: Names[] }', { fields: { list: { ...text('The list.'), items: about } } }],
				['{ id: string }', 'Names[]', { items: about }],
			] as const) {
				for (const payload of [`[rows: ${element}]`, `[] | [rows: ${element}]`, `[rows: ${element}] | [rows: ${element}, by: string]`]) {
					const { copy } = document(extractInterfaces(`{ events: { sent: ${payload} } }`, [`type Names = ${list}`]), {}, { sent: [{ ...text('The rows.'), ...docs }, ...(payload.includes('by') ? [text('By whom.')] : [])] })
					expect([list, payload, copy.types.Names!.doc.summary])
						.toEqual([list, payload, 'The names of one row.'])
				}
			}
			const { copy: rest } = document(extractInterfaces('{ methods: { add: (...lists: [rows: Names[]] | [rows: Names[], more: Names[]]) => void } }', ['type Names = string[]']), { add: { params: [{ ...text('The rows.'), items: about }], returns: { description: 'Nothing.' } } })
			expect(rest.types.Names!.doc.summary)
				.toBe('The names of one row.')
			// So does one in type docs with a name of their own, and one with more to say is complete in itself.
			const row = ['interface Row { id: string }']
			const listed = document(extractInterfaces('{ events: { sent: [] | [rows: Row[]] } }', row), {}, { sent: [{ ...text('The rows.'), ref: 'Listed' }] }, { Listed: { ...text('A list.'), items: text('One row.') } })
			expect(listed.copy.types.Row!.doc.summary)
				.toBe('One row.')
			const listsOfRows = extractInterfaces('{ methods: { add: (...lists: [rows: Rows] | [rows: Rows, one: Row]) => void } }', [...row, 'type Rows = Row[]'])
			const whole = document(listsOfRows, { add: { params: [{ ...text('The rows.'), items: { ...text('One row.'), fields: { id: text('The id.') } } }], returns: { description: 'Nothing.' } } })
			expect([whole.problems.filter(problem => !problem.includes('returns')), whole.copy.types.Row!.doc.summary])
				.toEqual([[], 'One row.'])
			// Beside another type it is about neither.
			const { copy } = document(extractInterfaces('{ events: { sent: [] | [rows: (Names | Row)[]] } }', ['type Names = string[]', 'interface Row { id: string }']), {}, { sent: [{ ...text('The rows.'), items: about }] })
			expect([copy.types.Names!.doc.summary, copy.types.Row!.doc.summary])
				.toEqual(['', ''])
		}, 120_000)

		it('named by one entry of a rest parameter describe the type also when another entry writes its docs in place', () => {
			const ir = extractInterfaces('{ methods: { add: (...rows: Row[]) => void } }', types)
			const byRef = { ...text('The first.'), ref: 'Row' }
			const inline = { ...text('More.'), fields: { id: text('The id.') } }
			for (const params of [[byRef], [byRef, inline], [inline, byRef]]) {
				const { copy, problems } = document(ir, { add: { params, returns: { description: 'Nothing.' } } }, {}, { Row: row('A row of it.') })
				expect([problems.filter(problem => !problem.includes('returns')), copy.types.Row!.doc.summary])
					.toEqual([[], 'A row of it.'])
			}
		}, 120_000)

		it('of a chain of types that refer to themselves say as much in whatever order the types are reached', () => {
			// More than twice as many as the passes that one type has.
			const levels = 20
			const indexes = Array.from({ length: levels }, (_, index) => index)
			const next = (index: number) => ({ ...text('The next.'), ref: `Node${index}` })
			const fieldsOf = (index: number, isFull: boolean): object => index === 0
				? { tags: { ...text('The tags.'), ...(isFull ? { items: text('One tag.') } : {}) }, next: next(0) }
				: { inner: { ...text('The inner one.'), fields: fieldsOf(index - 1, isFull) }, next: next(index) }
			const types = indexes.flatMap(index => [`interface End${index} { end${index}: string }`, `interface Tree${index} { ${index === 0 ? 'tags: string[]' : `inner: Tree${index - 1}`}, next: Tree${index} | End${index} | null }`])
			const typeDocs = Object.fromEntries(indexes.map(index => [`Node${index}`, { description: 'A node.', fields: { [`end${index}`]: text('The end.'), ...fieldsOf(index, false) } }]))
			// Only the last one has a text for a tag, five types below its own.
			for (const order of [indexes, [...indexes].reverse()]) {
				const ir = extractInterfaces(`{ properties: { ${order.map(index => `tree${index}: Tree${index}`)
					.join(', ')} } }`, types)
				const { copy, problems } = document(ir, {}, {}, typeDocs, Object.fromEntries(order.map(index => [`tree${index}`, { ...text('It.'), fields: fieldsOf(index, index === levels - 1) }])))
				expect([problems, JSON.stringify(copy.types)
					.includes('One tag.')])
					.toEqual([[], true])
			}
		}, 120_000)

		it('of a type that refers to itself come to an end where each of its fields documents only the other one in place', () => {
			const keys = ['left', 'right', 'up']
			const ir = extractInterfaces('{ events: { opened: [] | [holder: Holder] } }', [`interface Tree { ${keys.map(key => `${key}: Tree | End | null`)
				.join(', ')} }`, 'interface End { end: string }', 'interface Holder { tree: Tree | End }'])
			const node = { ref: 'Node' }
			const fields = Object.fromEntries(keys.map(key => [key, { ...text(`The ${key} one.`), fields: Object.fromEntries(keys.filter(other => other !== key)
				.map(other => [other, { ...text(`The ${other} one.`), ...node }])) }]))
			const { copy } = document(ir, {}, { opened: [{ ...text('It.'), fields: { tree: { ...text('The tree.'), ...node } } }] }, { Node: { description: 'A node.', fields: { end: text('The end.'), ...fields } } })
			expect(fieldTexts(copy))
				.toEqual(expect.arrayContaining(keys.map(key => `The ${key} one.`)))
		}, 120_000)

		it('of a type that refers to itself are whole at one place, lack fields at another one, and agree in any order', () => {
			const types = ['interface End { end: string }', 'interface Tree { tags: string[], next: Tree | End | null }', 'interface First { tree: Tree }', 'interface Second { tree: Tree }']
			const next = { ...text('The next.'), ref: 'Node' }
			const fieldsOf = (isFull: boolean) => ({ tags: { ...text('The tags.'), ...(isFull ? { items: text('One tag.') } : {}) }, next })
			const typeDocs = { Node: { description: 'A node.', fields: { end: text('The end.'), ...fieldsOf(false) } } }
			const inside = { ...text('It.'), fields: { tree: { ...text('The tree.'), fields: fieldsOf(true) } } }
			const properties = { tree: { ...text('It.'), fields: fieldsOf(false) }, second: inside }
			for (const members of ['tree: Tree, second: Second', 'second: Second, tree: Tree']) {
				for (const groups of [`properties: { ${members} }, events: { opened: [] | [first: First] }`, `events: { opened: [] | [first: First] }, properties: { ${members} }`]) {
					expect([groups, document(extractInterfaces(`{ ${groups} }`, types), {}, { opened: [inside] }, typeDocs, properties).problems])
						.toEqual([groups, []])
				}
			}
			// The same late docs first where they may lack fields, and then whole.
			const reached = document(extractInterfaces('{ properties: { tree: Tree }, methods: { open: (...rest: [] | [first: First]) => void }, events: { opened: [second: Second] } }', types), { open: { params: [inside], returns: { description: 'Nothing.' } } }, { opened: [inside] }, typeDocs, { tree: properties.tree })
			expect(reached.problems.filter(problem => !problem.includes('returns')))
				.toEqual([])
			// The Event says more than the Property, whether its docs may lack fields or not.
			for (const payload of ['[tree: Tree]', '[] | [tree: Tree]']) {
				const { copy, problems } = document(extractInterfaces(`{ properties: { tree: Tree }, events: { opened: ${payload} } }`, types), {}, { opened: [{ ...text('It.'), fields: fieldsOf(true) }] }, typeDocs, { tree: properties.tree })
				expect([payload, problems, JSON.stringify(copy.types)
					.includes('One tag.')])
					.toEqual([payload, [], true])
			}
		}, 120_000)

		it('of a type that refers to itself in many fields are compared in a time that does not grow with the paths, also in other words', () => {
			const keys = ['left', 'right', 'up', 'down', 'first', 'last', 'before', 'after']
			const either = 'Text | Group | null'
			const members = keys.map(key => `${key}: ${either}`)
				.join(', ')
			const fieldsOf = (word: string, below: object) => ({ text: text('The text.'), title: text('The title.'), ...Object.fromEntries(keys.map(key => [key, { ...text(`${word} ${key}.`), ...below }])) })
			const node = { ref: 'Node' }
			const written = (word: string) => [{ ...text('It.'), fields: fieldsOf(word, node) }]
			const ir = extractInterfaces('{ events: { opened: [] | [node: Text | Group], closed: [] | [node: Text | Group] } }', [`interface Text { text: string, ${members} }`, `interface Group { title: string, ${members} }`])
			const { problems } = document(ir, {}, { opened: written('My'), closed: written('Its') }, { Node: { description: 'A node.', fields: fieldsOf('The', { fields: fieldsOf('The', node) }) } })
			expect(new Set(problems.map(problem => problem.split(' ')[0])))
				.toEqual(new Set(['docs-conflict']))
		}, 120_000)

		it('that a `ref` names are about the types that have an object, beside named ones without any', () => {
			const types = ['type Size = \'sm\' | \'lg\'', 'type Names = string[]', 'type Texts = Record<string, string>', 'interface Row { id: string }', 'interface Dimension { pixels: number }', 'interface Fixed { width: Size }', 'interface Custom { width: Dimension }', 'type Box = Fixed | Custom']
			const id = { id: text('The id.') }
			const problemsOf = (type: string, docs: object, typeDocs: Record<string, object>) => document(extractInterfaces(`{ properties: { cell: ${type} } }`, types), {}, {}, typeDocs, { cell: { ...text('It.'), ...docs } }).problems
			for (const [type, docs] of [
				['Size | { id: string }', { fields: id }],
				['Names | { id: string }', { fields: id }],
				['Texts | { id: string }', { fields: id }],
				['Names | Row[]', { items: { fields: id } }],
				['Size | { id: string }[]', { items: { fields: id } }],
				['Texts | Record<string, Row>', { values: { fields: id } }],
			] as const) {
				expect([type, problemsOf(type, { ref: 'Cell' }, { Cell: { description: 'A cell.', ...docs } })])
					.toEqual([type, []])
			}
			expect(problemsOf('Row[] | Size[]', { items: { ref: 'Row' } }, { Row: row('A row.') }))
				.toEqual([])
			expect(problemsOf('Box', { ref: 'Box' }, { Box: { description: 'A box.', fields: { width: { ...text('The width.'), ref: 'Dimension' } } }, Dimension: { description: 'A size.', fields: { pixels: text('In pixels.') } } }))
				.toEqual([])
			// Type docs that say something about such a type are meant for it, too.
			const named = document(extractInterfaces('{ properties: { cell: Names | { id: string } } }', types), {}, {}, { Cell: { ...row('A cell.'), items: text('A name.') } }, { cell: { ...text('It.'), ref: 'Cell' } })
			expect([named.problems, JSON.stringify(named.copy.types)
				.includes('A name.')])
				.toEqual([[], true])
			// So can those of a union of types without an object beside one that has it.
			for (const list of ['Names | Texts', 'Names | \'all\'']) {
				const selection = [...types, `type Selection = ${list}`]
				for (const members of ['properties: { cell: Selection | Row }', 'events: { opened: [cell: Selection | Row] }', 'events: { opened: [] | [cell: Selection | Row] }']) {
					const docs = { ...text('It.'), ref: 'Cell' }
					expect([members, document(extractInterfaces(`{ ${members} }`, selection), {}, members.startsWith('events') ? { opened: [docs] } : {}, { Cell: { ...row('A cell.'), items: text('A name.') } }, members.startsWith('events') ? null : { cell: docs }).problems])
						.toEqual([members, []])
				}
			}
			// One type in two members of a union is one type.
			for (const item of ['{ kind: string, row: Row } | { wide: string, row: Row }', '{ kind: string, row: Row[] } | { wide: string, row: Row[] }']) {
				const reference = { ...text('Its row.'), ref: 'Cell' }
				const fields = { kind: text('The kind.'), wide: text('How wide.'), row: item.includes('[]') ? { ...text('Its rows.'), items: { ref: 'Cell' } } : reference }
				expect([item, document(extractInterfaces(`{ properties: { item: ${item} } }`, types), {}, {}, { Cell: row('A cell.') }, { item: { ...text('It.'), fields } }).problems])
					.toEqual([item, [`name-mismatch properties.item.fields.row${item.includes('[]') ? '.items' : ''}.ref`]])
			}
			// Type docs with a description alone are accepted in an optional payload as in a whole one.
			for (const payload of ['[size: Size | string[]]', '[] | [size: Size | string[]]']) {
				expect([payload, document(extractInterfaces(`{ events: { opened: ${payload} } }`, types), {}, { opened: [{ ...text('It.'), ref: 'Sizes' }] }, { Sizes: text('Some sizes.') }).problems])
					.toEqual([payload, []])
			}
			// So have those of a union that has one of the types there and not the other one.
			expect(document(extractInterfaces('{ properties: { cell: Row | Panel, other: Either } }', ['interface Row { id: string }', 'interface Panel { title: string }', 'interface Column { width: number }', 'type Either = Row | Column']), {}, {}, { Either: both('Either.') }, { cell: { ...text('It.'), ref: 'Either' }, other: { ...text('It.'), ref: 'Either' } }).problems)
				.toContain('name-mismatch properties.cell.ref')
			// One that no type there can mean has the wrong name.
			expect(problemsOf('Size', { ref: 'Cell' }, { Cell: row('A cell.') }))
				.toEqual(['name-mismatch properties.cell.ref'])
			expect(problemsOf('Row | Size', { ref: 'Cell' }, { Cell: row('A cell.') }))
				.toEqual(['name-mismatch properties.cell.ref'])
		}, 120_000)

		it('of the items of a list have the description of their type in its own words, also written in place', () => {
			for (const [kind, list] of [['items', 'Row[]'], ['values', 'Record<string, Row>']] as const) {
				for (const isRecursive of [false, true]) {
					const types = ['interface Row { id: string }', `interface Shelf { rows: ${list}${isRecursive ? ', next?: Shelf' : ''} }`]
					const next = isRecursive ? { next: { ...text('The next.'), ref: 'Shelf' } } : {}
					const fieldsOf = (docs: object) => ({ rows: { ...text('The rows.'), [kind]: docs }, ...next })
					const typeDocs = { Row: row('A row.'), Shelf: { description: 'A shelf.', fields: fieldsOf({ ref: 'Row' }) } }
					const properties = (description: string) => ({ a: { ...text('It.'), ref: 'Shelf' }, b: { ...text('It.'), fields: fieldsOf(row(description)) } })
					for (const members of ['a: Shelf, b: Shelf', 'b: Shelf, a: Shelf']) {
						const ir = extractInterfaces(`{ properties: { ${members} } }`, types)
						expect([kind, isRecursive, document(ir, {}, {}, typeDocs, properties('A row.')).problems])
							.toEqual([kind, isRecursive, []])
						expect(document(ir, {}, {}, typeDocs, properties('Another row.')).problems.length)
							.toBeGreaterThan(0)
					}
				}
			}
		}, 120_000)

		it('of a union beside a list are accepted in an optional payload as in a whole one', () => {
			const types = ['interface Text { text: string }', 'interface Picture { url: string }', 'type Media = Text | Picture']
			const typeDocs = { Cells: { description: 'Cells.', fields: { text: text('The text.'), url: text('The url.') } } }
			for (const type of ['Media | string[]', 'Media | Record<string, string>', 'Text | Picture | string[]']) {
				for (const payload of [`[cell: ${type}]`, `[] | [cell: ${type}]`]) {
					expect([payload, document(extractInterfaces(`{ events: { opened: ${payload} } }`, types), {}, { opened: [{ ...text('It.'), ref: 'Cells' }] }, typeDocs).problems])
						.toEqual([payload, []])
				}
			}
		}, 120_000)

		it('named below an entry of a rest parameter describe the type also when another entry writes its docs in place', () => {
			const types = ['interface Row { id: string }', 'interface Shelf { row: Row, rows: Row[] }']
			const entry = (docs: object) => ({ ...text('A shelf.'), fields: { row: { ...text('Its row.'), ...docs }, rows: { ...text('Its rows.'), items: docs } } })
			const [byRef, inline] = [entry({ ref: 'Row' }), entry({ fields: { id: text('The id.') } })]
			// A type whose parts nothing documents, in a union of tuples.
			const names = document(extractInterfaces('{ methods: { add: (...lists: [list: Names] | [list: Names, other: Names]) => void } }', ['type Names = string[]']), { add: { params: [{ ...text('The first.'), ref: 'Names' }, text('The second.')], returns: { description: 'Nothing.' } } }, {}, { Names: text('Some names.') })
			expect([names.problems.filter(problem => !problem.includes('returns')), names.copy.types.Names!.doc.summary])
				.toEqual([[], 'Some names.'])
			const ir = extractInterfaces('{ methods: { add: (...shelves: Shelf[]) => void } }', types)
			// Also by the type docs that the type docs of an entry refer to.
			const shelf = { ...text('A shelf.'), ref: 'Shelf' }
			for (const params of [[byRef], [byRef, inline], [inline, byRef], [shelf], [shelf, inline], [inline, shelf]]) {
				const { copy, problems } = document(ir, { add: { params, returns: { description: 'Nothing.' } } }, {}, { Row: row('A row of it.'), Shelf: byRef })
				expect([problems.filter(problem => !problem.includes('returns')), copy.types.Row!.doc.summary])
					.toEqual([[], 'A row of it.'])
			}
		}, 120_000)

		it('refer to the type docs of a union below a type that another place documents in its own words', () => {
			const ir = extractInterfaces('{ config: { raw: { card: Card, section: Section }, resolved: {} } }', ['interface Text { text: string }', 'interface Picture { url: string }', 'type Media = Text | Picture', 'interface Card { media: Media }', 'interface Panel { title: Text }', 'type Item = Card | Panel', 'interface Part { item: Item }', 'interface Section { part: Part }'])
			const fields = { text: text('The text.'), url: text('The url.') }
			const typeDocs = { Text: { description: 'A text.', fields: { text: fields.text } }, Media: { description: 'A medium.', fields } }
			const { problems } = document(ir, {}, {}, typeDocs, null, { description: 'A config.', resolved: { description: null }, raw: { fields: {
				card: { ...text('The card.'), fields: { media: { ...text('What it shows.'), fields: { ...fields, url: text('Where the picture is.') } } } },
				section: { ...text('A section.'), fields: { part: { ...text('A part.'), fields: { item: { ...text('The item.'), fields: { media: { ...text('What it shows.'), ref: 'Media' }, title: { ...text('The title.'), ref: 'Text' } } } } } } },
			} } })
			expect(problems.filter(problem => !problem.startsWith('undocumented')))
				.toEqual([])
		}, 120_000)

		it('of a union show what they say about a member that has type docs of its own', () => {
			const ir = extractInterfaces('{ properties: { line: Line, item: Item } }', ['interface Text { text: string }', 'interface Picture { url: string }', 'type Block = Text | Picture', 'interface Line { cell: Text }', 'interface Panel { cell: Picture }', 'type Item = Line | Panel'])
			const said = (words: string) => {
				const typeDocs = { Text: { description: 'A text.', fields: { text: text('What the text says.') } }, Block: { description: 'A block.', fields: { text: text(words), url: text('The url.') } } }
				const [line, item] = ['Text', 'Block'].map(ref => ({ ...text('It.'), fields: { cell: { ...text('The cell.'), ref } } }))
				const { copy, problems } = document(ir, {}, {}, typeDocs, { line: line!, item: item! })
				return [problems, ['What the text says.', words].every(one => JSON.stringify(copy.types)
					.includes(one))]
			}
			expect([said('What the text says.'), said('The words.')])
				.toEqual([[[], true], [[], true]])
		}, 120_000)

		it('of a union can document the items of a member under the name of a field of another one', () => {
			const next = 'next: First | Second | null'
			const ir = extractInterfaces('{ properties: { a: First, b: Block } }', [`interface First { id: string, body: { text: string }, ${next} }`, `interface Second { width: number, ${next} }`, 'interface Group { title: string, body: string[], next: Block | null }', 'type Cell = First | Second', 'type Block = First | Second | Group'])
			const follows = (ref: string) => ({ next: { ...text('What follows.'), ref } })
			const first = { id: text('The id.'), body: { ...text('The body.'), fields: { text: text('The text.') } } }
			const typeDocs = {
				First: { description: 'A first.', fields: { ...first, ...follows('Cell') } },
				Cell: { description: 'A cell.', fields: { ...first, width: text('The width.'), ...follows('Cell') } },
				Block: { description: 'A block.', fields: { ...first, body: { ...first.body, items: text('A line.') }, width: text('The width.'), title: text('The title.'), ...follows('Block') } },
			}
			const { copy, problems } = document(ir, {}, {}, typeDocs, { a: { ...text('It.'), ref: 'First' }, b: { ...text('It.'), ref: 'Block' } })
			expect([problems, JSON.stringify(copy.types)
				.includes('A line.')])
				.toEqual([[], true])
		}, 120_000)

		it('of a union do not hide what another place says about a member that only they document', () => {
			const ir = extractInterfaces('{ properties: { a: Entry }, events: { b: [] | [entry: Folder] } }', ['interface Link { label: string }', 'interface Folder { name: string, target: Link }', 'interface Note { text: string, target: Entry }', 'type Entry = Folder | Link | Note'])
			const entry = { description: 'An entry.', fields: { label: text('The label.'), name: text('The name.'), text: text('The text.'), target: { ...text('What it leads to.'), ref: 'Entry' } } }
			for (const label of ['The label.', 'Another label.']) {
				const { copy, problems } = document(ir, {}, { b: [{ description: 'It.', fields: { name: text('The name.'), target: { ...text('What it leads to.'), fields: { label: text(label) } } } }] }, { Entry: entry }, { a: { description: 'It.', ref: 'Entry' } })
				expect([problems, fieldTexts(copy)
					.filter(shown => shown.endsWith('label.'))])
					.toEqual([[], [...new Set([label, 'The label.'])]])
			}
		}, 120_000)

		it('of a union do not conflict with those of its members, or of a smaller one, in the same words', () => {
			const declarations = (next: string) => [`interface First { id: string, next: ${next} | null }`, `interface Second { width: number, next: ${next} | null }`, 'interface Group { title: string, next: Block | null }', 'type Cell = First | Second', 'type Block = First | Second | Group']
			const next = (name: string) => ({ next: { ...text('What follows.'), ref: name } })
			const typeDocs = (id: string) => ({
				First: { ...text('A first.'), fields: { id: text('The id.'), ...next('Cell') } },
				Cell: { ...text('A cell.'), fields: { id: text('The id.'), width: text('The width.'), ...next('Cell') } },
				Block: { ...text('A block.'), fields: { id: text(id), width: text('The width.'), title: text('The title.'), ...next('Block') } },
			})
			for (const type of ['Cell', 'First | Second']) {
				for (const [members, places] of [['a: First, b: Block', ['First', 'Block']], ['a: Block, b: First', ['Block', 'First']], ['a: Cell, b: Block', ['Cell', 'Block']], ['a: Block, b: Cell', ['Block', 'Cell']]] as const) {
					const ir = extractInterfaces(`{ properties: { ${members} } }`, declarations(type))
					const problems = (id: string) => document(ir, {}, {}, typeDocs(id), { a: { ...text('It.'), ref: places[0] }, b: { ...text('It.'), ref: places[1] } }).problems
					expect(problems('The id.'), `${type}; ${members}`)
						.toEqual([])
					expect(problems('Another id.')
						.some(problem => problem.startsWith('docs-conflict')), `${type}; ${members}`)
						.toBe(true)
				}
			}
		}, 240_000)

		it('of a rest parameter are the same in place and with a ref', () => {
			const ir = extractInterfaces('{ properties: { shelf: Shelf }, methods: { put: (...shelves: Shelf[]) => void, list: (...them: Cell[][]) => void, both: (...them: (Row | Box)[]) => void } }', [...types, 'interface Shelf { rows: Row[] }', 'type Cell = Row | Column', 'interface Box { list: Row[] }'])
			const place = { id: text('The id.') }
			const cell = { ...place, width: text('The width.') }
			const typeDocs = { Row: row('A row.'), Cell: { ...text('A cell.'), fields: cell }, Shelf: { ...text('A shelf.'), fields: { rows: { ...text('The rows.'), items: { ref: 'Row' } } } } }
			const shelf = (items: object) => ({ ...text('It.'), fields: { rows: { ...text('The rows.'), items } } })
			const list = (items: object) => ({ ...text('It.'), items })
			const boxOrRow = { ...text('It.'), fields: { ...place, list: { ...text('The list.'), items: { ref: 'Row' } } } }
			for (const [first, second] of [[false, true], [true, false], [false, false], [true, true]]) {
				const { problems } = document(ir, {
					put: { params: [first, second].map(isRef => shelf(isRef ? { ref: 'Row' } : { fields: place })) },
					list: { params: [first, second].map(isRef => list(isRef ? { ref: 'Cell' } : { fields: cell })) },
					both: { params: [boxOrRow] },
				}, {}, typeDocs, { shelf: { ...text('It.'), ref: 'Shelf' } })
				expect(problems, `${first} ${second}`)
					.toEqual([])
			}
		}, 120_000)

		it('of a union that the types do not name are found in any order, beside types without an object, and where a value may be left out', () => {
			const cell = { Cell: { ...text('A cell.'), fields: { id: text('The id.'), width: text('The width.') } } }
			const it = { ...text('It.'), ref: 'Cell' }
			const at = (interfaces: string) => extractInterfaces(interfaces, [...types, 'type Tone = \'info\' | \'warn\'', 'type Named = Row | Column'])
			for (const type of ['Row | Column | Tone', 'Row | Tone | Column | null', 'Row | { width: number }']) {
				expect(document(at(`{ properties: { cell: ${type} } }`), {}, {}, cell, { cell: it }).problems, type)
					.toEqual([])
			}
			expect(document(at('{ properties: { cell: Row | Column | Tone, named: Named } }'), {}, {}, { Named: cell.Cell }, { cell: { ...it, ref: 'Named' }, named: { ...it, ref: 'Named' } }).problems)
				.toEqual([])
			expect(document(at('{ events: { opened: [] | [cell: Row | Column] } }'), {}, { opened: [it] }, cell).problems)
				.toEqual([])
			// The places are told apart only after all of them were read.
			for (const members of ['row: Row, cell: Row | Column', 'cell: Row | Column, row: Row']) {
				expect(document(at(`{ properties: { ${members} } }`), {}, {}, cell, { cell: it, row: it }).problems, members)
					.toEqual([])
			}
			// They say nothing about a second type: the name is a wrong one.
			expect(document(at('{ events: { opened: [] | [cell: Row | Column] } }'), {}, { opened: [it] }, { Cell: row('A cell.') }).problems)
				.toEqual(['name-mismatch events.opened.payload.0.ref'])
		}, 120_000)

		it('of a union that the types do not name are found behind those of another one', () => {
			const ir = extractInterfaces('{ properties: { spread: (Group | Figure)[], block: Block } }', ['interface Words { text: string }', 'interface Picture { url: string }', 'interface Caption { note: string }', 'type Leaf = Words | Picture', 'interface Group { content: Leaf }', 'interface Figure { content: Caption }', 'type Block = Group | Figure'])
			const typeDocs = {
				Content: { ...text('What is in it.'), fields: { text: text('The text.'), url: text('The url.'), note: text('The note.') } },
				Block: { ...text('A block.'), fields: { content: { ...text('The content.'), ref: 'Content' } } },
			}
			expect(document(ir, {}, {}, typeDocs, { spread: { ...text('It.'), items: { ref: 'Block' } }, block: { ...text('It.'), ref: 'Block' } }).problems)
				.toEqual([])
		}, 120_000)

		it('take the docs of a Method that returns no value, and of an overloaded one, as Core does', () => {
			const ir = extractInterfaces('{ methods: { a: () => void | undefined, b: () => Nothing, c: () => Row | undefined, d: { (first: string, second: string): Row, (first: string): void } } }', types)
			expect(ir.plugins[0]!.methods.map(({ signature }) => signature))
				.toEqual(['a(): void', 'b(): undefined', 'c(): Row | undefined', 'd(first: string): void'])
			expect(document(ir, { a: {}, b: {}, c: {}, d: { params: [text('The first.')] } }).problems)
				.toEqual(['missing-doc methods.c.returns'])
		}, 120_000)

		it('show the types of a payload that is a union of tuples as one union', () => {
			const ir = extractInterfaces(`{ events: { ${[
				'a: [] | [retry: () => void]',
				'b: [retry: () => void] | [count: number]',
				'c: [text: string] | [text: string, at?: number]',
				'd: [row: Row | null] | [row: string | null]',
				'e: [list: (string | null)[]] | [list: \'a | null\']',
			].join(', ')} } }`, types)
			expect(ir.plugins[0]!.events.map(({ payload }) => payload.map(({ typeText }) => typeText)))
				.toEqual([
					['(() => void) | undefined'],
					['(() => void) | number'],
					['string', 'number | undefined'],
					['Row | string | null'],
					['(string | null)[] | "a | null"'],
				])
		}, 120_000)

		it('take the docs of a payload that is a union of tuples as Core does', () => {
			const ir = extractInterfaces('{ events: { moved: [to: number] | [row: Row, from: string], closed: [] | [reason: string] } }', types)
			expect(ir.plugins[0]!.events.map(({ payload, shortest }) => [shortest, payload.map(({ label, typeText }) => [label, typeText])]))
				.toEqual([[1, [[null, 'number | Row'], ['from', 'string | undefined']]], [0, [['reason', 'string | undefined']]]])
			expect(document(ir, {}, { moved: [text('Where to.')], closed: [] }).problems)
				.toEqual([])
			expect(document(ir, {}, { moved: [row('Which row.'), text('Where from.')], closed: [text('Why.')] }).copy.plugins[0]!.events.map(({ payload }) => payload.map(({ doc }) => doc)))
				.toEqual([['Which row.', 'Where from.'], ['Why.']])
			expect(document(ir, {}, { moved: [], closed: [text('Why.'), text('What else.')] }).problems)
				.toEqual(['missing-doc events.moved.payload.0', 'name-mismatch events.closed.payload'])
		}, 120_000)
	})

	it('may form a long chain of named types', () => {
		const length = 3000
		const ir = extractState({ first: 'T0' }, Array.from({ length }, (_, index) => `interface T${index} { next?: T${index + 1}[], id: string }`)
			.concat(`interface T${length} { end: true }`))
		expect(Object.keys(ir.types))
			.toHaveLength(length + 1)
		expect(ir.plugins[0]!.typeNames)
			.toHaveLength(length + 1)
		expect(ir.types.T2999!.shape)
			.toMatchObject({ kind: 'object', properties: [{ name: 'next', shape: { kind: 'array', items: { kind: 'ref', name: 'T3000' } } }, { name: 'id' }] })
		expect(emitLlmSchema(ir))
			.toBeTypeOf('object')
		const { shape } = ir.plugins[0]!.state[0]!
		const chain = namedTypesOf({ ...ir, types: { ...ir.types, ...Object.fromEntries(Array.from({ length: 20_000 }, (_, index) => [`N${index}`, { ...ir.types.T0!, name: `N${index}`, shape: { kind: 'array', items: { kind: 'ref', name: index === 19_999 ? 'T0' : `N${index + 1}` } } }])) } } as SystemIr, { kind: 'union', members: [{ kind: 'ref', name: 'N0' }, shape] })
		expect([chain.length, chain[0], chain[19_999], chain[20_000], chain.at(-1)])
			.toEqual([20_000 + length + 1, 'N0', 'N19999', 'T0', 'T3000'])
	}, 120_000)

	it('may form a long chain of types that each name the next one deep inside', () => {
		const length = 300
		const nested = (name: string): string => `${'{ in: '.repeat(13)}${name}${' }'.repeat(13)}`
		const ir = extractState({ first: 'T0' }, Array.from({ length }, (_, index) => `interface T${index} { next?: ${nested(`T${index + 1}`)} }`)
			.concat(`interface T${length} { end: true }`))
		expect(Object.keys(ir.types))
			.toHaveLength(length + 1)
	}, 120_000)
})

describe('shapes: named types behind optional properties, recursion, widget references, no constraint keywords', () => {
	let shapesIr: SystemIr
	beforeAll(() => {
		shapesIr = extractIr({
			modulePath: resolve(here, 'fixtures/shapes-system.ts'),
			exportName: 'shapesSystem',
			tsconfigPath,
			runtime: collectRuntimeFacts(shapesSystem, inspectPlugin as never),
			cwd: root,
		})
	}, 180_000)

	const validForm = { fields: ['a', 'b'], weights: { a: 1 }, retries: null, extraFields: null, hidden: ['h'], step: 1, people: [], limit: null, title: 't', reviewers: ['other'] }

	const formProperties = (): Record<string, JsonSchema> => {
		const schema = emitConfigSchema(shapesIr, shapesIr.plugins[0]!)!
		return ((schema.$defs as Record<string, JsonSchema>).type_FormRawConfig!.properties) as Record<string, JsonSchema>
	}

	it('states the shape only: a constraint is the prose of the description, never a keyword', () => {
		const properties = formProperties()
		expect(properties.fields)
			.toEqual({ type: 'array', items: { type: 'string', description: 'A field name.' }, description: 'The field names, each once: at least one, each matching `^[a-z]+$`.' })
		expect(properties.weights)
			.toEqual({ type: 'object', additionalProperties: { type: 'number' }, description: 'Weight per field name: from 1 to 8 entries, keys matching `^[a-z]+$`, each weight above 0.' })
		expect(properties.pageSize)
			.toEqual({ type: 'number', description: 'How many fields are shown per page: a whole number, at least 1.' })
		expect(properties.step)
			.toEqual({ enum: [1, 100, 500], description: 'The step.' })
		const schema = emitConfigSchema(shapesIr, shapesIr.plugins[0]!)!
		expect(validateSchema(schema, validForm))
			.toEqual([])
		// What the prose rules out is `validate`'s to refuse: the schema accepts it.
		expect(validateSchema(schema, { ...validForm, fields: ['a', 'a'], weights: {}, pageSize: 1.5 }))
			.toEqual([])
		const keywords = new Set<string>()
		const walk = (node: unknown): void => {
			if (typeof node !== 'object' || node === null)
				return
			for (const [key, value] of Object.entries(node)) {
				keywords.add(key)
				walk(value)
			}
		}
		walk(emitFullSchema(shapesIr))
		for (const keyword of ['minimum', 'maximum', 'exclusiveMinimum', 'multipleOf', 'minLength', 'maxLength', 'minItems', 'maxItems', 'uniqueItems', 'minProperties', 'maxProperties', 'propertyNames', 'pattern', 'format', 'default', 'examples']) {
			expect(keywords.has(keyword), keyword)
				.toBe(false)
		}
	})

	it('keeps the name of a type behind an optional property and inside a written union, with its type docs', () => {
		const properties = formProperties()
		expect(properties.visibleWhen)
			.toEqual({ $ref: '#/$defs/type_Rule', description: 'Show the form only while this holds.' })
		expect(properties.required)
			.toEqual({ anyOf: [{ type: 'boolean' }, { $ref: '#/$defs/type_Rule' }], description: 'Whether the form must be filled in: always, never, or while a rule holds.' })
		const rule = (emitConfigSchema(shapesIr, shapesIr.plugins[0]!)!.$defs as Record<string, JsonSchema>).type_Rule!
		expect(rule.description)
			.toBe('A condition on another field, or a combination of conditions.')
		// The recursive type docs (a `ref` thunk) document the inner Rule too.
		expect(rule.anyOf)
			.toEqual([
				{ type: 'object', properties: { field: { type: 'string', description: 'The field that must be filled in.' } }, required: ['field'], additionalProperties: false },
				{ type: 'object', properties: { all: { type: 'array', items: { $ref: '#/$defs/type_Rule' }, description: 'Conditions that must all hold.' } }, required: ['all'], additionalProperties: false },
			])
	})

	it('leaves an unnamed recursive type untyped instead of expanding it', () => {
		expect(formProperties().extra)
			.toEqual({ description: 'Anything the host stores with the form.' })
	})

	it('reads a union with null and the aliases of an array and of a nullable number', () => {
		const properties = formProperties()
		expect(properties.retries)
			.toEqual({ anyOf: [{ type: 'number' }, { type: 'null' }], description: 'Retries, a whole number of at least 0, or `null` for the default.' })
		expect(properties.hidden)
			.toEqual({ $ref: '#/$defs/type_Names', description: 'Hidden field names: at least one, each matching `^[a-z]+$`.' })
		expect(properties.limit)
			.toEqual({ $ref: '#/$defs/type_MaybeCount', description: 'The limit, or `null` for none.' })
		expect(properties.people)
			.toEqual({ type: 'array', items: { $ref: '#/$defs/type_Person' }, description: 'The people.' })
		expect((emitConfigSchema(shapesIr, shapesIr.plugins[0]!)!.$defs as Record<string, JsonSchema>).type_Person)
			.toEqual({ type: 'object', properties: { name: { type: 'string', description: 'The name.' } }, required: ['name'], additionalProperties: false })
	})

	it('reads WidgetRef inside a list: the items are annotated widget references', () => {
		expect(formProperties().reviewers)
			.toEqual({ type: 'array', items: { 'type': 'string', 'x-widgetRef': ['Form'], 'description': 'Must be the id of a widget of type Form in the same document.' }, description: 'The Forms that review this one.' })
		expect(profileViolations(emitLlmSchema(shapesIr)))
			.toEqual([])
		// The docs object names the types on the member that holds the list.
		expect(emitDocs(shapesIr).types.FormRawConfig!.fields!.reviewers!.tags)
			.toEqual({ widgetRef: 'Form' })
	})

	it('enforces in validate what the descriptions state', () => {
		const compile = (config: unknown) => shapesSystem.createBlueprint({ id: 'form', type: 'Form', config } as never)
		expect(compile(validForm).status)
			.toBe('valid')
		const invalid: [string, Record<string, unknown>][] = [
			['no field', { fields: [] }],
			['a repeated field', { fields: ['a', 'a'] }],
			['a field outside the pattern', { fields: ['A'] }],
			['no weight', { weights: {} }],
			['nine weights', { weights: Object.fromEntries('abcdefghi'.split('')
				.map(key => [key, 1])) }],
			['a weight of 0', { weights: { a: 0 } }],
			['a pageSize that is not whole', { pageSize: 1.5 }],
			['a negative retries', { retries: -1 }],
			['a repeated extra field', { extraFields: ['a', 'a'] }],
			['no hidden field', { hidden: [] }],
		]
		for (const [label, change] of invalid) {
			expect(compile({ ...validForm, ...change }).status, label)
				.toBe('invalid')
		}
	})

	it('shares the entry of a type documented the same way in two places: the check passes', () => {
		// FormRawConfig is the raw and the resolved config, with the same docs.
		expect(checkIr(shapesIr))
			.toMatchObject({ ok: true, problems: [] })
		expect(shapesIr.types.FormRawConfig!.doc.summary)
			.toBe('The raw config of a Form.')
		expect(shapesIr.plugins[0]!.config!.rawShape)
			.toEqual({ kind: 'ref', name: 'FormRawConfig' })
	})

	/** Applies the shapes System's docs, changed by `edit`, to a copy of its IR. */
	const shapesWith = (edit: (form: NonNullable<RuntimeFacts['plugins'][number]['docs']>) => void): SystemIr => {
		const facts = collectRuntimeFacts(shapesSystem, inspectPlugin as never)
		const form = facts.plugins[0]!.docs!
		form.config!.raw = structuredClone(form.config!.raw)
		form.config!.resolved = structuredClone(form.config!.resolved)
		edit(form)
		const copy = structuredClone(shapesIr)
		copy.mismatches = []
		applyRuntimeFacts(copy, facts)
		return copy
	}
	interface FieldsNode { fields?: Record<string, unknown> }

	it('keeps the docs of each place when the places of a named type document it differently', () => {
		const copy = shapesWith((form) => {
			;((form.config!.resolved as FieldsNode).fields!.title as { description: string }).description = 'The title, as resolved.'
		})
		expect(checkIr(copy))
			.toMatchObject({ ok: true, problems: [] })
		const config = copy.plugins[0]!.config!
		const title = (shape: Shape) => (shape as Extract<Shape, { kind: 'object' }>).properties.find(property => property.name === 'title')!.doc.summary
		expect([config.rawShape.kind, (config.rawShape as { copyOf?: string }).copyOf, title(config.rawShape)])
			.toEqual(['object', 'FormRawConfig', 'The title.'])
		expect([config.resolvedShape.kind, (config.resolvedShape as { copyOf?: string }).copyOf, title(config.resolvedShape)])
			.toEqual(['object', 'FormRawConfig', 'The title, as resolved.'])
		// No place's docs are the type's: its entry keeps its description and no field docs.
		expect(copy.types.FormRawConfig!.doc.summary)
			.toBe('The raw config of a Form.')
		expect(title(copy.types.FormRawConfig!.shape))
			.toBe('')
		// The config schema holds the place's docs inline; the named types inside the copy stay references.
		const schema = emitConfigSchema(copy, copy.plugins[0]!)!
		expect((schema.properties as Record<string, JsonSchema>).title)
			.toEqual({ type: 'string', description: 'The title.' })
		expect((schema.properties as Record<string, JsonSchema>).visibleWhen)
			.toEqual({ $ref: '#/$defs/type_Rule', description: 'Show the form only while this holds.' })
		expect(Object.keys(schema.$defs as object))
			.not
			.toContain('type_FormRawConfig')
		expect(profileViolations(emitLlmSchema(copy)))
			.toEqual([])
		expect(emitDocs(copy).plugins.Form!.config!.schema)
			.toEqual(schema)
		// A copy keeps the type's own description and its declaration, as the shared entry did.
		expect(schema.description)
			.toBe('The fields of the form and how they are shown. The raw config of a Form.')
		const reference = Object.entries(emitSkills(copy, { fullSchema: '{}', llmSchema: '{}' }))
			.find(([path]) => path.endsWith('source-json-authoring/references/form.md'))![1]
		expect(reference)
			.toContain('export interface FormRawConfig {')
		expect(reference)
			.toContain('- `title`: The title.')
		expect(reference)
			.toContain('- `FormRawConfig`: The raw config of a Form.')
	})

	it('still reports places of a recursive type that document it differently', () => {
		const copy = shapesWith((form) => {
			;(form.config!.raw as FieldsNode).fields!.visibleWhen = {
				description: 'Show the form only while this holds.',
				fields: { field: { description: 'Another field.' }, all: { description: 'Conditions that must all hold.', items: { ref: 'Rule' } } },
			}
		})
		expect(checkIr(copy).problems.map(problem => [problem.kind, problem.where]))
			.toEqual([['docs-conflict', 'Form: config.raw.fields.visibleWhen']])
	})

	it('gives a named member of a union the docs of the union\'s keys it has, and reports one it leaves out', () => {
		const nameFilter = shapesIr.types.NameFilter!.shape as Extract<Shape, { kind: 'object' }>
		expect(nameFilter.properties.map(property => [property.name, property.doc.summary]))
			.toEqual([['name', 'List the person with this name.']])
		expect(emitDocs(shapesIr).types.NameFilter!.fields!.name!.summary)
			.toBe('List the person with this name.')
		const copy = shapesWith((form) => {
			delete (form.types.Filter as FieldsNode).fields!.name
		})
		expect(checkIr(copy).problems.map(problem => [problem.kind, problem.where]))
			.toEqual([['missing-doc', 'Form: types.Filter.fields.name']])
	})

	it('takes `{}` as the docs of a config with no field, and reports a description there that nothing shows', () => {
		expect(shapesIr.plugins[1]!.config!.rawShape)
			.toEqual({ kind: 'object', properties: [] })
		const facts = collectRuntimeFacts(shapesSystem, inspectPlugin as never)
		facts.plugins[1]!.docs!.config!.raw = { description: 'No field.' }
		const copy = structuredClone(shapesIr)
		applyRuntimeFacts(copy, facts)
		expect(checkIr(copy).problems.map(problem => [problem.kind, problem.where]))
			.toEqual([['unused-doc', 'Done: config.raw']])
	})
})

describe('emitLlmSchema', () => {
	it('obeys the LLM profile', () => {
		const schema = emitLlmSchema(ir)
		expect(schema.type)
			.toBe('object')
		expect(profileViolations(schema))
			.toEqual([])
	})

	it('stays within the optional and union parameter limits the profile is sized for', () => {
		// The limits the owner cited for non-strict structured output: at most 24 optional and 16 union-typed parameters.
		let optional = 0
		let unions = 0
		const count = (node: unknown): void => {
			if (typeof node !== 'object' || node === null)
				return
			if (Array.isArray(node)) {
				node.forEach(count)
				return
			}
			const object = node as JsonSchema
			if (Array.isArray(object.anyOf) && !object.anyOf.every(member => typeof (member as JsonSchema).$ref === 'string' && String((member as JsonSchema).$ref)
				.startsWith('#/$defs/node_'))) {
				unions++
			}
			if (object.type === 'object' && typeof object.properties === 'object' && object.properties !== null) {
				optional += Object.keys(object.properties)
					.filter(key => !((object.required ?? []) as string[]).includes(key)).length
			}
			Object.values(object)
				.forEach(count)
		}
		count(emitLlmSchema(ir))
		expect(optional)
			.toBeLessThanOrEqual(24)
		expect(unions)
			.toBeLessThanOrEqual(16)
		expect(JSON.stringify(emitLlmSchema(ir))).not.toContain('"type":"null"')
	})

	it('the profile walker catches each rule', () => {
		expect(profileViolations({ type: 'object', properties: { a: { anyOf: [{ type: 'string' }, { type: 'null' }] } }, required: [], additionalProperties: false }))
			.toEqual(['#: optional property a is a null union'])
		expect(profileViolations({ type: 'object', properties: {}, required: ['a'], additionalProperties: false }))
			.toEqual(['#: required names the unknown property a'])
		expect(profileViolations({ type: 'object', properties: { a: { type: 'string', minLength: 1 } }, required: ['a'], additionalProperties: false }))
			.toEqual(['#/properties/a: forbidden keyword minLength'])
		expect(profileViolations({ type: 'object', properties: {}, required: [] }))
			.toEqual(['#: object without additionalProperties: false'])
		expect(profileViolations({ type: 'string', anyOf: [{ type: 'null' }] }))
			.toEqual(['#: anyOf mixed with type/properties'])
		expect(profileViolations({ $ref: '#/$defs/a', $defs: { a: { type: 'array', items: { $ref: '#/$defs/a' } } } }))
			.toEqual(['#/$defs/a: recursive'])
	})

	it('validates the flat form of the example, with dictionaries as entry lists', () => {
		const schema = emitLlmSchema(ir)
		const { treeToFlat } = createFlatConverter(ir)
		const flat = treeToFlat(structuredClone(example))
		expect(validateSchema(schema, flat))
			.toEqual([])
		expect(flat.nodes[0])
			.toEqual({
				id: 'survey',
				type: 'Survey',
				config: { title: [{ key: 'en', value: 'How was the workshop?' }, { key: 'zh-TW', value: '工作坊體驗如何？' }], maxQuestions: 5 },
				slots: ['header', 'questions', 'footer'],
			})
		expect(flat.nodes.slice(1)
			.map(node => [node.id, node.parent, node.slot]))
			.toEqual([
				['intro', 'survey', 'header'],
				['overall', 'survey', 'questions'],
				['topics', 'survey', 'questions'],
				['thanks', 'survey', 'footer'],
			])
	})

	it('states where each type may go, from the slot expectations', () => {
		const defs = emitLlmSchema(ir).$defs as Record<string, JsonSchema>
		const placement = (type: string): string => ((defs[`node_${type}`]!.properties as Record<string, JsonSchema>).slot!.description as string)
		expect(placement('Rating'))
			.toContain('A Rating may go into: Survey.header, Survey.questions.')
		expect(placement('Note'))
			.toContain('A Note may go into: Survey.header, Survey.footer.')
		expect(placement('Survey'))
			.toContain('A Survey may go into: Survey.header.')
		expect(defs.node_Survey!.description)
			.toBe('A survey: a header, the questions in order, and a footer note. The root of a survey document. It counts the answered questions through the `questions` contract. Slots: header (any widget): Anything shown above the questions.; questions (Rating, Choice): The questions, in order.; footer (Note): Closing notes shown under the questions.')
	})

	it('puts the descriptions, constraints included, into prose, not keywords', () => {
		const defs = emitLlmSchema(ir).$defs as Record<string, JsonSchema>
		const maxQuestions = (defs.type_SurveyRawConfig!.properties as Record<string, JsonSchema>).maxQuestions!
		expect(maxQuestions)
			.toEqual({ type: 'number', description: 'The most questions the survey may hold: from 1 to 20; 10 when left out. Optional: leave the key out when unused.' })
		expect(((defs.node_Survey!.properties as Record<string, JsonSchema>).config!).description)
			.toBe('How the survey is titled and where it is sent.')
		expect(defs.node_Survey!.required)
			.toEqual(['id', 'type', 'config'])
		expect(defs.node_Note!.required)
			.toEqual(['id', 'type'])
	})
})

describe('flat and tree converters', () => {
	it('round-trips valid and invalid sources to exactly the same source and the same compile result', () => {
		const { treeToFlat, flatToTree } = createFlatConverter(ir)
		const sources: [string, unknown][] = [['the example', example], ...invalidSources()]
		for (const [label, source] of sources) {
			// The flat form is JSON: it must survive serialization on its way through a model.
			const roundTripped = flatToTree(JSON.parse(JSON.stringify(treeToFlat(structuredClone(source)))))
			expect(roundTripped, label)
				.toStrictEqual(source)
			// Key order too, for a node of the recognized keys only (an unrecognized key moves behind them).
			if (label === 'the example') {
				expect(JSON.stringify(roundTripped), label)
					.toBe(JSON.stringify(source))
			}
			const expected = surveySystem.createBlueprint(structuredClone(source))
			const actual = surveySystem.createBlueprint(roundTripped)
			expect(actual.status, label)
				.toBe(expected.status)
			expect(actual.diagnostics.map(diagnostic => diagnostic.code), label)
				.toEqual(expected.diagnostics.map(diagnostic => diagnostic.code))
		}
		// Both outcomes occur, so the comparison above is not vacuous.
		expect(new Set(sources.map(([, source]) => surveySystem.createBlueprint(structuredClone(source)).status)))
			.toEqual(new Set(['valid', 'invalid']))
	})

	it('keeps meta, empty slots, an explicit null config and unrecognized keys', () => {
		const { treeToFlat, flatToTree } = createFlatConverter(ir)
		const tree = {
			id: 'root',
			type: 'Survey',
			config: { title: { en: 'T' }, maxQuestions: null, unknownKey: { a: 1 } },
			slots: {
				header: [],
				questions: [
					{ id: 'a', type: 'Rating', config: null, meta: { note: [1, null] } },
					{ id: 'b', type: 'Unregistered', config: { title: { en: 'kept as written' } }, slots: {}, extra: true },
				],
			},
			meta: null,
		}
		const flat = treeToFlat(structuredClone(tree))
		expect(flat.nodes)
			.toEqual([
				{ id: 'root', type: 'Survey', config: { title: [{ key: 'en', value: 'T' }], maxQuestions: null, unknownKey: { a: 1 } }, slots: ['header', 'questions'], meta: null },
				{ id: 'a', type: 'Rating', parent: 'root', slot: 'questions', config: null, meta: { note: [1, null] } },
				{ id: 'b', type: 'Unregistered', parent: 'root', slot: 'questions', config: { title: { en: 'kept as written' } }, slots: [], extra: true },
			])
		expect(flatToTree(JSON.parse(JSON.stringify(flat))))
			.toStrictEqual(tree)
	})

	it('refuses lists that are not one tree', () => {
		const { flatToTree } = createFlatConverter(ir)
		const node = (id: string, parent: string | null) => (parent === null ? { id, type: 'Note' } : { id, type: 'Note', parent, slot: 'footer' })
		expect(() => flatToTree({ nodes: [] }))
			.toThrow(FlatConversionError)
		expect(() => flatToTree({ nodes: [node('a', null), node('b', null)] }))
			.toThrow('More than one node has parent null')
		expect(() => flatToTree({ nodes: [node('a', null), node('b', 'missing')] }))
			.toThrow('which is not a node')
		expect(() => flatToTree({ nodes: [node('a', null), node('a', 'a')] }))
			.toThrow('used more than once')
		expect(() => flatToTree({ nodes: [node('a', null), node('b', 'c'), node('c', 'b')] }))
			.toThrow('cycle')
	})
})

describe('--check', () => {
	/** The --check problems of the fixture System after `edit` changed its `plugin.docs` as the runtime reports them. */
	const problemsWith = (edit: (facts: RuntimeFacts) => void) => {
		const facts = collectRuntimeFacts(surveySystem, inspectPlugin as never)
		edit(facts)
		const copy = structuredClone(ir)
		copy.mismatches = []
		applyRuntimeFacts(copy, facts)
		return checkIr(copy).problems
	}
	type Node = NonNullable<NonNullable<RuntimeFacts['plugins'][number]['docs']>['types'][string]>
	const fieldsOf = (node: Node | null | undefined): Record<string, Node | null> => node!.fields!

	it('passes on the fully documented fixture System, counting every description once', () => {
		const result = checkIr(ir)
		expect(result)
			.toMatchObject({ ok: true, problems: [] })
		expect(result.documented)
			.toBe(result.members)
		expect(result.members)
			.toBe(70)
	})

	it('reports each undocumented marker with its plugin and docs path', () => {
		const result = checkIr(fixtureIr)
		expect(result.ok)
			.toBe(false)
		expect(result.problems)
			.toEqual([
				{ kind: 'undocumented', severity: 'error', where: 'Counter: config', message: 'Counter: config is undocumented.' },
				{ kind: 'undocumented', severity: 'error', where: 'Counter: slots.items', message: 'Counter: slots.items is undocumented.' },
				{ kind: 'undocumented', severity: 'error', where: 'Counter: state.step', message: 'Counter: state.step is undocumented.' },
				{ kind: 'undocumented', severity: 'error', where: 'Counter: methods.add.params.0', message: 'Counter: methods.add.params.0 is undocumented.' },
				{ kind: 'undocumented', severity: 'error', where: 'Counter: methods.add.params.1.fields.silent', message: 'Counter: methods.add.params.1.fields.silent is undocumented.' },
				{ kind: 'undocumented', severity: 'error', where: 'Counter: reasons.too-large.details.fields.limit', message: 'Counter: reasons.too-large.details.fields.limit is undocumented.' },
			])
		expect(result)
			.toMatchObject({ members: 14, documented: 8 })
		// `undocumented` on the config waives the docs of `raw` and `resolved`: nothing is reported missing below it.
		expect(fixtureIr.plugins[0]!.state.map(member => member.doc.summary))
			.toEqual(['The current count, at least 0.', '', 'The largest count.'])
	})

	it('cross-checks the names of plugin.docs against the types: members, fields and positions', () => {
		const problems = problemsWith((facts) => {
			const survey = facts.plugins[0]!.docs!
			const rating = facts.plugins[1]!.docs!
			delete (survey.state as Record<string, unknown>).submitted
			;(survey.methods as Record<string, unknown>).extra = { description: 'Not a Method of the types.' }
			fieldsOf(rating.config!.raw).colour = { description: 'Not a field of the types.' }
			delete fieldsOf(rating.config!.raw).scale
			delete (survey.watchers as Record<string, unknown>).reopen
			rating.methods!.rate!.params = [{ description: 'The value.' }, { description: 'One too many.' }]
		})
		expect(problems.map(problem => [problem.kind, problem.where]))
			.toEqual([
				['name-mismatch', 'Survey: state'],
				['name-mismatch', 'Survey: methods'],
				['name-mismatch', 'Survey: watchers'],
				['name-mismatch', 'Rating: config.raw.fields.colour'],
				['missing-doc', 'Rating: config.raw.fields.scale'],
				['name-mismatch', 'Rating: methods.rate.params'],
			])
		expect(problems.map(problem => problem.message))
			.toEqual([
				'Survey: state: declared in the types but not in plugin.docs: submitted.',
				'Survey: methods: in plugin.docs but not declared in the types: extra.',
				'Survey: watchers: declared in the types but not in plugin.docs: reopen.',
				'Rating: config.raw.fields.colour documents a field the type does not have.',
				'Rating: config.raw.fields.scale is missing: the type declares the field "scale".',
				'Rating: methods.rate.params has 2 entries, but the types declare 1 position(s).',
			])
	})

	it('reports a ref whose type docs name is not the name of the type there', () => {
		const problems = problemsWith((facts) => {
			fieldsOf(facts.plugins[0]!.docs!.config!.raw).title!.ref = 'SubmitSummary'
		})
		expect(problems)
			.toContainEqual({
				kind: 'name-mismatch',
				severity: 'error',
				where: 'Survey: config.raw.fields.title.ref',
				message: 'Survey: config.raw.fields.title refers to the type docs "SubmitSummary", but the type there is I18nText: the type docs name is the type\'s $defs entry, so it must be the type\'s name.',
			})
	})

	it('reports two type docs with one name that differ', () => {
		const typeDocs = problemsWith((facts) => {
			facts.plugins[1]!.docs!.types.I18nText = { description: 'Another text per language.' }
		})
		expect(typeDocs.map(problem => [problem.kind, problem.where]))
			.toEqual([['docs-conflict', 'Rating: types.I18nText']])
	})

	it('keeps inline docs that differ from the type docs at their place, in a copy of the type', () => {
		const facts = collectRuntimeFacts(surveySystem, inspectPlugin as never)
		fieldsOf(facts.plugins[2]!.docs!.config!.raw).options!.items = { fields: { id: { description: 'An id.' }, label: { description: 'A label.', ref: 'I18nText' } } }
		const copy = structuredClone(ir)
		copy.mismatches = []
		applyRuntimeFacts(copy, facts)
		expect(checkIr(copy).problems)
			.toEqual([])
		const choice = copy.plugins[2]!.config!
		const options = (choice.rawShape as Extract<Shape, { kind: 'object' }>).properties.find(property => property.name === 'options')!.shape as Extract<Shape, { kind: 'array' }>
		expect(options.items)
			.toMatchObject({ kind: 'object', copyOf: 'ChoiceOption' })
		expect((options.items as Extract<Shape, { kind: 'object' }>).properties.map(property => [property.name, property.doc.summary, property.shape]))
			.toEqual([['id', 'An id.', { kind: 'string' }], ['label', 'A label.', { kind: 'ref', name: 'I18nText' }]])
		// The resolved options and the type's entry keep the type docs.
		expect((choice.resolvedShape as Extract<Shape, { kind: 'object' }>).properties.find(property => property.name === 'options')!.shape)
			.toEqual({ kind: 'array', items: { kind: 'ref', name: 'ChoiceOption' } })
		expect(copy.types.ChoiceOption)
			.toEqual(ir.types.ChoiceOption)
		const schemaItems = (emitConfigSchema(copy, copy.plugins[2]!)!.properties as Record<string, JsonSchema>).options!.items as JsonSchema
		expect((schemaItems.properties as Record<string, JsonSchema>).id!.description)
			.toBe('An id.')
		// Applied again with the System's own docs, the place refers to the type again.
		applyRuntimeFacts(copy, collectRuntimeFacts(surveySystem, inspectPlugin as never))
		expect(copy.plugins)
			.toEqual(ir.plugins)
	})

	it('takes a description written beside a ref as the type\'s, and reports one that differs or that nothing can show', () => {
		const choiceDescription = 'One option of a choice question.'
		// The same text as the type docs: it agrees, nothing to report.
		expect(problemsWith((facts) => {
			fieldsOf(facts.plugins[2]!.docs!.config!.raw).options!.items = { description: choiceDescription, ref: 'ChoiceOption' }
		}))
			.toEqual([])
		// A different text would have been dropped: it conflicts with the type docs' description.
		expect(problemsWith((facts) => {
			fieldsOf(facts.plugins[2]!.docs!.config!.raw).options!.items = { description: 'ONE OPTION', ref: 'ChoiceOption' }
		}))
			.toEqual([{
				kind: 'docs-conflict',
				severity: 'error',
				where: 'Choice: config.raw.fields.options.items',
				message: 'Choice: config.raw.fields.options.items describes ChoiceOption differently from Choice: types.ChoiceOption, and ChoiceOption has one $defs entry.',
			}])
		// Rating's raw config is an inline object: a description of it can appear nowhere.
		expect(problemsWith((facts) => {
			(facts.plugins[1]!.docs!.config!.raw as { description?: string }).description = 'The raw config of a rating.'
		}))
			.toEqual([{
				kind: 'unused-doc',
				severity: 'error',
				where: 'Rating: config.raw',
				message: 'Rating: config.raw describes a value that is not one named type, so no output shows this description: write it on the field that holds the value, or in the type docs of a named type.',
			}])
	})

	it('cannot check without the runtime: no plugin.docs was read', () => {
		const typesOnly = structuredClone(ir)
		typesOnly.prose = false
		typesOnly.docsIssues = []
		expect(checkIr(typesOnly).problems.map(problem => problem.kind))
			.toEqual(['no-docs'])
	})
})

describe('emitDocs', () => {
	it('is plain JSON with every section of a plugin', () => {
		const docs = emitDocs(ir)
		expect(JSON.parse(JSON.stringify(docs)))
			.toStrictEqual(docs)
		expect(Object.keys(docs.plugins))
			.toEqual(['Survey', 'Rating', 'Choice', 'Note'])
		const survey = docs.plugins.Survey!
		expect(survey)
			.toMatchObject({
				type: 'Survey',
				summary: 'A survey: a header, the questions in order, and a footer note.',
				config: { summary: 'How the survey is titled and where it is sent.', omittable: false, rawType: 'SurveyRawConfig', schema: emitConfigSchema(ir, ir.plugins[0]!) },
				slots: {
					header: { expectedTypes: null, contract: null, expectation: 'WidgetChild' },
					questions: { expectedTypes: ['Rating', 'Choice'], contract: '{ properties: { answered: boolean; }; }' },
					footer: { summary: 'Closing notes shown under the questions.', expectedTypes: ['Note'] },
				},
				state: { submitted: { summary: 'Whether the survey was sent.', type: 'boolean', authorWritable: false } },
				properties: { progress: { type: 'number', summary: 'The share of answered questions, from 0 to 1.', tags: {} } },
				methods: { submit: { signature: 'submit(): boolean', params: [], returns: { type: 'boolean', summary: 'Whether the survey was sent by this call.' } } },
				watchers: { reopen: { summary: 'Opens the survey again when the share of answered questions changes after it was sent.', remarks: '' } },
				events: { submitted: { summary: 'The survey was sent.', payload: [{ label: 'summary', type: 'SubmitSummary', summary: 'How many questions were answered, of how many.' }] } },
				reasons: { 'empty-title': { details: null }, 'too-many-questions': { details: '{ max: number; count: number; }' } },
			})
		expect(docs.plugins.Rating!.methods!.rate!.params)
			.toEqual([{ name: 'value', type: 'number', optional: false, summary: 'The value, from 1 to the scale.' }])
		// A widget reference is named where @widgetRef was: the field's tags.
		expect(docs.types.ChoiceOption!.fields!.label)
			.toMatchObject({ summary: 'The label shown for the option.', tags: {}, optional: false })
	})

	it('names the types of a widget reference in the tags of the member that holds it', () => {
		const copy = structuredClone(ir)
		copy.plugins[1]!.state[0]!.shape = { kind: 'union', members: [{ kind: 'string', widgetRef: ['Rating', 'Choice'] }, { kind: 'null' }] }
		expect(emitDocs(copy).plugins.Rating!.state!.value!.tags)
			.toEqual({ widgetRef: 'Rating | Choice' })
	})

	it('writes null for an undeclared capability', () => {
		expect(emitDocs(ir).plugins.Note)
			.toMatchObject({ slots: null, state: null, properties: null, methods: null, watchers: null, events: null, reasons: null })
	})
})

describe('the committed example output', () => {
	it('is what the generator writes today', () => {
		const files = generateFiles(ir, { example })
		const directory = resolve(here, '../examples/survey')
		for (const [path, content] of Object.entries(files)) {
			expect(readFileSync(resolve(directory, path), 'utf8'), path)
				.toBe(content)
		}
		// Nothing stale is left behind: the manifest is the complete list.
		const onDisk: string[] = []
		const walk = (relative: string): void => {
			for (const entry of readdirSync(resolve(directory, relative), { withFileTypes: true })) {
				const path = relative === '' ? entry.name : `${relative}/${entry.name}`
				if (entry.isDirectory())
					walk(path)
				else
					onDisk.push(path)
			}
		}
		walk('')
		expect(onDisk.sort())
			.toEqual(Object.keys(files)
				.sort())
	})

	it('enforces in validate every constraint its descriptions state, which the schema no longer carries', () => {
		const slots = example.slots as Record<string, Record<string, unknown>[]>
		const [overall, topics] = slots.questions as [Record<string, any>, Record<string, any>]
		const withQuestion = (index: 0 | 1, config: Record<string, unknown>): unknown => {
			const questions = [overall, topics].map(question => structuredClone(question))
			questions[index]!.config = { ...questions[index]!.config, ...config }
			return { ...example, slots: { ...slots, questions } }
		}
		const option = (id: string) => ({ id, label: { en: id } })
		const cases: [string, unknown, string][] = [
			['maxQuestions above 20', { ...example, config: { ...(example.config as object), maxQuestions: 99 } }, 'survey'],
			['maxQuestions below 1', { ...example, config: { ...(example.config as object), maxQuestions: 0 } }, 'survey'],
			['a submitUrl that is not a URI', { ...example, config: { ...(example.config as object), submitUrl: 'not a uri' } }, 'survey'],
			['a scale above 10', withQuestion(0, { scale: 99 }), 'overall'],
			['a scale below 3', withQuestion(0, { scale: 2 }), 'overall'],
			['a single option', withQuestion(1, { options: [option('plugins')] }), 'topics'],
			['an option id outside the pattern', withQuestion(1, { options: [option('BAD ID'), option('renderers')] }), 'topics'],
			['an option id used twice', withQuestion(1, { options: [option('plugins'), option('plugins')] }), 'topics'],
		]
		for (const [label, source, widget] of cases) {
			// The schema states the shape only, so it accepts each of these; the plugin's validate refuses them.
			expect(validateSchema(emitFullSchema(ir), source), label)
				.toEqual([])
			const blueprint = surveySystem.createBlueprint(structuredClone(source) as never)
			expect(blueprint.status, label)
				.toBe('invalid')
			expect(blueprint.diagnostics.map(diagnostic => [diagnostic.code, (diagnostic.location as { node?: { id?: string } }).node?.id]), label)
				.toContainEqual(['invalid-widget-config', widget])
		}
	})

	it('shows an example document that compiles without diagnostics', () => {
		expect(surveySystem.createBlueprint(structuredClone(example)))
			.toMatchObject({ status: 'valid', diagnostics: [] })
		expect(generateFiles(ir, { example })['skills/survey-system-source-json-authoring/SKILL.md'])
			.toContain(JSON.stringify(example, null, 2))
	})

	it('does not send readers to the private package, refers to the Vue adapter\'s skill for the API, and writes no JSDoc or constraint tags', () => {
		const files = generateFiles(ir)
		const authoring = files['skills/survey-system-source-json-authoring/SKILL.md']!
		expect(authoring).not.toContain('@deviltea/widget-docs-generator')
		expect(authoring).not.toContain('flatToTree')
		const renderer = files['skills/survey-system-renderer-implementation/SKILL.md']!
		expect(renderer)
			.toContain('createWidgetVueRenderer(system, renderers => renderers\n\t.Survey(SurveyRenderer)\n\t.Rating(RatingRenderer)\n\t.Choice(ChoiceRenderer)\n\t.Note(NoteRenderer))')
		expect(renderer)
			.toContain('`widget-vue-renderer` skill, which ships with `@deviltea/widget-vue` in `skills/widget-vue-renderer/`')
		// The API itself (the accessor table, the rules) lives in that skill, versioned with the adapter.
		expect(renderer).not.toContain('| Accessor |')
		expect(renderer).not.toContain('packages/vue/src')
		for (const type of ['survey', 'rating', 'choice', 'note']) {
			expect(renderer)
				.toContain(`\`references/${type}.md\``)
			expect(files[`skills/survey-system-renderer-implementation/references/${type}.md`], type)
				.toBeDefined()
		}
		for (const [path, content] of Object.entries(files)) {
			expect(content).not.toContain('writes nothing and emits nothing')
			if (!path.endsWith('.json')) {
				expect(content, path).not.toContain('JSDoc')
				for (const tag of ['@minimum', '@pattern', '@widgetRef', '@remarks', '@param', '@returns', '@default'])
					expect(content, `${path} ${tag}`).not.toContain(tag)
			}
		}
	})

	it('documents the reasons and their details for repair and for renderers', () => {
		const files = generateFiles(ir)
		expect(files['skills/survey-system-source-json-authoring/references/survey.md'])
			.toContain('- `too-many-questions` (`details: { max: number; count: number; }`): The `questions` slot holds more questions than `maxQuestions` allows.')
		expect(files['skills/survey-system-renderer-implementation/references/rating.md'])
			.toContain('- `out-of-range` (`details: { min: number; max: number; received: number; }`): The value is outside the scale.')
		expect(files['skills/survey-system-source-json-authoring/references/survey.md'])
			.toContain('- `empty-title` (no `details`): The title has no language.')
	})

	it('keeps the type documentation and the entry-list note on a dictionary', () => {
		const description = (emitLlmSchema(ir).$defs as Record<string, JsonSchema>).type_I18nText!.description as string
		expect(description)
			.toContain('Text per language')
		expect(description)
			.toContain('written as a list of { "key", "value" } entries')
	})
})

describe('generateFiles', () => {
	it('writes the IR, both schemas and the two System skills, each as skills/<name>/SKILL.md with frontmatter', () => {
		const files = generateFiles(ir)
		const skills = Object.keys(files)
			.filter(path => path.endsWith('/SKILL.md'))
		// `widget-plugin-authoring` ships with @deviltea/widget-core since 0.4.0; the generator no longer writes it.
		expect(skills)
			.toEqual([
				'skills/survey-system-source-json-authoring/SKILL.md',
				'skills/survey-system-renderer-implementation/SKILL.md',
			])
		expect(Object.keys(files)
			.filter(path => path.startsWith('skills/widget-')))
			.toEqual([])
		for (const path of skills) {
			// The layout the `skills` CLI discovers: the frontmatter name is the folder's name.
			const name = path.split('/')[1]!
			expect(files[path])
				.toMatch(new RegExp(`^---\\nname: ${name}\\ndescription: ".+"\\n---\\n`))
		}
		expect(JSON.parse(files['ir.json']!))
			.toEqual(ir)
		expect(files['skills/survey-system-renderer-implementation/references/choice.md'])
			.toContain('### `select(id: string): readonly string[]`')
	})
})
