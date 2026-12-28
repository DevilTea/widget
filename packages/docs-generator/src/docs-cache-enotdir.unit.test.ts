/**
 * Node 22.14, the oldest one supported, throws ENOTDIR from `statSync` for a path below a file, also with
 * `throwIfNoEntry: false`; later versions return `undefined`. TypeScript looks for `./a.css/index.ts` too.
 */

import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, it, vi } from 'vitest'
import { createDocsCache } from './docs-cache'

vi.mock('node:fs', async (importOriginal) => {
	const fs = await importOriginal<typeof import('node:fs')>()
	return {
		...fs,
		statSync(path: string, options?: object) {
			const parent = fs.statSync(dirname(path), { throwIfNoEntry: false })
			if (parent !== undefined && !parent.isDirectory())
				throw Object.assign(new Error(`ENOTDIR: not a directory, stat '${path}'`), { code: 'ENOTDIR' })
			return fs.statSync(path, options)
		},
	}
})

const directory = realpathSync(mkdtempSync(join(tmpdir(), 'widget-docs-enotdir-')))
afterEach(() => rmSync(directory, { recursive: true, force: true }))

it('caches a System that imports a file TypeScript also looks for below', async () => {
	const core = resolve(dirname(fileURLToPath(import.meta.url)), '../../core/dist/index.d.mts')
	writeFileSync(join(directory, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, module: 'esnext', moduleResolution: 'bundler', target: 'esnext', skipLibCheck: true, types: [], paths: { '@deviltea/widget-core': [core] } } }))
	writeFileSync(join(directory, 'types.d.ts'), 'declare module \'*.css\'\n')
	writeFileSync(join(directory, 'a.css'), '')
	writeFileSync(join(directory, 'system.ts'), [
		'/// <reference path="./types.d.ts" />',
		'import type { WidgetPlugin, WidgetSystem } from \'@deviltea/widget-core\'',
		'export { default as classes } from \'./a.css\'',
		'export declare const system: WidgetSystem<readonly [WidgetPlugin<\'Badge\', { config: { raw: string, resolved: string } }>]>',
		'',
	].join('\n'))
	const load = () => createDocsCache({ cacheDir: join(directory, 'cache'), root: directory, runtime: false })
		.load('badge', { module: join(directory, 'system.ts'), export: 'system', tsconfig: join(directory, 'tsconfig.json') })
	expect((await load()).absent)
		.toContain(join(directory, 'a.css/index.ts'))
	expect((await load()).hit)
		.toBe(true)
}, 120_000)
