/**
 * Global fast-check parameters for every property test: a setup file of the three root Vitest projects, and of the
 * Vitest config of each package that has a property test.
 *
 * - `FC_SEED`: the seed, an integer. Unset, it is fixed, so `pnpm test:unit` (and the coverage it gates) is the same on
 *   every run; `random` lets fast-check pick one, as the exploratory CI job does.
 * - `FC_NUM_RUNS`: runs per property, a positive integer (fast-check's default, 100, when unset). A property sets no
 *   `numRuns` of its own, so this scales all of them.
 *
 * A failure prints its `seed` and `path`. Replay it with the same `FC_SEED` and `FC_NUM_RUNS` as the run that found it:
 * the runs of one seed are the same for any `FC_NUM_RUNS`, so a failure past the 100th run needs the larger count. Or
 * pass `{ seed, path, endOnFailure: true }` to that one `fc.assert`.
 */
import process from 'node:process'
import * as fc from 'fast-check'

const DEFAULT_SEED = 20261224

function integerOf(name: string, text: string, expected: string, minimum = Number.MIN_SAFE_INTEGER): number {
	const value = Number(text)
	if (!/^-?\d+$/.test(text) || !Number.isSafeInteger(value) || value < minimum)
		throw new Error(`${name} must be ${expected}; got "${text}".`)
	return value
}

const seed = process.env.FC_SEED
const numRuns = process.env.FC_NUM_RUNS

fc.configureGlobal({
	...(seed === 'random' ? {} : { seed: seed === undefined ? DEFAULT_SEED : integerOf('FC_SEED', seed, 'an integer or `random`') }),
	...(numRuns === undefined ? {} : { numRuns: integerOf('FC_NUM_RUNS', numRuns, 'a positive integer', 1) }),
})
