import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import ts from 'typescript'
import { afterAll, describe, expect, it } from 'vitest'
import { createSourceFileCache } from './extract'

const scratch = mkdtempSync(join(tmpdir(), 'widget-docs-parses-'))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

const OPTIONS: ts.CompilerOptions = { strict: true, noEmit: true, types: [], noLib: true, target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler }

/** `main.ts` imports `kept.ts` and `edited.ts`. */
function project(): { main: string, kept: string, edited: string } {
	const directory = mkdtempSync(join(scratch, 'project-'))
	const files = { main: join(directory, 'main.ts'), kept: join(directory, 'kept.ts'), edited: join(directory, 'edited.ts') }
	writeFileSync(files.kept, 'export interface Kept { a: string }\n')
	writeFileSync(files.edited, 'export interface Edited { b: string }\n')
	writeFileSync(files.main, 'import type { Kept } from \'./kept\'\nimport type { Edited } from \'./edited\'\nexport type Both = Kept & Edited\n')
	return files
}

function build(cache: ReturnType<typeof createSourceFileCache>, root: string, options = OPTIONS): ts.Program {
	const program = ts.createProgram({ rootNames: [root], options, host: cache.hostFor(options) })
	cache.retain(program)
	return program
}

/** The property names of the exported type `Both`, which reads both imported files. */
function bothProperties(program: ts.Program, main: string): string[] {
	const checker = program.getTypeChecker()
	const symbol = checker.getExportsOfModule(checker.getSymbolAtLocation(program.getSourceFile(main)!)!)
		.find(item => item.name === 'Both')!
	return checker.getDeclaredTypeOfSymbol(symbol)
		.getProperties()
		.map(property => property.name)
		.sort()
}

describe('createSourceFileCache', () => {
	it('reuses the parse of an unchanged file and parses an edited file again', () => {
		const files = project()
		const cache = createSourceFileCache()
		const first = build(cache, files.main)
		expect(bothProperties(first, files.main))
			.toEqual(['a', 'b'])

		writeFileSync(files.edited, 'export interface Edited { b: string, c: number }\n')
		const second = build(cache, files.main)
		expect(second.getSourceFile(files.kept))
			.toBe(first.getSourceFile(files.kept))
		expect(second.getSourceFile(files.main))
			.toBe(first.getSourceFile(files.main))
		expect(second.getSourceFile(files.edited)).not.toBe(first.getSourceFile(files.edited))
		expect(second.getSourceFile(files.edited)?.text)
			.toContain('c: number')
		// The program built over the kept parses checks like one built from scratch.
		expect(bothProperties(second, files.main))
			.toEqual(['a', 'b', 'c'])
		expect(bothProperties(ts.createProgram({ rootNames: [files.main], options: OPTIONS }), files.main))
			.toEqual(['a', 'b', 'c'])
	})

	it('parses every file again when the compiler options change', () => {
		const files = project()
		const cache = createSourceFileCache()
		const first = build(cache, files.main)
		const second = build(cache, files.main, { ...OPTIONS, target: ts.ScriptTarget.ES2022 })
		expect(second.getSourceFile(files.kept)).not.toBe(first.getSourceFile(files.kept))
		const third = build(cache, files.main, { ...OPTIONS, target: ts.ScriptTarget.ES2022 })
		expect(third.getSourceFile(files.kept))
			.toBe(second.getSourceFile(files.kept))
		// An option that is no part of a file's own parse options, but changes what the parse gives.
		const fourth = build(cache, files.main, { ...OPTIONS, target: ts.ScriptTarget.ES2022, moduleDetection: ts.ModuleDetectionKind.Force })
		expect(fourth.getSourceFile(files.kept)).not.toBe(third.getSourceFile(files.kept))
	})

	it('parses a file again when its module format changes, though its text does not', () => {
		// Under `nodenext` the `type` of the nearest `package.json` decides whether `main.ts` is ESM or CommonJS, and so
		// which condition of the dependency's `exports` its import resolves to.
		const directory = mkdtempSync(join(scratch, 'format-'))
		const dependency = join(directory, 'node_modules/dep')
		mkdirSync(dependency, { recursive: true })
		writeFileSync(join(dependency, 'package.json'), JSON.stringify({ name: 'dep', exports: { '.': { import: './esm.d.mts', require: './cjs.d.cts' } } }))
		writeFileSync(join(dependency, 'esm.d.mts'), 'export interface Label { fromEsm: string }\n')
		writeFileSync(join(dependency, 'cjs.d.cts'), 'export interface Label { fromCjs: string }\n')
		const main = join(directory, 'main.ts')
		writeFileSync(main, 'import type { Label } from \'dep\'\nexport type Both = Label\n')
		const options: ts.CompilerOptions = { ...OPTIONS, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext }
		const cache = createSourceFileCache()
		const formats: string[][] = []
		for (const type of ['module', 'commonjs', 'module']) {
			writeFileSync(join(directory, 'package.json'), JSON.stringify({ type }))
			const program = build(cache, main, options)
			expect(bothProperties(program, main))
				.toEqual(bothProperties(ts.createProgram({ rootNames: [main], options }), main))
			formats.push(bothProperties(program, main))
		}
		expect(formats)
			.toEqual([['fromEsm'], ['fromCjs'], ['fromEsm']])
	})

	it('drops the parse of a file the last program no longer has', () => {
		const files = project()
		const cache = createSourceFileCache()
		const first = build(cache, files.main)
		// A program without `kept.ts`, then one with it again: the old parse is gone.
		build(cache, files.edited)
		const third = build(cache, files.main)
		expect(third.getSourceFile(files.kept)).not.toBe(first.getSourceFile(files.kept))
		expect(third.getSourceFile(files.edited))
			.toBe(first.getSourceFile(files.edited))
	})
})
