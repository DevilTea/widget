# Benchmarks

Performance baseline harness for `@deviltea/widget-core`, `@deviltea/widget-vue` and
`@deviltea/widget-inspector`. It measures the **built** packages (`packages/*/dist`, imported by relative
path), needs no dependency beyond Node 24, and is not part of `pnpm test`, `pnpm check` or CI.

## Run

```bash
pnpm --filter "./packages/*" build         # the harness refuses to run without dist
pnpm bench                                 # everything (about 1 hour; see "Wall time")
pnpm bench runtime.create                  # one scenario; a prefix selects a family: `runtime.`, `blueprint.`
pnpm bench runtime.state.set --variant property-subscribed --sizes 10,1000
pnpm bench --list                          # scenario ids, which have --jitless and allocation runs
pnpm bench --json results.json             # also write machine-readable results (raw samples included)
node benchmarks/compare.mjs a.json b.json  # join two result files; a side may be a list a1.json,a2.json (see "Comparing runs")
BENCH_PACKAGES_ROOT=/abs/path/to/checkout pnpm bench ...   # measure another checkout's packages (see "Measuring another checkout")
pnpm bench --quick                         # smoke run: few samples, numbers are NOT baseline quality
node benchmarks/profile.mjs runtime.create --variant standard --size 1000     # CPU profile summary
node benchmarks/profile.mjs --summarize some.cpuprofile                        # summarize an existing profile
```

Options: `--mode normal,jitless,alloc` (default: all three, where a scenario supports it; an unknown mode name is
rejected), `--variant <name>`, `--sizes a,b,c`, `--no-idle-check`, `--max-busy-cores <n>` (default 2.5).

A filter selects a scenario when it equals the id, when it ends with `.` and the id starts with it (`runtime.`), or
when the id starts with the filter followed by a `.` (`runtime.state` selects `runtime.state.set`). Several filters
select the union; no filter selects everything. A filter that selects nothing is an error, so a typo never runs an
empty suite.

Every child process runs with `NODE_ENV=production` (set by the runner and again by the worker before any scenario
module loads). Vue's development build is 1.5 to 3 times slower and buffers the devtools events of every component
in a module-level array that only a timer clears, which the measurement loop never lets run; the library code itself
is measured as applications ship it.

If a package's `src` (in the measured checkout) holds a non-test file newer than the newest file of its `dist`, the runner prints a boxed
warning to stderr before starting, because the run would measure the old built code. The stale packages are also
recorded in the JSON (`info.staleDist`). Rebuild with `pnpm --filter "./packages/*" build`.

A child that fails (a thrown guard, a crash, an out-of-memory kill, no result line) does not stop the suite: the
failure is recorded in the results, printed as `FAILED [mode] id: reason`, the next scenario runs, and the runner
lists every failure at the end and exits with code 1. `compare.mjs` lists such runs separately and skips them.

Result files are machine-specific. By convention they go to `benchmarks/.results/`, which git ignores.

### Measuring another checkout

`BENCH_PACKAGES_ROOT=<absolute path of a repository checkout>` makes everything that is measured come from that checkout
instead of the repository that contains the harness: `packages/core/dist`, `packages/vue/dist` and
`packages/inspector/dist`, and for the Vue scenarios Vue and happy-dom resolved from that checkout's `packages/vue` (so the Vue
instance is the one that checkout's built adapter imports, and Core is the one it resolves). `size.bytes` and `load.cold` read
that checkout too. The packages must be built there (`pnpm install` and `pnpm --filter "./packages/*" build` inside the checkout).
This lets one copy of the harness, the same for every commit, measure several commits checked out side by side.
The scenarios use the Core 0.3 builder (no `.description()`, `.events([...names])`), so only checkouts from 0.3 on
(`4496428`, #252, and later) can be measured; a 0.2 checkout fails when a scenario builds its plugins:

```bash
git worktree add ../widget-base <commit>
(cd ../widget-base && pnpm install --frozen-lockfile && pnpm --filter "./packages/*" build)
BENCH_PACKAGES_ROOT=$PWD/../widget-base pnpm bench runtime.create --json base.json
```

The runner passes the variable on to its children (`profile.mjs` inherits the environment). It stops with an error that names the
root when the variable is not an absolute path, is not a checkout with a `packages/` directory, or lacks a built package. Unset,
nothing changes. The minifier of `size.bytes` is the `esbuild` of the harness's own repository when it has one, so every checkout is
minified by the same one.

### `--json`

The file holds `{ info, args, results }`, and is rewritten after every scenario, so an interrupted run keeps what it
measured (`info.complete` is `false` until the last write). `info` has the machine (CPU model, core count, memory, Node
version, platform, load at start), `packagesRoot` (the checkout the packages were measured from), its git short hash (`git`)
and whether its working tree was dirty (`dirty`), a fingerprint per package of its `dist` (SHA-256 over the `.mjs` files, first 12
hex digits) and the stale-dist list (all four computed for that checkout), the harness's own `harnessGit` / `harnessDirty`, and
`startedAt` / `finishedAt`.
`args` holds the options the run was given. `results` has one entry per scenario and mode; each row of a variant has the
median, p95, minimum, maximum, spread, tail, drift, the quality `flags`, the batch size, the warm-up count and **every raw
sample** (nanoseconds per call, in collection order), so any statistic can be recomputed later. Failed runs appear with
a `failed` message.

## What is measured

Every scenario runs in its **own child process**, one after another (never in parallel), in up to three modes:

| mode | node flags | purpose |
| --- | --- | --- |
| `normal` | `--expose-gc` | the JIT-compiled numbers |
| `jitless` | `--expose-gc --jitless` | approximates an interpreter-only embedded engine (the library is embedded in QuickJS) |
| `alloc` | `--expose-gc --min-semi-space-size=512 --max-semi-space-size=512` | approximate bytes allocated per run: with a semi-space this large no scavenge runs inside the window, so the heap growth across a batch is what was allocated (garbage included) |

Size-dependent scenarios run at 100, 1 000, 4 000 and 16 000 widgets. A size is skipped when the previous
size's median predicts more than 3 s per run (reported as `skipped`). Document shapes come from
`lib/gen.mjs`: a deterministic generator with explicit parameters (shape `flat` / `tree` (8-ary) / `deep`
(a 60-level spine), config, State/Property/Method counts, dependency kinds `dep.self` / `dep.parent` /
`dep.widget(id)`, Events, structure validators, an aggregating Property) and named profiles `bare`,
`selfDeps`, `standard`, `crossDeps`, `validated`, `aggregated`. Read the fixtures as follows: in the 8-ary `tree`
shape 12.5% of the widgets are `group` widgets, which carry a single State member (`level`) and no Properties,
Methods or Events, and only the `unit` leaves (87.5%) carry the profile's members (config, State, Properties,
Methods, Event), so every per-widget figure is a blend of the two kinds. `bare` units have a config and State
and nothing else (no Properties, Methods or Events). The Lab's showcase Systems are not used as
fixtures: they import their plugins through extension-less TypeScript paths and are not loadable by plain
Node without a transpiler.

### One measurement

1. one cold call (tells how slow the operation is);
2. warm-up until the last four samples agree within 5 % (bounded in count and time);
3. samples: each is the time of one batch of calls divided by the batch size; the batch is sized so a sample
   lasts at least about 2 ms; inputs for a whole batch are built **before** the clock starts; a full `gc()`
   runs before every sample, outside the clock;
4. the median, the p95 and the **spread** (median absolute deviation over the median) are reported; a spread
   above 10 % triggers one round of extra samples (the sample and time budgets double) and, if it persists,
   the row is flagged `UNRELIABLE`.

The number of samples depends on how slow the call is: at least 21, at least 9 when a call takes more than 100 ms and
at least 5 above 1 s (5 with `--quick`), up to 120 and about 1.5 s of timed work per size (15 samples and 0.3 s with
`--quick`); sampling of one size stops after a minute. The `n` column shows what was kept.

Each scenario states what is inside and outside the timed region (`--list` shows the summary; the source
header of each scenario module has the detail). Operations the library caches per input (the inspection
facades) get a fresh input per call. The harness also asserts, once per fixture, that it is measuring the
real thing (the document is valid, a Vue write really changed the DOM, the Inspector really delivered
exactly one event per write, the compared variants do the same logical work). Checked while building the harness: compiling the same source object and a fresh
`structuredClone` of it take the same time, and `createRuntime()` on a Blueprint that was used before takes
the same time as on a new one, so reusing a source or a Blueprint does not measure a cache hit.

### Reading the output

```
| widgets | n  | median  | p95     | spread | /unit   | slope | | jitless: | n  | median ...
| 1000    | 21 | 6.79 ms | 8.36 ms | 5.6%   | 6.79 us | 1.07  | | ...
```

* `n` is the number of timed samples behind the row. The p95 is the nearest-rank percentile, so **below n = 20 the p95
  column is the maximum**.
* `/unit` (shown only where it means something) is per widget, or per op when a run performs several
  (`embedded.loop`, the cold property reads). The unit is named by the variant (`K dependents`, `chain length`).
* `slope` is the log-log slope of the median between this size and the previous one: 1.00 is linear, 2.00
  quadratic. A slope above 1.15 is marked `!`. Slopes between small sizes are distorted by fixed costs.
* The spread cell carries the quality flags of the row. `UNRELIABLE` means the spread is above 10 % (after the extra
  round). MAD over the median is blind to a slow tail and to drift, so three more flags are computed from the same
  samples and printed in lower case after it:
  * `tail`: n is at least 20 and p95 / median is above 1.25 (an occasional slow sample the MAD ignores);
  * `drift`: n is at least 10 and the median of the second half of the samples (in collection order) differs from the
    median of the first half by more than 5 % of the median (the numbers move during the run: a warming or
    degrading heap, background load, a cache that fills);
  * `few`: fewer samples than the sampler wanted (the time or the one-minute limit ran out first).
  A row with any flag is a weaker result than its median suggests; `--json` keeps the raw samples for a closer look.
  The converse does not hold: in `normal` mode the results of sub-microsecond operations can vary from one process to
  the next by more than the flags inside one run can show (the JIT settles in a different state per process, and more
  samples in one process do not help). Confirm such a result across several runs with `compare.mjs`.
* Rows marked `CACHE HIT` measure the warm path on purpose (they exist to show it is cheap).
* After each scenario the runner prints a warning when other processes used more than 1.5 cores while it ran.
  Numbers from such a run are suspect. Before each child starts the runner waits (up to 2 minutes) until the
  machine uses at most `--max-busy-cores` cores. A desktop with a browser open is never fully idle; the spread
  column is the honest judge.

Vue numbers come from a simulated DOM (happy-dom, resolved from `packages/vue/node_modules`, hand-written
render functions) and are only comparable to themselves. The Vue scenarios run the **production build of Vue**
(`NODE_ENV=production`, asserted at start-up), as applications ship it: the development build is 1.5 to 3 times
slower, and it also buffers the devtools events of every component, each holding the component instance and
so the whole vnode/DOM tree and Runtime, in a module-level array that only a `setTimeout` clears. The
measurement loop never yields to timers, so with the development build every mounted tree stays reachable and
the process runs out of memory. Inspector numbers include the in-process transport's
JSON clone of every message; `port.structuredClone` of `inspector.snapshot` and `inspector.snapshot.json-text` (0.6 and later) use a native MessageChannel instead
(Node's structured clone, which is not a browser's).

### Comparing runs

```bash
node benchmarks/compare.mjs A B [--threshold 5] [--mode normal,jitless,alloc] [--only-significant] [--json joined.json]
```

Each side, `A` and `B`, is one `--json` result file or a comma-separated list of them (`a1.json,a2.json b1.json,b2.json`).
The files are joined by mode, scenario id, variant name and size. Per mode it prints one table (GitHub-flavoured markdown, so it can be
appended to a CI job summary) with the value of each side, their B/A ratio, the spread of each side, the flags of any file, and a verdict.
The value of a side is the median of its files' medians (for `alloc`, of their `bytes`); with several files the table also shows that
side's min..max across the files and how many files had the row. The spread column is the largest spread among the side's files.
A flag raised in any file is kept (`tail(1/2)` means one of the two files has it).

What the verdict means depends on the number of files:

* **One file per side**: a marker (`slower` / `faster`, `more` / `less` for allocation) where the two values differ by more than the
  threshold (default 5 %). The spread of a single process says nothing about how much processes differ from each other, so significance
  cannot be judged, and the summary says so; its counts are rows over the threshold.
* **Several files on at least one side**: a row is `significant` only when BOTH hold: the two sides' values differ by more than the
  threshold, and the sides' min..max ranges do not overlap (a side with one file has a one-point range). A row over the threshold whose
  ranges overlap is marked `overlap` and is not counted. Take each side's files from separate processes: JIT state and heap layout
  differ from one process to the next, which is the variation the ranges capture.

Rows present in only one side, rows skipped or not measured, and failed runs are listed separately; custom tables (memory, size, load)
are not compared. The summary has, per mode, the rows compared, the rows significant (or over the threshold) that are slower or more and
that are faster or less, and the geometric mean of B/A, then a table with the `info` of every file (git, harness git, packages root, dist
fingerprints, stale dist, machine, node, times) and the options each run was given. It prints a `WARNING` when the files of one side
disagree on git or on a dist fingerprint (they are not repeats of the same code), when the machines or Node versions differ between the
sides or inside one, when a file used a stale dist, is a `--quick` run or is incomplete, or when only some files are `--quick`; and a
`NOTE` when every file has the same dist fingerprints (then any difference is noise).

`--only-significant` prints only the significant rows (the rows over the threshold, with one file per side) and the summary; the
lists of rows present in one side only are reduced to counts. `--json <file>` writes the joined rows as data: per row the values of
every file, median, range, spread, flags, ratio, whether it is over the threshold, whether the ranges overlap and whether it is
significant, plus the summary, the `info` of the files and the warnings.

Two uses: with several runs of the **same** code on both sides, nothing should be significant (rows that are show where this machine is
too noisy to detect a change of that size); with runs before and after a change, the markers show what moved, and the dist fingerprints
confirm that the two sides really measured different code.

### Profiles

`profile.mjs` runs one variant at one size under the V8 CPU profiler (the same sampler as `node --cpu-prof`,
started through the inspector so only the measurement, not the fixture, is profiled) and prints the top functions by self time and by
inclusive time with file and line. The `.cpuprofile` is kept and opens in Chrome DevTools or speedscope; next to it goes a
`.windows.json` sidecar (see below).

**Which samples are timed.** The timed region is bounded by time, not by function names. In profile mode the harness records the start and
end instant (`performance.now()`) of the clocked region of every batch, and two series of 24 clock markers: busy-waits of 2 ms in a function
named `benchClockMarker`, separated by gaps in `benchClockGap`, one series right after the profiler starts and one right before it stops.
The summarizer finds the samples taken inside the marker function and fits the offset between the harness clock and the profile's
(`profile.startTime` plus the cumulative `timeDeltas`, a different monotonic clock whose offset to `performance.now()` is not known in
advance): the samples of one marker must lie inside its window, and the offset is the midpoint of the interval that all matched markers
allow. Then:

* a sample inside a window is **timed**; the tables are percentages of the samples that are timed and are neither idle, program nor
  garbage collector;
* a sample outside every window is **un-timed (set-up, clean-up, harness)**: input building, `after`, the markers, the measurement loop
  between batches; its share is reported;
* garbage-collector samples cannot be attributed to a function, so they are reported on their own, split in two: **inside the windows** (the
  collection work the measured code's own garbage triggers; forced collections are off in profile mode), in milliseconds and as a share of
  the time inside the windows, and **outside the windows** (collection triggered by set-up).

The output states the method, the number of windows, how many marker clusters fitted and the half width of the interval the markers allow.
That interval measures the consistency of the markers, not the whole error: sample timestamps have the granularity of the sampler (about
0.33 ms in practice, whatever interval was requested), so a window edge can move by about one sample, which matters little for batches sized
to about 2 ms.

A profile without a sidecar (an older file, or one from `node --cpu-prof`) falls back to **wrapper names**: samples whose stack contains
`benchUntimedFresh` or `benchUntimedAfter` are dropped. That only works for profiles made by the earlier harness that wrapped those
functions, and V8 can inline the wrappers of an expensive set-up so that part of it counts as timed. The output says "Method: wrapper
function names" in that case. If the clock of a profile with a sidecar cannot be fitted, the output says so, and nothing is dropped.

Only frames whose file is inside `benchmarks/` count as the harness loop: they are never listed, and self time in them is the `(harness loop)`
row. Builtin and native frames keep their own names, marked `(builtin)` (`JSON.parse`, `Map.prototype.set`).
`dist` frames are mapped to `src` of the **same package** **by function name only**: up to 8 candidates are listed when a name
is not unique (with a count of the rest), a name with no match says so, and anonymous functions keep their dist location. With
`BENCH_PACKAGES_ROOT` the `src` index is that checkout's. The spread of a profiled run is higher than in a normal run.
Inclusive times come from sampled stacks, and V8 may inline a callee into its caller, so a wrapper's inclusive time can come out
lower than that of the function it calls.

### Wall time

A full `pnpm bench` takes on the order of an hour on a recent laptop-class machine (it varies with the machine and
with what else is running); the Core scenarios alone (`pnpm bench blueprint. runtime.
embedded. document. separated. inspection. system. plugin. memory.`) are the bulk of it. `--quick` runs the
whole suite in a few minutes and is meant for checking that nothing is broken.

## Adding a scenario

Add an entry to the `scenarios` array of a module under `scenarios/` (they are registered in
`scenarios/index.mjs`): `id`, `area`, `jitless`, `alloc`, `summary`, `inside`, `outside` and `variants`, each with
`name`, `sizes` and `setup(size)` returning a case `{ fresh?, run, after?, ops?, maxBatch?, async?, warmPass?,
dispose? }` (see the header of `lib/harness.mjs`): `fresh` builds the untimed input of one call, `run` is the timed
region, `after` releases what a call produced (it runs for every call, with or without `fresh`), and `dispose` runs
once after the last sample, also when the measurement throws (use it to release what `setup` left alive: Runtimes, mounted apps, Agents).
`warmPass: true` makes the harness call `run()` once, untimed, after the forced garbage collection and right before
the clock starts, so a pure read over a large live heap is not timed on its first, cache-cold pass after the
collection. It is only valid on a case without `fresh` and only for a `run` that is harmless to call one more
time. Keep ids and variant names stable: they are used to compare runs before and after a change. Put a
guard in `setup` that the case does the work it claims (the document is valid, a write changed something, the
variants agree), and prefix the note of a deliberately warm row with `CACHE HIT:`.
Some rows deserve a note on what they are:

* `document.patch / noop` replaces a config value with an equal one: the patch is applied but nothing is recompiled.
  It is the proxy for the cost of applying a patch. The public API does not allow separating patch application from
  the recompile in the other variants. Their recompile reuses the `registerDeps` results that the patch did not reach,
  so `baseline.compile` (a compile from scratch) is not a part of it: `replace-config` is normally the faster of the two.
* `inspection.runtime / walk` reads the `s0` snapshot of every `unit` (groups are not visited). The first, cold call
  creates the State facades, which the Inspection keeps in Maps; the samples are a repeated walk over cached
  facades and are memory-bound at large N. The `/unit` column divides by the widget count.
* `inspector.widget` is one `runtime.getWidgetSnapshot` request for one widget. The Agent resolves the reference by its
  node id, an array index, so the cost should not depend on the document's size or on where the widget is: `first-node`
  (the root, a `group`, so a smaller response), `first-unit`, `last-node`, and `rotating`, which visits every unit once
  per cycle in a strided order (the mean cost for a client that inspects many widgets). The references come from the
  Blueprint snapshot response, as a client gets them. It has no `/unit` column: the operation is constant in N. The
  fixed variants stay flat. `rotating` grows with N (about twice the time at 16000 widgets as at 100): reaching a
  different widget on each call costs more in a larger Runtime, for a reason not isolated yet (creating a widget's
  facades on its first visit is a small part of it).
* `runtime.watchers / write.watched` writes a State that the middle widget's watcher reads. A pass scans only the range
  of marked watchers, so the cost should stay flat in N; `write.unwatched` is the same write of a State no watcher reads.
* `runtime.subscribe.churn / property` includes one Property re-evaluation per iteration (the last subscriber
  leaving marks the Property dirty); `property.watched` keeps a second subscriber so the row is the subscription cost
  alone.

Scenarios of `kind: 'custom'` (memory, size, load) return their own tables.
