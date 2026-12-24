import { defineConfig } from 'vitepress'

export default defineConfig({
	base: '/widget/',
	title: 'DevilTea Widget',
	description: 'Documentation for @deviltea/widget-core, @deviltea/widget-inspector, @deviltea/widget-vue, and @deviltea/widget-docs-generator.',
	ignoreDeadLinks: [/^\/lab\//],
	themeConfig: {
		nav: [
			{ text: 'Packages', link: '/packages/' },
			{ text: 'Migration', link: '/migration/0.5' },
			{ text: 'Widget Lab', link: '/lab/', target: '_self' },
		],
		sidebar: {
			'/packages/': [
				{
					text: 'Packages',
					items: [
						{ text: '@deviltea/widget-core', link: '/packages/widget-core' },
						{ text: '@deviltea/widget-inspector', link: '/packages/widget-inspector' },
						{ text: '@deviltea/widget-vue', link: '/packages/widget-vue' },
						{ text: '@deviltea/widget-docs-generator', link: '/packages/widget-docs-generator' },
					],
				},
			],
			'/migration/': [
				{
					text: 'Migration',
					items: [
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
