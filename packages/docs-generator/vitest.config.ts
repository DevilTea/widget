import { defineConfig } from 'vitest/config'
import { widgetDocs } from './src/vite'

// Keep the plugin options in step with the `docs-generator` project of the root `vitest.config.ts`.
export default defineConfig({
	plugins: [widgetDocs({ systems: { survey: { module: 'fixtures/survey-system.ts', export: 'surveySystem', tsconfig: 'tsconfig.json' } } })],
	test: {
		include: ['src/**/*.unit.test.ts'],
		// Seeds and run counts of the property tests (fast-check), as in the root config.
		setupFiles: ['../../scripts/vitest-fast-check-setup.ts'],
	},
})
