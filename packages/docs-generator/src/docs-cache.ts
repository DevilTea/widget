/**
 * Generates the documentation object of a System and caches it on disk, so that a hit builds no TypeScript program
 * and imports nothing.
 *
 * Cache key: a SHA-256 over
 * - the content of every file the TypeScript program loaded that is not under a `node_modules` directory (the
 *   System's sources, everything they import, and workspace packages, which resolve to their real paths), of the
 *   run-time JavaScript next to each of those declaration files (`X.mjs` next to `X.d.mts`, `X.js` next to `X.d.ts`,
 *   `X.cjs` next to `X.d.cts`), of the nearest `package.json` of each of these files, and of the tsconfig files the
 *   program's options came from (the tsconfig, what it `extends` outside `node_modules`, and the source tsconfig);
 * - the lockfile found above the root (`pnpm-lock.yaml`, `package-lock.json`, `yarn.lock`, `bun.lock`) and the
 *   installed state of the nearest `node_modules` above the root (`.pnpm/lock.yaml`, `.modules.yaml`,
 *   `.package-lock.json`, `.yarn-state.yml`), which stand for every file under `node_modules`, TypeScript's own
 *   libraries included;
 * - the System options (module, export, tsconfig paths, whether the runtime is consulted);
 * - the generator: a hash of its own files (the sources, or the built `dist`) and `WIDGET_DOCS_VERSION`.
 *
 * A generation whose program has an unresolved import outside `node_modules` (a relative import of a file that does
 * not exist yet, a `paths` alias to nothing) is not cached: creating the file changes no hashed input. Its result lists
 * the locations TypeScript looked at (`missing`), and the Vite plugin watches them.
 *
 * A file created where TypeScript looked before it found an import (`./config` resolved to `config/index.ts`, then
 * `config.ts` is created) changes what the import resolves to and no hashed input either: the manifest lists these
 * locations (`absent`), and a file at one of them is a miss.
 *
 * Layout under `cacheDir` (by default `node_modules/.cache/widget-docs`):
 * - `<name>.manifest.json`: `{ key, fixed, files, absent, typeRoots }`, the inputs of the last generation of System `<name>`.
 *   A hit is "no file at an `absent` location; hash the listed files, compare with `key`": no program is built to find the inputs.
 * - `<key>.json`: `{ key, docs, check }`: the docs and the `--check` result, so a hit reports the same problems.
 * Both are written atomically (temporary file and rename). An unreadable, corrupt or mismatching entry or manifest
 * is a miss: the System is generated again and both files are rewritten. Delete the directory to clear the cache.
 *
 * Writing is best effort: when the cache cannot be written (a read-only or missing file system, no permission, any
 * other error), the generated docs are still returned and one warning is emitted per cache object. The environment
 * variable `WIDGET_DOCS_CACHE=off` bypasses the cache entirely: nothing is read from or written to it.
 */

import type { Stats } from 'node:fs'
import type { CheckResult } from './check'
import type { WidgetDocs } from './docs-types'
import type { ProgramConfig } from './extract'
import type { RuntimeFacts } from './ir'
import type { RuntimeImportOptions } from './runtime-facts'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { checkIr } from './check'
import { emitDocs } from './docs'
import { WIDGET_DOCS_VERSION } from './docs-types'
import { createExtractionProgramWith, createSourceFileCache, extractIrFromProgram, readProgramConfigWith } from './extract'
import { importRuntimeFacts } from './runtime-facts'

/** One System to document. Paths are absolute. */
export interface DocsSystem {
	/** The module that exports the System. */
	module: string
	/** The name of the exported System. */
	export: string
	/** The tsconfig the module is compiled with (see `readProgramConfig`). Defaults to the nearest `tsconfig.json` above the module. */
	tsconfig?: string
	/** A tsconfig whose `compilerOptions.paths` are added on top. */
	sourceTsconfig?: string
}

export interface DocsCacheOptions {
	/**
	 * The directory of the cache files; `null` disables the disk cache (every load generates), and so does the environment
	 * variable `WIDGET_DOCS_CACHE=off`.
	 */
	cacheDir: string | null
	/** Receives the one warning about a cache that cannot be written. Defaults to `console.warn`. */
	warn?: (message: string) => void
	/** Where the lockfile search starts, and what the IR's paths are relative to. */
	root: string
	/**
	 * Import the System's module (which runs its top-level code) to cross-check the types against `system.catalog`
	 * and `inspectPlugin`, to read `authorWritable`, and to read each plugin's `plugin.docs` (all the prose). Default `true`.
	 */
	runtime?: boolean
	/** Seam: creates the TypeScript program. Defaults to `ts.createProgram`. */
	createProgram?: (options: ts.CreateProgramOptions) => ts.Program
	/** Seam: reads the runtime facts. Defaults to `importRuntimeFacts` (a worker thread per call). */
	loadRuntime?: (modulePath: string, exportName: string, options: RuntimeImportOptions) => Promise<RuntimeFacts>
}

export interface DocsResult {
	docs: WidgetDocs
	/** The input files: the program's non-`node_modules` sources, their run-time JavaScript and `package.json`, the tsconfig files. Watch these. */
	files: string[]
	/**
	 * Where TypeScript looked for an import outside `node_modules` it could not resolve. Watch these too: creating one
	 * of them changes the program. Such a result is never cached. Empty on a hit.
	 */
	missing: string[]
	/**
	 * Where TypeScript looked outside `node_modules` before it found an import it did resolve: a file created there takes
	 * the place of the one it found.
	 */
	absent: string[]
	key: string
	/** `true` when the result came from the cache, with no program built. */
	hit: boolean
	/** The `--check` result, stored with the docs, so a hit reports the same documentation problems. */
	check: CheckResult
}

/** How often docs are generated in one load, again when an input changed meanwhile; the last result is served without being cached. */
const MAX_ATTEMPTS = 3

interface Manifest {
	key: string
	fixed: string
	files: string[]
	absent: string[]
	/** See {@link searchedTypeRoots}. */
	typeRoots: string[]
}

const NAME = /^[\w.-]+$/

function sha256(...parts: string[]): string {
	const hash = createHash('sha256')
	for (const part of parts) {
		hash.update(part)
			.update('\0')
	}
	return hash.digest('hex')
}

export function isNodeModules(path: string): boolean {
	return path.split(/[\\/]/)
		.includes('node_modules')
}

/** Reads `path` as UTF-8 without a byte order mark, as the TypeScript compiler does. */
function readText(path: string): string {
	const text = readFileSync(path, 'utf8')
	return text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text
}

function writeAtomically(path: string, content: string): void {
	const temporary = `${path}.${process.pid}.${randomBytes(6)
		.toString('hex')}.tmp`
	writeFileSync(temporary, content)
	try {
		renameSync(temporary, path)
	}
	catch (error) {
		rmSync(temporary, { force: true })
		throw error
	}
}

function readJson(path: string): unknown {
	try {
		return JSON.parse(readFileSync(path, 'utf8'))
	}
	catch {
		return undefined
	}
}

let generatorHash: string | undefined

/**
 * A hash of the generator in `directory` (every `.ts` and `.mjs` file except tests: the sources in `src`, the built
 * chunks and the worker in `dist`; declaration files end in `.d.mts` and are left out) and `WIDGET_DOCS_VERSION`.
 * An unreadable directory (the generator bundled into another file) leaves only the version constant.
 */
export function generatorHashOf(directory: string): string {
	const parts = [String(WIDGET_DOCS_VERSION)]
	try {
		for (const name of readdirSync(directory)
			.sort()) {
			if ((name.endsWith('.ts') || name.endsWith('.mjs')) && !name.endsWith('.unit.test.ts'))
				parts.push(name, readText(join(directory, name)))
		}
	}
	catch {
		// Bundled into another file: only the version constant identifies the generator.
	}
	return sha256(...parts)
}

/** `generatorHashOf` this generator's own directory, computed once per process: a change to the generator invalidates every entry. */
export function getGeneratorHash(): string {
	generatorHash ??= generatorHashOf(dirname(fileURLToPath(import.meta.url)))
	return generatorHash
}

const LOCKFILES = ['pnpm-lock.yaml', 'package-lock.json', 'yarn.lock', 'bun.lock']

/** The hash of the nearest lockfile above `root`, which stands for every file under `node_modules` (with `installStateHash`). */
export function lockfileHash(root: string): string {
	for (let directory = resolve(root); ; directory = dirname(directory)) {
		for (const name of LOCKFILES) {
			const path = join(directory, name)
			if (existsSync(path))
				return sha256(path, readText(path))
		}
		if (dirname(directory) === directory)
			return 'no-lockfile'
	}
}

/** What a package manager writes into `node_modules` on every install (pnpm, npm, Yarn). */
const INSTALL_STATE_FILES = ['.pnpm/lock.yaml', '.modules.yaml', '.package-lock.json', '.yarn-state.yml']

/**
 * The hash of the installed state of the nearest `node_modules` above `root` that has one: an install that does not
 * change the lockfile (`pnpm install` after switching branches, a hand-edited `node_modules`) still changes it.
 */
export function installStateHash(root: string): string {
	for (let directory = resolve(root); ; directory = dirname(directory)) {
		const present = INSTALL_STATE_FILES.map(name => join(directory, 'node_modules', name))
			.filter(path => existsSync(path))
		if (present.length > 0)
			return sha256(...present.flatMap(path => [path, readText(path)]))
		if (dirname(directory) === directory)
			return 'no-install-state'
	}
}

/** The run-time JavaScript a declaration file describes: `X.mjs` for `X.d.mts`, `X.js` for `X.d.ts`, `X.cjs` for `X.d.cts`. */
function runtimeFileOf(file: string): string | null {
	const match = /\.d\.(m|c)?ts$/.exec(file)
	return match === null ? null : `${file.slice(0, match.index)}.${match[1] ?? ''}js`
}

/** The nearest `package.json` above `file`, or `null`. `known` caches the answer per directory. */
function nearestPackageJson(file: string, known: Map<string, string | null>): string | null {
	const visited: string[] = []
	let found: string | null = null
	for (let directory = dirname(file); ; directory = dirname(directory)) {
		const cached = known.get(directory)
		if (cached !== undefined) {
			found = cached
			break
		}
		visited.push(directory)
		const candidate = join(directory, 'package.json')
		if (existsSync(candidate)) {
			found = candidate
			break
		}
		if (dirname(directory) === directory)
			break
	}
	for (const directory of visited)
		known.set(directory, found)
	return found
}

/** `undefined` when there is nothing at `path`: Node 22.14 throws ENOTDIR for a path below a file, in spite of the option. */
function statOf(path: string): Stats | undefined {
	try {
		return statSync(path, { throwIfNoEntry: false })
	}
	catch {
		return undefined
	}
}

function isFile(path: string): boolean {
	return statOf(path)
		?.isFile() === true
}

function isManifest(path: string): boolean {
	return basename(path) === 'package.json'
}

/**
 * `locations` without those under `node_modules`, where a package that is only linked there (a workspace package) is
 * where it really is: it is built and edited without an install. `links` caches the real path of each package.
 */
function outsideNodeModules(locations: readonly string[] = [], links: Map<string, string | null>): string[] {
	return locations.map(location => resolve(location))
		.flatMap((location) => {
			if (!isNodeModules(location))
				return [location]
			const inPackage = [...location.matchAll(/[\\/]node_modules[\\/](?:@[^\\/]+[\\/])?[^\\/]+/g)].at(-1)
			if (inPackage === undefined)
				return []
			const linked = location.slice(0, inPackage.index + inPackage[0].length)
			let real = links.get(linked)
			if (real === undefined) {
				try {
					real = realpathSync(linked)
				}
				catch {
					real = null
				}
				links.set(linked, real)
			}
			return real === null || isNodeModules(real) ? [] : [real + location.slice(linked.length)]
		})
}

/**
 * The first file that one of `names` stands for, each a path as an import writes it, also with a query (`./text.md?raw`),
 * or a location where TypeScript looked for its types: `text.md.ts` and `text.d.md.ts` for `text.md`.
 */
function fileAsWritten(names: readonly string[]): string | undefined {
	return names.flatMap(name => [name, name.replace(/\.ts$/, ''), name.replace(/\.d(\.[^./\\]+)\.ts$/, '$1')])
		.flatMap(name => [name, name.replace(/[?#][^/\\]*$/, '')])
		.find(isFile)
}

interface Imports {
	missing: string[]
	absent: string[]
	/**
	 * The files outside `node_modules` that the program has no source of and that its files import, with what these
	 * import: files without types, and the JavaScript that a declaration file describes.
	 */
	others: string[]
	/** The `package.json` files that decided what an import finds, not always the nearest one to the file it finds. */
	manifests: string[]
	/** Whether an import now finds a file that was written while the program was built. */
	changed: boolean
}

/**
 * The locations outside `node_modules` where TypeScript looked for the imports of the program's non-`node_modules`
 * files and found no file: `missing` for the imports it could not resolve, `absent` for those it found elsewhere. An
 * unresolved bare import that only looked under `node_modules` is not listed: an install that adds the package changes
 * the lockfile or the installed state. A `/// <reference path>` is an import here.
 *
 * In the order TypeScript looks (`cfg.ts` before `cfg.d.ts`): of several paths in one directory that do not exist, the
 * watcher of a watched build notices the creation of the first one only. So the `package.json` files come last: a bare
 * import looks for one in the directory of every module.
 */
function readImports(program: ts.Program, compilerOptions: ts.CompilerOptions, builtAfter: number, links: Map<string, string | null>): Imports {
	let changed = false
	const others = new Set<string>()
	/** An import finds `location`: a file the program read or, when it has no types or is what runs, another one. */
	const find = (location: string): void => {
		const file = resolve(location)
		if (isNodeModules(file))
			return
		if (program.getSourceFile(location) === undefined)
			others.add(file)
		const runtimeFile = runtimeFileOf(file)
		if (runtimeFile !== null && isFile(runtimeFile))
			others.add(runtimeFile)
	}
	/** Like {@link find}, for what TypeScript found: it is not what the program did when it was written since, which looked before. */
	const findTyped = (location: string): void => {
		if (program.getSourceFile(location) === undefined && !isNodeModules(resolve(location)) && (statOf(location)?.ctimeMs ?? 0) >= builtAfter)
			changed = true
		find(location)
	}
	const ambient = new Set(program.getTypeChecker()
		.getAmbientModules()
		.map(symbol => symbol.name.replace(/^"|"$/g, '')))
	const cache = ts.createModuleResolutionCache(program.getCurrentDirectory(), name => name, compilerOptions)
	// Resolves to what runs instead of to its types. Not in the public typings; editors use it to go to a definition's source.
	const runtimeOptions: ts.CompilerOptions = { ...compilerOptions, noDtsResolution: true, allowJs: true, resolveJsonModule: true }
	const runtimeCache = ts.createModuleResolutionCache(program.getCurrentDirectory(), name => name, runtimeOptions)
	const missing = new Set<string>()
	const absent = new Set<string>()
	const manifests = new Set<string>()
	/** Where TypeScript looked and found nothing. Not in the public typings, but it is what the compiler watches for the same reason. */
	const failedLookupsOf = (result: object): string[] => {
		return outsideNodeModules((result as { failedLookupLocations?: readonly string[] }).failedLookupLocations, links)
	}
	/** The `package.json` files it read, likewise. */
	const addManifests = (result: object): void => {
		outsideNodeModules((result as { affectingLocations?: readonly string[] }).affectingLocations, links)
			.forEach(location => manifests.add(location))
	}
	const patterns = [...ambient].filter(name => name.includes('*'))
		.map(name => name.split('*') as [string, string])
	/** What `/// <reference types="name" />` in `file` finds. */
	const visitTypes = (name: string, file: string, unresolved: Set<string>): void => {
		const result = ts.resolveTypeReferenceDirective(name, file, compilerOptions, ts.sys)
		const found = result.resolvedTypeReferenceDirective?.resolvedFileName
		if (found !== undefined)
			findTyped(found)
		for (const location of failedLookupsOf(result))
			(found === undefined ? unresolved : absent).add(location)
	}
	const visit = (file: string, text: string, mode: ts.ResolutionMode, unresolved: Set<string>): void => {
		const { importedFiles, referencedFiles, typeReferenceDirectives } = ts.preProcessFile(text, true, true)
		for (const { fileName: reference } of referencedFiles) {
			const path = resolve(dirname(file), reference)
			const locations = /\.[cm]?[jt]sx?$/.test(path) ? [path] : ['.ts', '.tsx', '.d.ts'].map(extension => path + extension)
			const found = locations.findIndex(isFile)
			if (found !== -1)
				findTyped(locations[found]!)
			for (const location of found === -1 ? locations : locations.slice(0, found))
				(found === -1 ? unresolved : absent).add(location)
		}
		// A relative one (`/// <reference types="./globals" />`): any other names a package.
		for (const { fileName: reference } of typeReferenceDirectives) {
			if (reference.startsWith('.'))
				visitTypes(reference, file, unresolved)
		}
		for (const { fileName: specifier, end } of importedFiles) {
			// Only the start of a computed one: `import('./locales/' + name)`. (`end` does not count the quotes.)
			if (/^\s*[+.]/.test(text.slice(end + 2, end + 100)))
				continue
			const isPath = specifier.startsWith('.') || specifier.startsWith('/')
			const result = ts.resolveModuleName(specifier, file, compilerOptions, ts.sys, cache, undefined, mode)
			addManifests(result)
			const failed = failedLookupsOf(result)
			const typed = result.resolvedModule?.resolvedFileName
			const run = ts.resolveModuleName(specifier, file, runtimeOptions, ts.sys, runtimeCache, undefined, mode).resolvedModule?.resolvedFileName
				?? fileAsWritten(isPath ? [resolve(dirname(file), specifier)] : failed)
			if (typed !== undefined)
				findTyped(typed)
			if (run !== undefined)
				find(run)
			// `declare module 'name'` comes before any file.
			if (ambient.has(specifier))
				continue
			// `declare module '*.css'` types an import that has no file; one that is created comes first.
			const isResolved = typed !== undefined || run !== undefined
				|| patterns.some(([start, end]) => specifier.length >= start.length + end.length && specifier.startsWith(start) && specifier.endsWith(end))
			if (!isResolved && failed.length === 0 && isPath)
				failed.push(resolve(dirname(file), specifier))
			// A bare import looks for a `package.json` above the module, for a package that imports itself by its name.
			for (const location of failed)
				(isResolved || (!isPath && isManifest(location)) ? absent : unresolved).add(location)
		}
	}
	const { configFilePath } = compilerOptions as { configFilePath?: string }
	// With `*` replaced by the packages it stands for.
	for (const name of compilerOptions.types === undefined ? [] : ts.getAutomaticTypeDirectiveNames(compilerOptions, ts.sys))
		visitTypes(name, join(configFilePath === undefined ? program.getCurrentDirectory() : dirname(configFilePath), '__inferred type names__.ts'), missing)
	for (const sourceFile of program.getSourceFiles()) {
		const file = resolve(sourceFile.fileName)
		if (!isNodeModules(file) && !program.isSourceFileDefaultLibrary(sourceFile)) {
			// Also one whose import is resolved here in another way than by the program.
			find(file)
			visit(file, sourceFile.text, sourceFile.impliedNodeFormat, missing)
		}
	}
	// These import more; the set grows while it is walked. What JavaScript imports may be missing for good (an optional
	// module), so that does not prevent caching.
	for (const file of others) {
		if (/\.[cm]?[jt]sx?$/.test(file))
			visit(file, ts.sys.readFile(file) ?? '', ts.getImpliedNodeFormatForFile(file, cache.getPackageJsonInfoCache(), ts.sys, compilerOptions), absent)
	}
	const inOrder = (locations: ReadonlySet<string>): string[] => {
		return [...[...locations].filter(location => !isManifest(location)), ...[...locations].filter(isManifest)]
	}
	return { missing: inOrder(missing), absent: inOrder(absent), others: [...others], manifests: [...manifests].filter(isFile), changed }
}

/** Where a `tsconfig.json` nearer to `modulePath` than `tsconfigPath` would be found first. */
function nearerConfigFiles(modulePath: string, tsconfigPath: string | undefined): string[] {
	const locations: string[] = []
	for (let directory = dirname(modulePath); ; directory = dirname(directory)) {
		const location = join(directory, 'tsconfig.json')
		if (tsconfigPath !== undefined && resolve(tsconfigPath) === location)
			return locations
		locations.push(location)
		if (dirname(directory) === directory)
			return locations
	}
}

/** The `paths` of `compilerOptions` with absolute targets (relative to `baseUrl`, or to the tsconfig that declared them). */
export function absolutePaths(compilerOptions: ts.CompilerOptions): Record<string, string[]> {
	const base = compilerOptions.baseUrl ?? (compilerOptions as { pathsBasePath?: string }).pathsBasePath ?? process.cwd()
	return Object.fromEntries(Object.entries(compilerOptions.paths ?? {})
		.map(([key, targets]) => [key, targets.map(target => resolve(base, target))]))
}

/** Changes with every write of `file`, also one that is undone. */
export function stampOf(file: string): string {
	try {
		const stat = statSync(file, { throwIfNoEntry: false, bigint: true })
		return stat === undefined ? '' : `${stat.ino} ${stat.size} ${stat.mtimeNs} ${stat.ctimeNs}`
	}
	catch {
		// See `statOf`.
		return ''
	}
}

interface Inputs {
	/** The text of every input file, as the program read it. */
	contents: Map<string, string>
	stamps: Map<string, string>
	/** Whether a file changed between the program's read and this one. */
	changed: boolean
}

/** The input files of a program that was just built, for which TypeScript `read` these files besides the sources. */
function readInputs(program: ts.Program, config: ProgramConfig, others: readonly string[], read: ReadonlyMap<string, string | undefined>): Inputs {
	const contents = new Map<string, string>()
	const stamps = new Map<string, string>()
	let changed = false
	const add = (file: string, source?: string): void => {
		// Before the content: a write in between makes the stamp an old one.
		stamps.set(file, stampOf(file))
		try {
			// Read like the program did, which knows more encodings, and may have found no file yet.
			if (source !== undefined || read.has(file))
				changed ||= (source ?? read.get(file)) !== ts.sys.readFile(file)
			contents.set(file, source ?? readText(file))
		}
		catch {
			// Unless TypeScript found none either (a tsconfig that is extended and does not exist).
			changed ||= source !== undefined || !read.has(file) || read.get(file) !== undefined
			contents.set(file, source ?? '')
		}
	}
	for (const sourceFile of program.getSourceFiles()) {
		const file = resolve(sourceFile.fileName)
		if (!isNodeModules(file))
			add(file, sourceFile.text)
	}
	for (const file of [...others, ...config.configFiles]) {
		if (!isNodeModules(file))
			add(file)
	}
	// The `package.json` that decides how each file is resolved and loaded (`exports`, `type`, `imports`).
	const packageJsons = new Map<string, string | null>()
	for (const file of [...contents.keys()]) {
		const manifest = nearestPackageJson(file, packageJsons)
		if (manifest !== null && !isNodeModules(manifest) && !contents.has(manifest))
			add(manifest)
	}
	return { contents, stamps, changed }
}

/** The directories outside `node_modules` of which every package is in the program: `*` in the tsconfig's `types`. */
function searchedTypeRoots(compilerOptions: ts.CompilerOptions): string[] {
	if (compilerOptions.types?.includes('*') !== true)
		return []
	return (ts.getEffectiveTypeRoots(compilerOptions, ts.sys) ?? []).map(directory => resolve(directory))
		.filter(directory => !isNodeModules(directory))
}

/** The names in `directory`, each with its `package.json`, which can keep it out of the program; none when it does not exist. */
function listingOf(directory: string): string {
	try {
		return readdirSync(directory)
			.sort()
			.flatMap(name => [name, sha256(readOr(join(directory, name, 'package.json'), ''))])
			.join('\0')
	}
	catch {
		return ''
	}
}

function readOr(file: string, fallback: string): string {
	try {
		return readFileSync(file, 'utf8')
	}
	catch {
		return fallback
	}
}

function hashFiles(files: readonly string[], contentOf: (file: string) => string): string {
	return sha256(...[...files].sort()
		.flatMap(file => [file, sha256(contentOf(file))]))
}

export interface DocsCache {
	/** The docs of System `name`: from the cache when every input is unchanged, otherwise generated and stored. */
	load: (name: string, system: DocsSystem) => Promise<DocsResult>
}

/** `true` when `WIDGET_DOCS_CACHE=off` asks to bypass the disk cache. */
export function isCacheDisabledByEnvironment(): boolean {
	return process.env.WIDGET_DOCS_CACHE?.trim()
		.toLowerCase() === 'off'
}

/**
 * A docs cache for the Systems of one build or dev server. While it is alive it keeps the parsed files of the last
 * program it built, so that a regeneration parses only what changed: tens of MB for a System over the full Core
 * types (about 58 MB for the package's fixture System). Drop it when no regeneration follows.
 */
export function createDocsCache(options: DocsCacheOptions): DocsCache {
	const cacheDir = isCacheDisabledByEnvironment() ? null : options.cacheDir
	const warn = options.warn ?? ((message: string) => console.warn(message))
	let warnedAboutWrite = false
	const runtime = options.runtime ?? true
	// Shared by the Systems of this cache: a regeneration (a dev server, after an edit) parses only the files that changed.
	const sourceFiles = createSourceFileCache()
	const loadRuntime = options.loadRuntime ?? importRuntimeFacts

	// Read on every load: an install during a dev session changes them.
	const fixedPartOf = (system: DocsSystem): string => sha256(getGeneratorHash(), lockfileHash(options.root), installStateHash(options.root), JSON.stringify({
		module: resolve(system.module),
		export: system.export,
		tsconfig: system.tsconfig === undefined ? null : resolve(system.tsconfig),
		sourceTsconfig: system.sourceTsconfig === undefined ? null : resolve(system.sourceTsconfig),
		runtime,
	}))

	function tryHit(name: string, fixed: string): DocsResult | null {
		if (cacheDir === null)
			return null
		const manifest = readJson(join(cacheDir, `${name}.manifest.json`)) as Partial<Manifest> | undefined
		if (typeof manifest !== 'object' || manifest === null || manifest.fixed !== fixed || typeof manifest.key !== 'string' || !Array.isArray(manifest.files) || !manifest.files.every(file => typeof file === 'string'))
			return null
		if (!Array.isArray(manifest.absent) || manifest.absent.some(file => typeof file !== 'string' || isFile(file)))
			return null
		if (!Array.isArray(manifest.typeRoots) || manifest.typeRoots.some(directory => typeof directory !== 'string'))
			return null
		let key: string
		try {
			key = sha256(fixed, hashFiles(manifest.files, readText), ...manifest.typeRoots.map(listingOf))
		}
		catch {
			// A listed file is gone or unreadable.
			return null
		}
		if (key !== manifest.key || !NAME.test(key))
			return null
		const entry = readJson(join(cacheDir, `${key}.json`)) as { key?: unknown, docs?: WidgetDocs, check?: CheckResult } | undefined
		if (typeof entry !== 'object' || entry === null || entry.key !== key || typeof entry.docs !== 'object' || entry.docs === null || entry.docs.docsVersion !== WIDGET_DOCS_VERSION)
			return null
		if (typeof entry.check !== 'object' || entry.check === null || typeof entry.check.ok !== 'boolean' || !Array.isArray(entry.check.problems))
			return null
		return { docs: entry.docs, files: manifest.files, missing: [], absent: manifest.absent, key, hit: true, check: entry.check }
	}

	/** The docs of one program, or `null` when an input changed meanwhile, unless this is the `last` attempt. */
	async function generate(name: string, system: DocsSystem, fixed: string, last: boolean): Promise<DocsResult | null> {
		const modulePath = resolve(system.module)
		const extractOptions = {
			modulePath,
			exportName: system.export,
			tsconfigPath: system.tsconfig,
			sourceTsconfigPath: system.sourceTsconfig,
			cwd: options.root,
			createProgram: options.createProgram,
		}
		// The clock of a file system may be some milliseconds behind.
		const startedAt = Date.now() - 20
		// What TypeScript reads besides the sources: a tsconfig or `package.json` that is written meanwhile is not what it used.
		const read = new Map<string, string | undefined>()
		const links = new Map<string, string | null>()
		const readFile = (path: string): string | undefined => {
			const text = ts.sys.readFile(path)
			const file = outsideNodeModules([path], links)[0] ?? resolve(path)
			if (!read.has(file))
				read.set(file, text)
			return text
		}
		const config = readProgramConfigWith(extractOptions, readFile)
		const program = createExtractionProgramWith(extractOptions, config, sourceFiles, readFile)
		// Looked up before the module is imported, which may take long: a file created since the program was built is one it did not read.
		const { missing, absent, others, manifests, changed: found } = readImports(program, config.compilerOptions, startedAt, links)
		if (system.tsconfig === undefined)
			absent.push(...nearerConfigFiles(modulePath, config.tsconfigPath))
		const { contents, stamps, changed: edited } = readInputs(program, config, [...others, ...manifests], read)
		let changed = edited || found || absent.some(isFile)
		const typeRoots = searchedTypeRoots(config.compilerOptions)
		const listings = typeRoots.map(listingOf)
		for (const location of [...missing, ...absent, ...typeRoots])
			stamps.set(location, stampOf(location))
		const isStale = (): boolean => changed || [...stamps].some(([file, stamp]) => stampOf(file) !== stamp)

		let docs: WidgetDocs
		let check: CheckResult
		try {
			// With a source tsconfig, tsx gets the same `paths` the type checker used, so both read the same files.
			const facts = runtime
				? await loadRuntime(modulePath, system.export, {
						...(config.tsconfigPath === undefined ? {} : { tsconfig: config.tsconfigPath }),
						...(system.sourceTsconfig === undefined ? {} : { paths: absolutePaths(config.compilerOptions) }),
					})
				: undefined
			// Also what neither the types nor TypeScript's idea of the import lead to (a `node` condition of `exports`).
			const packageJsons = new Map<string, string | null>()
			for (const loaded of facts?.files ?? []) {
				for (const file of [loaded, nearestPackageJson(loaded, packageJsons)]) {
					if (file === null || isNodeModules(file) || contents.has(file))
						continue
					stamps.set(file, stampOf(file))
					// Written since the generation began: maybe after the import read it.
					changed ||= (statOf(file)?.ctimeMs ?? Number.POSITIVE_INFINITY) >= startedAt
					contents.set(file, isFile(file) ? readText(file) : '')
				}
			}
			const ir = extractIrFromProgram(program, { ...extractOptions, runtime: facts })
			if (ir.mismatches.length > 0) {
				throw new Error(`widget-docs: the types and the runtime of "${name}" disagree:\n${ir.mismatches.map(line => `- ${line}`)
					.join('\n')}`)
			}
			docs = emitDocs(ir)
			check = checkIr(ir)
		}
		catch (error) {
			// The module and its types may be of two versions.
			if (!last && isStale())
				return null
			throw error
		}

		const stale = isStale()
		if (stale && !last)
			return null
		const files = [...contents.keys()].sort()
		const key = sha256(fixed, hashFiles(files, file => contents.get(file)!), ...listings)

		// A missing file would not change the key when it is created: such a result is never stored. Nor is one of inputs
		// that changed while it was made, which may be of neither version.
		if (cacheDir !== null && missing.length === 0 && !stale) {
			try {
				mkdirSync(cacheDir, { recursive: true })
				const manifestPath = join(cacheDir, `${name}.manifest.json`)
				const previous = readJson(manifestPath) as Partial<Manifest> | undefined
				writeAtomically(join(cacheDir, `${key}.json`), JSON.stringify({ key, docs, check }))
				writeAtomically(manifestPath, `${JSON.stringify({ key, fixed, files, absent, typeRoots } satisfies Manifest, null, '\t')}\n`)
				// The entry the manifest pointed at before belongs to no manifest any more.
				if (typeof previous?.key === 'string' && previous.key !== key && NAME.test(previous.key))
					rmSync(join(cacheDir, `${previous.key}.json`), { force: true })
			}
			catch (error) {
				// Best effort: the docs are correct without the cache.
				if (!warnedAboutWrite) {
					warnedAboutWrite = true
					const reason = (error as NodeJS.ErrnoException).code ?? (error instanceof Error ? error.message : String(error))
					warn(`widget-docs: cannot write the cache in ${cacheDir} (${reason}); the docs are generated on every load. Set WIDGET_DOCS_CACHE=off to skip the cache.`)
				}
			}
		}
		return { docs, files, missing, absent, key, hit: false, check }
	}

	return {
		async load(name, system) {
			if (!NAME.test(name))
				throw new Error(`widget-docs: the System name "${name}" must match ${String(NAME)}.`)
			for (let attempt = 1; ; attempt++) {
				const fixed = fixedPartOf(system)
				const result = tryHit(name, fixed) ?? await generate(name, system, fixed, attempt === MAX_ATTEMPTS)
				if (result !== null)
					return result
			}
		},
	}
}

/** The default cache directory under `root`. */
export function defaultCacheDir(root: string): string {
	return join(root, 'node_modules', '.cache', 'widget-docs')
}
