import Vue from 'unplugin-vue/vite'
import { configDefaults, defineConfig } from 'vitest/config'
import { labNuxtUi } from './apps/lab/nuxt-ui'
import { labWidgetDocs } from './apps/lab/widget-docs'
// The generator's own tests load its plugin from source (bundled into this config by relative path), so they test the
// sources they import next to it, with or without a fresh build. Consumers (the Lab) load the built package by name.
import { widgetDocs } from './packages/docs-generator/src/vite'

export default defineConfig({
	plugins: [Vue()],
	test: {
		// The retention tests observe garbage collection, which needs the collector exposed to the workers.
		execArgv: ['--expose-gc'],
		// Seeds and run counts of the property tests (fast-check), see the file. A project with setup files of its own
		// lists it again: a project's `setupFiles` replaces this one.
		setupFiles: ['./scripts/vitest-fast-check-setup.ts'],
		// Three projects share everything above and below (plugins, `execArgv`, coverage, typecheck). Only the Lab's
		// realm loads its Nuxt UI and widget docs plugins and offline-icons setup, so a Lab or Iconify break cannot fail the
		// package tests or the docs-generator tests at setup.
		projects: [
			{
				extends: true,
				// The generator's tests import `virtual:widget-docs/survey` (see packages/docs-generator/vitest.config.ts).
				plugins: [widgetDocs({ systems: { survey: { module: 'packages/docs-generator/fixtures/survey-system.ts', export: 'surveySystem', tsconfig: 'packages/docs-generator/tsconfig.json' } } })],
				test: {
					name: 'docs-generator',
					include: ['packages/docs-generator/src/**/*.unit.test.ts'],
				},
			},
			{
				extends: true,
				test: {
					name: 'packages',
					include: ['packages/**/src/**/*.unit.test.ts', 'scripts/**/*.unit.test.ts'],
					// The generator has its own project above (with its Vite plugin).
					exclude: [...configDefaults.exclude, 'packages/docs-generator/**'],
				},
			},
			{
				extends: true,
				// `virtual:widget-docs/<showcase id>` (see apps/lab/widget-docs.ts), which the showcase registry imports.
				plugins: [labNuxtUi(), labWidgetDocs()],
				test: {
					name: 'lab',
					include: ['apps/lab/src/**/*.unit.test.ts'],
					// Icons stay offline even where a test does not import `test-support-ui.ts`.
					setupFiles: ['./scripts/vitest-fast-check-setup.ts', './apps/lab/src/test-setup.ts'],
				},
			},
		],
		coverage: {
			enabled: true,
			provider: 'v8',
			include: [
				'packages/core/src/**/*.ts',
				'packages/inspector/src/**/*.ts',
				'packages/vue/src/**/*.ts',
			],
			exclude: [
				'**/*.unit.test.ts',
				'**/dist/**',
				'packages/inspector/src/test-fixture.ts',
				'packages/vue/src/test-fixtures.ts',
				'apps/lab/**',
			],
			excludeAfterRemap: true,
			reporter: [
				['text', { skipFull: false }],
				'html',
				'clover',
				'json',
			],
			// The source repository gated coverage across every DevilTea Labs package as one
			// aggregate. After extracting Widget, the preserved Widget-only baseline is
			// branches 82.8%, functions 95.22%, lines 88.97%, statements 89.22%. Keep
			// rounded-down floors here so the split does not pretend the package previously
			// met the old aggregate 90% gate while still preventing coverage regressions.
			thresholds: {
				branches: 82,
				functions: 95,
				lines: 88,
				statements: 89,
			},
		},
		typecheck: {
			enabled: true,
		},
	},
})
