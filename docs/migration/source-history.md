# Source history after the repository split

This repository was extracted from `DevilTea/deviltea-labs` after the initial `@deviltea/widget-core@0.0.1` and `@deviltea/widget-vue@0.0.1` releases.

The extraction preserved the Git history for:

- `packages/widget/core` → `packages/core`
- `packages/widget/vue` → `packages/vue`
- `apps/widget-lab` → `apps/lab`
- the Widget API conventions and package documentation

The release tags `widget-core@0.0.1` and `widget-vue@0.0.1` are preserved.

## Decision logs

The current design is recorded in `DevilTea/widget` [Discussion #12](https://github.com/DevilTea/widget/discussions/12) ("Widget: canonical design discussion"): the opening comment of each topic is the current state, and its replies are the individual decisions. The decision logs from before the split stay in these public issues of `DevilTea/deviltea-labs`. They keep the full history and are not authoritative for the current design.

| Issue | Log | Current topic in Discussion #12 |
| --- | --- | --- |
| [#10](https://github.com/DevilTea/deviltea-labs/issues/10) | Core | [Core composition architecture](https://github.com/DevilTea/widget/discussions/12#discussioncomment-18398999) |
| [#13](https://github.com/DevilTea/deviltea-labs/issues/13) | Vue adapter and Widget Lab | [Vue adapter and Widget Lab](https://github.com/DevilTea/widget/discussions/12#discussioncomment-18399322) |
| [#54](https://github.com/DevilTea/deviltea-labs/issues/54) | Authored source and `WidgetDocument` | [Authored source, Blueprint, WidgetDocument, and SourcePatch](https://github.com/DevilTea/widget/discussions/12#discussioncomment-18399189) |
| [#55](https://github.com/DevilTea/deviltea-labs/issues/55) | Widget MCP integration | [Widget MCP integration](https://github.com/DevilTea/widget/discussions/12#discussioncomment-18399371) (paused) |

Discussion #12 held copies of these logs until 2026-12-23, when it was rewritten as current state and the copies were deleted.

## Reading old references in source comments

Source comments keep their original citations. Those marked "Historical source (migrated)" name a log above, whose copy in Discussion #12 no longer exists.

- `issue #10`, `#13`, `#25`–`#30`, `#54` and `#60` are issues of `DevilTea/deviltea-labs`, unless the reference names `DevilTea/widget`. `diagnostic #10` and `diagnostic #13` mean the same issues #10 and #13.
- `COMMENT n` is a comment of `deviltea-labs` issue #10, counted from 0: `COMMENT 26` is its [conformance test matrix](https://github.com/DevilTea/deviltea-labs/issues/10#issuecomment-5275174334).
- `C0Rn` is no longer used in the sources, but older commits and pull requests have it. It was the n-th reply, counted from 1, of the Core topic in Discussion #12 before the copies were deleted. Up to `C0R149` it is the n-th comment of `deviltea-labs` issue #10 (`C0R19` is `COMMENT 18`). `C0R154` is [Event delivery semantics](https://github.com/DevilTea/widget/discussions/12#discussioncomment-18779983) and `C0R159` is [Runtime reuse](https://github.com/DevilTea/widget/discussions/12#discussioncomment-19092985).
