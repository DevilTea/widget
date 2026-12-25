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
 * the plugin itself watches for created files: a path that does not exist would make Vite's watcher miss other changes in
 * its directory, also those that another plugin waits for. On an edit Vite
 * also updates their importers (HMR, or a reload when an importer does not accept the update); after a created or deleted file the next load regenerates. A change to any
 * other file regenerates nothing.
 */

import type { FSWatcher } from 'node:fs'
import type { HmrContext, Logger, ModuleNode, Plugin, ViteDevServer } from 'vite'
import type { DocsCache, DocsCacheOptions, DocsResult } from './docs-cache'
import { existsSync, watch } from 'node:fs'
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path'
import process from 'node:process'
import { formatCheck } from './check'
import { slimDocs } from './docs'
import { createDocsCache, defaultCacheDir } from './docs-cache'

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

/** Whether `devServer` was closed: it closes its watcher first. */
function isClosed(devServer: ViteDevServer): boolean {
	return (devServer.watcher as { closed?: boolean }).closed === true
}

export function widgetDocs(options: WidgetDocsOptions): Plugin {
	let root = process.cwd()
	let logger: Logger | undefined
	let cache: DocsCache | undefined
	let serving = false
	let building = false
	/** The dev server; the input files of a System outside its root are added to its watcher when the System is loaded. */
	let server: ViteDevServer | undefined
	/** System name to the input files, and the locations where a new file would change them, of its last generation (absolute, as TypeScript and Vite spell them). */
	const inputs = new Map<string, ReadonlySet<string>>()
	const pending = new Map<string, Promise<DocsResult>>()
	/** Per System, the dev server that loaded it and the watchers of the directories outside Vite's root in which something new would change it. */
	const directories = new Map<string, { devServer: ViteDevServer, watchers: FSWatcher[] }>()

	const systemOf = (name: string) => Object.hasOwn(options.systems, name) ? options.systems[name] : undefined

	/** Invalidates the virtual modules of the System `name`. */
	function invalidate(devServer: ViteDevServer, name: string): void {
		for (const environment of Object.values(devServer.environments)) {
			const module = environment.moduleGraph.getModuleById(`${RESOLVED_PREFIX}${name}`)
			if (module !== undefined)
				environment.moduleGraph.invalidateModule(module)
		}
	}

	/**
	 * Watches for `files`, which do not exist, outside Vite's root. Opened anew for every load: the watcher of a directory
	 * that was deleted and made again reports nothing.
	 */
	function watchForCreated(name: string, devServer: ViteDevServer, files: readonly string[]): void {
		/** Per directory that exists, the names in it that would be one of the files, or a directory above it. */
		const names = new Map<string, Set<string>>()
		for (const file of files) {
			if (isWithin(root, file))
				continue
			let entry = file
			while (!existsSync(dirname(entry)) && dirname(entry) !== entry)
				entry = dirname(entry)
			const directory = dirname(entry)
			// A directory that is deleted reports its own name, and nothing more once it is made again.
			if (!names.has(directory))
				names.set(directory, new Set([basename(directory)]))
			names.get(directory)!.add(basename(entry))
		}
		const watchers: FSWatcher[] = []
		for (const [directory, awaited] of names) {
			try {
				const watcher = watch(directory, { persistent: false }, (_event, entry) => {
					if (entry === null || awaited.has(entry))
						invalidate(devServer, name)
				})
				watcher.on('error', () => {})
				watchers.push(watcher)
			}
			catch {
				// Deleted meanwhile, or the system allows no more watchers.
			}
		}
		const previous = directories.get(name)
		directories.set(name, { devServer, watchers })
		closeAll(previous?.watchers)
	}

	function load(name: string): Promise<DocsResult> {
		const running = pending.get(name)
		if (running !== undefined)
			return running
		const system = systemOf(name)!
		cache ??= createDocsCache({
			cacheDir: options.cacheDir === false ? null : options.cacheDir === undefined ? defaultCacheDir(root) : resolve(root, options.cacheDir),
			root,
			runtime: options.runtime,
			warn: message => logger === undefined ? console.warn(message) : logger.warn(message),
			createProgram: options.createProgram,
			loadRuntime: options.loadRuntime,
		})
		const devServer = server
		const promise = cache.load(name, {
			module: resolve(root, system.module),
			export: system.export,
			tsconfig: system.tsconfig === undefined ? undefined : resolve(root, system.tsconfig),
			sourceTsconfig: system.sourceTsconfig === undefined ? undefined : resolve(root, system.sourceTsconfig),
		})
			.then((result) => {
				const watched = watchedFiles(result)
				inputs.set(name, new Set(watched))
				// Adding a file to a watcher that was closed meanwhile opens it again, and nothing closes it then.
				if (devServer !== undefined && !isClosed(devServer)) {
					// Vite watches its root itself. Only files that exist: a path that does not makes the watcher skip its
					// directory, and no later change of any other file in it is noticed, whoever added that file.
					const outside = result.files.filter(file => !isWithin(root, file))
					devServer.watcher.add(outside.filter(file => existsSync(file)))
					if (serving)
						watchForCreated(name, devServer, [...outside.filter(file => !existsSync(file)), ...result.missing, ...result.absent])
				}
				return result
			})
			.finally(() => pending.delete(name))
		pending.set(name, promise)
		return promise
	}

	return {
		name: 'widget-docs',
		configResolved(config) {
			root = config.root
			logger = config.logger
			building = config.command === 'build'
			serving = config.command === 'serve' && !config.isProduction && config.server.watch !== null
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
			const result = await load(name)
			// In dev `load()` adds the files to Vite's watcher and `watchChange`/`handleHotUpdate` invalidate; in a watched
			// build Rollup re-runs on these files. A hit reports the problems stored with the docs.
			if (!serving) {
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
			server = devServer
		},
		// Runs for every watched change, with or without HMR, and for created and deleted files (`handleHotUpdate`
		// only sees edits, and only with HMR on).
		watchChange(id) {
			if (server === undefined)
				return
			for (const [name, files] of inputs) {
				if (files.has(resolve(id)))
					invalidate(server, name)
			}
		},
		closeBundle() {
			// A restarted server is there before the one it replaces is closed.
			for (const [name, { devServer, watchers }] of directories) {
				if (isClosed(devServer)) {
					closeAll(watchers)
					directories.delete(name)
				}
			}
		},
		handleHotUpdate(context: HmrContext) {
			const file = resolve(context.file)
			const affected: ModuleNode[] = []
			for (const [name, files] of inputs) {
				if (!files.has(file))
					continue
				const module = context.server.moduleGraph.getModuleById(`${RESOLVED_PREFIX}${name}`)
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
