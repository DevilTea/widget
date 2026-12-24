import { defineConfig } from 'vitepress'

const hostname = 'https://deviltea.github.io/widget/'
const description = 'Documentation for @deviltea/widget-core, @deviltea/widget-inspector, @deviltea/widget-vue, and @deviltea/widget-docs-generator.'

export default defineConfig({
	base: '/widget/',
	title: 'DevilTea Widget',
	description,
	ignoreDeadLinks: [/^\/lab\//],
	// The Pages build checks out the full history (docs.yml), so each page shows when it last changed.
	lastUpdated: true,
	sitemap: { hostname },
	head: [
		['meta', { property: 'og:type', content: 'website' }],
		['meta', { property: 'og:description', content: description }],
	],
	// The title and URL of the page itself: a link preview of a guide must not show the homepage.
	transformHead({ pageData }) {
		const path = pageData.relativePath.replace(/(?:^|\/)index\.md$/, match => match.startsWith('/') ? '/' : '')
			.replace(/\.md$/, '.html')
		return [
			['meta', { property: 'og:title', content: pageData.title === '' || pageData.title === 'DevilTea Widget' ? 'DevilTea Widget' : `${pageData.title} | DevilTea Widget` }],
			['meta', { property: 'og:url', content: `${hostname}${path}` }],
		]
	},
	themeConfig: {
		search: { provider: 'local' },
		// The package pages are long: h3 is where most of their structure is.
		outline: [2, 3],
		editLink: {
			pattern: 'https://github.com/DevilTea/widget/edit/main/docs/site/:path',
			text: 'Edit this page on GitHub',
		},
		nav: [
			{ text: 'Packages', link: '/packages/' },
			{ text: 'Migration', link: '/migration/', activeMatch: '^/migration/' },
			{ text: 'Widget Lab', link: '/lab/', target: '_self' },
		],
		sidebar: {
			'/packages/': [
				{
					text: 'Packages',
					items: [
						{ text: 'Overview', link: '/packages/' },
						{ text: '@deviltea/widget-core', link: '/packages/widget-core' },
						{ text: '@deviltea/widget-inspector', link: '/packages/widget-inspector' },
						{ text: '@deviltea/widget-vue', link: '/packages/widget-vue' },
						{ text: '@deviltea/widget-docs-generator', link: '/packages/widget-docs-generator' },
					],
				},
			],
			// Oldest first, so a guide's "Next page" is the guide to take after it. A release adds its guide at the end.
			'/migration/': [
				{
					text: 'Migration',
					items: [
						{ text: 'Overview', link: '/migration/' },
						{ text: 'From 0.0.x to 0.1', link: '/migration/0.1' },
						{ text: 'From 0.1 to 0.2', link: '/migration/0.2' },
						{ text: 'From 0.2 to 0.3', link: '/migration/0.3' },
						{ text: 'From 0.3 to 0.4', link: '/migration/0.4' },
						{ text: 'From 0.4 to 0.5', link: '/migration/0.5' },
						{ text: 'From 0.5 to 0.6', link: '/migration/0.6' },
					],
				},
			],
		},
		socialLinks: [
			{ icon: 'github', link: 'https://github.com/DevilTea/widget' },
		],
		footer: {
			message: 'Released under the MIT License.',
			copyright: 'Copyright © 2023-PRESENT DevilTea',
		},
	},
})
