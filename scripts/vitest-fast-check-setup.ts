/**
 * Global fast-check parameters for every property test (a Vitest setup file of all three projects).
 *
 * - `FC_SEED`: the seed. Unset, it is fixed, so `pnpm test:unit` (and the coverage it gates) is the same on every run;
 *   `random` lets fast-check pick one, as the exploratory CI job does. A failure prints its `seed` and `path`: replay
 *   it with `FC_SEED=<seed>`, or pass `{ seed, path, endOnFailure: true }` to that one `fc.assert`.
 * - `FC_NUM_RUNS`: runs per property (fast-check's default, 100, when unset). A property sets no `numRuns` of its own,
 *   so this scales all of them.
 */
import process from 'node:process'
import * as fc from 'fast-check'

const DEFAULT_SEED = 20261224

const seed = process.env.FC_SEED
const numRuns = process.env.FC_NUM_RUNS

fc.configureGlobal({
	...(seed === 'random' ? {} : { seed: seed === undefined ? DEFAULT_SEED : Number(seed) }),
	...(numRuns === undefined ? {} : { numRuns: Number(numRuns) }),
})
