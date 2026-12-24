/**
 * Links into the documentation site resolve: every page a link names exists and so does the heading its `#anchor`
 * names. VitePress fails the build on a missing page but not on a missing anchor. Covers the site's own pages and the
 * Markdown that links to the published site (READMEs, the Agent Skills the packages ship), and the links VitePress does
 * not check at all: the nav and sidebar of its config and the `link:` values of a page's frontmatter (the homepage).
 * A link is inline (with or without a title or angle brackets), a reference definition or an HTML `href`.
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
				// A fence closes on a run of its own character at least as long as the one that opened it.
				if (fence === null)
					fence = marker
				else if (marker[0] === fence[0] && marker.length >= fence.length && line.trim() === marker)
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
	if (path.startsWith('lab/') || path === 'lab' || /\.(?!md$|html$)[a-z]\w*$/i.test(path))
		return null
	const page = path === '' || path.endsWith('/') ? `${path}index` : path.replace(/\.(?:md|html)$/, '')
	return `${page}.md`
}

interface Link { readonly file: string, readonly line: number, readonly target: string }

const LINK_FORMS = [
	// Inline: `[text](target)`, `[text](<target>)`, `[text](target "title")`.
	/\]\(\s*<?([^\s()<>]+)>?(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g,
	// A reference definition: `[label]: target`.
	/^ {0,3}\[[^\]]+\]:\s*<?([^\s<>]+)>?/g,
	/\bhref="([^"]+)"/g,
]

function linksOf(file: string): Link[] {
	const links: Link[] = []
	for (const [line, text] of proseLines(readFileSync(file, 'utf8'))) {
		// Inline code is not a link: `renderers['x'](Component)`.
		const prose = text.replace(/`[^`]*`/g, '')
		for (const form of LINK_FORMS) {
			for (const match of prose.matchAll(form))
				links.push({ file: relative(root, file), line, target: match[1]! })
		}
	}
	return links
}

/** The `link:` values of a page's frontmatter (the homepage's hero actions and feature cards). */
function frontmatterLinksOf(file: string): Link[] {
	const lines = readFileSync(file, 'utf8')
		.split('\n')
	if (lines[0] !== '---')
		return []
	const end = lines.indexOf('---', 1)
	return lines.slice(1, end)
		.flatMap((text, index) => {
			const target = /^\s*(?:- )?link: *["']?([^"'\s]+)/.exec(text)?.[1]
			return target === undefined ? [] : [{ file: relative(root, file), line: index + 2, target }]
		})
}

/** The `link` values of the VitePress config: the nav and the sidebar. */
function configLinks(): Link[] {
	const file = join(site, '.vitepress/config.ts')
	return readFileSync(file, 'utf8')
		.split('\n')
		.flatMap((text, index) => [...text.matchAll(/\blink: '([^']+)'/g)]
			.map(match => ({ file: relative(root, file), line: index + 1, target: match[1]! })))
}

/** A link's site path and anchor, from the page that holds it (a site page, or `null` for an absolute link). */
function targetOf(target: string, from: string | null): [path: string, hash: string | undefined] {
	const [address, hash] = target.split('#') as [string, string | undefined]
	const path = address.replace(/\?.*$/, '')
	if (path === '')
		return [from === null ? '' : from.replace(/\.md$/, ''), hash]
	if (path.startsWith('/'))
		return [path.slice(1), hash]
	const joined = posix.normalize(posix.join(posix.dirname(from ?? ''), path))
	return [joined === '.' ? '' : joined, hash]
}

/** What is wrong with a link to a site path, or `null`. */
function problemOf(sitePath: string, hash: string | undefined): string | null {
	const page = pageOf(sitePath)
	if (page === null)
		return null
	const anchors = pages.get(page)
	if (anchors === undefined)
		return `no page ${page}`
	if (hash === undefined || hash === '')
		return null
	let anchor: string
	try {
		anchor = decodeURIComponent(hash)
	}
	catch {
		return `a malformed #${hash}`
	}
	if (!anchors.has(anchor))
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
				const problem = problemOf(...targetOf(link.target, page))
				if (problem !== null)
					problems.push(`${link.file}:${link.line} ${link.target}: ${problem}`)
			}
		}
		expect(problems)
			.toEqual([])
	})

	it('name pages and headings that exist, from the config\'s nav and sidebar and the pages\' frontmatter', () => {
		const links = [...configLinks(), ...[...pages.keys()].flatMap(page => frontmatterLinksOf(join(site, page)))]
		expect(links.length)
			.toBeGreaterThan(10)
		const problems = links
			.filter(link => !/^[a-z]+:/i.test(link.target))
			.flatMap((link) => {
				const problem = problemOf(...targetOf(link.target, null))
				return problem === null ? [] : [`${link.file}:${link.line} ${link.target}: ${problem}`]
			})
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
				const problem = problemOf(...targetOf(link.target.slice(SITE_URL.length), null))
				if (problem !== null)
					problems.push(`${link.file}:${link.line} ${link.target}: ${problem}`)
			}
		}
		expect(problems)
			.toEqual([])
	})

	it('read every link form', () => {
		const forms = [
			'[a](./x#one) [b](<./x#two>) [c](./x#three "title")',
			'[ref]: ./x#four',
			'<a href="./x#five">e</a> `[not](./x#code)`',
		]
		expect(forms.flatMap(text => LINK_FORMS.flatMap(form => [...text.replace(/`[^`]*`/g, '')
			.matchAll(form)].map(match => match[1]))))
			.toEqual(['./x#one', './x#two', './x#three', './x#four', './x#five'])
		// A file that is not a page is not checked; a version number is no file extension.
		expect([pageOf('logo.png'), pageOf('migration/0.5')])
			.toEqual([null, 'migration/0.5.md'])
		expect(targetOf('../migration/0.5?x=1#inspector', 'packages/widget-core.md'))
			.toEqual(['migration/0.5', 'inspector'])
	})

	it('find the anchors VitePress writes', () => {
		// Regression samples of the slug rules: code in a heading, a dot, repeated headings, an explicit id.
		expect(anchorsOf('### `config.schema` is removed\n### Depending on slot children: `slot(name)`\n## A\n## A\n## B {#bee}\n```md\n## not a heading\n```'))
			.toEqual(new Set(['config-schema-is-removed', 'depending-on-slot-children-slot-name', 'a', 'a-1', 'bee']))
		// A longer fence holds a shorter one.
		expect(anchorsOf('````md\n```ts\n## inside\n```\n````\n## after'))
			.toEqual(new Set(['after']))
	})
})
