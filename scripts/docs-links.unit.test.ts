/**
 * Links into the documentation site resolve: every page a link names exists and so does the heading its `#anchor`
 * names. VitePress fails the build on a missing page but not on a missing anchor. Covers the site's own pages and the
 * Markdown that links to the published site (READMEs, the Agent Skills the packages ship), and the links VitePress does
 * not check at all: the nav and sidebar of its config and the `link:` values of a page's frontmatter (the homepage).
 * A link is inline (with or without a title or angle brackets), a reference definition or an HTML `href`.
 *
 * Anchors follow VitePress's default slugs (mdit-vue's `slugify`), an explicit `{#id}`, and its `-1`, `-2` suffixes
 * for repeated headings, of ATX and setext headings, also inside block quotes. One test holds them to the ids of the
 * headings in the site that `pnpm build` wrote (`docs/site/.vitepress/dist`), so run `pnpm build` first: a site built
 * before the last change of a page fails that test with the ids of the old page.
 *
 * Known limits, none of which a page uses today: a link to an id that is not a heading's (`{#id}` after a paragraph,
 * `<a id>`) is reported as broken; a page's absolute link to the published site, a target that holds parentheses,
 * and links inside the Lab (`../lab/#/...`) are not checked.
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

/** The text of a heading as VitePress slugs it: without code spans, link targets, HTML tags and emphasis markers. */
function headingSlug(text: string): string {
	return slugify(text
		.replace(/`([^`]*)`/g, '$1')
		.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
		.replace(/<[^>]+>/g, '')
		.replace(/\*{1,2}/g, ''))
}

/**
 * The heading ids of a page: ATX headings (indented up to three spaces, with or without closing `#`s) and setext
 * headings (a paragraph underlined with `=` or `-`), also inside block quotes; the frontmatter is not part of the
 * page. Known limit: this reads lines, not a Markdown syntax tree, so some constructs that no page uses yet give other
 * ids than VitePress writes. It adds an id for a heading in a fence inside a block quote or in a multi-line HTML
 * comment, and for a paragraph (also a lazy block-quote line or a `:::` container line) followed by a line of only
 * `-`s or `=`s. It keeps attributes (`{.cls}`) and a reference label (`[text][ref]`) in the slug, misses a heading
 * indented inside a list item, and numbers a repeated heading whose slug equals an earlier numbered one (`Dup`,
 * `Dup`, `Dup-1`) differently. The built-site test below compares these ids with the ones VitePress wrote on every
 * page, so such a construct fails the suite rather than letting a broken link through.
 */
function anchorsOf(text: string): Set<string> {
	const anchors = new Set<string>()
	const seen = new Map<string, number>()
	const add = (heading: string): void => {
		const custom = /\{#([^}]+)\}\s*$/.exec(heading)
		let slug = custom !== null ? custom[1]! : headingSlug(heading)
		// An empty heading gets no id.
		if (slug === '')
			return
		const count = seen.get(slug)
		seen.set(slug, (count ?? -1) + 1)
		if (count !== undefined)
			slug = `${slug}-${count + 1}`
		anchors.add(slug)
	}
	const frontmatter = /^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/.exec(text)
	const body = frontmatter === null ? text : '\n'.repeat(frontmatter[0].split('\n').length - 1) + text.slice(frontmatter[0].length)
	let paragraph: string[] = []
	let previous = -1
	for (const [number, raw] of proseLines(body)) {
		const line = raw.replace(/^(?: {0,3}>[ \t]?)+/, '')
		// A fence between two lines ends the paragraph: proseLines leaves its lines out.
		if (number !== previous + 1)
			paragraph = []
		previous = number
		const atx = /^ {0,3}#{1,6}(?=[ \t]|$)/.exec(line)
		if (atx !== null) {
			// Without the closing `#`s.
			add(line.slice(atx[0].length)
				.replace(/(?:^|[ \t])#+[ \t]*$/, '')
				.trim())
			paragraph = []
			continue
		}
		if (paragraph.length > 0 && /^ {0,3}(?:=+|-+)[ \t]*$/.test(line)) {
			// VitePress drops the line break: `Two line` over `setext` is `two-linesetext`.
			add(paragraph.join(''))
			paragraph = []
			continue
		}
		if (line.trim() === '')
			paragraph = []
		else
			paragraph.push(line.trim())
	}
	return anchors
}

const pages = new Map(markdownUnder(site)
	.map(path => [relative(site, path)
		.split('\\')
		.join('/'), anchorsOf(readFileSync(path, 'utf8'))]))

/** The text of an HTML attribute value. */
function decodeHtml(value: string): string {
	return value.replace(/&(?:#(\d+)|#x([\da-f]+)|(amp|lt|gt|quot|apos));/gi, (_, decimal: string | undefined, hex: string | undefined, name: string | undefined) => decimal !== undefined
		? String.fromCodePoint(Number(decimal))
		: hex !== undefined
			? String.fromCodePoint(Number.parseInt(hex, 16))
			: ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: '\'' })[name!.toLowerCase()]!)
}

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

/**
 * The prose lines without their code spans, which hold no link (`renderers['x'](Component)`). A span may wrap over the
 * lines of its paragraph, and ends at a run of as many backticks as it began with. A blank line, a list item, a heading
 * and a table row begin a new block, which no span reaches into.
 */
function linesWithoutCode(text: string): [number, string][] {
	const lines = proseLines(text)
	// A blank line and a line that proseLines left out (a fence) both end a paragraph, and with it an unclosed span.
	const joined = lines.map(([number, line], index) => (index > 0 && lines[index - 1]![0] !== number - 1 ? '\n' : '') + line)
		.join('\n')
	const stripped = joined.replace(/(?<!`)(`+)(?!`)(?:(?!\n[ \t]*(?:\n|[-*+] |\d+[.)] |#{1,6} |\|))[\s\S])+?(?<!`)\1(?!`)/g, span => span.replace(/[^\n]/g, ''))
		.split('\n')
	let gaps = 0
	return lines.map(([number], index) => {
		if (index > 0 && lines[index - 1]![0] !== number - 1)
			gaps++
		return [number, stripped[index + gaps]!]
	})
}

function linksOf(text: string, file: string): Link[] {
	const links: Link[] = []
	for (const [line, prose] of linesWithoutCode(text)) {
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
			for (const link of linksOf(readFileSync(join(site, page), 'utf8'), join(site, page))) {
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
			for (const link of linksOf(readFileSync(file, 'utf8'), file)) {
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
		expect(forms.flatMap(text => linksOf(text, 'x.md')
			.map(link => link.target)))
			.toEqual(['./x#one', './x#two', './x#three', './x#four', './x#five'])
		// A code span that wraps hides the link in it, not the one after it; an unclosed backtick hides nothing.
		const wrapped = 'A `span [no](#in)\nthat wraps` then [yes](#after) and `code`.\n\n- A stray ` tick\n- [item](#item) and ``a ` b`` [double](#double)\n```md\n[fenced](#fenced)\n```\n[last](#last)'
		expect(linksOf(wrapped, 'x.md')
			.map(link => [link.line, link.target]))
			.toEqual([[2, '#after'], [5, '#item'], [5, '#double'], [9, '#last']])
		// A file that is not a page is not checked; a version number is no file extension.
		expect([pageOf('logo.png'), pageOf('migration/0.5')])
			.toEqual([null, 'migration/0.5.md'])
		expect(targetOf('../migration/0.5?x=1#inspector', 'packages/widget-core.md'))
			.toEqual(['migration/0.5', 'inspector'])
	})

	it('find the heading ids of the built site', () => {
		// Reads the site that `pnpm build` wrote: the headings' ids of every page are the anchors found in its Markdown.
		const built = join(site, '.vitepress/dist')
		for (const [page, anchors] of pages) {
			const html = readFileSync(join(built, page.replace(/\.md$/, '.html')), 'utf8')
			const ids = new Set([...html.matchAll(/<h[1-6]\s(?:[^>]*\s)?id="([^"]+)"/g)].map(match => decodeHtml(match[1]!)))
			expect({ page, anchors: [...anchors].sort() })
				.toEqual({ page, anchors: [...ids].sort() })
		}
	})

	it('find the anchors VitePress writes', () => {
		// Regression samples of the slug rules: code in a heading, a dot, repeated headings, an explicit id.
		expect(anchorsOf('### `config.schema` is removed\n### Depending on slot children: `slot(name)`\n## A\n## A\n## B {#bee}\n```md\n## not a heading\n```'))
			.toEqual(new Set(['config-schema-is-removed', 'depending-on-slot-children-slot-name', 'a', 'a-1', 'bee']))
		// Setext headings, also of two lines, block quotes, indented and closed ATX headings; the frontmatter is not a heading.
		expect(anchorsOf('---\ntitle: Page\n---\nSetext title\n===\n\n> ## Quoted *heading*\n\nTwo line\nsetext\n---\n\n   ### Indented ###\n\nSetext dash\n-\n\n## a#b\n\n##\n'))
			.toEqual(new Set(['setext-title', 'quoted-heading', 'two-linesetext', 'indented', 'setext-dash', 'a-b']))
		// A longer fence holds a shorter one.
		expect(anchorsOf('````md\n```ts\n## inside\n```\n````\n## after'))
			.toEqual(new Set(['after']))
	})
})
