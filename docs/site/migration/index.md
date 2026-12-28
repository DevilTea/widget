---
title: Migration
---

# Migration

The four packages share one version, and while they are `0.x` a breaking change in any of them bumps the minor
version of all four. Upgrade them together, one minor line at a time: start with the guide from the line you are on,
then take the next one (each guide's "Next page").

| From | To | Guide | What changes |
| --- | --- | --- | --- |
| `0.5` | `0.6` | [From 0.5 to 0.6](./0.6) | `registerDeps` must be deterministic, `deps` holds plain arrays, loops of inspection listeners are stopped, a `compute` that overflowed the stack is evaluated again by the next call, a value typed `Function` is documented by its description, a listener that writes what it observes misses no later write, `loadState()` takes an options argument, a State that a listener sets again is reported as it is, a `compute` that creates a Runtime does not depend on its States (Core); the options argument of the `MessagePort` functions (Inspector); the flat form and LLM schema of a dictionary in a union, the flat form of a wrong value at a dictionary, entry lists with a repeated key, the names of unions beside `null` and rest parameters, the shape of branded types and of dictionaries with other keys (generator) |
| `0.4` | `0.5` | [From 0.4 to 0.5](./0.5) | `loadState()` in place of `overrideStateDefaults`, watchers, Inspector protocol `1.1` |
| `0.3` | `0.4` | [From 0.3 to 0.4](./0.4) | Docs written in the plugin builder; the generator is published |
| `0.2` | `0.3` | [From 0.2 to 0.3](./0.3) | `Interfaces` as the single source of a plugin's shape, slots as a record, semantic facts only in the catalog |
| `0.1` | `0.2` | [From 0.1 to 0.2](./0.2) | Method members in the Inspector protocol |
| `0.0.x` | `0.1` | [From 0.0.x to 0.1](./0.1) | Every change since the published `0.0.x` packages (Core and Vue `0.0.6`, Inspector `0.0.4`) |

Each guide lists its changes as **Detect** (how the change shows itself), **Find** (a search that locates the affected
code) and **Do** (what to change).
