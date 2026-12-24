import Vue from 'unplugin-vue/vite'
import { defineConfig } from 'vitest/config'
import { labNuxtUi } from './nuxt-ui'
import { labWidgetDocs } from './widget-docs'

export default defineConfig({
	plugins: [Vue(), labNuxtUi(), labWidgetDocs()],
	test: {
		include: ['src/**/*.unit.test.ts'],
		// The property tests' seeds and run counts (fast-check), as in the root config, and the global offline-icons
		// guarantee; see the files.
		setupFiles: ['../../scripts/vitest-fast-check-setup.ts', './src/test-setup.ts'],
	},
})
