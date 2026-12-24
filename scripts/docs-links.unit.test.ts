/**
 * Links into the documentation site resolve: every page a link names exists and so does the heading its `#anchor`
 * names. VitePress fails the build on a missing page but not on a missing anchor. Covers the site's own pages and the
 * Markdown that links to the published site (READMEs, the Agent Skills the packages ship).
 *
 * Anchors follow VitePress's default slugs (mdit-vue's `slugify`), an explicit `{#id}`, and its `-1`, `-2` suffixes
 * for repeated headings.
 *
 * ESLint's `markdown/no-missing-link-fragments` checks the links inside one document by GitHub's slugs, which differ
 * from VitePress's where a heading holds punctuation (`config.schema` is `configschema` there, `config-schema` here):
 * give such a heading an explicit `{#id}`, which both accept.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join, posix, relative } from 'node:path'
import { describe, expect, it } from 'vitest'

const root = join(import.meta.dirname, '..')
const site = join(root, 'docs/site')
const SITE_URL = 'https://deviltea.github.io/widget/'

function markdownUnder(directory: string, skip: (name: string) => boolean = () => false): string[] {
	return readdirSync(directory, { withFileTypes: true })
		.flatMap((entry) => {
			const path = join(directory, entry.name)
			if (entry.isDirectory())
				return entry.name === 'node_modules' || entry.name.startsWith('.') || skip(entry.name) ? [] : markdownUnder(path, skip)
			return entry.name.endsWith('.md') ? [path] : []
		})
}

// mdit-vue's `slugify`, which VitePress uses for heading ids.

const SPECIAL = /[\s~`!@#$%^&*()\-_+=[\]{}|\\;:"'“”‘’<>,.?/]+/g
function slugify(text: string): string {
	return text
		.normalize('NFKD')
		.replace(/[\u0300-\u036F]/g, '')
		// eslint-disable-next-line no-control-regex
		.replace(/[\u0000-\u001F]/g, '')
		.replace(SPECIAL, '-')
		.replace(/-{2,}/g, '-')
		.replace(/^-+|-+$/g, '')
		.replace(/^(\d)/, '_$1')
		.toLowerCase()
}

/** The lines of a Markdown text outside code fences, with their line numbers. */
function proseLines(text: string): [number, string][] {
	const lines: [number, string][] = []
	let fence: string | null = null
	text.split('\n')
		.forEach((line, index) => {
			const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1]
			if (marker !== undefined) {
				if (fence === null)
					fence = marker[0]!
				else if (marker[0] === fence)
					fence = null
				return
			}
			if (fence === null)
				lines.push([index + 1, line])
		})
	return lines
}

/** The heading ids of a page. */
function anchorsOf(text: string): Set<string> {
	const anchors = new Set<string>()
	const seen = new Map<string, number>()
	for (const [, line] of proseLines(text)) {
		const heading = /^#{1,6} (.*)$/.exec(line)
		if (heading === null)
			continue
		const custom = /\{#([^}]+)\}\s*$/.exec(heading[1]!)
		let slug = custom !== null
			? custom[1]!
			: slugify(heading[1]!
					.replace(/`([^`]*)`/g, '$1')
					.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
					.replace(/<[^>]+>/g, '')
					.replace(/\*{1,2}/g, ''))
		const count = seen.get(slug)
		seen.set(slug, (count ?? -1) + 1)
		if (count !== undefined)
			slug = `${slug}-${count + 1}`
		anchors.add(slug)
	}
	return anchors
}

const pages = new Map(markdownUnder(site)
	.map(path => [relative(site, path)
		.split('\\')
		.join('/'), anchorsOf(readFileSync(path, 'utf8'))]))

/** The page a site path names (`packages/widget-core`, `migration/`), as a key of `pages`, or `null` outside the site's Markdown. */
function pageOf(path: string): string | null {
	if (path.startsWith('lab/') || path === 'lab')
		return null
	const page = path === '' || path.endsWith('/') ? `${path}index` : path.replace(/\.(?:md|html)$/, '')
	return `${page}.md`
}

interface Link { readonly file: string, readonly line: number, readonly target: string }

function linksOf(file: string): Link[] {
	const links: Link[] = []
	for (const [line, text] of proseLines(readFileSync(file, 'utf8'))) {
		// Inline code is not a link: `renderers['x'](Component)`.
		for (const match of text.replace(/`[^`]*`/g, '')
			.matchAll(/\]\(([^)\s]+)\)/g))
			links.push({ file: relative(root, file), line, target: match[1]! })
	}
	return links
}

/** What is wrong with a link to a site path, or `null`. */
function problemOf(sitePath: string, hash: string | undefined): string | null {
	const page = pageOf(sitePath)
	if (page === null)
		return null
	const anchors = pages.get(page)
	if (anchors === undefined)
		return `no page ${page}`
	if (hash !== undefined && hash !== '' && !anchors.has(decodeURIComponent(hash)))
		return `no heading #${hash} in ${page}`
	return null
}

describe('links into the documentation site', () => {
	it('name pages and headings that exist, from the site itself', () => {
		const problems: string[] = []
		for (const [page] of pages) {
			for (const link of linksOf(join(site, page))) {
				if (/^[a-z]+:/i.test(link.target))
					continue
				const [path, hash] = link.target.split('#') as [string, string | undefined]
				const sitePath = path === ''
					? page.replace(/\.md$/, '')
					: path.startsWith('/') ? path.slice(1) : posix.normalize(posix.join(posix.dirname(page), path))
				const problem = problemOf(sitePath === '.' ? '' : sitePath, hash)
				if (problem !== null)
					problems.push(`${link.file}:${link.line} ${link.target}: ${problem}`)
			}
		}
		expect(problems)
			.toEqual([])
	})

	it('name pages and headings that exist, from READMEs and the packages\' Agent Skills', () => {
		const files = [
			join(root, 'README.md'),
			...readdirSync(join(root, 'packages'))
				.flatMap(name => markdownUnder(join(root, 'packages', name), entry => entry === 'examples' || entry === 'dist' || entry === 'src')),
		]
		const problems: string[] = []
		for (const file of files) {
			for (const link of linksOf(file)) {
				if (!link.target.startsWith(SITE_URL))
					continue
				const [path, hash] = link.target.slice(SITE_URL.length)
					.split('#') as [string, string | undefined]
				const problem = problemOf(path, hash)
				if (problem !== null)
					problems.push(`${link.file}:${link.line} ${link.target}: ${problem}`)
			}
		}
		expect(problems)
			.toEqual([])
	})

	it('find the anchors VitePress writes', () => {
		// Regression samples of the slug rules: code in a heading, a dot, repeated headings, an explicit id.
		expect(anchorsOf('### `config.schema` is removed\n### Depending on slot children: `slot(name)`\n## A\n## A\n## B {#bee}\n```md\n## not a heading\n```'))
			.toEqual(new Set(['config-schema-is-removed', 'depending-on-slot-children-slot-name', 'a', 'a-1', 'bee']))
	})
})
