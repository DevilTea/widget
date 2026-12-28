/**
 * `widgetDocs(options)`: a Vite plugin that serves the documentation of a Widget System, generated from its
 * TypeScript types (the shape) and its plugins' `plugin.docs` (the prose) at build time, as `virtual:widget-docs/<name>` (a default export of type `WidgetDocs`,
 * see `docs-types.ts` and `virtual-widget-docs.d.ts`; with `slim: true`, `WidgetDocsSlim` and `virtual-widget-docs-slim.d.ts`).
 *
 * It works the same in `vite dev`, `vite build` and Vitest. Generation goes through the disk cache of
 * `docs-cache.ts`: a hit builds no TypeScript program and imports nothing.
 *
 * Unless `runtime: false`, generating **imports the System's module, which runs its top-level code** (and that of
 * everything it imports), to read each plugin's `plugin.docs` and to cross-check the names in the types against
 * `system.catalog` and `inspectPlugin`. Only name modules you would run. A disagreement fails the load with an error
 * that lists it. With `runtime: false` the docs carry no prose.
 *
 * In dev, the input files of each System are added to Vite's watcher.
 * A change to one of them (an edit, a deleted file), and a file created where it changes what an import finds,
 * invalidates only the virtual modules of the Systems that read it, also without HMR (`watchChange`). Outside Vite's root
 * the plugin itself watches for created files, and for directories of input files that are moved: a path that does not exist would make Vite's watcher miss other changes in
 * its directory, also those that another plugin waits for. On an edit Vite
 * also updates their importers (HMR, or a reload when an importer does not accept the update); after a created or deleted file the next load regenerates. A change to any
 * other file regenerates nothing.
 */

import type { FSWatcher } from 'node:fs'
import type { DevEnvironment, HmrContext, Logger, ModuleNode, Plugin, ViteDevServer } from 'vite'
import type { DocsCache, DocsCacheOptions, DocsResult } from './docs-cache'
import { existsSync, watch } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import process from 'node:process'
import { formatCheck } from './check'
import { slimDocs } from './docs'
import { createDocsCache, defaultCacheDir, stampOf } from './docs-cache'

export interface WidgetDocsSystemOptions {
	/** The module that exports the System, relative to Vite's `root`. */
	module: string
	/** The name of the exported System. */
	export: string
	/**
	 * The tsconfig the module is compiled with, relative to `root`: for an application its app tsconfig (`tsconfig.app.json`).
	 * Defaults to the nearest `tsconfig.json` above the module, which in a project with references is usually a solution file
	 * and is refused: the tsconfig must include the module and enable `strictNullChecks`.
	 */
	tsconfig?: string
	/** A tsconfig whose `compilerOptions.paths` are added on top (for example to resolve workspace packages to source). */
	sourceTsconfig?: string
}

export interface WidgetDocsOptions {
	/** Each key `<name>` is served as `virtual:widget-docs/<name>`. A name matches `[\w.-]+`. */
	systems: Record<string, WidgetDocsSystemOptions>
	/**
	 * The cache directory, relative to `root`; `false` disables the disk cache. Default `node_modules/.cache/widget-docs`.
	 * The environment variable `WIDGET_DOCS_CACHE=off` disables it too.
	 */
	cacheDir?: string | false
	/** Import the System's module to read its `plugin.docs` (the prose) and for the runtime cross-check (runs its top-level code). Default `true`; without it the docs carry no prose. */
	runtime?: boolean
	/**
	 * Serve the slim docs (`WidgetDocsSlim`): the summary and remarks of each plugin, its config, slots and Events, and the
	 * config schema; no `types`, printed types, tags, State, Properties, Methods or reasons. Default `false`: the full
	 * `WidgetDocs`. The disk cache always holds the full docs and the slim object is projected from them when the module
	 * is loaded, so switching the option regenerates nothing. Declare the module with
	 * `@deviltea/widget-docs-generator/virtual-widget-docs-slim` instead of `virtual-widget-docs`.
	 */
	slim?: boolean
	/** Seams for tests. */
	createProgram?: DocsCacheOptions['createProgram']
	loadRuntime?: DocsCacheOptions['loadRuntime']
}

export const WIDGET_DOCS_PREFIX = 'virtual:widget-docs/'
const RESOLVED_PREFIX = `\0${WIDGET_DOCS_PREFIX}`

function watchedFiles(result: DocsResult): string[] {
	return [...result.files, ...result.missing, ...result.absent]
}

function closeAll(watchers: readonly FSWatcher[] = []): void {
	for (const watcher of watchers)
		watcher.close()
}

/** Whether `path` is `directory` or below it. */
function isWithin(directory: string, path: string): boolean {
	const between = relative(directory, path)
	// Absolute between two drives of Windows.
	return !between.startsWith('..') && !isAbsolute(between)
}

/** A dev server's watcher, which stands for the server here: Vite puts what a restart makes into the object of the server it replaces. */
type Watcher = ViteDevServer['watcher']

/** Whether the server of `watcher` was closed: it closes its watcher first. */
function isClosed(watcher: Watcher): boolean {
	return (watcher as { closed?: boolean }).closed === true
}

/** What one dev server serves: the inputs of the docs it loaded, and the watchers for them. */
interface Session {
	root: string
	environments: ViteDevServer['environments']
	/** Whether the server reports changes. */
	watches: boolean
	load: (name: string) => Promise<DocsResult>
	/** Vite's watcher reported a change of `file`. */
	onChange: (file: string) => void
	/** The virtual modules that `file` is an input of. */
	idsOf: (file: string) => string[]
	close: () => void
}

function createSession(devServer: ViteDevServer, generate: (name: string) => Promise<DocsResult>): Session {
	const { environments, watcher, config: { root, isProduction, server: { watch: watchOptions } } } = devServer
	const watches = !isProduction && watchOptions !== null
	/** Whether Vite's watcher reports every change at once: no options of the user's leave files out or report later. */
	const reportsEarly = !watchOptions?.ignored && !watchOptions?.usePolling && !watchOptions?.awaitWriteFinish
	const { stabilityThreshold, pollInterval } = typeof watchOptions?.awaitWriteFinish === 'object'
		? watchOptions.awaitWriteFinish
		: watchOptions?.awaitWriteFinish ? {} : { stabilityThreshold: 0, pollInterval: 0 }
	/** After this time Vite's watcher has reported a change; it takes about 100 ms itself for a file that was deleted or replaced. */
	const reportsWithin = 300
		+ (watchOptions?.usePolling ? watchOptions.interval ?? 100 : 0)
		+ (stabilityThreshold ?? 2000) + (pollInterval ?? 100)
	const pending = new Map<string, Promise<DocsResult>>()
	/** System name to the input files, and the locations where a new file would change them, of its last generation (absolute, as TypeScript and Vite spell them). */
	const inputs = new Map<string, ReadonlySet<string>>()
	/** Per System, the watchers of the directories outside Vite's root in which a change would change it. */
	const directories = new Map<string, FSWatcher[]>()
	/** The input files outside Vite's root, each with its state when it was first loaded or its last change was reported. */
	const known = new Map<string, string>()
	/** The ones that may have changed since, each with the timer that looks whether Vite reported it. */
	const suspected = new Map<string, NodeJS.Timeout>()
	/** Per System, the files in Vite's root that it depends on of which Vite has reported no change yet, each with its state when the docs were loaded. */
	const unreported = new Map<string, Map<string, string>>()

	const namesOf = (file: string): string[] => [...inputs].filter(([, files]) => files.has(file))
		.map(([name]) => name)

	/** Invalidates the virtual modules of the System `name`. */
	function invalidate(name: string): void {
		for (const environment of Object.values(environments)) {
			const module = environment.moduleGraph.getModuleById(`${RESOLVED_PREFIX}${name}`)
			if (module !== undefined)
				environment.moduleGraph.invalidateModule(module)
		}
	}

	/**
	 * Vite's watcher opens the files of its root some time after the server started. It never reports a change before that,
	 * so look for one for a while, less and less often, and report it instead.
	 */
	function reportEarlyChanges(name: string, stamps: Map<string, string>): void {
		const later = (delay: number, run: () => void): void => {
			setTimeout(() => {
				if (!isClosed(watcher) && unreported.get(name) === stamps)
					run()
			}, delay)
				.unref()
		}
		const check = (delay: number): void => later(delay, () => {
			for (const [file, stamp] of stamps) {
				if (stampOf(file) === stamp)
					continue
				later(reportsWithin, () => {
					if (stamps.delete(file))
						watcher.emit(stamp === '' ? 'add' : existsSync(file) ? 'change' : 'unlink', file)
				})
			}
			if (delay < 30_000)
				check(delay * 2)
		})
		check(50)
	}

	/**
	 * The directory of `file`, an input outside Vite's root, reported it. Vite's watcher reports a change of it as well, unless it
	 * has not opened the file yet, or shares what it opened for the path with the watcher of another server and that has the file or
	 * the directory that was there before (an editor saved it by renaming a new file over it). Report it instead then.
	 */
	function suspect(file: string): void {
		clearTimeout(suspected.get(file))
		suspected.set(file, setTimeout(() => {
			suspected.delete(file)
			const [before, now] = [known.get(file), stampOf(file)]
			if (isClosed(watcher) || now === before)
				return
			known.set(file, now)
			// Not one that the user's options leave out.
			if (!watchOptions?.ignored || watcher.getWatched()[dirname(file)]?.includes(basename(file)) === true) {
				watcher.emit(before === '' ? 'add' : now === '' ? 'unlink' : 'change', file)
			}
			else if (now === '') {
				namesOf(file)
					.forEach(invalidate)
			}
		}, reportsWithin)
			.unref())
	}

	/**
	 * Watches, outside Vite's root, for `files`, which do not exist, and for `present`, which do, and their directories: Vite's
	 * watcher does not report that the directory of a file was moved, nor every change of the file (see `suspect`). Opened anew for
	 * every load: the watcher of a directory that was deleted and made again reports nothing.
	 */
	function watchDirectories(name: string, files: readonly string[], present: readonly string[]): void {
		/** Per directory that exists, the names in it that would be one of the files, or a directory above it. */
		const names = new Map<string, Set<string>>()
		const namesIn = (directory: string): Set<string> => {
			// A directory that is deleted reports its own name, and nothing more once it is made again.
			if (!names.has(directory))
				names.set(directory, new Set([basename(directory)]))
			return names.get(directory)!
		}
		const watchFor = (entry: string): void => {
			namesIn(dirname(entry))
				.add(basename(entry))
		}
		for (const file of files) {
			if (isWithin(root, file))
				continue
			let entry = file
			while (!existsSync(dirname(entry)) && dirname(entry) !== entry)
				entry = dirname(entry)
			watchFor(entry)
		}
		for (const file of present) {
			namesIn(dirname(file))
			// One that holds Vite's root does not move while it is served.
			for (let directory = dirname(file); !isWithin(directory, root) && dirname(directory) !== directory; directory = dirname(directory))
				watchFor(directory)
		}
		const watchers: FSWatcher[] = []
		for (const [directory, awaited] of names) {
			try {
				const watcher = watch(directory, { persistent: false }, (_event, entry) => {
					if (entry === null || awaited.has(entry)) {
						invalidate(name)
					}
					else if (inputs.get(name)
						?.has(join(directory, entry)) === true) {
						suspect(join(directory, entry))
					}
				})
				watcher.on('error', () => {})
				watchers.push(watcher)
			}
			catch {
				// Deleted meanwhile, or the system allows no more watchers.
			}
		}
		const previous = directories.get(name)
		directories.set(name, watchers)
		closeAll(previous)
	}

	function watchInputs(name: string, result: DocsResult): void {
		const watched = watchedFiles(result)
		inputs.set(name, new Set(watched))
		// Adding a file to a watcher that was closed meanwhile opens it again, and nothing closes it then.
		if (isClosed(watcher))
			return
		// Vite watches its root itself. Only files that exist: a path that does not makes the watcher skip its
		// directory, and no later change of any other file in it is noticed, whoever added that file.
		const outside = result.files.filter(file => !isWithin(root, file))
		const present = outside.filter(file => existsSync(file))
		watcher.add(present)
		if (!watches)
			return
		for (const file of present) {
			// Also one that was gone when it was seen last: it was made again.
			if ((known.get(file) ?? '') === '')
				known.set(file, stampOf(file))
		}
		watchDirectories(name, [...outside.filter(file => !existsSync(file)), ...result.missing, ...result.absent], present)
		if (reportsEarly) {
			const files = watched.filter(file => isWithin(root, file))
			const stamps = new Map(files.map(file => [file, stampOf(file)]))
			unreported.set(name, stamps)
			reportEarlyChanges(name, stamps)
		}
	}

	return {
		root,
		environments,
		watches,
		load(name) {
			const running = pending.get(name)
			if (running !== undefined)
				return running
			const promise = generate(name)
				.then((result) => {
					watchInputs(name, result)
					return result
				})
				.finally(() => pending.delete(name))
			pending.set(name, promise)
			return promise
		},
		onChange(file) {
			if (known.has(file))
				known.set(file, stampOf(file))
			for (const stamps of unreported.values())
				stamps.delete(file)
			for (const name of namesOf(file))
				invalidate(name)
		},
		idsOf: file => namesOf(file)
			.map(name => `${RESOLVED_PREFIX}${name}`),
		close() {
			for (const watchers of directories.values())
				closeAll(watchers)
			directories.clear()
		},
	}
}

export function widgetDocs(options: WidgetDocsOptions): Plugin {
	let root = process.cwd()
	let logger: Logger | undefined
	let building = false
	/** By Vite's root: servers may share the plugin object. */
	const caches = new Map<string, DocsCache>()
	const generating = new Map<string, Promise<DocsResult>>()
	/** The dev servers that are open. A restarted one is there before the one it replaces is closed. */
	const sessions = new Map<Watcher, Session>()

	const systemOf = (name: string) => Object.hasOwn(options.systems, name) ? options.systems[name] : undefined

	/** The session of the dev server that `environment` belongs to; none for a build. */
	function sessionOf(environment: unknown): Session | undefined {
		return [...sessions.values()].find(({ environments }) => Object.values(environments)
			.includes(environment as DevEnvironment))
	}

	/** Lets go of the dev servers that were closed. */
	function closeSessions(closed?: Session): void {
		for (const [watcher, session] of sessions) {
			if (session !== closed && !isClosed(watcher))
				continue
			session.close()
			sessions.delete(watcher)
			// What it parsed: Node.js keeps every config module that a restart loaded, and this plugin object with it.
			if (![...sessions.values()].some(({ root: other }) => other === session.root))
				caches.delete(session.root)
		}
	}

	function generate(name: string, from: string): Promise<DocsResult> {
		const key = `${name}\0${from}`
		const running = generating.get(key)
		if (running !== undefined)
			return running
		const system = systemOf(name)!
		if (!caches.has(from)) {
			caches.set(from, createDocsCache({
				cacheDir: options.cacheDir === false ? null : options.cacheDir === undefined ? defaultCacheDir(from) : resolve(from, options.cacheDir),
				root: from,
				runtime: options.runtime,
				warn: message => logger === undefined ? console.warn(message) : logger.warn(message),
				createProgram: options.createProgram,
				loadRuntime: options.loadRuntime,
			}))
		}
		const promise = caches.get(from)!.load(name, {
			module: resolve(from, system.module),
			export: system.export,
			tsconfig: system.tsconfig === undefined ? undefined : resolve(from, system.tsconfig),
			sourceTsconfig: system.sourceTsconfig === undefined ? undefined : resolve(from, system.sourceTsconfig),
		})
			.finally(() => generating.delete(key))
		generating.set(key, promise)
		return promise
	}

	return {
		name: 'widget-docs',
		configResolved(config) {
			root = config.root
			logger = config.logger
			building = config.command === 'build'
		},
		resolveId(id) {
			if (!id.startsWith(WIDGET_DOCS_PREFIX))
				return null
			const name = id.slice(WIDGET_DOCS_PREFIX.length)
			if (systemOf(name) === undefined) {
				this.error(`widget-docs: no System "${name}" in the plugin options (known: ${Object.keys(options.systems)
					.join(', ') || 'none'}).`)
			}
			return `${RESOLVED_PREFIX}${name}`
		},
		async load(id) {
			if (!id.startsWith(RESOLVED_PREFIX))
				return null
			const name = id.slice(RESOLVED_PREFIX.length)
			const session = sessionOf(this.environment)
			const result = await (session === undefined ? generate(name, root) : session.load(name))
			// In dev the session adds the files to Vite's watcher and `watchChange`/`handleHotUpdate` invalidate; in a watched
			// build Rollup re-runs on these files. A hit reports the problems stored with the docs.
			if (session?.watches !== true) {
				// A dev server that watches nothing (`vitest run`) resolves these paths as imports: only files that exist.
				for (const file of building ? watchedFiles(result) : result.files)
					this.addWatchFile(file)
			}
			if (!result.check.ok)
				this.warn(`widget-docs: "${name}" has documentation problems:\n${formatCheck(result.check)}`)
			const docs = options.slim === true ? slimDocs(result.docs) : result.docs
			return `export default JSON.parse(${JSON.stringify(JSON.stringify(docs))})\n`
		},
		configureServer(devServer) {
			closeSessions()
			const from = devServer.config.root
			sessions.set(devServer.watcher, createSession(devServer, name => generate(name, from)))
		},
		// Runs for every watched change, with or without HMR, and for created and deleted files (`handleHotUpdate`
		// only sees edits, and only with HMR on).
		watchChange(id) {
			sessionOf(this.environment)
				?.onChange(resolve(id))
		},
		closeBundle() {
			// The watcher of a server that watches nothing does not say that it was closed.
			const session = sessionOf(this.environment)
			closeSessions(session?.watches === false ? session : undefined)
		},
		handleHotUpdate(context: HmrContext) {
			const affected: ModuleNode[] = []
			for (const id of sessions.get(context.server.watcher)
				?.idsOf(resolve(context.file)) ?? []) {
				const module = context.server.moduleGraph.getModuleById(id)
				if (module !== undefined) {
					context.server.moduleGraph.invalidateModule(module)
					affected.push(module)
				}
			}
			if (affected.length === 0)
				return undefined
			return [...context.modules, ...affected]
		},
	}
}
