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
		['meta', { property: 'og:title', content: 'DevilTea Widget' }],
		['meta', { property: 'og:description', content: description }],
		['meta', { property: 'og:url', content: hostname }],
	],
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
			{ text: 'Migration', link: '/migration/' },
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
			// Newest first: a reader upgrades from the line before the current one.
			'/migration/': [
				{
					text: 'Migration',
					items: [
						{ text: 'Overview', link: '/migration/' },
						{ text: 'From 0.5 to 0.6', link: '/migration/0.6' },
						{ text: 'From 0.4 to 0.5', link: '/migration/0.5' },
						{ text: 'From 0.3 to 0.4', link: '/migration/0.4' },
					],
				},
				{
					text: 'Older',
					collapsed: true,
					items: [
						{ text: 'From 0.2 to 0.3', link: '/migration/0.3' },
						{ text: 'From 0.1 to 0.2', link: '/migration/0.2' },
						{ text: 'From 0.0.x to 0.1', link: '/migration/0.1' },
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
