import type { HmrContext, Plugin, ViteDevServer } from 'vite'
import type { DocsSystem, RuntimeFacts, WidgetDocs, WidgetDocsSlim } from './index'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { inspectPlugin } from '@deviltea/widget-core/inspection'
import ts from 'typescript'
import docsFromVitest from 'virtual:widget-docs/survey'
import { build, createServer } from 'vite'
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest'
import { surveySystem } from '../fixtures/survey-system'
import { generatorHashOf, getGeneratorHash } from './docs-cache'
import { collectRuntimeFacts, createDocsCache, emitDocs, extractIr, slimDocs } from './index'
import { widgetDocs } from './vite'

const here = dirname(fileURLToPath(import.meta.url))
const packageRoot = resolve(here, '..')
const repositoryRoot = resolve(packageRoot, '../..')
const tsconfig = resolve(packageRoot, 'tsconfig.json')
const survey: DocsSystem = { module: resolve(packageRoot, 'fixtures/survey-system.ts'), export: 'surveySystem', tsconfig }
const surveyFacts = (): Promise<RuntimeFacts> => Promise.resolve(collectRuntimeFacts(surveySystem, inspectPlugin as never))

const scratch = mkdtempSync(join(tmpdir(), 'widget-docs-test-'))

let expected: WidgetDocs

beforeAll(() => {
	expected = emitDocs(extractIr({ modulePath: survey.module, exportName: survey.export, tsconfigPath: tsconfig, runtime: collectRuntimeFacts(surveySystem, inspectPlugin as never), cwd: repositoryRoot }))
}, 120_000)
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

/** A `createProgram` that counts the programs it builds. */
function countingFactory(): { createProgram: (options: ts.CreateProgramOptions) => ts.Program, count: () => number } {
	let programs = 0
	return {
		createProgram: (options) => {
			programs++
			return ts.createProgram(options)
		},
		count: () => programs,
	}
}

/**
 * A small System in its own directory, so its files can be edited: `system.ts` imports `labels.ts`; `unrelated.ts`
 * is imported by nothing. Core's types come from the built package through `paths`.
 */
function writableSystem(): { directory: string, system: DocsSystem } {
	const directory = mkdtempSync(join(scratch, 'system-'))
	writeFileSync(join(directory, 'tsconfig.json'), JSON.stringify({
		compilerOptions: {
			strict: true,
			module: 'esnext',
			moduleResolution: 'bundler',
			target: 'esnext',
			skipLibCheck: true,
			types: [],
			paths: { '@deviltea/widget-core': [resolve(repositoryRoot, 'packages/core/dist/index.d.mts')] },
		},
	}))
	writeFileSync(join(directory, 'labels.ts'), 'export interface Label {\n\ttext: string\n}\n')
	writeFileSync(join(directory, 'unrelated.ts'), 'export const unrelated = 1\n')
	writeFileSync(join(directory, 'system.ts'), [
		'import type { WidgetPlugin, WidgetSystem } from \'@deviltea/widget-core\'',
		'import type { Label } from \'./labels\'',
		'/** A badge. */',
		'interface BadgeInterfaces {',
		'\t/** The badge config. */',
		'\tconfig: { raw: Label, resolved: Label }',
		'}',
		'export declare const system: WidgetSystem<readonly [WidgetPlugin<\'Badge\', BadgeInterfaces>]>',
		'',
	].join('\n'))
	return { directory, system: { module: join(directory, 'system.ts'), export: 'system', tsconfig: join(directory, 'tsconfig.json') } }
}

describe('createDocsCache', () => {
	it('on a hit builds no TypeScript program, imports nothing and returns identical output', async () => {
		const cacheDir = mkdtempSync(join(scratch, 'cache-'))
		const factory = countingFactory()
		let imports = 0
		const loadRuntime = async (): Promise<RuntimeFacts> => {
			imports++
			return surveyFacts()
		}
		const cold = await createDocsCache({ cacheDir, root: repositoryRoot, createProgram: factory.createProgram, loadRuntime })
			.load('survey', survey)
		expect(cold)
			.toMatchObject({ hit: false, check: { ok: true } })
		expect(cold.docs)
			.toStrictEqual(expected)
		expect([factory.count(), imports])
			.toEqual([1, 1])
		// A new cache object, as a new process would create.
		const warm = await createDocsCache({ cacheDir, root: repositoryRoot, createProgram: factory.createProgram, loadRuntime })
			.load('survey', survey)
		expect(warm)
			.toMatchObject({ hit: true, key: cold.key, files: cold.files, missing: [] })
		// The check result is stored with the docs.
		expect(warm.check)
			.toStrictEqual(cold.check)
		expect(warm.docs)
			.toStrictEqual(cold.docs)
		expect([factory.count(), imports])
			.toEqual([1, 1])
		// The inputs are the program's sources outside node_modules, the built Core declarations and the tsconfig.
		expect(cold.files)
			.toContain(survey.module)
		expect(cold.files)
			.toContain(tsconfig)
		expect(cold.files.some(file => file.endsWith('packages/core/dist/index.d.mts')))
			.toBe(true)
		expect(cold.files.some(file => file.includes('/node_modules/')))
			.toBe(false)
		expect(readdirSync(cacheDir)
			.sort())
			.toEqual([`${cold.key}.json`, 'survey.manifest.json'].sort())
	}, 120_000)

	it('regenerates when a file of the program changes, and not for an unrelated file', async () => {
		const cacheDir = mkdtempSync(join(scratch, 'cache-'))
		const { directory, system } = writableSystem()
		const factory = countingFactory()
		const cache = () => createDocsCache({ cacheDir, root: directory, runtime: false, createProgram: factory.createProgram })
		const first = await cache()
			.load('badge', system)
		// `runtime: false`: the shape only, without prose.
		expect(first.docs.plugins.Badge!.config!.schema)
			.toMatchObject({ $defs: { type_Label: { properties: { text: { type: 'string' } } } } })
		// The System's own files and Core's built declarations; not the file nothing imports.
		expect(first.files.filter(file => file.startsWith(directory)))
			.toEqual([join(directory, 'labels.ts'), join(directory, 'system.ts'), join(directory, 'tsconfig.json')])
		// Core's declarations, the JavaScript next to them and Core's package.json.
		const core = first.files.filter(file => !file.startsWith(directory))
		expect(core.every(file => file.startsWith(resolve(repositoryRoot, 'packages/core/dist/')) || file === resolve(repositoryRoot, 'packages/core/package.json')))
			.toBe(true)
		expect(core)
			.toContain(resolve(repositoryRoot, 'packages/core/dist/index.mjs'))
		expect(core)
			.toContain(resolve(repositoryRoot, 'packages/core/package.json'))

		writeFileSync(join(directory, 'unrelated.ts'), 'export const unrelated = 2\n')
		const unrelated = await cache()
			.load('badge', system)
		expect([unrelated.hit, unrelated.key, factory.count()])
			.toEqual([true, first.key, 1])

		writeFileSync(join(directory, 'labels.ts'), 'export interface Label {\n\ttext: string\n\tshown?: boolean\n}\n')
		const changed = await cache()
			.load('badge', system)
		expect(changed.hit)
			.toBe(false)
		expect(changed.key).not.toBe(first.key)
		expect(factory.count())
			.toBe(2)
		expect(changed.docs.plugins.Badge!.config!.schema)
			.toMatchObject({ $defs: { type_Label: { properties: { text: { type: 'string' }, shown: { type: 'boolean' } } } } })
		// The superseded entry is removed with the manifest that pointed at it.
		expect(readdirSync(cacheDir)
			.sort())
			.toEqual([`${changed.key}.json`, 'badge.manifest.json'].sort())

		// A changed tsconfig is an input too.
		writeFileSync(system.tsconfig!, readFileSync(system.tsconfig!, 'utf8')
			.replace('"strict":true', '"strict":true,"noImplicitOverride":true'))
		expect((await cache()
			.load('badge', system)).hit)
			.toBe(false)
		expect(factory.count())
			.toBe(3)
	}, 120_000)

	it('regenerates an edited System over the parses it kept, with the docs a new cache would generate', async () => {
		const { directory, system } = writableSystem()
		const programs: ts.Program[] = []
		const createProgram = (options: ts.CreateProgramOptions): ts.Program => {
			const program = ts.createProgram(options)
			programs.push(program)
			return program
		}
		// One cache object for every load, as a dev server keeps; no disk cache, so every load generates.
		const cache = createDocsCache({ cacheDir: null, root: directory, runtime: false, createProgram })
		await cache.load('badge', system)
		writeFileSync(join(directory, 'labels.ts'), 'export interface Label {\n\ttext: string\n\tshown?: boolean\n}\n')
		const edited = await cache.load('badge', system)

		const [first, second] = programs
		expect(second!.getSourceFile(system.module))
			.toBe(first!.getSourceFile(system.module))
		expect(second!.getSourceFile(join(directory, 'labels.ts'))).not.toBe(first!.getSourceFile(join(directory, 'labels.ts')))
		const fresh = await createDocsCache({ cacheDir: null, root: directory, runtime: false })
			.load('badge', system)
		expect(edited.docs)
			.toStrictEqual(fresh.docs)
		expect([edited.key, edited.files])
			.toEqual([fresh.key, fresh.files])
		expect(edited.docs.plugins.Badge!.config!.schema)
			.toMatchObject({ $defs: { type_Label: { properties: { shown: { type: 'boolean' } } } } })
	}, 120_000)

	it('regenerates over a corrupt or mismatching entry or manifest', async () => {
		const cacheDir = mkdtempSync(join(scratch, 'cache-'))
		const { system } = writableSystem()
		const factory = countingFactory()
		const load = () => createDocsCache({ cacheDir, root: scratch, runtime: false, createProgram: factory.createProgram })
			.load('badge', system)
		const first = await load()
		const entry = join(cacheDir, `${first.key}.json`)
		const manifest = join(cacheDir, 'badge.manifest.json')

		writeFileSync(entry, '{ not json')
		const afterCorruptEntry = await load()
		expect([afterCorruptEntry.hit, factory.count()])
			.toEqual([false, 2])
		expect(afterCorruptEntry.docs)
			.toStrictEqual(first.docs)
		expect(JSON.parse(readFileSync(entry, 'utf8')))
			.toEqual({ key: first.key, docs: first.docs, check: first.check })

		writeFileSync(entry, JSON.stringify({ key: 'another', docs: first.docs }))
		expect((await load()).hit)
			.toBe(false)

		writeFileSync(manifest, '')
		expect((await load()).hit)
			.toBe(false)

		writeFileSync(manifest, JSON.stringify({ key: first.key, fixed: 'stale', files: [] }))
		expect((await load()).hit)
			.toBe(false)

		const listed = JSON.parse(readFileSync(manifest, 'utf8')) as { files: string[] }
		writeFileSync(manifest, JSON.stringify({ ...listed, files: [...listed.files, join(scratch, 'gone.ts')] }))
		expect((await load()).hit)
			.toBe(false)
		expect(factory.count())
			.toBe(6)
		// Each regeneration rewrote both files: the next load hits again.
		expect((await load()).hit)
			.toBe(true)
		expect(factory.count())
			.toBe(6)
	}, 120_000)

	it('does not cache a program with an unresolved relative import, and caches it once the file exists', async () => {
		const cacheDir = mkdtempSync(join(scratch, 'cache-'))
		const { directory, system } = writableSystem()
		writeFileSync(system.module, `${readFileSync(system.module, 'utf8')}export type { Later } from './later'\n`)
		const factory = countingFactory()
		const load = () => createDocsCache({ cacheDir, root: directory, runtime: false, createProgram: factory.createProgram })
			.load('badge', system)
		const unresolved = await load()
		expect(unresolved.missing)
			.toContain(join(directory, 'later.ts'))
		expect(unresolved.missing.some(file => file.includes('/node_modules/')))
			.toBe(false)
		expect(readdirSync(cacheDir))
			.toEqual([])
		expect([(await load()).hit, factory.count()])
			.toEqual([false, 2])

		writeFileSync(join(directory, 'later.ts'), 'export interface Later { at: number }\n')
		const resolved = await load()
		expect([resolved.hit, resolved.missing])
			.toEqual([false, []])
		expect(resolved.files)
			.toContain(join(directory, 'later.ts'))
		expect([(await load()).hit, factory.count()])
			.toEqual([true, 3])
	}, 120_000)

	it('does not cache a program whose relative `/// <reference types>` finds no file, and caches it once the file exists', async () => {
		const { directory, system } = writableSystem()
		writeFileSync(system.module, `/// <reference types="./globals" />\n${readFileSync(system.module, 'utf8')}`)
		const load = () => createDocsCache({ cacheDir: join(directory, 'cache'), root: directory, runtime: false })
			.load('badge', system)
		expect((await load()).missing)
			.toEqual(expect.arrayContaining([join(directory, 'globals.d.ts'), join(directory, 'globals/index.d.ts')]))
		mkdirSync(join(directory, 'globals'))
		writeFileSync(join(directory, 'globals/index.d.ts'), 'interface Globals { a: 1 }\n')
		const found = await load()
		expect([found.hit, found.missing, found.files.includes(join(directory, 'globals/index.d.ts'))])
			.toEqual([false, [], true])
		expect((await load()).hit)
			.toBe(true)
		// Comes before the directory.
		writeFileSync(join(directory, 'globals.d.ts'), 'interface Globals { a: 2 }\n')
		expect((await load()).hit)
			.toBe(false)
		expect((await load()).hit)
			.toBe(true)
	}, 120_000)

	it('does not cache a program whose tsconfig names `types` that do not exist, and caches it once they do', async () => {
		const { directory, system } = writableSystem()
		const config = JSON.parse(readFileSync(system.tsconfig!, 'utf8')) as { compilerOptions: object }
		writeFileSync(system.tsconfig!, JSON.stringify({ compilerOptions: { ...config.compilerOptions, types: ['./globals', 'not-installed'] } }))
		const load = () => createDocsCache({ cacheDir: join(directory, 'cache'), root: directory, runtime: false })
			.load('badge', system)
		expect((await load()).missing)
			.toContain(join(directory, 'globals.d.ts'))
		expect((await load()).hit)
			.toBe(false)
		writeFileSync(join(directory, 'globals.d.ts'), 'interface Globals { a: 1 }\n')
		const found = await load()
		expect([found.hit, found.missing, found.files.includes(join(directory, 'globals.d.ts'))])
			.toEqual([false, [], true])
		expect((await load()).hit)
			.toBe(true)
	}, 120_000)

	it('caches a program whose tsconfig takes every package of a type root, and misses when one is added', async () => {
		const { directory, system } = writableSystem()
		const config = JSON.parse(readFileSync(system.tsconfig!, 'utf8')) as { compilerOptions: object }
		writeFileSync(system.tsconfig!, JSON.stringify({ compilerOptions: { ...config.compilerOptions, types: ['*'], typeRoots: ['./types'] } }))
		const load = () => createDocsCache({ cacheDir: join(directory, 'cache'), root: directory, runtime: false })
			.load('badge', system)
		for (const name of ['first', 'second']) {
			const file = join(directory, 'types', name, 'index.d.ts')
			mkdirSync(dirname(file), { recursive: true })
			writeFileSync(file, 'interface Globals { a: 1 }\n')
			const added = await load()
			expect([added.hit, added.missing, added.files.includes(file)])
				.toEqual([false, [], true])
			expect((await load()).hit)
				.toBe(true)
		}
		// Without types of its own the package is not in the program any more, and its `package.json` is no input either.
		const manifest = join(directory, 'types/first/package.json')
		writeFileSync(manifest, '{ "typings": null }')
		expect((await load()).files.includes(join(directory, 'types/first/index.d.ts')))
			.toBe(false)
		rmSync(manifest)
		expect((await load()).files.includes(join(directory, 'types/first/index.d.ts')))
			.toBe(true)
	}, 120_000)

	it('takes the start of a computed `import()` for no import', async () => {
		const { directory, system } = writableSystem()
		writeFileSync(system.module, `${readFileSync(system.module, 'utf8')}export const load = async (name: string): Promise<unknown> => [import('./locales/' + name), import("./text-" + name), import('./'.concat(name))]\n`)
		const load = () => createDocsCache({ cacheDir: join(directory, 'cache'), root: directory, runtime: false })
			.load('badge', system)
		expect((await load()).missing)
			.toEqual([])
		expect((await load()).hit)
			.toBe(true)
	}, 120_000)

	it('misses when a new file takes the place of the one an import resolved to', async () => {
		const cacheDir = mkdtempSync(join(scratch, 'cache-'))
		const { directory, system } = writableSystem()
		mkdirSync(join(directory, 'size'))
		writeFileSync(join(directory, 'size/index.ts'), 'export type Size = number\n')
		writeFileSync(system.module, `${readFileSync(system.module, 'utf8')}export type { Size } from './size'\n`)
		const load = () => createDocsCache({ cacheDir, root: directory, runtime: false })
			.load('badge', system)
		const first = await load()
		expect(first.files)
			.toContain(join(directory, 'size/index.ts'))
		expect(first.absent)
			.toContain(join(directory, 'size.ts'))
		const second = await load()
		expect([second.hit, second.absent])
			.toEqual([true, first.absent])

		writeFileSync(join(directory, 'size.ts'), 'export type Size = string\n')
		const shadowed = await load()
		expect(shadowed.hit)
			.toBe(false)
		expect(shadowed.files)
			.toContain(join(directory, 'size.ts'))
		expect((await load()).hit)
			.toBe(true)
	}, 120_000)

	it.each<[string, Record<string, string>, string, [string, string]]>([
		['a missing /// <reference path>', { 'global.d.ts': '' }, '/// <reference path="./size.d.ts" />\n', ['size.d.ts', 'interface Size { a: 1 }\n']],
		['a /// <reference path> without an extension, found as .d.ts', { 'size.d.ts': 'interface Size { a: 1 }\n' }, '/// <reference path="./size" />\n', ['size.ts', 'interface Size { b: 1 }\n']],
	])('regenerates when the file of %s is created', async (_name, files, reference, [created, content]) => {
		const { directory, system } = writableSystem()
		for (const [name, text] of Object.entries(files))
			writeFileSync(join(directory, name), text)
		writeFileSync(system.module, `${reference}${readFileSync(system.module, 'utf8')}`)
		const load = () => createDocsCache({ cacheDir: join(directory, 'cache'), root: directory, runtime: false })
			.load('badge', system)
		const before = await load()
		expect([...before.missing, ...before.absent])
			.toContain(join(directory, created))
		writeFileSync(join(directory, created), content)
		const after = await load()
		expect([after.hit, after.files.includes(join(directory, created))])
			.toEqual([false, true])
		expect((await load()).hit)
			.toBe(true)
	}, 120_000)

	it('misses when a nearer tsconfig.json appears, unless the option names one', async () => {
		const { directory, system } = writableSystem()
		mkdirSync(join(directory, 'src'))
		for (const name of ['system.ts', 'labels.ts'])
			writeFileSync(join(directory, 'src', name), readFileSync(join(directory, name), 'utf8'))
		const module = join(directory, 'src/system.ts')
		const load = (name: string, tsconfig?: string) => createDocsCache({ cacheDir: join(directory, 'cache'), root: directory, runtime: false })
			.load(name, { module, export: 'system', tsconfig })
		expect((await load('nearest')).absent)
			.toContain(join(directory, 'src/tsconfig.json'))
		expect((await load('nearest')).hit)
			.toBe(true)
		await load('named', system.tsconfig)
		writeFileSync(join(directory, 'src/tsconfig.json'), '{ "compilerOptions": { "strict": false } }')
		await expect(load('nearest')).rejects.toThrow('compiles without strictNullChecks')
		expect((await load('named', system.tsconfig)).hit)
			.toBe(true)
	}, 120_000)

	describe('an input that changes while the module is imported', () => {
		const badge = { type: 'Badge', capabilities: { config: true, slots: false, state: false, properties: false, methods: false, watchers: false, events: false }, slots: null, state: null, properties: null, events: null, docs: null }

		/** A System that reads each kind of input, and a load whose import runs `during` with the number of the attempt. */
		function racing(during: (directory: string, attempt: number) => void) {
			const { directory, system } = writableSystem()
			writeFileSync(join(directory, 'package.json'), '{ "type": "module" }\n')
			writeFileSync(join(directory, 'size.d.mts'), 'export type Size = number\n')
			writeFileSync(join(directory, 'size.mjs'), 'export {}\n')
			writeFileSync(system.module, `${readFileSync(system.module, 'utf8')}export type { Size } from './size.mjs'\n`)
			let attempts = 0
			const cacheDir = join(directory, 'cache')
			return {
				directory,
				attempts: () => attempts,
				load: () => createDocsCache({
					cacheDir,
					root: directory,
					loadRuntime: async () => {
						during(directory, ++attempts)
						return { plugins: [badge] }
					},
				})
					.load('badge', system),
				uncached: () => createDocsCache({ cacheDir: null, root: directory, loadRuntime: async () => ({ plugins: [badge] }) })
					.load('badge', system),
			}
		}
		const append = (directory: string, name: string, text: string): void => writeFileSync(join(directory, name), readFileSync(join(directory, name), 'utf8') + text)

		it.each<[string, (directory: string) => void]>([
			['a source', directory => writeFileSync(join(directory, 'labels.ts'), 'export interface Label {\n\tlater: string\n}\n')],
			['a source, undone at once', (directory) => {
				const text = readFileSync(join(directory, 'labels.ts'), 'utf8')
				writeFileSync(join(directory, 'labels.ts'), 'export {}\n')
				writeFileSync(join(directory, 'labels.ts'), text)
			}],
			['a tsconfig', directory => append(directory, 'tsconfig.json', '\n')],
			['a package.json', directory => append(directory, 'package.json', '\n')],
			['the JavaScript next to a declaration file', directory => append(directory, 'size.mjs', 'export const size = 1\n')],
		])('is read again: %s', async (_name, change) => {
			const { load, uncached, attempts } = racing((directory, attempt) => {
				if (attempt === 1)
					change(directory)
			})
			const first = await load()
			expect([first.hit, attempts()])
				.toEqual([false, 2])
			const next = await load()
			expect([next.hit, attempts()])
				.toEqual([true, 2])
			const { docs } = await uncached()
			expect([first.docs, next.docs])
				.toEqual([docs, docs])
		}, 120_000)

		it.each<[string, (directory: string) => void]>([
			['edited', directory => writeFileSync(join(directory, 'labels.ts'), 'export interface Label {\n\tlater: string\n}\n')],
			['found by an import', directory => writeFileSync(join(directory, 'size.mts'), 'export type Size = string\n')],
			['found by an import, a tsconfig', directory => writeFileSync(join(directory, 'src/tsconfig.json'), readFileSync(join(directory, 'tsconfig.json')))],
			['edited, a tsconfig', directory => writeFileSync(join(directory, 'tsconfig.json'), readFileSync(join(directory, 'tsconfig.json'), 'utf8')
				.replace('"strict":true', '"strict":true,"noUnusedLocals":true'))],
			['edited, a tsconfig it extends', directory => writeFileSync(join(directory, 'base.json'), '{ "compilerOptions": { "noUnusedLocals": true } }')],
			['created, a tsconfig it extends', directory => writeFileSync(join(directory, 'later.json'), '{ "compilerOptions": { "noUnusedLocals": true } }')],
			['edited, a package.json', directory => writeFileSync(join(directory, 'package.json'), '{ "type": "commonjs" }')],
		])('is read again when it was %s right after the program was built', async (name, change) => {
			const { directory, system } = writableSystem()
			mkdirSync(join(directory, 'src'))
			writeFileSync(join(directory, 'size.d.mts'), 'export type Size = number\n')
			writeFileSync(join(directory, 'base.json'), '{ "compilerOptions": {} }')
			writeFileSync(join(directory, 'package.json'), '{ "type": "module" }')
			writeFileSync(join(directory, 'tsconfig.json'), readFileSync(join(directory, 'tsconfig.json'), 'utf8')

				.replace('{', `{"extends":${JSON.stringify(join(directory, name.startsWith('created') ? 'later.json' : 'base.json'))},`)
				.replaceAll(/"bundler"|"esnext"/g, '"nodenext"')
				.replace('"target":"nodenext"', '"target":"esnext"'))
			writeFileSync(join(directory, 'src/system.ts'), `${readFileSync(system.module, 'utf8')
				.replace('./labels', '../labels.js')}export type { Size } from '../size.mjs'\n`)
			let programs = 0
			const load = () => createDocsCache({
				cacheDir: join(directory, 'cache'),
				root: directory,
				runtime: false,
				createProgram: (options) => {
					const program = ts.createProgram(options)
					if (++programs === 1)
						change(directory)
					return program
				},
			})
				.load('badge', { module: join(directory, 'src/system.ts'), export: 'system' })
			const first = await load()
			expect([programs, first.hit, first.absent.some(file => existsSync(file))])
				.toEqual([2, false, false])
			const next = await load()
			expect([programs, next.hit, next.docs])
				.toEqual([2, true, first.docs])
		}, 120_000)

		it('is served without being cached when it never settles', async () => {
			const { directory, load, attempts } = racing((root, attempt) => writeFileSync(join(root, 'labels.ts'), `export interface Label {\n\tedit${attempt}: string\n}\n`))
			expect((await load()).docs.types.Label)
				.toBeDefined()
			expect([attempts(), readdirSync(directory)
				.includes('cache')])
				.toEqual([3, false])
		}, 120_000)

		it('is read again when the import failed over it, and a failure without a change is reported', async () => {
			const { load, attempts } = racing((directory, attempt) => {
				if (attempt === 1)
					append(directory, 'labels.ts', '\n')
				if (attempt !== 2)
					throw new Error(`half written ${attempt}`)
			})
			expect((await load()).hit)
				.toBe(false)
			const broken = racing(() => {
				throw new Error('broken')
			})
			await expect(broken.load()).rejects.toThrow('broken')
			expect([attempts(), broken.attempts()])
				.toEqual([2, 1])
		}, 120_000)
	})

	it.each<[string, Record<string, string>, string, string]>([
		['a pattern', { 'types.d.ts': 'declare module \'*.json\' {\n\tconst text: string\n\texport default text\n}\n', 'text.json': '"first"' }, 'text.json', '"second"'],
		['nothing', { 'text.txt': 'first' }, 'text.txt', 'second'],
		['nothing, JavaScript', { 'text.js': 'export default "first"\n' }, 'text.js', 'export default "second"\n'],
		['nothing, behind JavaScript', { 'text.js': 'export { default } from "./deep.js"\n', 'deep.js': 'export default "first"\n' }, 'deep.js', 'export default "second"\n'],
	])('generates again when an imported file changes that %s types', async (_name, files, edited, text) => {
		const { directory, system } = writableSystem()
		for (const [file, content] of Object.entries(files))
			writeFileSync(join(directory, file), content)
		const imported = Object.keys(files)
			.find(file => file.startsWith('text'))!
		writeFileSync(system.module, `${'types.d.ts' in files ? '/// <reference path="./types.d.ts" />\n' : ''}${readFileSync(system.module, 'utf8')}export { default as text } from './${imported}'\n`)
		const load = () => createDocsCache({ cacheDir: join(directory, 'cache'), root: directory, runtime: false })
			.load('badge', system)
		const first = await load()
		expect([first.files.includes(join(directory, edited)), first.missing, (await load()).hit])
			.toEqual([true, [], true])
		writeFileSync(join(directory, edited), text)
		expect((await load()).hit)
			.toBe(false)
	}, 120_000)

	it.each<[string, { imported: string, options?: object, files: Record<string, string>, edited: string }]>([
		['imported with a query', {
			imported: './text.json?raw',
			files: { 'types.d.ts': 'declare module \'*?raw\' {\n\tconst text: string\n\texport default text\n}\n', 'text.json': '"first"' },
			edited: 'text.json',
		}],
		['imported by an ES module of Node', {
			imported: './text.json',
			options: { module: 'nodenext', moduleResolution: 'nodenext', resolveJsonModule: false },
			files: { 'types.d.ts': 'declare module \'*.json\' {\n\tconst text: string\n\texport default text\n}\n', 'text.json': '"first"' },
			edited: 'text.json',
		}],
		['behind an alias that a declaration names', {
			imported: '#text',
			files: { 'types.d.ts': 'declare module \'#text\' {\n\tconst text: string\n\texport default text\n}\n', 'package.json': '{ "type": "module", "imports": { "#text": "./text.js" } }', 'text.js': 'export default "first"\n' },
			edited: 'text.js',
		}],
		['behind an alias that a pattern names', {
			imported: '#text',
			files: { 'types.d.ts': 'declare module \'#*\' {\n\tconst text: string\n\texport default text\n}\n', 'package.json': '{ "type": "module", "imports": { "#text": "./text.md" } }', 'text.md': 'first' },
			edited: 'text.md',
		}],
		['behind an alias that a pattern names, imported by an ES module of Node', {
			imported: '#text',
			options: { module: 'nodenext', moduleResolution: 'nodenext' },
			files: { 'types.d.ts': 'declare module \'#*\' {\n\tconst text: string\n\texport default text\n}\n', 'package.json': '{ "type": "module", "imports": { "#text": "./text.md" } }', 'text.md': 'first' },
			edited: 'text.md',
		}],
		['imported by untyped JavaScript, by a condition for ES modules', {
			imported: './text.js',
			options: { module: 'nodenext', moduleResolution: 'nodenext' },
			files: {
				'package.json': '{ "type": "module", "imports": { "#deep": { "import": "./deep.js", "require": "./other.cjs" } } }',
				'text.js': 'export { default } from "#deep"\n',
				'other.cjs': 'module.exports = "other"\n',
				'deep.js': 'export default "first"\n',
			},
			edited: 'deep.js',
		}],
		['without an extension, imported by an ES module of Node', {
			imported: './TEXT',
			options: { module: 'nodenext', moduleResolution: 'nodenext' },
			files: { 'types.d.ts': 'declare module \'*TEXT\' {\n\tconst text: string\n\texport default text\n}\n', 'TEXT': 'first' },
			edited: 'TEXT',
		}],
		['without an extension, behind an alias', {
			imported: 'files/TEXT',
			options: { paths: { 'files/*': ['./*'], '@deviltea/widget-core': [resolve(repositoryRoot, 'packages/core/dist/index.d.mts')] } },
			files: { 'types.d.ts': 'declare module \'*TEXT\' {\n\tconst text: string\n\texport default text\n}\n', 'TEXT': 'first' },
			edited: 'TEXT',
		}],
		['of the JavaScript beside a declaration', {
			imported: './text.js',
			files: { 'text.d.ts': 'declare const text: string\nexport default text\n', 'text.js': 'export { default } from "./deep.js"\nimport "./optional.js"\n', 'deep.js': 'export default "first"\n' },
			edited: 'deep.js',
		}],
		['of the JavaScript of a package that keeps its types apart', {
			imported: '#package',
			files: {
				'package.json': '{ "type": "module", "imports": { "#package": { "types": "./types/index.d.ts", "import": "./dist/index.js" } } }',
				'types/index.d.ts': 'declare const text: string\nexport default text\n',
				'dist/index.js': 'export { default } from "./deep.js"\n',
				'dist/deep.js': 'export default "first"\n',
			},
			edited: 'dist/deep.js',
		}],
	])('generates again when a file changes, %s', async (_name, { imported, options, files, edited }) => {
		const { directory, system } = writableSystem()
		const config = JSON.parse(readFileSync(join(directory, 'tsconfig.json'), 'utf8')) as { compilerOptions: object }
		writeFileSync(join(directory, 'tsconfig.json'), JSON.stringify({ compilerOptions: { ...config.compilerOptions, ...options } }))
		writeFileSync(join(directory, 'package.json'), '{ "type": "module" }')
		for (const [file, content] of Object.entries(files)) {
			mkdirSync(dirname(join(directory, file)), { recursive: true })
			writeFileSync(join(directory, file), content)
		}
		writeFileSync(system.module, `${'types.d.ts' in files ? '/// <reference path="./types.d.ts" />\n' : ''}${readFileSync(system.module, 'utf8')
			.replace('./labels', './labels.js')}export { default as text } from '${imported}'\n`)
		const load = () => createDocsCache({ cacheDir: join(directory, 'cache'), root: directory, runtime: false })
			.load('badge', system)
		const first = await load()
		expect([first.files.includes(join(directory, edited)), first.missing, (await load()).hit])
			.toEqual([true, [], true])
		writeFileSync(join(directory, edited), files[edited]!.replace('first', 'second'))
		expect((await load()).hit)
			.toBe(false)
	}, 120_000)

	it('caches a System with an import of a package that is not installed, or by a condition for ES modules', async () => {
		const { directory, system } = writableSystem()
		writeFileSync(join(directory, 'only.d.ts'), 'export type Only = 1\n')
		// The file of the other condition does not exist.
		writeFileSync(join(directory, 'package.json'), '{ "type": "module", "imports": { "#only": { "import": "./only.d.ts", "require": "./other.d.ts" } } }')
		writeFileSync(join(directory, 'tsconfig.json'), readFileSync(join(directory, 'tsconfig.json'), 'utf8')
			.replaceAll(/"bundler"|"esnext"/g, '"nodenext"')
			.replace('"target":"nodenext"', '"target":"esnext"'))
		mkdirSync(join(directory, 'src'))
		writeFileSync(join(directory, 'src/system.ts'), `${readFileSync(system.module, 'utf8')
			.replace('./labels', '../labels.js')}export type { Only } from '#only'\nexport type { Other } from 'not-installed'\n`)
		const load = () => createDocsCache({ cacheDir: join(directory, 'cache'), root: directory, runtime: false })
			.load('badge', { ...system, module: join(directory, 'src/system.ts') })
		expect((await load()).missing)
			.toEqual([])
		expect((await load()).hit)
			.toBe(true)
	}, 120_000)

	it('caches a System with an import that only an ambient pattern types', async () => {
		const { directory, system } = writableSystem()
		writeFileSync(join(directory, 'css.d.ts'), 'declare module \'*.css\' {\n\tconst classes: Record<string, string>\n\texport default classes\n}\n')
		writeFileSync(join(directory, 'a.css'), '')
		writeFileSync(system.module, `/// <reference path="./css.d.ts" />\n${readFileSync(system.module, 'utf8')}export type { default as classes } from './a.css'\n// Made by another tool, or never.\nexport type { default as others } from './b.css'\n`)
		const load = () => createDocsCache({ cacheDir: join(directory, 'cache'), root: directory, runtime: false })
			.load('badge', system)
		const first = await load()
		expect(first.missing)
			.toEqual([])
		expect((await load()).hit)
			.toBe(true)
		// A file with types of its own comes before the pattern.
		writeFileSync(join(directory, 'a.d.css.ts'), 'declare const classes: { a: string }\nexport default classes\n')
		expect(first.absent)
			.toContain(join(directory, 'a.css.ts'))
		writeFileSync(join(directory, 'a.css.ts'), 'export default { a: \'a\' }\n')
		expect((await load()).hit)
			.toBe(false)
	}, 120_000)

	describe('a workspace package that `node_modules` only links to', () => {
		/** A System that names a type of the package `@x/size`, whose files are `files`. */
		function linked(files: Record<string, string>) {
			const { directory, system } = writableSystem()
			const packageDirectory = mkdtempSync(join(scratch, 'package-'))
			mkdirSync(join(directory, 'node_modules/@x'), { recursive: true })
			symlinkSync(packageDirectory, join(directory, 'node_modules/@x/size'), 'junction')
			const put = (name: string, text: string): string => {
				mkdirSync(dirname(join(packageDirectory, name)), { recursive: true })
				writeFileSync(join(packageDirectory, name), text)
				return realpathSync(join(packageDirectory, name))
			}
			put('package.json', '{ "type": "module", "exports": { "types": "./dist/index.d.ts", "default": "./dist/index.js" } }')
			for (const [name, text] of Object.entries(files))
				put(name, text)
			writeFileSync(system.module, `${readFileSync(system.module, 'utf8')
				.replace('interface BadgeInterfaces {', 'interface BadgeInterfaces {\n\tstate: { size: Size[\'unit\'] }')}import type { Size } from '@x/size'\n`)
			const load = async () => {
				const { docs, hit } = await createDocsCache({ cacheDir: join(directory, 'cache'), root: directory, runtime: false })
					.load('badge', system)
				return [docs.plugins.Badge!.state!.size!.type, hit]
			}
			return { put, load }
		}

		it.each<[string, Record<string, string>, boolean]>([
			['nothing of it is built', {}, false],
			['only its JavaScript is built', { 'dist/index.js': 'export {}\n' }, true],
		])('is read once it is built, when %s before', async (_name, files, cached) => {
			const { put, load } = linked(files)
			expect([await load(), await load()])
				.toEqual([['Size', false], ['Size', cached]])
			put('dist/index.d.ts', 'export interface Size { unit: 1 }\n')
			expect([await load(), await load()])
				.toEqual([['1', false], ['1', true]])
		}, 120_000)

		it('is read again when its package.json names another file, also with a nearer package.json', async () => {
			const { put, load } = linked({
				'dist/package.json': '{ "type": "module" }',
				'dist/index.d.ts': 'export interface Size { unit: 1 }\n',
				'dist/other.d.ts': 'export interface Size { unit: 2 }\n',
			})
			expect([await load(), await load()])
				.toEqual([['1', false], ['1', true]])
			put('package.json', '{ "type": "module", "exports": { "types": "./dist/other.d.ts" } }')
			expect(await load())
				.toEqual(['2', false])
		}, 120_000)
	})

	it('generates again when a file changes that only the import of the module loaded', async () => {
		const { directory, system } = writableSystem()
		mkdirSync(join(directory, 'ran'))
		const ran = join(directory, 'ran/index.node.js')
		writeFileSync(ran, '1')
		writeFileSync(join(directory, 'ran/package.json'), '{}')
		// Files written before a generation begins do not count as written during it.
		const settled = () => new Promise(resolveTimer => setTimeout(resolveTimer, 100))
		let imports = 0
		const load = () => createDocsCache({
			cacheDir: join(directory, 'cache'),
			root: directory,
			loadRuntime: async () => {
				// The second import is of a file that is written while it runs.
				if (++imports === 2) {
					writeFileSync(ran, '3')
					await settled()
				}
				return {
					plugins: [{ type: 'Badge', capabilities: { config: true, slots: false, state: false, properties: false, methods: false, watchers: false, events: false }, slots: null, state: null, properties: null, events: null, docs: null }],
					files: [system.module, ran, join(directory, 'node_modules/installed/index.js')],
				}
			},
		})
			.load('badge', system)
		await settled()
		const { files } = await load()
		expect(files.filter(file => file.includes('/ran/') || file.includes('/node_modules/')))
			.toEqual([ran, join(directory, 'ran/package.json')])
		expect([(await load()).hit, imports])
			.toEqual([true, 1])
		writeFileSync(ran, '2')
		await settled()
		expect([(await load()).hit, imports])
			.toEqual([false, 3])
		expect([(await load()).hit, imports])
			.toEqual([true, 3])
	}, 120_000)

	it('reads a file created while the module was imported', async () => {
		const { directory, system } = writableSystem()
		mkdirSync(join(directory, 'size'))
		writeFileSync(join(directory, 'size/index.ts'), 'export type Size = number\n')
		writeFileSync(system.module, `${readFileSync(system.module, 'utf8')}export type { Size } from './size'\n`)
		const capabilities = { config: true, slots: false, state: false, properties: false, methods: false, watchers: false, events: false }
		let created = false
		const load = () => createDocsCache({
			cacheDir: join(directory, 'cache'),
			root: directory,
			loadRuntime: async () => {
				if (!created) {
					created = true
					writeFileSync(join(directory, 'size.ts'), 'export type Size = string\n')
				}
				return { plugins: [{ type: 'Badge', capabilities, slots: null, state: null, properties: null, events: null, docs: null }] }
			},
		})
			.load('badge', system)
		expect((await load()).files)
			.toContain(join(directory, 'size.ts'))
		expect((await load()).hit)
			.toBe(true)
	}, 120_000)

	it('misses when the installed state, the JavaScript next to a declaration file or a package.json changes', async () => {
		const cacheDir = mkdtempSync(join(scratch, 'cache-'))
		const { directory, system } = writableSystem()
		mkdirSync(join(directory, 'node_modules/.pnpm'), { recursive: true })
		writeFileSync(join(directory, 'node_modules/.pnpm/lock.yaml'), 'lockfileVersion: 1\n')
		writeFileSync(join(directory, 'package.json'), '{ "name": "badge", "type": "module" }\n')
		mkdirSync(join(directory, 'lib'))
		writeFileSync(join(directory, 'lib/size.d.mts'), 'export type Size = number\n')
		writeFileSync(join(directory, 'lib/size.mjs'), 'export {}\n')
		writeFileSync(system.module, `${readFileSync(system.module, 'utf8')}export type { Size } from './lib/size.mjs'\n`)
		const factory = countingFactory()
		const load = () => createDocsCache({ cacheDir, root: directory, runtime: false, createProgram: factory.createProgram })
			.load('badge', system)
		const first = await load()
		expect(first.files)
			.toEqual(expect.arrayContaining([join(directory, 'lib/size.d.mts'), join(directory, 'lib/size.mjs'), join(directory, 'package.json')]))
		const hits: boolean[] = [(await load()).hit]

		writeFileSync(join(directory, 'node_modules/.pnpm/lock.yaml'), 'lockfileVersion: 2\n')
		hits.push((await load()).hit, (await load()).hit)
		writeFileSync(join(directory, 'lib/size.mjs'), 'export const size = 1\n')
		hits.push((await load()).hit, (await load()).hit)
		writeFileSync(join(directory, 'package.json'), '{ "name": "badge", "type": "commonjs" }\n')
		hits.push((await load()).hit)
		expect(hits)
			.toEqual([true, false, true, false, true, false])
		expect(factory.count())
			.toBe(4)
	}, 120_000)

	it('reports the stored documentation problems on a hit', async () => {
		const cacheDir = mkdtempSync(join(scratch, 'cache-'))
		const counter: DocsSystem = { module: resolve(here, 'fixtures/undocumented-system.ts'), export: 'undocumentedSystem', tsconfig }
		const load = () => createDocsCache({ cacheDir, root: repositoryRoot })
			.load('counter', counter)
		const cold = await load()
		expect(cold.check.ok)
			.toBe(false)
		const warm = await load()
		expect(warm.hit)
			.toBe(true)
		expect(warm.check)
			.toStrictEqual(cold.check)
		expect(warm.check.problems.map(problem => problem.where))
			.toContain('Counter: state.step')
	}, 120_000)

	it('returns the docs and warns once when the cache cannot be written', async () => {
		const { system } = writableSystem()
		// A regular file where the cache directory's parent should be: every write fails with ENOTDIR.
		const blocker = join(mkdtempSync(join(scratch, 'blocked-')), 'file')
		writeFileSync(blocker, '')
		const warnings: string[] = []
		const factory = countingFactory()
		const cache = createDocsCache({ cacheDir: join(blocker, 'cache'), root: scratch, runtime: false, createProgram: factory.createProgram, warn: message => warnings.push(message) })
		const first = await cache.load('badge', system)
		const second = await cache.load('badge', system)
		expect([first.hit, second.hit, factory.count()])
			.toEqual([false, false, 2])
		expect(second.docs)
			.toStrictEqual(first.docs)
		expect(first.docs.plugins.Badge!)
			.toMatchObject({ type: 'Badge', config: { rawType: 'Label' } })
		expect(warnings)
			.toHaveLength(1)
		expect(warnings[0])
			.toMatch(/cannot write the cache in .*\(ENOTDIR\)/)
	}, 120_000)

	it.skipIf(process.getuid?.() === 0)('returns the docs when the cache directory is read-only (EACCES)', async () => {
		const { system } = writableSystem()
		const cacheDir = mkdtempSync(join(scratch, 'read-only-'))
		chmodSync(cacheDir, 0o555)
		const warnings: string[] = []
		try {
			const result = await createDocsCache({ cacheDir, root: scratch, runtime: false, warn: message => warnings.push(message) })
				.load('badge', system)
			expect(result.docs.plugins.Badge!)
				.toMatchObject({ type: 'Badge', config: { rawType: 'Label' } })
			expect(warnings)
				.toEqual([expect.stringContaining('(EACCES)')])
			expect(readdirSync(cacheDir))
				.toEqual([])
		}
		finally {
			chmodSync(cacheDir, 0o755)
		}
	}, 120_000)

	it('reads and writes nothing with WIDGET_DOCS_CACHE=off', async () => {
		const { system } = writableSystem()
		const populated = mkdtempSync(join(scratch, 'cache-'))
		const factory = countingFactory()
		const load = (cacheDir: string) => createDocsCache({ cacheDir, root: scratch, runtime: false, createProgram: factory.createProgram })
			.load('badge', system)
		await load(populated)
		expect((await load(populated)).hit)
			.toBe(true)
		vi.stubEnv('WIDGET_DOCS_CACHE', 'off')
		try {
			// A valid entry is not read...
			expect((await load(populated)).hit)
				.toBe(false)
			// ...and nothing is written.
			const empty = mkdtempSync(join(scratch, 'cache-'))
			expect((await load(empty)).hit)
				.toBe(false)
			expect(readdirSync(empty))
				.toEqual([])
			expect(factory.count())
				.toBe(3)
		}
		finally {
			vi.unstubAllEnvs()
		}
	}, 120_000)

	it('refuses a System whose types and runtime disagree, and a name that is not a file name', async () => {
		const loadRuntime = async (): Promise<RuntimeFacts> => {
			const facts = await surveyFacts()
			facts.plugins[1]!.state = []
			return facts
		}
		const cache = createDocsCache({ cacheDir: null, root: repositoryRoot, loadRuntime })
		await expect(cache.load('survey', survey)).rejects.toThrow('Rating.state: declared in the types but not at runtime: value.')
		await expect(cache.load('../survey', survey)).rejects.toThrow('must match')
	}, 120_000)
})

describe('widgetDocs through Vite', () => {
	const systems = {
		survey: { module: 'fixtures/survey-system.ts', export: 'surveySystem', tsconfig: 'tsconfig.json' },
		counter: { module: 'src/fixtures/undocumented-system.ts', export: 'undocumentedSystem', tsconfig: 'tsconfig.json' },
	}
	let server: ViteDevServer
	let plugin: Plugin
	const warnings: string[] = []

	beforeAll(async () => {
		plugin = widgetDocs({ systems, cacheDir: mkdtempSync(join(scratch, 'cache-')) })
		server = await createServer({
			configFile: false,
			root: packageRoot,
			logLevel: 'silent',
			appType: 'custom',
			server: { middlewareMode: true, hmr: false },
			customLogger: { ...console, info: () => {}, warn: (message: string) => warnings.push(message), warnOnce: () => {}, error: () => {}, clearScreen: () => {}, hasErrorLogged: () => false, hasWarned: false },
			plugins: [plugin],
		})
	}, 60_000)
	afterAll(async () => server.close())

	it('resolves and loads a virtual module, importing the System for the cross-check', async () => {
		const module = await server.ssrLoadModule('virtual:widget-docs/survey') as { default: WidgetDocs }
		expect(module.default)
			.toStrictEqual(expected)
		// authorWritable comes from inspectPlugin, so the runtime was consulted.
		expect(module.default.plugins.Rating!.state!.value!.authorWritable)
			.toBe(true)
		await expect(server.ssrLoadModule('virtual:widget-docs/missing')).rejects.toThrow('no System "missing"')
	}, 120_000)

	it('adds the inputs to the watcher and invalidates only the modules that read a changed file', async () => {
		await server.ssrLoadModule('virtual:widget-docs/survey')
		await server.ssrLoadModule('virtual:widget-docs/counter')
		const watched = Object.entries(server.watcher.getWatched())
			.flatMap(([directory, names]) => names.map(name => join(directory, name)))
		expect(watched)
			.toContain(resolve(packageRoot, 'fixtures/survey-system.ts'))
		expect(watched)
			.toContain(resolve(repositoryRoot, 'packages/core/dist/index.d.mts'))

		const graph = server.moduleGraph
		const node = (name: string) => graph.getModuleById(`\0virtual:widget-docs/${name}`)!
		const hotUpdate = plugin.handleHotUpdate as (context: HmrContext) => ReturnType<NonNullable<Plugin['handleHotUpdate']> & ((...args: never[]) => unknown)>
		const update = (file: string) => hotUpdate.call({} as never, { file, timestamp: Date.now(), modules: [], read: async () => '', server } as HmrContext)
		const isLoaded = (name: string): boolean => node(name).ssrTransformResult !== null

		expect(await update(resolve(packageRoot, 'README.md')))
			.toBeUndefined()
		expect([isLoaded('survey'), isLoaded('counter')])
			.toEqual([true, true])

		expect(await update(resolve(packageRoot, 'fixtures/survey-system.ts')))
			.toEqual([node('survey')])
		expect([isLoaded('survey'), isLoaded('counter')])
			.toEqual([false, true])

		await server.ssrLoadModule('virtual:widget-docs/survey')
		expect(await update(resolve(here, 'fixtures/undocumented-system.ts')))
			.toEqual([node('counter')])
		expect([isLoaded('survey'), isLoaded('counter')])
			.toEqual([true, false])

		await server.ssrLoadModule('virtual:widget-docs/counter')
		expect(await update(resolve(repositoryRoot, 'packages/core/dist/index.d.mts')))
			.toEqual(expect.arrayContaining([node('survey'), node('counter')]))
	}, 120_000)

	it('warns about documentation problems without failing the load', async () => {
		const module = await server.ssrLoadModule('virtual:widget-docs/counter') as { default: WidgetDocs }
		expect(module.default.plugins.Counter!.slots!.labelled)
			.toMatchObject({ expectedTypes: null, contract: '{ properties: { label: string; }; }' })
		expect(warnings.join('\n'))
			.toContain('Counter: state.step is undocumented.')
	}, 120_000)
})

describe('the generator hash', () => {
	it('changes with any generator source, and not with a test', () => {
		const directory = mkdtempSync(join(scratch, 'generator-'))
		writeFileSync(join(directory, 'schema.ts'), 'export const a = 1\n')
		writeFileSync(join(directory, 'runtime-worker.mjs'), 'export {}\n')
		writeFileSync(join(directory, 'schema.unit.test.ts'), '// a test\n')
		const first = generatorHashOf(directory)

		writeFileSync(join(directory, 'schema.unit.test.ts'), '// another test\n')
		expect(generatorHashOf(directory))
			.toBe(first)
		writeFileSync(join(directory, 'schema.ts'), 'export const a = 2\n')
		const edited = generatorHashOf(directory)
		expect(edited).not.toBe(first)
		writeFileSync(join(directory, 'runtime-worker.mjs'), 'export const b = 1\n')
		expect(generatorHashOf(directory)).not.toBe(edited)
		writeFileSync(join(directory, 'added.ts'), '')
		expect(generatorHashOf(directory)).not.toBe(generatorHashOf(join(directory, 'missing')))

		// The process-wide hash is the one of this package's own sources.
		expect(getGeneratorHash())
			.toBe(generatorHashOf(here))
	})
})

describe('widgetDocs in a dev server with its real watcher', () => {
	/** Loads `virtual:widget-docs/badge` until `accept` holds or the time runs out (the watcher reports asynchronously). */
	async function loadUntil(server: ViteDevServer, accept: (docs: WidgetDocs) => boolean): Promise<WidgetDocs> {
		const deadline = Date.now() + 20_000
		for (;;) {
			const { default: docs } = await server.ssrLoadModule('virtual:widget-docs/badge') as { default: WidgetDocs }
			if (accept(docs) || Date.now() > deadline)
				return docs
			await new Promise(resolveTimer => setTimeout(resolveTimer, 100))
		}
	}

	it.each(['inside', 'outside'])('regenerates and serves the new docs after an edit and after a missing import is created, without HMR, for a System %s the root', async (place) => {
		const { directory, system } = writableSystem()
		const root = place === 'inside' ? directory : join(directory, 'app')
		mkdirSync(root, { recursive: true })
		writeFileSync(system.module, readFileSync(system.module, 'utf8')
			.replace('config: { raw: Label, resolved: Label }', 'config: { raw: Label, resolved: Label }\n\t/** The extra State. */\n\tstate: { extra: Extra, weight: Weight }')
			.replace('import type { Label } from \'./labels\'', 'import type { Size } from \'./size\'\nimport type { Label } from \'./labels\'\nimport type { Extra } from \'./extra\'\nimport type { Weight } from \'./weight\'')
			.concat('export type { Size }\n'))
		mkdirSync(join(directory, 'size'))
		writeFileSync(join(directory, 'size/index.ts'), 'export type Size = number\n')
		mkdirSync(join(directory, 'weight'))
		writeFileSync(join(directory, 'weight/index.ts'), 'export interface Weight {\n\tgrams?: number\n}\n')
		const server = await createServer({
			configFile: false,
			root,
			logLevel: 'silent',
			appType: 'custom',
			// HMR off: invalidation must not depend on `handleHotUpdate`.
			server: { middlewareMode: true, hmr: false, ws: false },
			plugins: [widgetDocs({ systems: { badge: { ...system } }, cacheDir: join(directory, 'cache'), runtime: false })],
		})
		try {
			const fieldsOf = (docs: WidgetDocs): string[] => Object.keys(docs.types)
				.sort()
			const labelFields = (docs: WidgetDocs): string[] => Object.keys(docs.types.Label!.fields!)
			const initial = await loadUntil(server, () => true)
			expect(labelFields(initial))
				.toEqual(['text'])
			// `./extra` does not exist yet: the docs have no Extra type.
			expect(fieldsOf(initial))
				.toEqual(['Label', 'Weight'])

			writeFileSync(join(directory, 'labels.ts'), 'export interface Label {\n\ttext: string\n\tshown?: boolean\n}\n')
			const edited = await loadUntil(server, docs => labelFields(docs)
				.includes('shown'))
			expect(labelFields(edited))
				.toEqual(['text', 'shown'])

			writeFileSync(join(directory, 'extra.ts'), 'export interface Extra {\n\tnote?: string\n}\n')
			const created = await loadUntil(server, docs => 'Extra' in docs.types)
			expect(fieldsOf(created))
				.toEqual(['Extra', 'Label', 'Weight'])
			// A file that takes the place of the one an import resolved to.
			mkdirSync(join(directory, 'extra'))
			writeFileSync(join(directory, 'extra/index.ts'), 'export interface Extra {\n\tmoved?: string\n}\n')
			rmSync(join(directory, 'extra.ts'))
			const extraFields = (docs: WidgetDocs): string[] => Object.keys(docs.types.Extra?.fields ?? {})
			await loadUntil(server, docs => extraFields(docs)
				.includes('moved'))
			writeFileSync(join(directory, 'extra.ts'), 'export interface Extra {\n\tshadowing?: string\n}\n')
			expect(extraFields(await loadUntil(server, docs => extraFields(docs)
				.includes('shadowing'))))
				.toEqual(['shadowing'])
			// `size.ts` is the first file of the directory that does not exist, and a watcher that reports only that one misses this.
			const weightFields = (docs: WidgetDocs): string[] => Object.keys(docs.types.Weight?.fields ?? {})
			writeFileSync(join(directory, 'weight.ts'), 'export interface Weight {\n\tounces?: number\n}\n')
			expect(weightFields(await loadUntil(server, docs => weightFields(docs)
				.includes('ounces'))))
				.toEqual(['ounces'])
			// Once every import resolves, the result is cached.
			expect(readdirSync(join(directory, 'cache')))
				.toContain('badge.manifest.json')
		}
		finally {
			await server.close()
		}
	}, 120_000)
})

describe('the watchers of widgetDocs in a dev server', () => {
	it('leave the other files of the project to Vite when the docs are loaded before its first scan', async () => {
		const { directory: root, system } = writableSystem()
		const directory = join(root, 'src/features/widgets')
		mkdirSync(join(directory, 'parts'), { recursive: true })
		mkdirSync(join(directory, 'labels'))
		writeFileSync(join(directory, 'system.ts'), readFileSync(system.module, 'utf8'))
		// TypeScript looks for `labels.ts` first, which does not exist.
		writeFileSync(join(directory, 'labels/index.ts'), readFileSync(join(root, 'labels.ts'), 'utf8'))
		const files = ['src/features/other.ts', 'src/features/widgets/view.ts', 'src/features/widgets/parts/button.ts']
		for (const file of files)
			writeFileSync(join(root, file), 'export default "old"\n')
		const badge = { ...system, module: join(directory, 'system.ts') }
		const cacheDir = join(root, 'cache')
		// A hit, so that the load ends before the scan does.
		await createDocsCache({ cacheDir, root, runtime: false })
			.load('badge', badge)
		const server = await createServer({
			configFile: false,
			root,
			logLevel: 'silent',
			appType: 'custom',
			server: { middlewareMode: true, hmr: false, ws: false },
			plugins: [widgetDocs({ systems: { badge }, cacheDir, runtime: false })],
		})
		try {
			await server.ssrLoadModule('virtual:widget-docs/badge')
			const seen = new Set<string>()
			server.watcher.on('all', (event, file) => seen.add(`${event} ${relative(root, file)}`))
			await new Promise(resolveTimer => setTimeout(resolveTimer, 1000))
			for (const file of files)
				writeFileSync(join(root, file), 'export default "new"\n')
			writeFileSync(join(directory, 'added.ts'), '')
			await vi.waitFor(() => expect([...seen])
				.toEqual(expect.arrayContaining([...files.map(file => `change ${file}`), 'add src/features/widgets/added.ts'])), { timeout: 10_000, interval: 100 })
		}
		finally {
			await server.close()
		}
	}, 120_000)

	/**
	 * A System outside Vite's root whose `./size` is `size/index.ts` until a `size.ts` is created. Vite's own watcher does
	 * not see that: `first.ts` is the first file of the directory that does not exist.
	 */
	async function serveOutside(loadRuntime?: () => Promise<RuntimeFacts>, onLoaded?: (directory: string) => void, ignored?: string, watch: object = {}) {
		const { directory, system } = writableSystem()
		const root = mkdtempSync(join(scratch, 'root-'))
		mkdirSync(join(directory, 'size'))
		writeFileSync(join(directory, 'size/index.ts'), 'export interface Size {\n\tfirst?: string\n}\n')
		writeFileSync(system.module, readFileSync(system.module, 'utf8')
			.replace('interface BadgeInterfaces {', 'interface BadgeInterfaces {\n\tstate: { size: Size }')
			.replace('import type { Label } from \'./labels\'', 'import type { First } from \'./first\'\nimport type { Size } from \'./size\'\nimport type { Label } from \'./labels\'\nexport type { First }'))
		mkdirSync(join(directory, 'first'))
		writeFileSync(join(directory, 'first/index.ts'), 'export type First = number\n')
		const createDevServer = async (plugins: Plugin[]): Promise<ViteDevServer> => createServer({
			configFile: false,
			root,
			logLevel: 'silent',
			appType: 'custom',
			server: { middlewareMode: true, hmr: false, ws: false, watch: { ...watch, ...(ignored === undefined ? {} : { ignored: [ignored] }) } },
			plugins,
		})
		const createPlugins = (): Plugin[] => [
			widgetDocs({ systems: { badge: { ...system } }, cacheDir: false, ...(loadRuntime === undefined ? { runtime: false } : { loadRuntime }) }),
			{
				name: 'on-loaded',
				transform(_code, id) {
					if (id.includes('widget-docs/'))
						onLoaded?.(directory)
				},
			},
		]
		const plugins = createPlugins()
		const server = await createDevServer(plugins)
		const fields = async (): Promise<string[]> => {
			const { default: docs } = await server.ssrLoadModule('virtual:widget-docs/badge') as { default: WidgetDocs }
			return Object.keys(docs.types.Size?.fields ?? {})
		}
		const invalidated = vi.spyOn(server.environments.ssr.moduleGraph, 'invalidateModule')
		return { directory, server, fields, invalidated, createSecondServer: (isShared = true) => createDevServer(isShared ? plugins : createPlugins()) }
	}
	const settle = (): Promise<void> => new Promise(resolveTimer => setTimeout(resolveTimer, 500))

	it('still see a directory that was deleted and made again, and end with the server', async () => {
		const { directory, server, fields, invalidated } = await serveOutside()
		try {
			expect(await fields())
				.toEqual(['first'])
			const files = Object.fromEntries(['tsconfig.json', 'labels.ts', 'system.ts', 'size/index.ts', 'first/index.ts'].map(name => [name, readFileSync(join(directory, name), 'utf8')]))
			rmSync(directory, { recursive: true })
			await settle()
			mkdirSync(join(directory, 'size'), { recursive: true })
			mkdirSync(join(directory, 'first'))
			for (const [name, text] of Object.entries(files))
				writeFileSync(join(directory, name), text)
			await settle()
			expect(await fields())
				.toEqual(['first'])
			writeFileSync(join(directory, 'size.ts'), 'export interface Size {\n\tsecond?: string\n}\n')
			await vi.waitFor(async () => expect(await fields())
				.toEqual(['second']), { timeout: 20_000, interval: 100 })
		}
		finally {
			await server.close()
		}
		invalidated.mockClear()
		// The plugin itself watches for this one.
		writeFileSync(join(directory, 'first.ts'), '')
		await settle()
		expect(invalidated)
			.not
			.toHaveBeenCalled()
	}, 120_000)

	it('still see the deletion of a file right after a load, when it was deleted and made again before', async () => {
		let deletes = false
		const { directory, server, fields } = await serveOutside(undefined, (directory) => {
			if (deletes)
				rmSync(join(directory, 'size/index.ts'), { force: true })
		})
		const file = join(directory, 'size/index.ts')
		try {
			expect(await fields())
				.toEqual(['first'])
			await settle()
			const text = readFileSync(file, 'utf8')
			rmSync(file)
			await vi.waitFor(async () => expect(await fields())
				.toEqual([]), { timeout: 20_000, interval: 100 })
			await settle()
			writeFileSync(file, text)
			await settle()
			deletes = true
			expect(await fields())
				.toEqual(['first'])
			deletes = false
			await vi.waitFor(async () => expect(await fields())
				.toEqual([]), { timeout: 20_000, interval: 100 })
		}
		finally {
			await server.close()
		}
	}, 120_000)

	it.each<[string, string, number, (file: string) => void]>([
		['an edit right after the docs were loaded', 'change', 0, file => writeFileSync(file, 'export interface Size {\n\tedited?: string\n}\n')],
		['a deletion right after the docs were loaded', 'unlink', 0, file => rmSync(file, { force: true })],
		['a later edit', 'change', 500, file => writeFileSync(file, 'export interface Size {\n\tedited?: string\n}\n')],
		['a later deletion', 'unlink', 500, file => rmSync(file, { force: true })],
	])('report %s once', async (_name, event, after, change) => {
		// Without a delay in the hook that runs next, before Vite's watcher can have opened the files it was just given.
		const { directory, server, fields } = await serveOutside(undefined, (directory) => {
			if (after === 0)
				change(join(directory, 'size/index.ts'))
		})
		const events: string[] = []
		for (const name of ['change', 'unlink'] as const)
			server.watcher.on(name, () => events.push(name))
		try {
			expect(await fields())
				.toEqual(['first'])
			await new Promise(resolveTimer => setTimeout(resolveTimer, after))
			if (after > 0)
				change(join(directory, 'size/index.ts'))
			await vi.waitFor(() => expect(events)
				.toEqual([event]), { timeout: 20_000, interval: 50 })
			await new Promise(resolveTimer => setTimeout(resolveTimer, 1500))
			expect(events)
				.toEqual([event])
			expect(await fields())
				.toEqual(event === 'change' ? ['edited'] : [])
		}
		finally {
			await server.close()
		}
	}, 120_000)

	it('see a file created inside the root right after the docs were loaded', async () => {
		const { directory, system } = writableSystem()
		// The scan goes down one directory at a time.
		const deep = join(directory, 'a/b/c/d/e/f/g/h')
		mkdirSync(join(deep, 'size'), { recursive: true })
		writeFileSync(join(deep, 'size/index.ts'), 'export interface Size {\n\tfirst?: string\n}\n')
		writeFileSync(system.module, readFileSync(system.module, 'utf8')
			.replace('interface BadgeInterfaces {', 'interface BadgeInterfaces {\n\tstate: { size: Size }')
			.concat('import type { Size } from \'./a/b/c/d/e/f/g/h/size\'\n'))
		const cacheDir = mkdtempSync(join(scratch, 'cache-'))
		await createDocsCache({ cacheDir, root: directory, runtime: false })
			.load('badge', system)
		// A hit, so before the first scan of Vite's watcher ends, which reports nothing that it finds.
		let creates = true
		const server = await createServer({
			configFile: false,
			root: directory,
			logLevel: 'silent',
			appType: 'custom',
			server: { middlewareMode: true, hmr: false, ws: false },
			plugins: [widgetDocs({ systems: { badge: system }, cacheDir, runtime: false }), {
				name: 'on-loaded',
				transform(_code, id) {
					if (creates && id.includes('widget-docs/')) {
						creates = false
						writeFileSync(join(deep, 'size.ts'), 'export interface Size {\n\tsecond?: string\n}\n')
					}
				},
			}],
		})
		const events: string[] = []
		for (const event of ['add', 'change', 'unlink'] as const)
			server.watcher.on(event, () => events.push(event))
		try {
			await vi.waitFor(async () => {
				const { default: docs } = await server.ssrLoadModule('virtual:widget-docs/badge') as { default: WidgetDocs }
				expect(Object.keys(docs.types.Size!.fields!))
					.toEqual(['second'])
			}, { timeout: 20_000, interval: 100 })
			expect(events)
				.toEqual(['add'])
		}
		finally {
			await server.close()
		}
	}, 120_000)

	it('stay open when another server with the same plugin is closed', async () => {
		const { directory, server, fields, createSecondServer } = await serveOutside()
		await fields()
		const second = await createSecondServer()
		try {
			const { default: docs } = await second.ssrLoadModule('virtual:widget-docs/badge') as { default: WidgetDocs }
			expect(Object.keys(docs.types.Size!.fields!))
				.toEqual(['first'])
			await server.close()
			await settle()
			writeFileSync(join(directory, 'size.ts'), 'export interface Size {\n\tsecond?: string\n}\n')
			await vi.waitFor(async () => {
				const { default: later } = await second.ssrLoadModule('virtual:widget-docs/badge') as { default: WidgetDocs }
				expect(Object.keys(later.types.Size!.fields!))
					.toEqual(['second'])
			}, { timeout: 20_000, interval: 100 })
		}
		finally {
			await server.close()
			await second.close()
		}
	}, 120_000)

	// Two applications in one process, or a client and a server build.
	it.each([true, false])('let every server see an edit after a directory was replaced (one plugin object for both: %s)', async (isShared) => {
		const { directory, server, fields, createSecondServer } = await serveOutside(undefined, undefined, '**/unrelated/**')
		const second = await createSecondServer(isShared)
		const both = async (): Promise<string[][]> => {
			const { default: docs } = await second.ssrLoadModule('virtual:widget-docs/badge') as { default: WidgetDocs }
			return [await fields(), Object.keys(docs.types.Size!.fields!)]
		}
		const expectBoth = async (field: string): Promise<void> => {
			await vi.waitFor(async () => expect(await both())
				.toEqual([[field], [field]]), { timeout: 20_000, interval: 100 })
		}
		try {
			await expectBoth('first')
			await settle()
			mkdirSync(join(directory, 'new'))
			writeFileSync(join(directory, 'new/index.ts'), 'export interface Size {\n\tmoved?: string\n}\n')
			renameSync(join(directory, 'size'), join(directory, 'old'))
			renameSync(join(directory, 'new'), join(directory, 'size'))
			await expectBoth('moved')
			for (const field of ['edited', 'again']) {
				await settle()
				writeFileSync(join(directory, 'size/index.ts'), `export interface Size {\n\t${field}?: string\n}\n`)
				await expectBoth(field)
			}
		}
		finally {
			await server.close()
			await second.close()
		}
	}, 120_000)

	// All watchers of a process share what they opened for a path, and one that has the file that was there before reports nothing.
	it.each<[string, (file: string) => void, string?]>([
		['an editor saved a new file over it', (file) => {
			writeFileSync(`${file}.tmp`, 'export interface Size {\n\treplaced?: string\n}\n')
			renameSync(`${file}.tmp`, file)
		}],
		['it was deleted and written again', (file) => {
			rmSync(file)
			writeFileSync(file, 'export interface Size {\n\treplaced?: string\n}\n')
		}],
		['it was replaced in a directory in which nothing else is looked for', (file) => {
			writeFileSync(`${file}.tmp`, 'export interface Size {\n\treplaced?: string\n}\n')
			renameSync(`${file}.tmp`, file)
		}, 'parts/size.ts'],
	])('let every server see the edits after %s', async (_how, replace, moved) => {
		const { directory, server, fields, createSecondServer } = await serveOutside(undefined, undefined, '**/unrelated/**')
		const second = await createSecondServer(false)
		const file = join(directory, moved ?? 'size/index.ts')
		if (moved !== undefined) {
			mkdirSync(join(directory, 'parts'))
			renameSync(join(directory, 'size/index.ts'), file)
			writeFileSync(join(directory, 'size/index.ts'), 'export type { Size } from \'../parts/size\'\n')
		}
		const expectBoth = async (field: string): Promise<void> => {
			await vi.waitFor(async () => {
				const { default: docs } = await second.ssrLoadModule('virtual:widget-docs/badge') as { default: WidgetDocs }
				expect([await fields(), Object.keys(docs.types.Size!.fields!)])
					.toEqual([[field], [field]])
			}, { timeout: 20_000, interval: 100 })
		}
		try {
			await expectBoth('first')
			await settle()
			replace(file)
			await expectBoth('replaced')
			for (const field of ['edited', 'again']) {
				await settle()
				writeFileSync(file, `export interface Size {\n\t${field}?: string\n}\n`)
				await expectBoth(field)
			}
		}
		finally {
			await server.close()
			await second.close()
		}
	}, 120_000)

	it('see an edit after a directory was replaced that another server watches, without the plugin', async () => {
		const { directory, server, fields } = await serveOutside(undefined, undefined, '**/unrelated/**')
		const other = await createServer({ configFile: false, root: directory, logLevel: 'silent', appType: 'custom', server: { middlewareMode: true, hmr: false, ws: false } })
		const changes: string[] = []
		server.watcher.on('change', file => changes.push(relative(directory, file)))
		try {
			await fields()
			await settle()
			mkdirSync(join(directory, 'new'))
			writeFileSync(join(directory, 'new/index.ts'), 'export interface Size {\n\tmoved?: string\n}\n')
			renameSync(join(directory, 'size'), join(directory, 'old'))
			renameSync(join(directory, 'new'), join(directory, 'size'))
			await vi.waitFor(async () => expect(await fields())
				.toEqual(['moved']), { timeout: 20_000, interval: 100 })
			for (const field of ['edited', 'again']) {
				await settle()
				changes.length = 0
				writeFileSync(join(directory, 'size/index.ts'), `export interface Size {\n\t${field}?: string\n}\n`)
				await vi.waitFor(async () => expect(await fields())
					.toEqual([field]), { timeout: 20_000, interval: 100 })
				// Not only served by the next load: Vite updates the page.
				expect(changes)
					.toEqual(['size/index.ts'])
			}
		}
		finally {
			await server.close()
			await other.close()
		}
	}, 120_000)

	it('serve two roots of one plugin object, each with its own cache', async () => {
		const plugin = widgetDocs({ systems: { badge: { module: 'system.ts', export: 'system', tsconfig: 'tsconfig.json' } }, runtime: false })
		const served: string[] = []
		for (const name of ['Alpha', 'Beta']) {
			const { directory, system } = writableSystem()
			writeFileSync(system.module, readFileSync(system.module, 'utf8')
				.replace('interface BadgeInterfaces {', `interface ${name} { a: 1 }\ninterface BadgeInterfaces {\n\tstate: { value: ${name} }`))
			const server = await createServer({ configFile: false, root: directory, logLevel: 'silent', appType: 'custom', server: { middlewareMode: true, hmr: false, ws: false }, plugins: [plugin] })
			onTestFinished(async () => server.close())
			const { default: docs } = await server.ssrLoadModule('virtual:widget-docs/badge') as { default: WidgetDocs }
			served.push(...Object.keys(docs.types)
				.filter(type => type !== 'Label'))
			expect(existsSync(join(directory, 'node_modules/.cache/widget-docs/badge.manifest.json')))
				.toBe(true)
		}
		expect(served)
			.toEqual(['Alpha', 'Beta'])
	}, 120_000)

	// With options for Vite's watcher the plugin does not look for early changes itself, which would hide one that the watcher misses.
	it.each([undefined, '**/unrelated/**'])('see another directory moved to the place of one that holds an input (ignored: %s)', async (ignored) => {
		const { directory, server, fields } = await serveOutside(undefined, undefined, ignored)
		try {
			await fields()
			await settle()
			mkdirSync(join(directory, 'new'))
			writeFileSync(join(directory, 'new/index.ts'), 'export interface Size {\n\tmoved?: string\n}\n')
			renameSync(join(directory, 'size'), join(directory, 'old'))
			renameSync(join(directory, 'new'), join(directory, 'size'))
			await vi.waitFor(async () => expect(await fields())
				.toEqual(['moved']), { timeout: 20_000, interval: 100 })
			await settle()
			writeFileSync(join(directory, 'size/index.ts'), 'export interface Size {\n\tedited?: string\n}\n')
			await vi.waitFor(async () => expect(await fields())
				.toEqual(['edited']), { timeout: 20_000, interval: 100 })
		}
		finally {
			await server.close()
		}
	}, 120_000)

	it('leave the files of a directory with Vite when it changes', async () => {
		const { directory, server, fields } = await serveOutside(undefined, undefined, '**/unrelated/**')
		const input = join(directory, 'size/index.ts')
		const events: string[] = []
		for (const event of ['change', 'unlink'] as const)
			server.watcher.on(event, file => events.push(`${event} ${basename(file)}`))
		const expectEvents = async (expected: string[]): Promise<void> => {
			await vi.waitFor(() => expect(events)
				.toEqual(expected), { timeout: 10_000, interval: 100 })
		}
		try {
			await fields()
			await settle()
			// What `cp -a` and `rsync -a` do.
			utimesSync(join(directory, 'size'), new Date(), new Date())
			await settle()
			// The application may import the file too, so without a load of the docs in between.
			writeFileSync(input, `${readFileSync(input, 'utf8')}// edited\n`)
			await expectEvents(['change index.ts'])
			rmSync(join(directory, 'size'), { recursive: true })
			await expectEvents(['change index.ts', 'unlink index.ts'])
		}
		finally {
			await server.close()
		}
	}, 120_000)

	it('report no change of a file that the watcher is told to ignore', async () => {
		const { directory, server, fields } = await serveOutside(undefined, undefined, '**/size/**')
		const events: string[] = []
		for (const event of ['add', 'change', 'unlink'] as const)
			server.watcher.on(event, file => events.push(`${event} ${relative(directory, file)}`))
		try {
			await fields()
			writeFileSync(join(directory, 'size/index.ts'), 'export interface Size {\n\tedited?: string\n}\n')
			await new Promise(resolveTimer => setTimeout(resolveTimer, 1500))
			expect(events)
				.toEqual([])
			expect(await fields())
				.toEqual(['first'])
		}
		finally {
			await server.close()
		}
	}, 120_000)

	it('see the deletion of a file that the watcher is told to ignore, without reporting it', async () => {
		const { directory, server, fields } = await serveOutside(undefined, undefined, '**/size/**')
		const events: string[] = []
		server.watcher.on('unlink', file => events.push(relative(directory, file)))
		try {
			expect(await fields())
				.toEqual(['first'])
			await settle()
			rmSync(join(directory, 'size/index.ts'))
			await vi.waitFor(async () => expect(await fields())
				.toEqual([]), { timeout: 10_000, interval: 100 })
			expect(events)
				.toEqual([])
		}
		finally {
			await server.close()
		}
	}, 120_000)

	it('see that a directory was replaced that holds the one of an input', async () => {
		const { directory, server, fields } = await serveOutside()
		const write = (parts: string, field: string): void => {
			mkdirSync(join(directory, parts, 'deep'), { recursive: true })
			writeFileSync(join(directory, parts, 'deep/size.ts'), `export interface Size {\n\t${field}?: string\n}\n`)
		}
		write('parts', 'first')
		writeFileSync(join(directory, 'size/index.ts'), 'export type { Size } from \'../parts/deep/size\'\n')
		try {
			expect(await fields())
				.toEqual(['first'])
			await settle()
			write('new', 'moved')
			renameSync(join(directory, 'parts'), join(directory, 'old'))
			renameSync(join(directory, 'new'), join(directory, 'parts'))
			await vi.waitFor(async () => expect(await fields())
				.toEqual(['moved']), { timeout: 10_000, interval: 100 })
		}
		finally {
			await server.close()
		}
	}, 120_000)

	it.each([
		['waits until a file was written', { awaitWriteFinish: { stabilityThreshold: 1000, pollInterval: 50 } }],
		['polls', { usePolling: true, interval: 1500 }],
	])('do not report an edit before a watcher that %s does', async (_how, watch) => {
		const { directory, server, fields } = await serveOutside(undefined, undefined, undefined, watch)
		const events: string[] = []
		server.watcher.on('change', file => events.push(relative(directory, file)))
		try {
			await fields()
			await new Promise(resolveTimer => setTimeout(resolveTimer, 2000))
			writeFileSync(join(directory, 'size/index.ts'), 'export interface Size {\n\tedited?: string\n}\n')
			await vi.waitFor(() => expect(events)
				.not
				.toEqual([]), { timeout: 10_000, interval: 50 })
			await new Promise(resolveTimer => setTimeout(resolveTimer, 2500))
			expect(events)
				.toEqual(['size/index.ts'])
			expect(await fields())
				.toEqual(['edited'])
		}
		finally {
			await server.close()
		}
	}, 120_000)

	it('leave the other files of a directory outside the root to Vite', async () => {
		const { directory, server, fields, invalidated } = await serveOutside()
		const other = join(directory, 'other.ts')
		writeFileSync(other, 'export default "old"\n')
		const seen = new Set<string>()
		server.watcher.on('all', (event, file) => seen.add(`${event} ${relative(directory, file)}`))
		try {
			await fields()
			// What another plugin, or an import of the application, does.
			server.watcher.add(directory)
			await settle()
			invalidated.mockClear()
			writeFileSync(other, 'export default "new"\n')
			writeFileSync(join(directory, 'added.ts'), '')
			await vi.waitFor(() => expect([...seen])
				.toEqual(expect.arrayContaining(['change other.ts', 'add added.ts'])), { timeout: 10_000, interval: 100 })
			expect(invalidated)
				.not
				.toHaveBeenCalled()
		}
		finally {
			await server.close()
		}
	}, 120_000)

	it('see a tsconfig created that another one extends', async () => {
		const { directory, server, fields, invalidated } = await serveOutside()
		writeFileSync(join(directory, 'tsconfig.json'), readFileSync(join(directory, 'tsconfig.json'), 'utf8')
			.replace('{', '{"extends":"./later.json",'))
		try {
			await fields()
			await settle()
			invalidated.mockClear()
			writeFileSync(join(directory, 'later.json'), '{}')
			await vi.waitFor(() => expect(invalidated)
				.toHaveBeenCalled(), { timeout: 10_000, interval: 100 })
		}
		finally {
			await server.close()
		}
	}, 120_000)

	it.each(['did not exist', 'was deleted and made again'])('see a file created in a directory that %s', async (history) => {
		const { directory, server, fields } = await serveOutside()
		const config = join(directory, 'tsconfig.json')
		const { compilerOptions } = JSON.parse(readFileSync(config, 'utf8')) as { compilerOptions: { paths: object } }
		writeFileSync(config, JSON.stringify({ compilerOptions: { ...compilerOptions, paths: { ...compilerOptions.paths, 'sizes/*': ['./over/deep/*', './*'] } } }))
		writeFileSync(join(directory, 'system.ts'), readFileSync(join(directory, 'system.ts'), 'utf8')
			.replace('./size', 'sizes/size'))
		try {
			if (history === 'was deleted and made again')
				mkdirSync(join(directory, 'over/deep'), { recursive: true })
			expect(await fields())
				.toEqual(['first'])
			if (history === 'was deleted and made again') {
				rmSync(join(directory, 'over'), { recursive: true })
				await settle()
				mkdirSync(join(directory, 'over/deep'), { recursive: true })
				await settle()
				expect(await fields())
					.toEqual(['first'])
			}
			mkdirSync(join(directory, 'over/deep'), { recursive: true })
			writeFileSync(join(directory, 'over/deep/size.ts'), 'export interface Size {\n\tsecond?: string\n}\n')
			await vi.waitFor(async () => expect(await fields())
				.toEqual(['second']), { timeout: 20_000, interval: 100 })
		}
		finally {
			await server.close()
		}
	}, 120_000)

	it('are not opened again by a load that ends after the server was closed', async () => {
		let release = (): void => {}
		let started = (): void => {}
		const running = new Promise<void>(resolveStarted => started = resolveStarted)
		const { directory, server, fields, invalidated } = await serveOutside(async () => {
			started()
			await new Promise<void>(resolveRelease => release = resolveRelease)
			return { plugins: [{ type: 'Badge', capabilities: { config: true, slots: false, state: true, properties: false, methods: false, watchers: false, events: false }, slots: null, state: null, properties: null, events: null, docs: null }] }
		})
		const loading = fields()
			.catch(() => [])
		await running
		const closing = server.close()
		release()
		await Promise.all([loading, closing])
		await settle()
		expect(server.watcher.getWatched())
			.toEqual({})
		writeFileSync(join(directory, 'size.ts'), 'export interface Size {}\n')
		await settle()
		expect(invalidated)
			.not
			.toHaveBeenCalled()
	}, 120_000)
})

describe('a closed dev server', () => {
	// Node.js keeps every config module that a restart loaded, and a plugin object made there with it.
	it.each<[string, null | undefined]>([['watched', undefined], ['watched nothing', null]])('leaves nothing with a plugin object that is kept, when it %s', async (_how, watch) => {
		const { directory } = writableSystem()
		const programs: WeakRef<object>[] = []
		const plugin = widgetDocs({ systems: { badge: { module: 'system.ts', export: 'system', tsconfig: 'tsconfig.json' } }, cacheDir: false, runtime: false, createProgram: (options) => {
			const program = ts.createProgram(options)
			programs.push(new WeakRef(program.getSourceFiles()[0]!))
			return program
		} })
		const serve = async (): Promise<WeakRef<object>> => {
			const server = await createServer({ configFile: false, root: directory, logLevel: 'silent', appType: 'custom', server: { middlewareMode: true, hmr: false, ws: false, watch }, plugins: [plugin] })
			await server.environments.ssr.transformRequest('virtual:widget-docs/badge')
			await server.close()
			return new WeakRef(server.environments)
		}
		const environments = await serve()
		setFlagsFromString('--expose-gc')
		const collect = runInNewContext('gc') as () => void
		await vi.waitFor(() => {
			collect()
			// Not the objects themselves: the error of a failed attempt would keep them.
			expect([environments, programs[0]!].map(reference => reference.deref() === undefined))
				.toEqual([true, true])
		}, { timeout: 20_000, interval: 200 })
		expect(plugin.name)
			.toBe('widget-docs')
	}, 120_000)
})

describe('widgetDocs in a server that watches nothing', () => {
	it('serves a System with an import that does not resolve, and one with an import found in the second place TypeScript looked', async () => {
		const { directory, system } = writableSystem()
		mkdirSync(join(directory, 'size'))
		writeFileSync(join(directory, 'size/index.ts'), 'export type Size = number\n')
		writeFileSync(join(directory, 'entry.js'), 'import docs from \'virtual:widget-docs/badge\'\n\nconsole.log(docs)\n')
		const source = readFileSync(system.module, 'utf8')
		for (const line of ['export type { Later } from \'./later\'\n', 'export type { Size } from \'./size\'\n']) {
			writeFileSync(system.module, `${source}${line}`)
			// As `vitest run` starts it.
			const server = await createServer({
				configFile: false,
				root: directory,
				logLevel: 'silent',
				appType: 'custom',
				server: { middlewareMode: true, hmr: false, ws: false, watch: null },
				plugins: [widgetDocs({ systems: { badge: { module: 'system.ts', export: 'system', tsconfig: 'tsconfig.json' } }, cacheDir: false, runtime: false })],
			})
			try {
				const { default: docs } = await server.ssrLoadModule('virtual:widget-docs/badge') as { default: WidgetDocs }
				expect(Object.keys(docs.types))
					.toEqual(['Label'])
				// Vite's import analysis resolves what `addWatchFile` was given, once another module imports the docs.
				await server.transformRequest('/entry.js')
				await expect(server.transformRequest('virtual:widget-docs/badge')).resolves.not.toBeNull()
			}
			finally {
				await server.close()
			}
		}
	}, 120_000)
})

describe('widgetDocs({ slim: true })', () => {
	it('serves the slim projection of the docs from the cache the full docs filled', async () => {
		const cacheDir = mkdtempSync(join(scratch, 'cache-'))
		const serve = async (slim: boolean, createProgram: (options: ts.CreateProgramOptions) => ts.Program): Promise<unknown> => {
			const server = await createServer({
				configFile: false,
				root: packageRoot,
				logLevel: 'silent',
				appType: 'custom',
				server: { middlewareMode: true, hmr: false },
				plugins: [widgetDocs({ systems: { survey }, cacheDir, slim, createProgram, loadRuntime: surveyFacts })],
			})
			try {
				return ((await server.ssrLoadModule('virtual:widget-docs/survey')) as { default: unknown }).default
			}
			finally {
				await server.close()
			}
		}
		const cold = countingFactory()
		expect(await serve(false, cold.createProgram))
			.toStrictEqual(expected)
		const warm = countingFactory()
		const slim = await serve(true, warm.createProgram) as WidgetDocsSlim
		expect(warm.count())
			.toBe(0)
		expect(slim)
			.toStrictEqual(slimDocs(expected))
		expect(Object.keys(slim))
			.toEqual(['docsVersion', 'system', 'plugins'])
		expect(slim.plugins.Survey)
			.toStrictEqual({
				summary: 'A survey: a header, the questions in order, and a footer note.',
				remarks: 'The root of a survey document. It counts the answered questions through the `questions` contract.',
				config: { summary: 'How the survey is titled and where it is sent.', remarks: '', schema: expected.plugins.Survey!.config!.schema },
				slots: {
					header: { summary: 'Anything shown above the questions.', remarks: '' },
					questions: { summary: 'The questions, in order.', remarks: 'Every question exposes whether it was answered.' },
					footer: { summary: 'Closing notes shown under the questions.', remarks: '' },
				},
				events: { submitted: { summary: 'The survey was sent.', remarks: '' } },
			})
		expect(JSON.stringify(slim).length)
			.toBeLessThan(JSON.stringify(expected).length / 2)
	}, 120_000)
})

describe('widgetDocs in vite build', () => {
	it('inlines the docs object into the bundle', async () => {
		const root = mkdtempSync(join(scratch, 'build-'))
		mkdirSync(join(root, 'src'))
		writeFileSync(join(root, 'src/entry.js'), 'import docs from \'virtual:widget-docs/survey\'\nexport const summary = docs.plugins.Survey.slots.questions.summary\n')
		const result = await build({
			configFile: false,
			root,
			logLevel: 'silent',
			build: { write: false, minify: false, lib: { entry: join(root, 'src/entry.js'), formats: ['es'], fileName: 'entry' } },
			plugins: [widgetDocs({ systems: { survey }, cacheDir: false, loadRuntime: surveyFacts })],
		})
		const output = (Array.isArray(result) ? result[0]! : result) as { output: { type: string, code?: string }[] }
		const code = output.output.find(chunk => chunk.type === 'chunk')!.code!
		expect(code)
			.toContain('The questions, in order.')
	}, 120_000)

	it('gives Rollup the inputs, and the locations where a new file would change them, to watch', async () => {
		const { directory, system } = writableSystem()
		mkdirSync(join(directory, 'size'))
		writeFileSync(join(directory, 'size/index.ts'), 'export type Size = number\n')
		writeFileSync(system.module, `import type { Other } from 'other'\n${readFileSync(system.module, 'utf8')}export type { Size } from './size'\nexport type { Later } from './later'\nexport type { Other }\n`)
		writeFileSync(join(directory, 'entry.js'), 'export { default } from \'virtual:widget-docs/badge\'\n')
		let watched: string[] = []
		await build({
			configFile: false,
			root: directory,
			logLevel: 'silent',
			build: { write: false, minify: false, lib: { entry: join(directory, 'entry.js'), formats: ['es'], fileName: 'entry' } },
			plugins: [widgetDocs({ systems: { badge: { ...system } }, cacheDir: false, runtime: false }), {
				name: 'read-watch-files',
				generateBundle() {
					watched = this.getWatchFiles()
				},
			}],
		})
		expect(watched)
			.toEqual(expect.arrayContaining(['labels.ts', 'size/index.ts', 'size.ts', 'later.ts'].map(name => join(directory, name))))
		// Of several paths in one directory that do not exist a watcher reports the first one only.
		expect(watched.indexOf(join(directory, 'later.ts')))
			.toBeLessThan(watched.indexOf(join(directory, 'later.d.ts')))
		// For a bare import, which every System has, TypeScript looks for a `package.json` beside the module.
		expect(watched)
			.toContain(join(directory, 'package.json'))
		expect(watched.indexOf(join(directory, 'later.d.ts')))
			.toBeLessThan(watched.indexOf(join(directory, 'package.json')))
	}, 120_000)
})

describe('widgetDocs in Vitest', () => {
	it('serves the virtual module to a test through the project\'s plugin setup', () => {
		expect(docsFromVitest)
			.toStrictEqual(expected)
	})
})
