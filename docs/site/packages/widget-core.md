---
title: '@deviltea/widget-core'
---

# @deviltea/widget-core

> **Upgrading?** The [migration guides](../migration/) go one minor line at a time.

`@deviltea/widget-core` is a renderer-agnostic widget composition core. It
defines the cooperating `WidgetPlugin`, `WidgetSystem`,
`WidgetSystemBlueprint`, `WidgetDocument`, and `WidgetSystemRuntime` layers.
Persistence versioning, metadata, and rendering live outside the core;
source editing is limited to the revisioned `WidgetDocument` and its
JSON-domain `SourcePatch` contract.

This guide covers the public surface of the root entry and of the
`@deviltea/widget-core/inspection` and `@deviltea/widget-core/integration`
subpaths.
Cross-cutting Diagnostic/Result/Failure/Error conventions are maintained in the
[Widget API conventions](https://github.com/DevilTea/widget/blob/main/docs/architecture/widget-api-conventions.md).

Every plugin definition carries its documentation: a description beside each
definition, written in the builder (see
[Documentation in the builder](#documentation-in-the-builder)). The Quick start
and [Defining a plugin](#defining-a-plugin) write that prose. The samples in the
later sections are about other subjects, so they write `undocumented` in its
place, which type-checks and which documentation tooling reports; a real plugin
writes its prose there.

## Installation

```bash
pnpm add @deviltea/widget-core
```

Requires Node.js `>=22.14.0`, or any ES2022 runtime with a global `queueMicrotask` (a host with an isolated-error
handler can do without it, see [Host requirements](#host-requirements)). While the package is `0.x`, a breaking change bumps the minor version, so
use a `^0.N.0` range. Core recognizes its own plugins, Blueprints and Runtimes by brands private to one loaded copy of
the module, so an application must load exactly one copy: a library that ships plugins or a renderer adapter declares
`@deviltea/widget-core` as a peer dependency and never bundles it.

## Quick start

One complete, runnable example: two plugins (a `counter` with config, State, a
Property, Methods and an Event, and a `panel` that sums the counters in its
slot), registered into a system, compiled from a raw source tree, and run. The
rest of this guide explains each step; its fragments use these two plugins
where a plugin is needed.

<!-- sample: core-quick-start run -->
```ts
import type { WidgetChild } from '@deviltea/widget-core'
import { createWidgetPlugin, createWidgetSystem } from '@deviltea/widget-core'

// 1. Declare each plugin's capabilities. `counter` has every runtime
//    capability; `panel` is a container with one slot and one Property.
interface CounterInterfaces {
	config: {
		raw: { step?: number } | null
		resolved: { step: number }
	}
	state: { count: number }
	properties: { doubled: number }
	methods: {
		increment: () => number
		reset: () => void
	}
	events: { changed: [count: number] }
}

interface PanelInterfaces {
	slots: { content: WidgetChild }
	properties: { total: number }
}

// 2. Build the plugins through the capability-phase builder. Each definition
//    carries its prose (Markdown) beside it; the types require it to be complete.
const counterPlugin = createWidgetPlugin('counter')
	.description('A counter that grows by a configurable step.')
	.interfaces<CounterInterfaces>()
	.config({
		description: 'How the counter counts.',
		raw: { fields: { step: { description: 'How much one increment adds; 1 when omitted.' } } },
		resolved: { fields: { step: { description: 'How much one increment adds.' } } },
		validate: (input): input is { step?: number } | null =>
			input === null
			|| (typeof input === 'object' && !Array.isArray(input)
				&& (!('step' in input) || typeof input.step === 'number')),
		resolve: rawConfig => ({ step: rawConfig?.step ?? 1 }),
	})
	.state(state =>
		state.count({
			description: 'The current count; starts at 0.',
			validate: (input): input is number => typeof input === 'number',
			default: () => 0,
		}),
	)
	.properties(properties =>
		properties.doubled({
			description: 'Twice the count.',
			registerDeps: ({ dep }) => ({ count: dep.self.state.get('count') }),
			compute: ({ deps }) => {
				const count = deps.count()
				return (count.ok ? count.value ?? 0 : 0) * 2
			},
		}),
	)
	.methods(methods =>
		methods
			.increment({
				description: 'Adds the configured step to the count.',
				// One `params` entry per parameter (none here), and `returns` for a value.
				returns: { description: 'The new count.' },
				validateArgs: (args): args is [] => args.length === 0,
				registerDeps: ({ dep }) => ({
					count: dep.self.state.get('count'),
					setCount: dep.self.state.set('count'),
				}),
				// `emits` declares the Events this Method may publish; `emit` carries exactly those.
				emits: ['changed'],
				// `config` is the resolved config.
				execute: ({ config, deps, emit }) => {
					const current = deps.count()
					const value = (current.ok ? current.value ?? 0 : 0) + config.step
					deps.setCount(value)
					emit.changed(value)
					return value
				},
			})
			.reset({
				description: 'Sets the count back to 0.',
				validateArgs: (args): args is [] => args.length === 0,
				registerDeps: ({ dep }) => ({ setCount: dep.self.state.set('count') }),
				execute: ({ deps }) => {
					deps.setCount(0)
				},
			}),
	)
	.events({
		changed: { description: 'The count changed.', payload: [{ description: 'The new count.' }] },
	})
	.done()

const panelPlugin = createWidgetPlugin('panel')
	.description('A container that sums the counters it holds.')
	.interfaces<PanelInterfaces>()
	.slots({ content: { description: 'The counters to sum; other widgets are ignored.' } })
	.properties(properties =>
		properties.total({
			description: 'The sum of the counts of the counters in `content`.',
			// Runs at compile time. `widget` and `blueprint` are the
			// compile-time view of this panel and of the whole tree.
			registerDeps: ({ widget, blueprint, dep }) => ({
				counts: blueprint.getChildrenAt(widget, 'content')
					.flatMap(child => child.resolved
						? [dep.widget(child.id).state.get('count')
								.validate((value): value is number => typeof value === 'number')]
						: []),
			}),
			compute: ({ deps }) => deps.counts.reduce((sum, count) => {
				const result = count()
				return sum + (result.ok ? result.value ?? 0 : 0)
			}, 0),
		}),
	)
	.done()

// 3. Register plugins into an immutable system.
const system = createWidgetSystem({ plugins: [counterPlugin, panelPlugin] })

// 4. Compile an unknown/raw widget tree into a Blueprint.
const blueprint = system.createBlueprint({
	id: 'panel-1',
	type: 'panel',
	slots: {
		content: [
			{ id: 'counter-1', type: 'counter', config: { step: 2 } },
			{ id: 'counter-2', type: 'counter' },
		],
	},
})

// 5. Only a `valid` Blueprint can create a Runtime.
if (blueprint.status !== 'valid') {
	throw new Error(`invalid: ${blueprint.diagnostics.map(d => d.code)
		.join(', ')}`)
}

const runtime = blueprint.createRuntime()

// 6. `getWidget` returns a union over the registered plugins: narrow on `type`.
const counter1 = runtime.getWidget('counter-1')
const counter2 = runtime.getWidget('counter-2')
const panel = runtime.getWidget('panel-1')
if (counter1?.type !== 'counter' || counter2?.type !== 'counter' || panel?.type !== 'panel')
	throw new Error('widget not found')

// 7. Operate and observe through the Runtime primitives.
const stopTotal = panel.properties.total.subscribe((result) => {
	console.log('total ->', result) // { ok: true, value: ... }
})
const stopChanged = counter1.events.changed.subscribe((count) => {
	console.log('counter-1 changed ->', count)
})

console.log(counter1.methods.increment()) // { ok: true, value: 2 }: step 2 from config
console.log(counter2.methods.increment()) // { ok: true, value: 1 }: the default step
counter1.state.count.get() // 2
counter1.properties.doubled.get() // { ok: true, value: 4 }
panel.properties.total.get() // { ok: true, value: 3 }

stopTotal()
stopChanged()
runtime.dispose()
```

## Core model

```text
WidgetPlugin
    plugin semantic contract, built with createWidgetPlugin(type)

WidgetSystem
    instance-scoped, immutable registered plugin universe

WidgetSystemBlueprint
    immutable compiled semantic snapshot of one unknown/raw widget tree
    status: 'valid' | 'invalid'

WidgetDocument
    revisioned source + Blueprint coordinator with atomic SourcePatch commits

WidgetSystemRuntime
    executable instance of a valid Blueprint
```

```text
createWidgetPlugin(type) -> builder chain -> WidgetPlugin
createWidgetSystem({ plugins, validateStructure? }) -> WidgetSystem
system.createBlueprint(source: unknown) -> WidgetSystemBlueprint
blueprint.createRuntime() -> WidgetSystemRuntime   // only when status === 'valid'
```

Ownership rules that shape everything below:

- `WidgetSystem` is instance-scoped and immutable; the registered plugin tuple
  defines that instance's TypeScript universe. There is no global/module
  augmentation. Invalid plugin registration is rejected at construction with a
  coded `WidgetSystemConfigurationError` (see
  [Plugin registration errors](#plugin-registration-errors)).
- A Blueprint is an immutable semantic snapshot. Editing a widget tree means
  compiling different source through `system.createBlueprint()` or
  `blueprint.recompile()`, never mutating a Blueprint in place. "Immutable"
  describes Core's API: Core exposes no mutation operation and never mutates a
  Blueprint or its source. It is not a defensive copy against someone else
  mutating a graph they still hold (see the next rule).
- Authored source is handed to Core by reference. `system.createBlueprint(source)`,
  `blueprint.recompile(source)` and `createWidgetDocument({ system, source })`
  retain `source` as given: `blueprint.source` is the exact value passed in,
  and each recovered node's `source` is a reference into that same graph. Core
  does not clone, freeze, or Proxy-wrap it. Handing source to Core transfers
  semantic ownership, so after the call neither the caller nor any reader of
  `blueprint.source` or a node's `source` may mutate that graph or anything
  inside it; behavior after such a mutation is unspecified. Core does not
  re-derive compiled status, Diagnostics, resolved config, Runtime facts, or
  the `sourceJsonCompatible` proof, so a `JsonValue` narrowing can stop being
  true. A caller that wants to keep editing its own object should pass Core a
  copy (for example `structuredClone` for JSON-domain data). Opaque values in
  recovery input (class instances, functions, and similar) are terminal leaves
  and keep their identity.
- A Runtime can only be created from a Blueprint whose `status` is `'valid'`.
- Runtime state is never part of a persisted/raw widget definition.
- Runtime-changing interactions (reading another widget's state/property,
  invoking another widget's method) are only reachable through dependencies
  declared with `registerDeps`.
- Properties are transitively side-effect free: a property may read state,
  read other properties, and invoke methods, but only methods that are
  themselves transitively read-only. A Method is read-only when it neither
  writes State nor emits an Event, itself or through the Methods it invokes. A
  Property that depends on any other Method makes the Blueprint invalid (see
  [Methods](#methods)).
- [`alien-signals`](https://github.com/stackblitz/alien-signals) owns
  dependency tracking, laziness, caching, invalidation, and batching. The
  core only defines the observable semantics layered on top of it.

## Defining a plugin

### Capability interfaces

A plugin's shape is declared once, as a `WidgetInterfaces`:

```ts
import type { JsonValue, WidgetChild, WidgetContract } from '@deviltea/widget-core'

interface WidgetInterfaces {
	config?: { raw: Record<string, JsonValue> | null, resolved: Record<any, any> }
	slots?: Record<any, string | WidgetContract<any> | WidgetChild>
	state?: Record<any, any>
	properties?: Record<any, any>
	methods?: Record<any, (...args: any[]) => any>
	watchers?: Record<any, void>
	events?: Record<any, readonly any[]>
	reasons?: Record<any, any>
}
```

The interfaces type is the single source of a plugin's shape. Its prose is
written in the builder, beside each definition (see
[Documentation in the builder](#documentation-in-the-builder)); Core keeps it on
`plugin.docs` and never reads it. A JSDoc comment on the interfaces type is an
ordinary comment: no tool reads it. JSON Schema is inferred from the types by
tooling outside Core, and it states the shape only. A constraint that the types
cannot express (a range, a pattern, a minimum count) is stated in the
description and enforced by the plugin's `validate`.

`reasons` is not a capability (it has no entry in `plugin.capabilities`; its
`.reasons()` phase records docs only): it types the `reason` and `details` of
the diagnostics the plugin reports (see
[Diagnostic reasons and details](#diagnostic-reasons-and-details)).

`RawConfig` is authored JSON data: its values must stay within `JsonValue`
(including nested arrays and objects with string keys). Include `null` in it
when the config may be omitted (see [Config](#config)). Resolved config is a
runtime domain and may use richer values. A RawConfig type that contains a class
instance such as `Date`, `Map` or `Set` is rejected at `.interfaces()` with a
reason saying authored JSON objects must be plain objects.

An optional RawConfig field such as `{ label?: string }` and
`exactOptionalPropertyTypes`: with the flag off, TypeScript accepts an explicit
`label: undefined` for a typed source (`WidgetSourceFor`), but `undefined` is
outside the JSON domain, so `createBlueprint` reports `json-incompatible-value`
(reason `undefined`, path `['config', 'label']`) and the Blueprint is invalid.
With the flag on, the typed source rejects it at compile time. Either way,
omit the key instead of assigning `undefined`.

Every section is a capability:

- absent (the key is not declared as a required property) → that capability
  does not exist, and its builder phase is skipped entirely
- present (the key is declared as a required property) → the builder requires
  that capability to be implemented completely

Presence is a declaration fact, independent of whether the capability's own
member/name domain is empty. `slots: never` (zero declared slots),
`state: Record<never, never>` (zero declared state keys) and their
`properties`/`methods` equivalents are all **present, explicitly-empty**
capabilities — distinct from not declaring the section at all — and each
still requires (and exposes) its builder phase, completed with an empty
argument (`.slots({})`, `.state(state => state)`, ...).

There is no `pluginConfig` / `globalConfig`. Plugin-specific integration
options are ordinary factory options captured by closure around
`createWidgetPlugin(...)`, not a framework-owned config layer.

### Reading capability presence at runtime: `plugin.capabilities`

A completed `WidgetPlugin` exposes its own declaration-presence facts as a
plain, immutable object — renderer-agnostic core metadata, not an
inspection/DevTools API:

<!-- sample: capabilities run -->
```ts
import { createWidgetPlugin } from '@deviltea/widget-core'

interface LabelInterfaces {
	state: { text: string }
}

const plugin = createWidgetPlugin('label')
	.description('A line of text.')
	.interfaces<LabelInterfaces>()
	.state(state => state.text({
		description: 'The text shown; empty at first.',
		validate: (input): input is string => typeof input === 'string',
		default: () => '',
	}))
	.done()

console.log(plugin.capabilities)
// { config: false, slots: false, state: true, properties: false, methods: false, watchers: false, events: false }
```

The type is `WidgetPluginCapabilities`:

```ts
interface WidgetPluginCapabilities {
	readonly config: boolean
	readonly slots: boolean
	readonly state: boolean
	readonly properties: boolean
	readonly methods: boolean
	readonly watchers: boolean
	readonly events: boolean
}
```

A consumer that already holds the exact plugin object (for example a renderer
adapter's `useWidget(plugin)`) reads `plugin.capabilities` for capability
presence instead of inferring it from Blueprint object shape or importing
`@deviltea/widget-core/inspection`. The shape intentionally matches the
inspection subpath's `BlueprintInspectionCapabilities`, but no object-identity
relationship between the two is part of the contract.

`system.catalog` is an immutable passive projection of the registered widget
types: each entry carries the plugin's `type`, its `capabilities` and its slot
names. It contains no prose, no schema and no Blueprint or Runtime state.

### Builder phase order

```text
description -> interfaces -> config? -> slots? -> structure? -> state? -> properties? -> methods? -> watchers? -> events? -> reasons? -> done
```

```ts
createWidgetPlugin('counter')
	.description('A counter.') // always first
	.interfaces<CounterInterfaces>()
	.config({ description: 'How it counts.', raw, resolved, validate, resolve }) // only if `config` is declared
	.slots({ /* ... */ }) // only if `slots` is declared
	.structure((ctx) => { /* ... */ }) // optional for every plugin; not a capability
	.state(state => state /* ... */) // only if `state` is declared
	.properties(properties => properties /* ... */) // only if `properties` is declared
	.methods(methods => methods /* ... */) // only if `methods` is declared
	.watchers(watchers => watchers /* ... */) // only if `watchers` is declared
	.events({ /* one docs entry per Event */ }) // only if `events` is declared
	.reasons({ /* one docs entry per reason */ }) // only if `reasons` is declared
	.done()
```

Each capability phase only exists on the builder chain when its capability was
declared, so a plugin with no `slots` never exposes a `.slots()` step.
`.structure(validateStructure)` is different: it is available to **every**
plugin, including a leaf widget with no slots, so a leaf widget can validate
its own placement. The types allow one call, after `.slots()` and before
`.state()`. It registers the plugin-level
structural validator (see [Structure validation](#structure-validation)). It
is not a capability: it does not appear in `plugin.capabilities`, the
catalog, or inspection. The exported type of that phase is
`WidgetPluginStructurePhase`.

Every phase also takes the plugin's documentation, beside the definition it
describes (see [Documentation in the builder](#documentation-in-the-builder)):

| Phase | Docs it takes |
|---|---|
| `.description(text)` | the plugin's description |
| `.config()` | `description`, and `raw` and `resolved`: the field docs of the raw and resolved config types |
| `.slots()` | `description` in each slot definition |
| `.state()`, `.properties()` | `description` in each member definition, plus the field docs of its value type |
| `.methods()` | `description`, `params` (one entry per parameter, by position) and `returns` in each Method definition |
| `.watchers()` | `description` in each watcher definition |
| `.events()` | one entry per Event: `description` and `payload` (one entry per payload position) |
| `.reasons()` | one entry per reason: `description` and `details` (the field docs of its payload) |

`createWidgetPlugin(type)` returns the first phase, `WidgetPluginDescriptionPhase<Type>`;
the phase after `.events()` is `WidgetPluginReasonsPhase`.

The order is fixed: a declared phase called too early, after its position, or twice fails
type-checking at the misplaced call with an order-specific diagnostic that names the phase
and what must come first, instead of a bare "property does not exist" error. A misplaced
call never advances the chain, so `.done()` does not become available because of it.
Calling a phase whose capability was **not** declared keeps the ordinary "does not exist"
error. Because declared-but-misplaced phases appear as type-only order markers on the
builder type, editor completion can list them next to the phase that is actually callable.

The order check is type-only, with one exception: at run time `.description()` must
come first, and `.interfaces()` before it throws a `TypeError`. After `.interfaces()` the
runtime builder accepts any order and cannot tell which capabilities were declared. The
shape of what you declare is checked at runtime, though
(see [Runtime validation of declarations](#runtime-validation-of-declarations)), so a
dynamically loaded or transpile-only plugin module still fails when it is built
rather than at its first use.

`state`, `properties`, `methods` and `watchers` are **not** object-map sections. Each one
is a keyed-chain builder: every declared member key becomes a chainable
method on the section object, and calling it consumes that key. The section
callback can only return once every declared key has been called exactly
once — there is no `.define()`, `.add()`, or a framework-owned `.done()` for
these member sections specifically (only the outer builder has `.done()`).

```ts
createWidgetPlugin('example')
	.description('An example.')
	.interfaces<ExampleInterfaces>()
	.state(state =>
		state
			.count({ description: 'How many.', /* ... */ })
			.enabled({ description: 'Whether it is on.', /* ... */ }),
	)
```

`events` is declared by its docs: `.events(definitions)` takes one entry for
every key of `Interfaces['events']`, keyed by the Event name, in any order
(`.events({ changed: { description: 'The count changed.', payload: [{ description: 'The new count.' }] } })`,
and `.events({})` for an explicitly empty capability). The keys are the Events
the plugin declares at run time. A missing name and a name the interfaces do
not declare are type errors, also when the record arrives through a variable
(an undeclared name then shows as `WidgetUndeclaredMemberViolation<'events'>`).
The argument types of an Event live in the interfaces. `WidgetEventDefinitions`
is the type of the record. The order of the Events is the record's key order:
declaration order, except that integer-like names (`'2'`, `'10'`) come first,
as in any JavaScript object.

`.reasons(definitions)` works the same way for `Interfaces['reasons']`
(`WidgetReasonDefinitions`), with one entry per reason. The phase exists, and is
required before `.done()`, only when the interfaces declare `reasons`; it records
docs only (see [Diagnostic reasons and details](#diagnostic-reasons-and-details)).

#### Runtime validation of declarations

Section builders are sealed, and every definition is checked when the plugin
is built, so a malformed plugin fails at construction instead of at its first
interaction:

- A member must be declared by calling its method with a definition object.
  Probing the section object itself (`JSON.stringify(section)`, a template
  interpolation, `Promise.resolve(section)`) is rejected with a `TypeError`,
  and so is calling a member after the section callback has returned.
  Member names that are special in JavaScript (`constructor`, `__proto__`, and
  similar) remain legal.
- Definitions are captured by value (a shallow copy of the definition's own
  enumerable fields) when they are registered. Mutating the object you passed
  in afterwards, or a retained section, does not change the plugin.
- A missing or ill-typed required callback (for example a `compute` that is
  not a function) throws a `TypeError` that names the plugin type, the section,
  the member and the field. Optional fields are checked only when present.
- `.events()` and `.reasons()` must be given a plain object of docs entries
  (prototype `Object.prototype` or `null`); anything else (a list, a `Map`, a
  class instance), and a malformed entry, throws a `TypeError` that names the
  plugin, the section and the entry. Whether it covers the interfaces is a
  type-level check only: the types do not exist at run time.
- Every description must be a string or `undocumented`, and every docs object
  may only have its known keys; see
  [Documentation in the builder](#documentation-in-the-builder).

Plugin and callback contract violations are uncoded `TypeError`s: they are
implementation bugs, not Diagnostics (see
[Error taxonomy](#error-taxonomy)). Hosts no longer need to re-validate an
untyped plugin themselves.

### Documentation in the builder

A plugin's prose is written beside each definition: `.description(text)`
starts the builder, `.config()` takes `description`, `raw` and `resolved`,
every slot, State member and Property takes `description`, a Method takes
`description`, `params` (one entry per parameter, by position) and `returns`,
`.events()` takes one entry per Event with its `payload`, and `.reasons()` one
entry per reason with its `details`. A description is Markdown prose: the
semantic explanation of the value, including what `validate` enforces.

The prose is written here and nowhere else. A JSDoc comment on the interfaces
type is an ordinary comment that no tool reads. Documentation tooling takes the
shape from the types and every description from `plugin.docs`, and the JSON
Schema it infers states the shape only: a range, a pattern or a minimum count
belongs in the description, and `validate` enforces it.

The types require the docs to be complete. For a value of type `T`,
`FieldDocs<T>` needs `fields` with an entry for every key of an object type
(optional keys included, every key of every member of a union), `items` for an
array and `values` for a dictionary when their elements have fields of their
own, and nothing beyond the description for a primitive, a literal union, a
`WidgetRef` or a built-in object such as `Date`, `Map` or `Set` (a class of
your own is documented field by field). `null` and `undefined` are ignored, so
`raw: Raw | null` is documented as `Raw`. `FieldDoc<T>` is the same with a
required description: one field, parameter, payload position or return value.
A Method's `params` needs one entry per parameter (by position, because the
labels of a parameter tuple are not visible to the type system) and at least
one for a rest parameter, unless its type is a union of tuples with an empty one;
it may be left out when the Method takes no parameter. `returns` is left out when the Method returns no value (`void`,
`undefined`, `never`) and required otherwise. An Event's `payload` may be left
out for an empty payload. A reason's `details` is required when its payload is
not `void` and a type error when it is.

Known limits: an object type with both an index signature and fixed keys is
documented as a dictionary (`values` only), and the check that `items` or
`values` is present looks at most four nested arrays or dictionaries deep.
Type docs describe object types, so a field typed with a literal union alias
takes no `ref`, and a named type that is one member of a union at a field
cannot be referred to alone.

- `defineTypeDocs<T>(name, docs)` declares the docs of a named type once, as
  `TypeDocs<T>`; a field refers to them with `ref` instead of writing its
  nested docs inline, and a recursive type refers to itself with a thunk
  (`ref: () => conditionDocs`). A `ref` must name docs of exactly the field's
  object type. A recursive declaration needs the explicit annotation
  `const conditionDocs: TypeDocs<Condition> = …` (otherwise TypeScript reports
  TS7022). `name` is the name tooling gives the type (one JSON Schema `$defs`
  entry); within one plugin, two different type docs may not share it.
- `defineFieldDocs<T>()(docs)` checks a docs value where it is written, at every
  depth, so a key `T` does not have is an error even through a spread or a
  variable, and returns the value unchanged. The builder sections and
  `defineTypeDocs` only get TypeScript's check of an object literal written in
  place: a stale key that arrives through a spread is caught by
  `defineFieldDocs` alone. An unknown key shows as `WidgetDocsKeyViolation`.
  Use it for docs written apart from the builder, for example the field docs a
  [plugin factory](#generic-plugin-factories) takes as a parameter.
- `WidgetRef<Types>` types a config field that holds the id of a widget of one
  of `Types`. Any string is accepted without a cast; tooling reads `Types`
  from the type (`WidgetRefTypesOf<T>` gives them), and nothing is checked at
  run time, like slot expectations. `WidgetRef<'A' | 'B'>` is not assignable
  to `WidgetRef<'A'>`.
- `undocumented` is accepted wherever a description or a docs object is
  required. As a description it also waives the nested docs of that entry,
  which stay checked when given. Documentation tooling reports it. Tests and
  fixtures use it instead of placeholder prose.

`plugin.docs` (`WidgetPluginDocs`) holds the result as plain, frozen data that
`structuredClone` and JSON round-trip: `null` where `undocumented` was written,
`null` for a section the plugin does not declare, and each `ref` as a name in
`types`. Its records keep the key order of the objects they were declared with:
declaration order, except that integer-like names (`'2'`, `'10'`) come first,
as in any JavaScript object. It is not part of the catalog, inspection,
Blueprints or the Inspector protocol, and Core never reads it.

At run time Core checks only the form of each docs value, when it is declared:
a description is a string or `undocumented`, a docs object has only its known
keys, `params` and `payload` are arrays, and a `ref` is type docs or a function
that returns them. A malformed value throws a `TypeError` naming the plugin and
the docs path. `fields`, `items`, `values` or `ref` at the top of `.config()`
throws too: the config docs go under `raw` and `resolved`. Completeness is never
checked at run time.

<!-- sample: docs-in-the-builder run -->
```ts
import type { TypeDocs, WidgetRef } from '@deviltea/widget-core'
import { createWidgetPlugin, defineTypeDocs, undocumented } from '@deviltea/widget-core'

type Condition
	= | { readonly op: 'all', readonly conditions: readonly Condition[] }
		| { readonly op: 'answered', readonly question: WidgetRef<'Rating'> }

const conditionDocs: TypeDocs<Condition> = defineTypeDocs<Condition>('Condition', {
	description: 'A rule over the answers.',
	fields: {
		op: { description: 'The kind of rule.' },
		conditions: { description: 'Every rule that must hold.', items: { ref: () => conditionDocs } },
		question: { description: 'The question that must be answered.' },
	},
})

interface QuestionRaw {
	readonly title: string
	readonly visibleWhen?: Condition
}

interface QuestionInterfaces {
	config: { raw: QuestionRaw, resolved: QuestionRaw }
	state: { answer: string | null }
	events: { answered: [answer: string] }
}

const question = createWidgetPlugin('question')
	.description('A question with a free-text answer.')
	.interfaces<QuestionInterfaces>()
	.config({
		description: 'What the question asks, and when it is shown.',
		raw: {
			fields: {
				title: { description: 'The question text.' },
				visibleWhen: { description: 'Shown only while this rule holds.', ref: conditionDocs },
			},
		},
		resolved: undocumented,
		validate: (input): input is QuestionRaw => typeof input === 'object' && input !== null,
		resolve: raw => raw ?? { title: '' },
	})
	.state(state => state.answer({
		description: 'The answer; `null` until the respondent answers.',
		validate: (input): input is string | null => input === null || typeof input === 'string',
		default: () => null,
	}))
	.events({ answered: { description: 'The respondent answered.', payload: [{ description: 'The answer.' }] } })
	.done()

console.log(question.docs.description) // A question with a free-text answer.
console.log(JSON.stringify(question.docs.config?.raw))
// {"fields":{"title":{"description":"The question text."},"visibleWhen":{"description":"Shown only while this rule holds.","ref":"Condition"}}}
console.log(question.docs.config?.resolved) // null
console.log(Object.keys(question.docs.types)) // [ 'Condition' ]
console.log(JSON.stringify(question.docs.types.Condition?.fields?.conditions))
// {"description":"Every rule that must hold.","items":{"ref":"Condition"}}
```

### Member declaration facts and value contracts

The keyed member definitions are also the single source of passive declaration
facts that integration tooling may inspect. These facts live beside the
executable semantics rather than in a second metadata registry.

For example, State can mark itself `authorWritable`, and a Property can declare
a stable semantic value contract:

<!-- sample: value-contract run -->
```ts
import { createWidgetPlugin, createWidgetValueContract } from '@deviltea/widget-core'
import { inspectPlugin } from '@deviltea/widget-core/inspection'

// A semantic-contract owner normally defines and exports the typed token once.
const stringValueContract = createWidgetValueContract<string>('example/string@1')

interface ExampleInterfaces {
	state: { count: number }
	properties: { label: string }
}

const plugin = createWidgetPlugin('example')
	.description('An example with an author-writable count.')
	.interfaces<ExampleInterfaces>()
	.state(state => state
		.count({
			description: 'The count; an author may set its initial value.',
			authorWritable: true,
			validate: (input): input is number => typeof input === 'number',
		}))
	.properties(properties => properties
		.label({
			description: 'The label shown next to the count.',
			valueContract: stringValueContract,
			compute: () => 'Example',
		}))
	.done()

console.log(inspectPlugin(plugin).state?.get('count')) // { type: 'state', name: 'count', authorWritable: true }
console.log(inspectPlugin(plugin).properties?.get('label')) // { type: 'property', name: 'label', valueContractId: 'example/string@1' }
```

`authorWritable` is passive authoring-policy metadata for editors and other
tooling: it states that the plugin author intends authors to be able to supply
this State member's initial value. Core does **not** enforce it.
`runtime.loadState()` accepts a value for any declared State member
whether or not it is `authorWritable` (every value is still run through the
member's `validate`), so a host that wants the policy enforced must check it
itself, for example against `inspectPlugin(plugin).state`.

Plugin authors import a shared contract token instead of recreating it locally.
`createWidgetValueContract<T>(id)` is the low-level typed definition
primitive. A contract for `T` describes every value of type `T`, so it can be
attached to a Property whose value type is the same as `T` or narrower (a
`WidgetValueContract<string>` fits a `'small' | 'large'` Property); a wider
Property type, or a nullable Property with a non-nullable contract, is rejected
by the compiler. The runtime/integration identity remains only the stable
string `id`. Core does not interpret, register, validate, or schema-check
contract IDs, and Property values do not become JSON-only. Omitting
`valueContract` simply means there is no declared inspectable value contract.

A value contract is not a Plugin capability and does not have its own builder
phase. It describes the external semantic contract claimed by one Property;
ownership therefore belongs to the integration/protocol that defines that
contract, while the Plugin Builder remains the declaration site that opts a
Property into it.

The same declaration facts can be projected through the readonly inspection
subpath without exposing `validate`, `default`, `registerDeps`, `compute`,
or other executable callbacks.

### Config

<!-- sample: config run -->
```ts
import { createWidgetPlugin, createWidgetSystem } from '@deviltea/widget-core'

interface BadgeInterfaces {
	config: {
		raw: { label?: string } | null
		resolved: { label: string }
	}
}

const badgePlugin = createWidgetPlugin('badge')
	.description('A short label.')
	.interfaces<BadgeInterfaces>()
	.config({
		description: 'How the badge is labelled.',
		// The field docs of `raw` (`null` is ignored) and of `resolved`.
		raw: { fields: { label: { description: 'The text shown on the badge. Defaults to "Badge".' } } },
		resolved: { fields: { label: { description: 'The text shown on the badge.' } } },
		validate: (input): input is { label?: string } | null =>
			input === null || (typeof input === 'object' && !Array.isArray(input)),
		resolve: rawConfig => ({ label: rawConfig?.label ?? 'Badge' }),
	})
	.done()

const system = createWidgetSystem({ plugins: [badgePlugin] })
const catalogEntry = system.catalog.widgets[0]
console.log(catalogEntry?.type) // 'badge'
console.log(catalogEntry?.capabilities.config) // true

const blueprint = system.createBlueprint({ id: 'badge-1', type: 'badge' })
console.log(blueprint.root.resolved ? blueprint.root.config : null) // { label: 'Badge' }
```

- `config.validate` always runs when the plugin declares a config capability.
  Raw config presence is own-property based, and an omitted raw `config` field
  is validated as the candidate `null` — the same as an explicit
  `config: null`. An explicit `config: undefined` is not omission; it is
  validated as `undefined`.
- Required-ness is expressed by the raw config type and the validator, not by
  a separate flag:

  | Raw config type | Validator accepts `null` | Omitted config |
  |---|---|---|
  | `Config` | no | invalid: `invalid-widget-config` |
  | `Config \| null` | yes | valid: `rawConfig = null`, `resolve(null)` |

  The typed authored source (`WidgetSourceFor`) follows the same rule: its
  `config` field is optional only when the raw config type admits `null`.
- A validator may report why the `null` candidate is rejected, for example
  `ctx.addDiagnostic({ message: 'A title is required.', path: ['title'] })`.
  Without its own diagnostic, a `false` result gets a framework fallback
  diagnostic.
- Validation fails when `validate` returns `false` or reports any
  diagnostic. Then the node gets `invalid-widget-config` diagnostics, the typed
  raw config becomes `null`, and the semantic config still resolves through
  `resolve(null)` so the invalid Blueprint stays inspectable. `resolve(null)`
  therefore runs both for an accepted omission and for recovery; validity is
  carried by Blueprint status and diagnostics, not by the resolved value.
- A raw `config` that cannot be inspected safely (an accessor, or a
  descriptor read that throws) gets a config diagnostic and resolves through
  `resolve(null)` without calling `validate`.
- `resolve` is required and has no Blueprint/topology access — it is pure
  normalization from raw to resolved config. Its result must depend only on the
  raw config: a `WidgetDocument` relies on it when it
  [reuses `registerDeps` results](#when-registerdeps-runs).
- `validate` is an authoritative predicate (`input is RawConfig`), not a
  coercion step. To derive it from a Zod, Valibot or ArkType schema, see
  [Using a schema library](#using-a-schema-library-zod-valibot-arktype).
- The config definition carries its docs: `description`, and `raw` and
  `resolved`, the field docs of the raw and resolved config types (for an
  object type, a `fields` entry for every key, optional keys included).
  `raw` and `resolved` are required when the description is prose, and may be
  left out when it is `undocumented`. A raw config that may be omitted
  (`Raw | null`) is documented as `Raw`.
- Core carries no JSON Schema. Tooling infers one for authored config from
  the `config.raw` type, and it states the shape only: write a constraint
  (`1 to 20`, `at least one item`, `a URL`) in the field's description, and
  enforce it in `validate`. Whether a plugin has a config capability is
  `plugin.capabilities.config`.
- The resolved config that callbacks receive as `ctx.config` (the same
  object as `node.config` on the Blueprint) is resolved once at compile time and
  shared: every callback of that widget, in every Runtime created from that
  Blueprint, receives the same reference. Treat it as read-only and never
  mutate it; Core does not copy it for each call.

### Slots

`Interfaces['slots']` is a record: each key is a slot name, and each value is
what the plugin expects of that slot's children.

| Expectation | Meaning |
|---|---|
| `'notice' \| 'link'` | a union of plugin `type` literals; the parent's reads of the children are untyped |
| `WidgetContract<Shape>` | any widget that has the members of `Shape` (`{ state?, properties?, methods?, events? }`); the reads are typed by `Shape` |
| `WidgetContract<Shape, 'notice' \| 'link'>` | the named plugin types, each of which must have the members of `Shape`; the reads are typed by `Shape` |
| `WidgetChild` | any widget |

A plugin is typed when `.interfaces<I>()` is called, before any System exists,
so a plugin type name is only a string to it: it cannot type the children's
members from `'notice' | 'link'`. A `WidgetContract` states what the parent
reads (`Shape`), and its optional second argument states which plugin types
are expected (`Types`); `createWidgetSystem` then checks that the two agree.

An expectation is **type-level only**. Core adds no runtime check for it: a
child that breaks it compiles without a diagnostic, exactly as a State type is
upheld only by its `validate`. A plugin that declares an expectation is
responsible for enforcing it in `validateStructure`. What the expectation does:

- it types the reads of `slot(name)` in `registerDeps` when it is a
  `WidgetContract` (see [Dependency grammar](#dependency-grammar));
- it is checked by `createWidgetSystem`. Every plugin type a slot names (in a
  plain union or in a contract's `Types`) must be registered, and every plugin
  a contract names must satisfy its `Shape`: each member exists, and its type
  agrees with the contract's by the rule of its section (see the table
  below). A violation is a type error on `plugins` that names the plugin and
  the member: the options are intersected with
  `WidgetSystemSlotTypeViolation<Type>`
  (`'widget-core: a slot expects a plugin type that is not registered in this System'`)
  or `WidgetSystemSlotContractViolation<Reason>`
  (`'widget-core: a plugin does not satisfy the WidgetContract of a slot that expects it'`).
  `WidgetSystemPluginsCheck<Plugins>` is the whole check (`unknown` when it
  passes), and `UnregisteredSlotPluginTypeOf<Plugins>` and
  `SlotContractViolationOf<Plugins>` are its parts, for a wrapper that creates
  a System from a generic plugin list. A contract without `Types` names no
  plugin, so nothing is checked against it, and a loosely typed System (a
  plugin typed with a broad `string`) is not checked;
- it narrows the children of that slot, to the plugin types it names, in a
  TypeScript-authored source typed with `WidgetSourceOf<typeof system>` (see
  [Authored source](#authored-source)). `WidgetSlotPluginTypeOf<Interfaces, Name>`
  is that union (`never` when the slot accepts any widget), for renderers and
  tools.

The other slot type helpers: `WidgetSlotExpectation` is what a slot may
declare (a plugin-type union or a `WidgetContract`), `WidgetContractShape` the
members a contract may list, `WidgetSlotsOf<Interfaces>` the declared slots
record (`never` without the capability), `WidgetSlotExpectedOf<Interfaces, Name>`
what one slot expects, and `WidgetExpectedPluginTypeOf<Expected>` the plugin
types an expectation names (`never` for `WidgetChild` and a contract without
`Types`).

How a named plugin's member is compared with the contract's:

| Section | Rule | Why |
|---|---|---|
| `state` | invariant: the two types must be mutually assignable | a parent may read the State and, from a Method, write it; a plugin with `open: true` does not satisfy `open: boolean`, because the parent could write `false` |
| `properties` | covariant: the plugin's type is assignable to the contract's | a Property is only read, so a narrower type (`title: 'Tile'` for `title: string`) is fine |
| `methods` | the Method accepts every argument list the contract allows (parameters contravariant, arity included; extra optional parameters are fine), and its result is assignable to the contract's (a contract result of `void` accepts any result) | the parent invokes it with the contract's arguments and reads the contract's result. Method-style signatures (`run(arg: T): R`) are held to the same rule |
| `events` | the Event exists; its payload is not compared | an Event is not reachable through a dependency, so its payload types nothing the parent does through `slot(name)` |

A plugin may declare more members than the contract lists.

A broad `string` or a pattern such as `` `x-${string}` `` (as a union member or in
a contract's `Types`), a mix of a plugin type and a contract in one slot
(`'notice' | WidgetChild`; name the types in the contract instead), a union of
contracts and `WidgetContract<any>` are rejected at `.interfaces()`.

Unlike `state` / `properties` / `methods`, the slot definitions are supplied as
one complete object map — every declared slot key must be present, each with
its `description` and an optional `validateStructure`. `.slots()` takes that
map as its only argument; a plugin-level structural validator is declared with
`.structure()` (see [Structure validation](#structure-validation)). A slot has
no value of its own, so its description is all the documentation it takes;
say what the slot expects there, since a constraint such as "at most one" is
enforced by `validateStructure`, not by the type.

```ts
import type { WidgetChild } from '@deviltea/widget-core'

interface ContainerInterfaces {
	slots: {
		header: WidgetChild
		content: WidgetChild
	}
}

createWidgetPlugin('container')
	.description('A container with a header.')
	.interfaces<ContainerInterfaces>()
	.slots({
		header: {
			description: 'At most one widget, shown above the content.',
			validateStructure: ({ children, addDiagnostic }) => {
				if (children.length > 1)
					addDiagnostic({ message: 'header accepts at most one widget', index: 1 })
			},
		},
		content: { description: 'The widgets the container lays out.' },
	})
	// ...
```

- A resolved node's semantic `.slots` map always contains exactly the
  declared slots, each a complete (possibly empty) array — an omitted or
  malformed raw slot resolves to `[]`.
- Structural validation runs slot-level → plugin-level → system-level (see
  [Structure validation](#structure-validation)).
- Unknown raw slot keys are excluded from the semantic slot map but remain
  navigable through the Blueprint's recovered source topology.
- The declared slot names of every registered plugin are listed, in declaration
  order, by its `system.catalog` entry (`slots`, `null` without the capability)
  and by `inspectPlugin(plugin).slots`.

### Structure validation

Three optional validators check how widgets are arranged. They run in this
order for every resolved node, and each reports through its own collector:

| Level | Declared with | Context fields | May report against |
|---|---|---|---|
| Slot | `validateStructure` in a slot definition | `widget`, `slot`, `children`, `blueprint`, `addDiagnostic`, `hasAnyDiagnostic`, and `config` when the plugin has config | the slot, or one child by `index` |
| Plugin | `.structure(validateStructure)` | `widget`, `blueprint`, the collector, and `config` when the plugin has config | the widget itself, one of its declared slots (`slot`), or one slot child (`slot` and `index`) |
| System | `createWidgetSystem({ validateStructure })` | `blueprint` and the collector | any location in the Blueprint, as `location` (and optional `related` locations) |

`widget` is this widget's compile-time node view, and `blueprint` is the
read-only compile view (`root`, `getWidget`, `getParent`, `getLocation`,
`getChildren`, `getChildrenAt`). Every diagnostic input has a `message` and an
optional `reason` with its `details`, which are carried onto the resulting
`invalid-widget-structure` diagnostic (see
[Diagnostic reasons and details](#diagnostic-reasons-and-details)). Each validator must be synchronous. Written
into the builder (`.slots()`, `.structure()`) or into `createWidgetSystem`'s
options, an `async` validator, or one returning anything with a callable `then`,
is a type error, while any synchronous return value type-checks. A validator
typed only through a standalone annotation (`WidgetPluginValidateStructure`,
`WidgetSlotDefinition`, `WidgetSystemValidateStructure`) is not checked this way,
because the annotation cannot see the function's own return type; the runtime
guard still throws a `TypeError` for a thenable result.

A validator that reports a location that does not exist in the Blueprint (for
example a `slot` the widget never declared, or a node that is not part of this
Blueprint) is an implementation bug and throws a `TypeError` instead of
producing a diagnostic.

`.structure()` is available to every plugin, so a widget with no slots can
validate its own placement:

<!-- sample: structure run -->
```ts
import type { WidgetChild } from '@deviltea/widget-core'
import { createWidgetPlugin, createWidgetSystem } from '@deviltea/widget-core'

interface ContainerInterfaces {
	slots: { header: WidgetChild, content: WidgetChild }
}
interface LeafInterfaces {
	state: { text: string }
}

const containerPlugin = createWidgetPlugin('container')
	.description('A container with a header.')
	.interfaces<ContainerInterfaces>()
	.slots({
		header: {
			description: 'At most one widget, shown above the content.',
			// Slot-level: `widget`, `slot`, `children`, `blueprint` and the collector.
			validateStructure: ({ children, addDiagnostic }) => {
				if (children.length > 1)
					addDiagnostic({ message: 'header accepts at most one widget', index: 1 })
			},
		},
		content: { description: 'The widgets the container lays out.' },
	})
	// Plugin-level: `widget`, `blueprint` and the collector; may target a slot or a slot child.
	.structure(({ widget, addDiagnostic }) => {
		if (widget.slots.header.length === 0 && widget.slots.content.length === 0)
			addDiagnostic({ message: 'a container must not be empty', reason: 'empty-container' })
	})
	.done()

const leafPlugin = createWidgetPlugin('leaf')
	.description('A line of text that is never the root.')
	.interfaces<LeafInterfaces>()
	// Available to every plugin, even one without slots: a leaf validates its own placement.
	.structure(({ widget, blueprint, addDiagnostic }) => {
		if (blueprint.getParent(widget) === null)
			addDiagnostic({ message: 'a leaf cannot be the root', reason: 'leaf-at-root' })
	})
	.state(state => state.text({
		description: 'The text shown.',
		validate: (input): input is string => typeof input === 'string',
		default: () => '',
	}))
	.done()

const system = createWidgetSystem({
	plugins: [containerPlugin, leafPlugin],
	// System-level: runs last; reports against a location that exists in the Blueprint.
	validateStructure: ({ blueprint, addDiagnostic }) => {
		if (blueprint.root.resolved && blueprint.root.type !== 'container')
			addDiagnostic({ message: 'the root must be a container', location: { type: 'widget', node: blueprint.root } })
	},
})

const blueprint = system.createBlueprint({
	id: 'box',
	type: 'container',
	slots: { header: [{ id: 'a', type: 'leaf' }, { id: 'b', type: 'leaf' }] },
})
console.log(blueprint.status)
for (const diagnostic of blueprint.diagnostics)
	console.log(diagnostic.code, diagnostic.location.type, 'reason' in diagnostic ? diagnostic.reason : undefined)

const rootLeaf = system.createBlueprint({ id: 'solo', type: 'leaf' })
console.log(rootLeaf.diagnostics.map(d => [d.code, 'reason' in d ? d.reason : undefined]))
```

### Diagnostic reasons and details

Every diagnostic a plugin callback reports through `addDiagnostic` may carry a
machine-readable `reason` and, with it, a `details` payload. Declare the
reasons a plugin reports in `Interfaces['reasons']`: each key is a reason, and
each value is the type of its `details` (`void` when it has none).

<!-- sample: reasons run -->
```ts
import { createWidgetPlugin, createWidgetSystem } from '@deviltea/widget-core'

interface GaugeInterfaces {
	state: { level: number }
	reasons: {
		'not-a-number': void
		'too-large': { max: number, received: number }
	}
}

const gaugePlugin = createWidgetPlugin('gauge')
	.description('A level from 0 to 100.')
	.interfaces<GaugeInterfaces>()
	.state(state => state.level({
		description: 'The level: a number, at most 100.',
		validate: (input, ctx): input is number => {
			if (typeof input !== 'number') {
				ctx.addDiagnostic({ message: 'The level must be a number.', reason: 'not-a-number' })
				return false
			}
			if (input > 100) {
				ctx.addDiagnostic({ message: 'The level is too large.', reason: 'too-large', details: { max: 100, received: input } })
				return false
			}
			return true
		},
		default: () => 0,
	}))
	// One docs entry per reason; `details` documents a payload that is not `void`.
	.reasons({
		'not-a-number': { description: 'The value is not a number.' },
		'too-large': {
			description: 'The value is above the gauge\'s maximum.',
			details: {
				fields: {
					max: { description: 'The largest accepted value.' },
					received: { description: 'The value that was rejected.' },
				},
			},
		},
	})
	.done()

const blueprint = createWidgetSystem({ plugins: [gaugePlugin] })
	.createBlueprint({ id: 'gauge-1', type: 'gauge' })
if (blueprint.status !== 'valid')
	throw new Error('invalid')
const gauge = blueprint.createRuntime()
	.getWidget('gauge-1')
if (gauge === null)
	throw new Error('missing widget')

const result = gauge.state.level.set(250)
if (!result.ok) {
	const diagnostic = result.failure.diagnostics[0]
	console.log(diagnostic.code, diagnostic.reason) // invalid-state-value too-large
	console.log(diagnostic.details) // { max: 100, received: 250 }
}
```

- With `reasons` declared, `reason` must be one of its keys (or be omitted),
  and `details` is that reason's payload: required when the payload type is
  not `void`, a type error when it is `void`, and a type error without a
  `reason`. This holds for every collector a plugin owns: `config.validate`,
  State `validate`, `validateArgs`, `compute`, `execute`, and the slot-level
  and plugin-level `validateStructure`.
- Without a `reasons` declaration, `reason` stays any `string` and `details`
  any JSON value. The System-level `validateStructure` belongs to no plugin
  and is always typed this way.
- `details` must be a JSON value, whatever the types say. `addDiagnostic`
  throws a `TypeError` for anything else (a function, `NaN`, a `Date`, a
  cycle, a nested `undefined`): a contract violation, not a diagnostic. A
  payload type that is not JSON is also rejected at `.interfaces()`.
- The diagnostic carries `details` unchanged and by reference, in the
  Blueprint (`invalid-widget-config`, `invalid-widget-structure`), in the
  Runtime (`invalid-state-value`, `invalid-property-result`,
  `invalid-method-arguments`, `invalid-method-result`) and through inspection,
  which exposes the same diagnostic objects. The field is absent when no
  `details` was reported. Do not mutate a payload after reporting it.
- `reasons` is not a capability: its `.reasons()` phase records docs only, and it is not
  listed by `plugin.capabilities`, the catalog or inspection. Like every other
  section, it is documented in the builder: `.reasons()` is required when
  `reasons` is declared and takes one entry per reason, `{ description, details }`.
  `details` is the field docs of the payload, required when the payload is not
  `void` and a type error when it is.
- For a helper that reports on a plugin's behalf, `WidgetReasonsOf<Interfaces>`
  is the declared record (`never` without `reasons`),
  `WidgetReasonKeyOf<Interfaces>` its keys, and
  `DiagnosticReasonFields<Interfaces>` the `reason` / `details` pair of an
  `addDiagnostic` input under the rules above.

### State

```ts
createWidgetPlugin('counter')
	.description('A counter that grows by a configurable step.')
	.interfaces<CounterInterfaces>()
	.state(state =>
		state.count({
			description: 'The current count; starts at 0.',
			validate: (input): input is number => typeof input === 'number',
			default: () => 0,
		}),
	)
```

- `description` is required. When the value type has inner fields, the
  definition also takes their field docs beside it: `fields` for an object,
  `items` for an array whose element has fields, `values` for such a
  dictionary, or `ref` to shared type docs (see
  [Documentation in the builder](#documentation-in-the-builder)). A
  `lines: readonly { sku: string, quantity: number }[]` member takes
  `items: { fields: { sku: { description: … }, quantity: { description: … } } }`.
- `validate` is the authoritative predicate for every candidate: initial
  defaults, `runtime.loadState()`, and every `RuntimeState.set()` call.
- `default` is optional; when absent, state starts as `null` until a
  successful write. Its declared return type is not runtime authority — the
  produced value is still run through `validate`.
- `validate` receives a diagnostic collector (and the resolved `config` when the
  plugin has config); `default` receives only the resolved `config`.
- A schema library can supply the predicate through a small wrapper; see
  [Using a schema library](#using-a-schema-library-zod-valibot-arktype).
- `authorWritable` is passive authoring metadata that Core does not enforce
  (see [Member declaration facts](#member-declaration-facts-and-value-contracts)).

State values are immutable by contract. Change detection compares by identity
(`!==`), so a write that stores the same reference notifies nobody: mutating an
object or array in place and then calling `set()` with that same object
changes what `get()` returns but notifies no subscriber and recomputes no
dependent Property. Always `set()` a new value (`set({ ...value, n: 1 })`,
`set([...items, item])`). `resetState()` restores the captured initialization
outcome — the same value reference the member started with — so a value that was
mutated in place is *not* restored to what it looked like at creation. Core
does not freeze values written through `state.set`.

### Properties

```ts
createWidgetPlugin('counter')
	.description('A counter that grows by a configurable step.')
	.interfaces<CounterInterfaces>()
	.properties(properties =>
		properties.doubled({
			description: 'Twice the count.',
			registerDeps: ({ dep }) => ({
				count: dep.self.state.get('count'),
			}),
			compute: ({ deps }) => {
				const count = deps.count()
				return (count.ok ? count.value ?? 0 : 0) * 2
			},
		}),
	)
```

- `description` is required, with the field docs of the value type when it
  has inner fields, exactly as for [State](#state).
- `registerDeps` is optional and runs at compile time, never per runtime
  evaluation. It must be deterministic, and a compile may reuse its result from
  an earlier Blueprint (see [When `registerDeps` runs](#when-registerdeps-runs)).
- `registerDeps` receives `widget` (this widget's compile-time node view),
  `blueprint` (the read-only compile view of the whole tree), `dep` (the
  builder), and the resolved `config` when the plugin has config. Because it
  can walk the tree, it is where a widget aggregates its children: the
  `panel` in the [Quick start](#quick-start) reads
  `blueprint.getChildrenAt(widget, 'content')` and registers one
  `dep.widget(child.id).state.get('count')` dependency per child. `registerDeps`
  has no diagnostic collector and no runtime values.
- `compute` receives the materialized `deps` (executed dependency callables),
  `widget` (this widget's resolved Blueprint node), `blueprint` (a read-only
  view of the valid Blueprint: `root`, `getWidget`, `getParent`, `getLocation`,
  `getChildren`, `getChildrenAt`), the diagnostic collector (`addDiagnostic`,
  `hasAnyDiagnostic`), and the resolved `config` when the plugin has config.
- A property's dependency grammar has no `state.set` at the type level —
  properties cannot write state, directly or transitively. At runtime a
  Property can never write State either: a setter retained from a Method does
  not work while a Property is evaluating (see
  [Callback context lifetime](#callback-context-lifetime)). A `compute` that
  writes through a Runtime it holds by closure is not supported (see
  [When Property inspection listeners run](#when-property-inspection-listeners-run)).
- A Property may declare a dependency on a Method only if that Method is
  read-only: it neither writes State nor emits an Event, itself or through the
  Methods it invokes. Otherwise the Blueprint is `invalid` (see
  [Methods](#methods)), so evaluating a Property through its declared
  dependencies never emits an Event.
- `valueContract` may be attached to a Property; see
  [Member declaration facts](#member-declaration-facts-and-value-contracts).
- A Property's completed result is typed exactly as declared (`T`, not
  `T | null`).

### Methods

```ts
createWidgetPlugin('counter')
	.description('A counter that grows by a configurable step.')
	.interfaces<CounterInterfaces>()
	.methods(methods =>
		methods
			.increment({
				description: 'Adds the configured step to the count.',
				returns: { description: 'The new count.' },
				validateArgs: (args): args is [] => args.length === 0,
				registerDeps: ({ dep }) => ({
					count: dep.self.state.get('count'),
					setCount: dep.self.state.set('count'),
				}),
				emits: ['changed'],
				execute: ({ config, deps, emit }) => {
					const current = deps.count()
					const value = (current.ok ? current.value ?? 0 : 0) + config.step
					deps.setCount(value)
					emit.changed(value)
					return value
				},
			})
			.reset({
				description: 'Sets the count back to 0.',
				validateArgs: (args): args is [] => args.length === 0,
				registerDeps: ({ dep }) => ({ setCount: dep.self.state.set('count') }),
				execute: ({ deps }) => { deps.setCount(0) },
			}),
	)
```

- A Method's docs are `description`, `params` and `returns`. `params` has one
  entry per parameter, by position (the labels of a parameter tuple are not
  visible to the type system), each a description plus the field docs of the
  parameter's type; it may be left out when the Method takes no parameter, and
  a rest parameter needs at least one entry (none when its type is a union of
  tuples that has an empty one). `returns` documents the result the
  same way; it is required unless the Method returns no value (`void`,
  `undefined`, `void | undefined`, `never`), where it is not written. A method
  declared as `add: (step: number) => number` takes
  `params: [{ description: 'How much to add.' }]` and
  `returns: { description: 'The new count.' }`.
- `validateArgs` is required for every method, including zero-argument
  methods (`args is []`), and is the authoritative boundary for the
  invocation's arguments. A method declared as `add: (step: number) => number`
  would use `validateArgs: (args): args is [number] => args.length === 1 &&
  typeof args[0] === 'number'` and read `args: [step]` in `execute`. A tuple
  schema from a schema library can supply it; see
  [Using a schema library](#using-a-schema-library-zod-valibot-arktype).
- `execute` receives `args`, `widget`, `blueprint` (as for `compute`), `deps`,
  the diagnostic collector, the resolved `config` when the plugin has config,
  and `emit` when the plugin declares events. `validateArgs` receives a
  diagnostic collector and the resolved `config` when the plugin has config.
- `emits` is an optional array of the Event names this Method may emit, for
  example `emits: ['changed']`. Only an Event listed there is a member of the
  `emit` the Method's `execute` receives, with its declared argument tuple; any
  other Event is a type error (`emit.cleared()` when `cleared` is not listed),
  and a name that is not an Event of the plugin is a type error in `emits`
  itself. A Method without `emits`, or with `emits: []`, emits nothing, and
  its `emit` has no own members. At run time the name of an Event of the
  plugin is still present on it (`'changed' in emit` is `true`) and calling it
  throws a `TypeError`, so do not write `emit.changed?.()` expecting a no-op.
  A plugin without an events capability has no `emit`, and a non-empty `emits`
  is rejected there (`emits: []` is accepted). `emits` is required in the type
  of a definition whenever its `emit` has members: a standalone
  `WidgetMethodDefinition` with a fifth type argument, or an `execute` whose
  context parameter is annotated with the Events, must also write `emits`; an annotated context takes the Events as its trailing
  type argument (`WidgetMethodExecuteContext<Interfaces, Name, Deps, 'changed'>`),
  and without it `emit` has no members.
  Write `emits` as a literal array: a variable typed as an array of every Event
  name gives `emit` every Event, while the list the runtime checks may be
  narrower. Each Method declares its own Events: a
  Method that emits only through another Method it invokes declares nothing,
  because the emit belongs to the invoked Method. The Events are those of the
  Method's own widget; a Method cannot emit an Event of another widget.
- A Method that emits, itself or through the Methods it invokes, is not
  read-only, exactly like a Method that writes State. A Property that declares a
  dependency on such a Method is rejected when the Blueprint is compiled: the
  Blueprint is `invalid` and carries a `property-dependency-has-side-effects`
  diagnostic on the Property (see [Diagnostics](#diagnostics)).
  A Method may still invoke an emitting Method, and so may the host. The rule
  covers a Property's declared dependencies only: a `compute` that closes over a
  host widget handle and calls one of its Methods, or over an emitter from
  [`@deviltea/widget-core/integration`](#renderer-adapter-integration), is not
  stopped and does emit during the evaluation.
- The `emits` list is validated when the plugin is built. A value that is not an
  array of strings (including an array with a hole) throws a `TypeError` from the
  member call inside `.methods(...)`, naming the plugin and the Method but no
  Event. An entry that is not an Event of the plugin's `events` section
  (declared after the Methods), or a name listed twice, throws a `TypeError` from
  `done()` that names the plugin, the Method and the Event. The list is captured
  by value.
- Untyped code (JavaScript, a cast) that emits an Event the running Method did
  not declare gets a `TypeError` naming the Method and the Event, and nothing is
  delivered: no listener runs and no inspection occurrence is published. A
  callable for an Event the Method did not declare always throws a `TypeError`
  and never delivers, before and after disposal; it does not throw
  `WidgetSystemRuntimeDisposedError`. When the running Method did declare that
  Event, the callable cannot be its own, so the error is the closed-callable
  `TypeError` and does not name the running Method.
- A Method's success value is typed exactly as declared (`T`, never
  `T | null`); a `void` Method returns `{ ok: true, value: undefined }`, typed
  `ExecutionResult<void, …>`, so there is nothing meaningful to read from it.
  An `execute` written into the builder that returns a thenable (an `async`
  function, or anything with a callable `then`) is a compile-time error even
  when the Method is declared to return `void` or `unknown`, while any
  synchronous value — an `unknown`-typed dependency read included — type-checks.
  A standalone `WidgetMethodDefinition` annotation cannot see the function's own
  return type, so there only the runtime guard rejects a thenable. Async work is
  not part of Core (see [Async work](#async-work)).
- Method dependency registration never binds invocation arguments — a
  registered `methods.invoke('name')` dependency is a callable that accepts
  runtime arguments when the consumer calls it, validated by the *target*
  method's own `validateArgs`.
- Unlike properties, a method's dependency grammar includes `state.set`.

### Watchers

A watcher is a Method that a dependency change runs instead of a caller. It is for a State that the user may edit
and that must also follow something else: an answer that goes back to its default when its field is hidden, or a
value that is filled in when another answer selects a rule. A Property cannot do that, because the user edits the
result.

<!-- sample: watchers run -->
```ts
import { createWidgetPlugin, createWidgetSystem } from '@deviltea/widget-core'

interface ShippingInterfaces {
	state: { country: string, carrier: string }
	properties: { suggested: string }
	watchers: { suggestCarrier: void }
	events: { carrierSuggested: [carrier: string] }
}

const isString = (input: unknown): input is string => typeof input === 'string'

const shippingPlugin = createWidgetPlugin('shipping')
	.description('Where an order goes, and who takes it there.')
	.interfaces<ShippingInterfaces>()
	.state(state => state
		.country({ description: 'The country code.', validate: isString, default: () => 'TW' })
		.carrier({ description: 'The carrier. The user may choose another one.', validate: isString }))
	.properties(properties => properties.suggested({
		description: 'The usual carrier for the country.',
		registerDeps: ({ dep }) => ({ country: dep.self.state.get('country') }),
		compute: ({ deps }) => {
			const country = deps.country()
			return country.ok && country.value === 'TW' ? 'post' : 'courier'
		},
	}))
	.watchers(watchers => watchers.suggestCarrier({
		description: 'Fills in the usual carrier when the country asks for another one.',
		registerDeps: ({ dep }) => ({
			suggested: dep.self.properties.get('suggested'),
			setCarrier: dep.self.state.set('carrier'),
		}),
		on: ({ deps }) => [deps.suggested],
		immediate: true,
		emits: ['carrierSuggested'],
		execute: ({ deps, emit }) => {
			const suggested = deps.suggested()
			if (!suggested.ok)
				return
			deps.setCarrier(suggested.value)
			emit.carrierSuggested(suggested.value)
		},
	}))
	.events({ carrierSuggested: { description: 'The carrier was filled in.', payload: [{ description: 'The carrier.' }] } })
	.done()

const blueprint = createWidgetSystem({ plugins: [shippingPlugin] })
	.createBlueprint({ id: 'shipping', type: 'shipping' })
if (blueprint.status !== 'valid')
	throw new Error('invalid')
const runtime = blueprint.createRuntime()
const { state } = runtime.getWidget('shipping')!

console.log(state.carrier.get()) // post

// The user chooses another carrier, and it stays while the suggestion is the same.
state.carrier.set('pigeon')
state.country.set('TW')
console.log(state.carrier.get()) // pigeon

// Another suggestion replaces it, before `set()` returns.
state.country.set('JP')
console.log(state.carrier.get()) // courier
```

- `Interfaces['watchers']` is a record of names, each with the type `void`. The phase `.watchers()` comes after
  `.methods()` and before `.events()`. A watcher cannot be called or subscribed to, and nothing can depend on it:
  what it does shows in the State it writes and the Events it emits.
- `registerDeps` has the grammar of a Method's. `on` receives what it returned and picks the State and Property
  reads that trigger the watcher: a non-empty array, whose elements may also be objects or arrays of such reads.
  What `on` does not pick can be read in `execute` and does not trigger.
- `on` runs once, when the Blueprint is compiled. It names a dependency (`deps.suggested`) and does not read its
  value: `deps.suggested()` is a type error there. Returning anything that `registerDeps` did not return throws a
  `TypeError` when the Blueprint is compiled.
- Write the fields in the order `registerDeps`, `on`, `execute`. TypeScript infers `deps` in that order.
- `execute` receives what a Method's does, without `args`, and is synchronous. `emits` works as for a Method.
- With `immediate: true` the watcher also runs once when the Runtime is created.

**What the compiler checks.** The writes of a watcher are every State it sets, itself or through the Methods it
invokes. A Method that writes in one branch only counts as writing.

- Two watchers must not write the same State (`watcher-write-conflict`). Hosts and Methods may still write it.
- What a watcher writes must not reach its own `on`, and watchers must not depend on each other in a cycle
  (`watcher-cycle`). A watcher that reads what another one writes, in `on` or not, runs after it.

The rules hold for the whole Blueprint, so two plugins that are each fine can be invalid together. The message and
the `cycle` field of a `watcher-cycle` diagnostic list the steps of the cycle:

<!-- sample: watcher-cycle run -->
```ts
import { createWidgetPlugin, createWidgetSystem, undocumented } from '@deviltea/widget-core'

interface PriceInterfaces {
	state: { net: number, gross: number }
	watchers: { fillGross: void, fillNet: void }
}

const isNumber = (input: unknown): input is number => typeof input === 'number'

const pricePlugin = createWidgetPlugin('price')
	.description(undocumented)
	.interfaces<PriceInterfaces>()
	.state(state => state
		.net({ description: undocumented, validate: isNumber })
		.gross({ description: undocumented, validate: isNumber }))
	.watchers(watchers => watchers
		.fillGross({
			description: undocumented,
			registerDeps: ({ dep }) => ({ net: dep.self.state.get('net'), setGross: dep.self.state.set('gross') }),
			on: ({ deps }) => [deps.net],
			execute: () => {},
		})
		.fillNet({
			description: undocumented,
			registerDeps: ({ dep }) => ({ gross: dep.self.state.get('gross'), setNet: dep.self.state.set('net') }),
			on: ({ deps }) => [deps.gross],
			execute: () => {},
		}))
	.done()

const blueprint = createWidgetSystem({ plugins: [pricePlugin] })
	.createBlueprint({ id: 'price', type: 'price' })
for (const diagnostic of blueprint.diagnostics) {
	if (diagnostic.code === 'watcher-cycle')
		console.log(diagnostic.location.name, diagnostic.cycle.map(step => `${step.reader.name} reads ${step.state.key}, written by ${step.writer.name}`))
}
// fillGross [ 'fillGross reads net, written by fillNet', 'fillNet reads gross, written by fillGross' ]
// fillNet [ 'fillGross reads net, written by fillNet', 'fillNet reads gross, written by fillGross' ]
```

Two values that update each other, as here, cannot be two watchers. Write one Method per edit (`setNet`, `setGross`)
that sets both States: only the caller knows which of the two the user edited.

**When they run.** Core looks at the watchers when the outermost host operation (`set()`, a Method, `loadState()`
without [`ignoreWatchers`](#loading-complete-values-ignorewatchers), `widget.resetState()`) has done its writes. It goes through them once, in the order of their dependencies, and runs
each one whose `on` differs from the values it had last. State and Property subscribers are notified after that, so
neither they nor a `get()` after the operation see a Runtime that is partly settled.

- The writes of one Method are compared once, when the Method ends. A Method that reads a State it does not write
  itself still sees the value from before the watchers.
- Values are compared with `===`, and `NaN` equals itself. A Property that returns a new object at every evaluation
  therefore triggers at every evaluation. To write a State and come back to the value before within one operation
  triggers nothing, unless `on` reads it through such a Property.
- The Properties in `on` are evaluated when the Runtime is created, when a State they depend on is written and at
  `runtime.resetState()`, subscribed or not.
- Every change counts, also one the user did not mean yet. A number field that writes at every keystroke goes through
  1 on its way to 15, so a watcher on a threshold of that number runs twice and replaces what the user had chosen.
  Watch a value that has no steps in between (a switch, a selection), or write the field when the user leaves it.
- An Event of a watcher is delivered when all the watchers are done, before the State and Property subscribers. An
  Event that a Method emits itself is delivered at once, as always, and so before the watchers run.
- A State inspection listener runs while the watchers do. When it writes State, the watchers are looked at once
  more, at most 100 times in one operation; then a `RangeError` is reported like an exception of a listener.

**When one throws.** Nobody called the watcher, so the exception does not reach the host's call. It is isolated (see
[Receiving isolated errors](#receiving-isolated-errors)), the writes it had made stay, and the other watchers run. A
Property in `on` that fails counts as one value, "failed": going from a success to a failure or back triggers, and a
second failure does not. When a Method of the host throws half way, the watchers run for what it had written, and
the host receives that exception; an endless Event loop that the watchers start then is reported, not thrown. An exception of an `immediate` watcher during creation leaves `createRuntime()`.

### Dependency grammar

`registerDeps` receives a `dep` builder. Its return value (`RegisteredDeps`)
may be an arbitrary readonly object/array/tuple whose leaves are dependency
expressions — the container shape is free organization, not a static data
transport. `compute` or `execute` receives the same shape in plain objects and
arrays, whatever classes the returned containers were instances of. It is the
same object in every run, so do not edit it.

| Target | Existence | Typing | `.optional()` |
|---|---|---|---|
| `dep.self` | guaranteed | precise, capability-aware for the current plugin | not applicable |
| `dep.root` | guaranteed | unknown (refine with `.validate()`) | not applicable |
| `dep.parent` | may be absent | unknown | available at the target stage |
| `dep.widget(id)` | may be absent | unknown | available at the target stage |
| `slot(name)[index]` | guaranteed | by the slot's expectation (see below) | not applicable |

Operations available per target, by consumer:

| Operation | Property consumer | Method or watcher consumer |
|---|---|---|
| `state.get(key)` | yes | yes |
| `state.set(key)` | no (not on the type surface) | yes |
| `properties.get(name)` | yes | yes |
| `methods.invoke(name)` | yes, only if the target method is transitively read-only: it neither writes State nor emits an Event, itself or through the Methods it invokes | yes |

```ts
dep.parent
	.optional()
	.properties.get('label')
	.validate((value): value is string => typeof value === 'string')
```

- `.optional()` only changes target *existence*; it never suppresses
  ambiguity, an unresolved target, a missing capability/member, a refinement
  failure, or a target operation failure.
- When an optional target is absent at runtime: `state.get` / `property.get`
  / `method.invoke` succeed with `null` (skipping `.validate()` entirely),
  and `state.set` is a silent no-op that still succeeds with the original
  candidate — never `T | null`.
- `.validate()` is available only on readable leaves (`state.get`,
  `property.get`, `method.invoke`'s return value), is pure and repeatable,
  and only narrows; it is never available on `state.set` or on method
  invocation arguments.
- Reads/invokes materialize as zero/variadic-argument callables returning an
  `ExecutionResult`; a target's own failure is wrapped one-to-one into a
  consumer-local `dependency-target-failed` / `dependency-value-rejected`
  diagnostic rather than exposed as the target's own diagnostic type.
- A State or Property read with `.validate()` in `registerDeps` can be picked by a watcher's `on`. The value
  before the refinement is what triggers.
- Only Method and Property results are frozen. The result of `state.set` and the
  results of dependency callables are fresh per call and are not frozen.

#### When `registerDeps` runs {#when-registerdeps-runs}

`registerDeps` of a Property, a Method or a watcher runs at compile time, never
during a runtime evaluation. It must be a deterministic function of what it
reads through its context (`widget`, `blueprint`, `slot`, `config` and `dep`),
and it must have no side effects.

- When Core compiles a Blueprint from an earlier one, it may reuse a Property's or
  a Method's earlier result instead of calling `registerDeps` again. It does so only when
  the member's plugin, the node's resolved config and every fact the call read
  through `widget`, `blueprint` and `slot` are unchanged since that call. The
  config's `resolve` is pure, so an unchanged raw config that `validate` still
  accepts (or still rejects) counts as an unchanged resolved config; Core does
  not compare the resolved values.
- So do not count the calls, and do not keep state from one call to the next.
  `registerDeps` is called at least once for every member of a Blueprint that is
  compiled without an earlier one, such as the first compile of a source.
- When a fact that a call read changes, the new Blueprint may register a
  different dependency graph.
- A watcher's `registerDeps` and `on` run once per Blueprint.
- A [`WidgetDocument`](#widgetdocument-and-sourcepatch) reuses results. After
  a patch it skips the call of a Property or Method when the patch changed neither its
  node's source subtree nor anything the call read through `blueprint`
  (`getWidget`, `getParent`, `getLocation`). A patch changes the source of
  every widget on the path to what it edits, so the root's members always run
  again, and it makes new objects for a widget that it moves or copies. These run
  again on every patch:
  - a call that read `blueprint.root`, or named a widget by something other
    than its source object (an id that is no string, a child that is no object),
    or read more than about 50 locations, or 100 widgets or parents;
  - a call whose result holds a refinement (`validate`), which can read the
    context after the call;
  - every call, while one object stands for two widgets in the source, or a
    widget sits deeper than the JSON depth limit, and on the patch after;
  - every call, when `validate` accepts a config that the patch did not touch and
    that it rejected before, or the reverse, or when the source of a widget that
    the patch did not touch answers new objects for its children, as some Proxies
    do.

  `system.createBlueprint`, `createBlueprintFromJson` and
  `blueprint.recompile` always call it.

#### Depending on slot children: `slot(name)`

A container usually cannot know the ids of its children statically. The
`registerDeps` context of a plugin with a slots capability therefore has
`slot(name)`, next to `dep`: the resolved children of the widget's own slot
`name`, in Blueprint order, each as a dependency target.

<!-- sample: slot-deps after -->
```ts
import type { WidgetContract } from '@deviltea/widget-core'
import { createWidgetPlugin } from '@deviltea/widget-core'

interface WizardInterfaces {
	slots: {
		steps: WidgetContract<{ properties: { title: string, complete: boolean } }>
	}
	properties: { titles: readonly string[] }
}

export const wizardPlugin = createWidgetPlugin('wizard')
	.description('A wizard that walks through its steps in order.')
	.interfaces<WizardInterfaces>()
	.slots({ steps: { description: 'The steps, in order.' } })
	.properties(properties => properties.titles({
		description: 'The title of each step, in order; empty for a step whose title failed.',
		// One read per step, in the order the steps were authored.
		registerDeps: ({ slot }) => slot('steps')
			.map(step => step.properties.get('title')),
		compute: ({ deps }) => deps.map((read) => {
			const title = read()
			return title.ok ? title.value : ''
		}),
	}))
	.done()
```

- It is sugar over `dep.widget(child.id)`, not a new target kind: the
  resulting dependency reference has the target
  `{ type: 'widget', widgetId, optional: false }`, and it resolves, fails and
  is inspected like any other `dep.widget` dependency.
- A child that did not resolve (for example an unknown plugin type) has no
  widget to depend on and is left out. A slot name the plugin does not declare
  is a type error, and a `TypeError` at compile time for untyped code.
- Typing follows the slot's expectation. A `WidgetContract` types the sections
  it declares like `dep.self` (a State read is `T | null`, and `state.set` is
  available to Method consumers only); the sections it leaves out, and every
  section of a `WidgetChild` slot, keep the unknown grammar. A slot that
  expects a plain union of plugin types gives untyped reads (the unknown
  grammar, as with `dep.widget(id)`): a plugin cannot see the interfaces of the
  plugins a System registers under those names. To have both, name the types
  in the contract, `WidgetContract<Shape, 'notice' | 'link'>`: the reads are
  typed by `Shape`, and `createWidgetSystem` checks every named plugin against
  it.
- The types are the declaration's word only. Nothing checks at run time that a
  child has the expected member or that its value has the expected type, so
  `.validate()` stays available on every read; a child without the member is
  an ordinary `missing-dependency-capability` / `missing-dependency-member`
  diagnostic. Enforce the expectation in `validateStructure` when the
  container requires it.
- The types are exported for code that passes a target around:
  `WidgetRegisterDepsSlotContext<Interfaces, Consumer>` is `slot` itself,
  `SlotChildDependencyTarget<Expected, Consumer>` one child's target, and
  `ContractDependencyTarget<Shape, Consumer>` the target a contract types.

### Callback context lifetime

Every semantic callback runs synchronously, and everything its context hands it
is valid only for that call:

- `addDiagnostic` / `hasAnyDiagnostic` throw a `TypeError` when called after
  the callback returned or threw (the operation's diagnostics are already
  final).
- The dependency callables in `deps` and the `emit` callables of a Method or a watcher are
  valid only while **their own callback is the innermost running callback**: a
  Method's `emit` belongs to that Method, not to its widget, so it does not
  work while a different Method of the same widget runs either, even one that
  declares the same Event.
  Called any other time — after the callback returned or threw, from a
  `setTimeout` or promise continuation, or from a different callback running
  inside it — they throw a `TypeError` and do nothing. After the Runtime is
  disposed they throw `WidgetSystemRuntimeDisposedError` instead, except an
  `emit` callable for an Event the Method did not declare, which is always a
  `TypeError` (see [Methods](#methods)).
- Code that is not such a callback never counts as one, even while it runs
  inside one. While an external listener (State, Property, diagnostics, Event,
  `WidgetDocument` or inspection) or a plugin callback that receives no
  dependency callables (`validate`, `validateArgs`, `default`, a dependency
  `.validate()` refinement, config and structure callbacks) runs, no callback is
  open, so a callable retained from the Method that triggered it throws. The
  Method's own callables work again once that code has returned or thrown.

Consequences, stated plainly:

- A dependency callable you retained (in a closure, a variable, a timer) does
  not work later. Nothing asynchronous can call `deps.*` or `emit.*`.
- In an `async` function only the part that runs synchronously before the
  first `await` is inside the callback; the tail after an `await` cannot write
  State, invoke Methods, or emit Events.
- A Property can never write State, even through a setter that a Method
  retained: while a Property computes it is the innermost callback, so the
  Method's setter is rejected.
- An Event listener notified by a Method's `emit`, or a State `validate` run by
  the Method's own write, cannot use that Method's `deps` or `emit` either.

One case is not detected: the check compares members, not invocations, so a
callable a Method retained from an earlier invocation still works while a later
invocation of the same Method is running. Do not rely on it.

To do work later, return from the callback and perform the later step from the
host through the public Runtime surface (see [Async work](#async-work)).

### The System

`createWidgetSystem({ plugins, validateStructure? })` returns an immutable
`WidgetSystem` with these members:

| Member | Meaning |
|---|---|
| `system.plugins` | the registered plugin tuple (frozen); it defines the System's TypeScript universe |
| `system.validateStructure` | the system-level structural validator, or `null` (see [Structure validation](#structure-validation)) |
| `system.catalog` | passive projection of the registered widget types (`type`, `capabilities`, and `slots`: the declared slot names in declaration order, `null` without the capability); contains no prose, schema, Blueprint or Runtime state |
| `system.getPlugin(type)` | the registered plugin of that `type`, or `null` when none is registered |
| `system.createBlueprint(source)` / `system.createBlueprintFromJson(text)` | the compilation boundary (see [Compiling a blueprint](#compiling-a-blueprint)) |

`getPlugin` returns `null` (never `undefined`) for an unregistered type. On a
precisely typed System, a literal that names a registered type returns exactly
that plugin type; a type that is not registered is a compile-time error for a
literal, and a broad `string` (or a loosely typed `WidgetSystem`) returns
`AnyWidgetPlugin | null`.

### Plugin registration errors

Plugins, Blueprints, and Runtimes are recognized by brands private to one loaded
`@deviltea/widget-core` module instance. An object produced by another module
instance (duplicate install, version skew, inlined copy) or a structural
look-alike is *foreign*. Core does not distinguish "another widget-core copy"
from "not a widget object"; provenance is capability separation, not a security
sandbox. This is why plugin and renderer libraries must declare
`@deviltea/widget-core` as a **peer dependency**, never a regular dependency:
exactly one copy of Core must exist in an application for its plugins, Systems
and Runtimes to recognize each other.

`createWidgetSystem` first checks the options, then validates the `plugins`
tuple in order, and throws `WidgetSystemConfigurationError` (exported from the
root) for the first problem, before any System exists:

| `code` | Meaning | Fields |
|---|---|---|
| `invalid-options` | `options` is not an object, `options.plugins` is not an array, or `options.validateStructure` is present but not a function | `pluginIndex`, `pluginType` and `firstPluginIndex` are all `null` |
| `foreign-plugin` | the entry was not completed by this module instance | `pluginIndex`, `pluginType` (the entry's `type` when a string, else `null`) |
| `duplicate-plugin-type` | the entry repeats an earlier plugin's `type` | `pluginIndex`, `pluginType`, `firstPluginIndex` |

The options check runs before any plugin entry is inspected, and provenance is
checked before the duplicate check. `pluginIndex` is `number | null` (`null`
only for `invalid-options`), and `firstPluginIndex` is `null` for every code
except `duplicate-plugin-type`.

<!-- sample: registration-errors run -->
```ts
import { createWidgetPlugin, createWidgetSystem, WidgetSystemConfigurationError } from '@deviltea/widget-core'

const plugin = createWidgetPlugin('note')
	.description('A note.')
	.interfaces<Record<never, never>>()
	.done()

const system = createWidgetSystem({ plugins: [plugin] })
console.log(system.getPlugin('note') === plugin) // true
console.log((system as { getPlugin: (type: string) => unknown }).getPlugin('missing')) // null

for (const options of [
	{ plugins: [plugin, plugin] }, // duplicate-plugin-type
	{ plugins: [{ type: 'look-alike' }] }, // foreign-plugin
	{ plugins: 'note' }, // invalid-options
]) {
	try {
		createWidgetSystem(options as never)
	}
	catch (error) {
		if (error instanceof WidgetSystemConfigurationError)
			console.log(error.code, error.pluginIndex, error.pluginType, error.firstPluginIndex)
	}
}
```

There is no boolean `isWidgetPlugin` guard; hosts validate a candidate adapter
export with `inspectPlugin(candidate)` (coded `foreign-plugin`) or through
`pluginIndex` at construction. Consumers discriminate by class and `code`; the
`message` is descriptive only. Reusing a code string across classes is
intentional.

## Compiling a blueprint

### Authored source

A widget tree is authored as nested JSON-domain objects. Each widget node has
exactly these recognized own keys:

| Key | Meaning |
|---|---|
| `id` | the widget's identity: a string, unique within the tree |
| `type` | the `type` of a registered plugin |
| `config` | the plugin's raw config (only for a plugin with a config capability) |
| `slots` | an object mapping a declared slot name to an array of child widget nodes (only for a plugin with a slots capability) |
| `meta` | the reserved extension key |

```json
{
	"id": "panel-1",
	"type": "panel",
	"slots": { "content": [{ "id": "counter-1", "type": "counter", "config": { "step": 2 } }] },
	"meta": { "label": "anything the host wants to keep" }
}
```

- Any **other** own key on a widget node (for example `"label"` or a typo such
  as `"slot"`) is reported as `unexpected-widget-field` with `path: [key]` and
  makes the Blueprint invalid. Extra fields are not silently preserved or
  ignored.
- `meta` is the one place for host-owned data. Its value may be any JSON value.
  Core preserves it in `source`, carries it through separated-source tooling,
  and never interprets it.
- An `id` is any string, including the empty string `''`; Core imposes no
  format. Ids only have to be unique: a repeated id is `duplicate-widget-id`
  (on every occurrence, with `related` pointing at the others), while
  `invalid-widget-id` means the `id` is missing or not a string.
- The typed form of a node is `WidgetSource<Plugins>` / `WidgetSourceFor`
  (`meta?: JsonValue` included). `createBlueprint` still takes `unknown`
  because the real input is untrusted data. A valid Blueprint's `source` is
  typed as the System's `WidgetSource`.
- For a source written in TypeScript, use `WidgetSourceOf<typeof system>`
  (`const source: WidgetSourceOf<typeof system> = { ... }`). It is the same
  node grammar with `config` typed per plugin `type` and, in addition, the
  children of each slot narrowed to what the slot expects: a slot that expects
  `'notice' | 'link'` accepts only those sources. This is an authoring aid
  only. `WidgetSource`, and so `blueprint.source`, does not narrow slot
  children, because Core never checks a slot expectation and a valid Blueprint
  may hold any registered type there. `WidgetSourceOf<typeof system>` is
  `WidgetTypedSource<Plugins>`; for a helper that builds part of a tree,
  `WidgetTypedSourceFor<Plugin, Plugins>` is one plugin's node and
  `WidgetSlotChildSource<Plugins, Expected>` one child of a slot that expects
  `Expected`.
- Authored source and `SourcePatch` operands may nest at most
  `MAX_JSON_DEPTH` (256, exported) containers deep. A widget node uses three
  containers per tree level (the node, `slots`, and the slot array), so that is
  roughly 85 levels of widgets. Deeper input is reported as
  `json-incompatible-value` with reason `max-depth-exceeded`, and the
  over-deep node as `invalid-widget-definition`; no entry point throws a
  `RangeError` for deep input, nor for wide input (a node with hundreds of
  thousands of unknown keys, or an array with as many invalid elements, yields
  one diagnostic per problem).
- `isJsonValue(value)` (exported from the root) is the type guard for the same
  JSON domain: finite numbers, strings, booleans, `null`, plain objects and
  dense arrays, within `MAX_JSON_DEPTH`, with no cycles. It answers at the first
  value outside the domain without inspecting the rest.

### Compilation boundary and recovery

```ts
const blueprint = system.createBlueprint(source) // source: unknown
```

The input is `unknown` on purpose — JSON-parsed or otherwise untrusted
document data is the real boundary. Compilation never throws merely because
the input is malformed; it always produces an inspectable Blueprint through
best-effort recovery, down to a recovered root.

When the source is JSON text, `system.createBlueprintFromJson(text)` is
equivalent to `system.createBlueprint(JSON.parse(text))`, including its
diagnostics, but cheaper: Core parsed the value itself, so it replaces the
full JSON-domain inspection with a scan for the only two ways a parsed value
can leave that domain — a number literal that overflows to `Infinity` (for
example `1e400`, diagnosed as `json-incompatible-value` / `non-finite-number`)
and nesting deeper than `MAX_JSON_DEPTH`. Invalid JSON text throws the
`SyntaxError` from `JSON.parse` unchanged. There is no option to skip the
inspection for an arbitrary value: `sourceJsonCompatible` is a proof, and
`createBlueprint` stays fail-closed for untrusted input.

A node becomes **resolved** once its `WidgetId`, plugin `type`, and a
matching registered plugin are all established. After that point, config,
slot, structure, or dependency errors keep the node resolved while the
Blueprint as a whole becomes invalid — only a genuinely unrecoverable
identity (missing/invalid id or type, unknown plugin type) produces an
**unresolved** node. An unresolved node still exposes best-effort hints:
`id: string | null` (the authored `id` when it is a string) and
`type: string | null` (the authored `type` when it is a string, even an
unknown one). That includes the node at which recovery stops because it is
nested too deep and a node that repeats an ancestor's object in a cycle. An
unresolved node with an `id` hint is found by `getWidget` and takes part in
`duplicate-widget-id` like any other node, except a cyclic repeat, which is the
same authored object as its ancestor and is not indexed again.

Navigation works on both valid and invalid Blueprints:

```ts
blueprint.root
blueprint.getWidget(id)
blueprint.getParent(node)
blueprint.getLocation(node)
blueprint.getSourcePath(node)
blueprint.getChildren(node)
blueprint.getChildrenAt(node, slot)
blueprint.diagnostics
```

`getChildren` / `getChildrenAt` walk the recovered *source* topology; a
resolved node's `.slots` field is the separate, complete *semantic* topology
(only declared slots, every declared slot present).

`getSourcePath(node)` returns the structured `SourcePath` of that node's object
inside `blueprint.source` (`[]` for the root, `['slots', 'content', 0]` for the
first child in `content`), or `null` for a node that does not belong to this
Blueprint. The path is usable verbatim as a `SourcePatch` path against the same
source, which is how a diagnostic's `location.node` becomes an edit (see
[Persisted documents](#persisted-documents)). That holds for every node that the
Blueprint materializes from JSON data, including the one recovery stops at for depth: a node
is recovered further only while it is nested inside fewer than `MAX_JSON_DEPTH`
containers, so no node's path has more than `MAX_JSON_DEPTH + 2` segments,
which is exactly the longest path a `SourcePatch` accepts. In a source built in
memory, a patch can only `add` at the path of a hole in a slot array, and does not
enter a class instance: replace a node above it instead. Blueprint inspection
nodes carry the same value as `sourcePath`.

### Diagnostics

Every diagnostic has top-level `code`, `location`, and `message` fields.
Variant-specific facts are direct fields; structured `path` and `related` are
not nested under a generic `source` object. Codes are stable lowercase
kebab-case values. A diagnostic's `code` is fixed where Core creates the
diagnostic and never depends on its `message`, which is not part of the
stable contract.

Blueprint diagnostics (`blueprint.diagnostics`, and `node.diagnostics` for the
node-owned ones):

| `code` | Reported when | Extra fields |
|---|---|---|
| `invalid-widget-definition` | the node is not a plain object, is cyclic, or is nested deeper than `MAX_JSON_DEPTH` | |
| `invalid-widget-id` | `id` is missing, not a string, or unreadable | `path` |
| `duplicate-widget-id` | another node has the same `id` (reported on every occurrence) | `path`, `related` |
| `invalid-widget-type` | `type` is missing or not a string | `path` |
| `unknown-widget-type` | `type` names no registered plugin | `path` |
| `unexpected-widget-field` | the node has an own key other than `id`, `type`, `config`, `slots`, `meta` | `path: [key]` |
| `unexpected-widget-config` | `config` is present but the plugin has no config capability | `path` |
| `invalid-widget-config` | `config.validate` returned `false` or reported a diagnostic, or the raw config could not be inspected safely | `path?`, `reason?`, `details?` |
| `invalid-widget-slots` | `slots` is not a plain object or could not be inspected safely | `path` |
| `unexpected-widget-slots` | `slots` is present but the plugin has no slots capability | `path` |
| `undeclared-widget-slot` | a slot key the plugin does not declare | `path: ['slots', name]` |
| `invalid-widget-slot` | a slot's value is not an array | `path: ['slots', name]` |
| `invalid-widget-structure` | a slot-level, plugin-level or system-level `validateStructure` reported a problem | `reason?`, `details?`, `related?` |
| `missing-dependency-target` | the target widget (for `dep.widget(id)` or `dep.parent`) does not exist and the dependency is not `.optional()` | `dependency`, `related?` |
| `unresolved-dependency-target` | the target exists but is an unresolved node | `dependency`, `related?` |
| `missing-dependency-capability` | the target has no such capability (state, properties, methods) | `dependency`, `related?` |
| `missing-dependency-member` | the target has the capability but no such member | `dependency`, `related?` |
| `ambiguous-dependency-target` | several nodes share the target id | `dependency`, `related` |
| `property-dependency-has-side-effects` | a Property depends on a Method that writes State or emits an Event, itself or through the Methods it invokes; one diagnostic per unique Property and Method pair (two dependencies of a Property on the same Method give one), and the message says which effect the Method has (it writes State, it emits an Event, or both); `related` is the Method the Property invokes | `dependency`, `related` |
| `property-evaluation-cycle` | a cycle of dependencies that contains a Property (reported on every Property of the cycle; `related` lists every member of the cycle, the diagnostic's own Property and any Method included, in member order, and is one frozen array shared by the diagnostics of that cycle) | `related` |
| `watcher-write-conflict` | a watcher writes a State that another watcher writes too, itself or through the Methods it invokes; reported on the later one, once per State | `related`: the other watcher |
| `watcher-cycle` | what a watcher writes reaches its own `on`, or watchers depend on each other in a cycle; reported on every watcher of the cycle (see [Watchers](#watchers)) | `cycle`: the steps, each with `reader`, `read` (`'on'` or `'registerDeps'`), `through`, `state` and `writer` |
| `json-incompatible-value` | the whole-source JSON-domain check found a value outside the domain; aggregate-only | `path` (source-rooted), `reason` |
| `source-access-failed` | the whole-source check could not safely read a value (an accessor or a throwing reflection); aggregate-only | `path` |

`reason` on `json-incompatible-value` is a closed framework enum:
`undefined`, `non-finite-number`, `bigint`, `symbol`, `function`,
`unsupported-object-prototype`, `symbol-key`, `accessor-property`,
`sparse-array`, `array-extra-property`, `cyclic-reference`, or
`max-depth-exceeded`. By contrast the `reason` on `invalid-widget-config` and
`invalid-widget-structure` is the string a plugin supplied through
`addDiagnostic`, with its `details` payload when it reported one (see
[Diagnostic reasons and details](#diagnostic-reasons-and-details)). A source-level
diagnostic (`json-incompatible-value`, `source-access-failed`) has the
location `{ type: 'source' }` and is never copied onto a node's `.diagnostics`.

A diagnostic's `location` is one of `{ type: 'source' }`,
`{ type: 'widget', node }`, `{ type: 'slot', node, slot }`,
`{ type: 'slot-child', node, slot, index }`, `{ type: 'property', node, name }`,
`{ type: 'method', node, name }` or `{ type: 'watcher', node, name }`.

**Order.** `blueprint.diagnostics` lists the node-local diagnostics (identity,
config, slot and `unexpected-widget-field` facts) in a post-order walk of the
source tree, so a child's diagnostics come before its parent's. After those come
`duplicate-widget-id`, then the whole-source JSON diagnostics
(`json-incompatible-value`, `source-access-failed`), then the
`invalid-widget-structure` diagnostics, then the dependency diagnostics, and the
two watcher diagnostics last. The
Runtime's aggregate order is different (see
[Runtime diagnostics](#runtime-diagnostics)): it follows the semantic pre-order
of widgets.

<!-- sample: blueprint-diagnostics run -->
```ts
import type { WidgetChild } from '@deviltea/widget-core'
import { createWidgetPlugin, createWidgetSystem, undocumented } from '@deviltea/widget-core'

const boxPlugin = createWidgetPlugin('box')
	.description(undocumented)
	.interfaces<{ slots: { items: WidgetChild } }>()
	.slots({ items: { description: undocumented } })
	.done()
const system = createWidgetSystem({ plugins: [boxPlugin] })

const blueprint = system.createBlueprint({
	id: 'root',
	type: 'box',
	label: 'oops', // not a recognized key; extension data belongs under `meta`
	slots: { items: [{ id: 'gone', type: 'removed-plugin' }] },
})

for (const diagnostic of blueprint.diagnostics) {
	const node = 'node' in diagnostic.location ? diagnostic.location.node : blueprint.root
	console.log(diagnostic.code, blueprint.getSourcePath(node))
}
// unknown-widget-type [ 'slots', 'items', 0 ]
// unexpected-widget-field []
```

`EMPTY_DIAGNOSTICS` (exported from the root) is the shared frozen empty
diagnostics array that a valid Blueprint's `diagnostics`, a node without
diagnostics, and a Runtime snapshot without diagnostics return.

### Status and recompilation

```ts
type WidgetSystemBlueprintStatus = 'valid' | 'invalid'
```

Only `status === 'valid'`:

- narrows every node query to resolved nodes
- narrows `.diagnostics` to an empty array (a valid Blueprint always has an empty
  diagnostic snapshot, because validity means no diagnostic of any kind)
- types `source` as the System's authored source type (`WidgetSource<Plugins>`)
- exposes `createRuntime()`

`sourceJsonCompatible` is the authored JSON-domain proof. In its positive
branch, `blueprint.source` and source fragments on all recovered navigation
outputs carry `JsonValue`; the false branch keeps the exact source as
`unknown`. False means either confirmed incompatibility or an unproven safe
inspection; aggregate Blueprint diagnostics distinguish `json-incompatible-value`
from `source-access-failed`. Source-level diagnostics are not copied onto node
`.diagnostics`. A valid Blueprint requires semantic validity and this proof, so
Runtime creation never promotes non-JSON authored material.

```ts
if (blueprint.status !== 'valid') {
	// inspect blueprint.diagnostics — no createRuntime here
}
else {
	const runtime = blueprint.createRuntime()
}
```

Editing is recompiling, not mutating:

```ts
const next = blueprint.recompile(nextSource)
// equivalent to: blueprint.system.createBlueprint(nextSource)
```

### WidgetDocument and SourcePatch

`createWidgetDocument({ system, source })` keeps the current source and its
compiled Blueprint together behind a monotonically increasing revision. A
`SourcePatch` uses one JSON-domain RFC6901/RFC6902 language: paths may be JSON
Pointer strings or structured string/number segments, operands are `JsonValue`,
and successful patches use copy-on-write reconstruction. Reconstruction keeps
object member order: the ancestors of the patched path and a replaced member
stay where they are, and a new member is defined last (`move` and `copy` add at
the target; JavaScript still lists integer-like keys first). Mechanical failure
is atomic; a mechanically successful patch may still commit a semantically
invalid Blueprint for inspection.

A patch is a readonly array of operations (`SourcePatchOperation`); a path
(`SourcePath`) is a JSON Pointer string or an array of string/number segments:

| Operation | Shape |
|---|---|
| add | `{ op: 'add', path, value }` |
| remove | `{ op: 'remove', path }` |
| replace | `{ op: 'replace', path, value }` |
| move | `{ op: 'move', from, path }` |
| copy | `{ op: 'copy', from, path }` |
| test | `{ op: 'test', path, value }` |

<!-- sample: document-patch run -->
```ts
import { createWidgetDocument, createWidgetPlugin, createWidgetSystem, undocumented } from '@deviltea/widget-core'

interface CounterInterfaces {
	config: {
		raw: { step: number }
		resolved: { step: number }
	}
}

const counterPlugin = createWidgetPlugin('counter')
	.description(undocumented)
	.interfaces<CounterInterfaces>()
	.config({
		description: undocumented,
		validate: (input): input is { step: number } =>
			typeof input === 'object' && input !== null && typeof (input as { step?: unknown }).step === 'number',
		resolve: rawConfig => ({ step: rawConfig?.step ?? 1 }),
	})
	.done()

const system = createWidgetSystem({ plugins: [counterPlugin] })

const document = createWidgetDocument({
	system,
	source: { id: 'counter-1', type: 'counter', config: { step: 1 } },
})

const unsubscribe = document.subscribe((snapshot, { previous, patch }) => {
	console.log(`revision ${previous.revision} -> ${snapshot.revision}`, patch)
})

// Success: `/config/step` exists, so the replace commits revision 1.
const result = document.applyPatch([
	{ op: 'replace', path: '/config/step', value: 2 },
], { expectedRevision: 0 })

if (result.ok && result.changed)
	console.log(document.getSnapshot().revision) // 1

// Failure: a path that does not exist, a stale revision, and a malformed operation.
const missing = document.applyPatch([{ op: 'replace', path: '/config/missing', value: 1 }])
if (!missing.ok)
	console.log(missing.failure.code) // path-not-found

const stale = document.applyPatch([{ op: 'replace', path: '/config/step', value: 3 }], { expectedRevision: 0 })
if (!stale.ok && stale.failure.code === 'document-revision-conflict')
	console.log(stale.failure.expectedRevision, stale.failure.actualRevision) // 0 1

const malformed = document.applyPatch([{ op: 'frobnicate', path: '/config' }] as never)
if (!malformed.ok)
	console.log(malformed.failure.code) // invalid-operation

console.log(document.getSnapshot().revision) // 1: a failed patch changes nothing
unsubscribe()
```

`createWidgetDocument` retains `source` by reference as revision 0's
`blueprint.source`, so the ownership rule in [Core model](#core-model) applies.
`applyPatch` never mutates the accepted source in place. It structurally
copies the operands of explicit `add`/`replace` operations, but each new
revision **shares** untouched subtrees with the previous one (copy-on-write),
so any revision can share structure with the original construction input.
Mutating that input therefore corrupts later revisions as well as revision 0.
A host that keeps its own editable model should copy it before constructing a
`WidgetDocument`.

`applyPatch(patch, options?)` returns `{ ok: true, changed }` or
`{ ok: false, failure }` (the failure union is exported as `ApplyPatchFailure`).
A patch that leaves the source equal returns `{ ok: true, changed: false }`: the
revision does not advance and subscribers are not notified. Equality is
JSON-domain equality (numbers by SameValueZero), independent of object
prototypes. A changing patch compiles the next Blueprint once after all
operations succeed, commits it at `revision + 1`, then notifies subscribers.

That compile reuses the `registerDeps` results of the Properties and Methods that
the patch did not reach (see [When `registerDeps` runs](#when-registerdeps-runs)),
so a patch to one widget costs less than compiling the whole source. It needs a
System from `createWidgetSystem`, and a source in which every widget is its own
object.

`failure.code` is one of:

- `reentrant-apply`: `applyPatch()` was called while the Document was applying
  or notifying (for example from a subscriber). It is checked first.
- `document-revision-conflict`: `options.expectedRevision` was supplied and
  differs from the current revision. The failure carries `expectedRevision` and
  `actualRevision`. Omitting `options` skips this check, and the check runs
  before any operation is evaluated.
- An operation failure `{ code, operationIndex, message }`, where `code` is
  one of the codes below and `operationIndex` is the failing operation's
  position in the patch (`0` when the patch itself is malformed). A failed patch
  leaves the committed source and revision unchanged.

  | `code` | Meaning |
  | --- | --- |
  | `invalid-operation` | the patch is not an array, an operation is not an object, or its `op` is unknown |
  | `invalid-path` | a malformed path only (for example a JSON Pointer without a leading `/` or with a bad `~` escape, or a non-finite number segment) |
  | `max-depth-exceeded` | a path with more than `MAX_JSON_DEPTH + 2` segments (the longest source path of a node a Blueprint materializes), or a `copy`/`move` source value nested deeper than `MAX_JSON_DEPTH` |
  | `path-not-found` | the path does not identify an existing location |
  | `path-not-traversable` | the path passes through a non-traversable value |
  | `invalid-array-index` | an Array parent was addressed by anything other than an in-bounds canonical index (see below) |
  | `invalid-move-target` | a `move` into its own descendant |
  | `test-failed` | a `test` operand did not match the addressed value |
  | `json-incompatible-value` | an `add`/`replace`/`test` `value` is outside Core's JSON domain (missing or `undefined`, functions, `bigint`, symbols, `NaN`/`±Infinity`, cycles, non-plain prototypes, sparse or extra-property Arrays, accessors, symbol keys, nesting deeper than `MAX_JSON_DEPTH`, or reflection that throws); checked after path parsing and before the operation is evaluated. The failure also carries an optional `path` (where in the operand, `[]` for the operand itself) and `reason` (the same closed enum as the Blueprint diagnostic) |
  | `source-access-failed` | unsafe access to the *source* material only |

Three edge semantics apply to every operation:

- **Arrays have only index members.** After path normalization, any segment on
  an Array parent that is not a canonical index (`'length'`, `'foo'`, `'01'`, or a
  structured `'-'`) fails `invalid-array-index`, at every position (traversal,
  target, and `from`) and in both path forms. Append remains JSON-Pointer-only
  (`/items/-`); a structured `'-'` never appends and is an ordinary key on
  objects. Non-index properties already present on a recovery Array are repaired
  by replacing that Array or an ancestor.
- **Numbers compare by SameValueZero.** `test` and no-op detection treat `0` and
  `-0` as equal, so replacing `0` with `-0` (or the reverse) returns
  `{ ok: true, changed: false }` and the source keeps its original value.
  Explicit `add`/`replace` operands are copied with `-0` written as `+0` at
  every depth; `copy`/`move` relocate existing material unchanged.
- **Operands must be JSON values.** A non-JSON operand fails with
  `json-incompatible-value`, not `source-access-failed`.

`document.subscribe(listener)` registers `listener` and returns an idempotent
unsubscribe function. The listener is not called on subscription; after each
committed (`changed: true`) patch it receives `(snapshot, { previous, patch })`:
the new snapshot, the snapshot it replaced, and the exact patch array that was
applied. Listeners run in subscription order, over the subscriber list as it
stood when notification began. An exception thrown by a listener does not fail
`applyPatch()` or stop the remaining listeners. It is reported separately: rethrown
in a queued microtask after `applyPatch()` has returned, or, when the host has set
an isolated-error handler, handed to it. When `applyPatch()` is called outside any
Runtime call, the handler receives it at once, before the next listener runs,
while the document is still notifying (an `applyPatch()` on it then returns
`reentrant-apply`); when `applyPatch()` is called inside one (for example from a
State subscriber), it waits for the end of that Runtime call, after the
remaining listeners (see [Receiving isolated errors](#receiving-isolated-errors)).

### Explicit separated-source tooling

`WidgetSource` remains the canonical nested authored form. Core also exports an
explicit `SeparatedWidgetSource` projection with a nested `structure` tree and
a flat `widgets` data list (`{ id, type, config?, meta? }` per widget). This
representation is tooling only; Core never auto-detects it at the `unknown`
Blueprint or Document recovery boundary.

`separateWidgetSource(source: unknown)` never throws. It returns
`{ separated, diagnostics }`: `separated` is `null` only when the root cannot be
projected at all, and an empty `diagnostics` array guarantees a lossless round
trip through `normalizeSeparatedWidgetSource`. `meta` is carried. Its
diagnostics locate the problem in the nested input with
`{ area: 'source', path }`.

<!-- sample: separated-source run -->
```ts
import { normalizeSeparatedWidgetSource, separateWidgetSource } from '@deviltea/widget-core'

const canonical = {
	id: 'panel-1',
	type: 'panel',
	meta: { note: 'kept' },
	slots: { content: [{ id: 'counter-1', type: 'counter', config: { step: 2 } }] },
}

const { separated, diagnostics } = separateWidgetSource(canonical)
console.log(diagnostics.length) // 0: nothing was lost

if (separated !== null) {
	const normalized = normalizeSeparatedWidgetSource(separated)
	console.log(normalized.diagnostics.length) // 0
	console.log(JSON.stringify(normalized.source) === JSON.stringify(canonical)) // true
}

// Malformed input is reported, never thrown.
const bad = separateWidgetSource({ id: 'x', type: 't', extra: true, slots: { items: 'nope' } })
console.log(bad.diagnostics.map(d => d.code)) // [ 'invalid-separated-widget', 'invalid-separated-structure' ]
console.log(separateWidgetSource(42).separated) // null
```

The normalizer is deterministic, non-destructive, and best-effort. The first
flat entry for a Widget ID wins; missing data creates a partial nested node;
unused data is diagnosed rather than guessed into the tree; and repeated
structural IDs retain their available data/subtree while the later occurrence
is de-identified. These representation diagnostics are separate from Blueprint
semantic diagnostics and carry a location with `area: 'structure'`,
`area: 'widgets'` (its `index` is optional: it is absent when the fact concerns
the whole `widgets` value) or, from `separateWidgetSource`, `area: 'source'`.

| `code` | Reported when | Extra fields |
|---|---|---|
| `invalid-separated-source` | the input is missing `structure` (`reason: 'missing-structure'`) or `widgets` is not an array (`'invalid-widgets'`) | `reason` |
| `invalid-separated-structure` | a structure node is invalid | `reason`: `'invalid-node'`, `'invalid-slots'`, `'invalid-slot-children'` or `'max-depth-exceeded'` |
| `invalid-separated-widget` | a flat entry is invalid | `reason`: `'invalid-entry'`, `'invalid-id'`, `'invalid-type'`, `'invalid-config'`, `'invalid-meta'` or `'unexpected-field'` |
| `duplicate-widget-id` | the flat `widgets` list has more than one entry for an id, or the nested source given to `separateWidgetSource` repeats an id | `widgetId` |
| `missing-widget-data` | a structure id has no flat entry | `widgetId` |
| `unused-widget-data` | a flat entry's id is not in the structure | `widgetId` |
| `duplicate-structure-id` | an id appears more than once in the structure | `widgetId` |

## Running a runtime

### Creating a runtime

`blueprint.createRuntime()` takes no arguments. Every State member starts with its plugin's
`default`, run through that member's `validate`, or with `null` when it has none. A
`default` that `validate` rejects also leaves `null`, with an ordinary
`invalid-state-value` diagnostic. To start from other values, load them (see
[Loading state](#loading-state-loadstate)).

`runtime.getWidget(id)` returns a `RuntimeWidget | null` distributed over the
registered plugin tuple. When more than one plugin is registered, narrow on
`widget.type` before accessing plugin-specific `state` / `properties` /
`methods` / `events` — there is no `getWidget(id, type)` helper.

#### Loading state: `loadState()`

```ts
const skipped = runtime.loadState({
	'counter-1': { count: 10 },
})
```

`runtime.loadState(values)` sets several States as one operation. `values` is keyed by
widget id and then member key, the shape [`snapshotState()`](#snapshotting-state-snapshotstate)
returns. It follows the rules of `RuntimeState.set()` and adds none of its own:

- Every listed value goes through the member's `validate`. An accepted value is
  committed; a rejected one leaves the value the State had and gives that State its
  `invalid-state-value` diagnostic. An explicit `null` or `undefined` is a value like
  any other: `validate` decides.
- A State that is not listed is not written.
- Dependents recompute and the subscribers of States and Properties are notified once,
  after all of the writes. The order of the keys does not matter.
- An exception thrown by `validate` reaches the caller. The values before it are set,
  the ones after it are not.
- [Watchers](#watchers) run after the writes, as after any other operation. A listed value does not win over a
  watcher: when the load changes the `on` of a watcher that writes a listed State, the watcher's value stays. Loading
  the same values again keeps them, because `on` no longer changes. With a chain of *n* watchers whose results the
  user had all edited, the saved values are in place after *n* + 1 loads. For values that are complete, let one load
  [ignore the watchers](#loading-complete-values-ignorewatchers) instead.
- `resetState()` still goes back to the values of `createRuntime()`. To go back to your
  own starting values, call `resetState()` and then `loadState(values)` again.

Stored values often come from an older source, so what this Runtime does not have is
skipped and returned, never thrown. The rest is still set. The diagnostics have the
location `{ type: 'runtime' }` and are not part of `runtime.getDiagnostics()`:

| `code` | Reported when | `path` |
|---|---|---|
| `invalid-state-values` | the argument is not a record | none |
| `unknown-state-widget` | a key is not the id of a resolved widget | `[widgetId]` |
| `unsupported-state-target` | the widget exists but has no state capability | `[widgetId]` |
| `invalid-state-fragment` | a widget's entry is not a record of State members | `[widgetId]` |
| `unknown-state-member` | a key in a widget's entry is not one of its State members | `[widgetId, key]` |

An empty result means that every listed State was attempted, not that every value was
accepted: read `runtime.getDiagnostics()` for the rejected ones.

`loadState()` does not consult `authorWritable`: any declared State member can be set
(see [Member declaration facts](#member-declaration-facts-and-value-contracts)).
After `dispose()` it throws `WidgetSystemRuntimeDisposedError`.

#### Loading complete values: `ignoreWatchers`

```ts
runtime.loadState(values, { ignoreWatchers: true })
```

With `ignoreWatchers: true` no [watcher](#watchers) runs because of the load, so no Event of one is delivered, and
every listed value that `validate` accepts is in place after one load. Everything else is as described above. From then
on the watchers compare with what the load left: to set the same value again triggers nothing, and a later change
triggers as usual. Without watchers the option changes nothing.

Use it for values that are already the outcome, where a watcher could only replace something the user chose: a
complete saved session, or a complete submission that a server judges.

<!-- sample: load-complete-values run -->
```ts
import { createWidgetPlugin, createWidgetSystem } from '@deviltea/widget-core'

interface OrderInterfaces {
	state: { country: string, carrier: string | null }
	watchers: { suggestCarrier: void }
}

const orderPlugin = createWidgetPlugin('order')
	.description('Where an order goes, and who takes it there.')
	.interfaces<OrderInterfaces>()
	.state(state => state
		.country({ description: 'The country code.', validate: (input): input is string => typeof input === 'string' })
		.carrier({
			description: 'The carrier. The user may choose another one, or none.',
			validate: (input): input is string | null => input === null || typeof input === 'string',
		}))
	.watchers(watchers => watchers.suggestCarrier({
		description: 'Fills in the usual carrier for the country.',
		registerDeps: ({ dep }) => ({
			country: dep.self.state.get('country'),
			setCarrier: dep.self.state.set('carrier'),
		}),
		on: ({ deps }) => [deps.country],
		execute: ({ deps }) => {
			const country = deps.country()
			if (country.ok)
				deps.setCarrier(country.value === 'TW' ? 'post' : 'courier')
		},
	}))
	.done()

const blueprint = createWidgetSystem({ plugins: [orderPlugin] })
	.createBlueprint({ id: 'order', type: 'order' })
if (blueprint.status !== 'valid')
	throw new Error('invalid')

// The user removed the carrier that was filled in. The submission leaves out what has no answer.
const submission = { order: { country: 'TW' } }

const judged = blueprint.createRuntime()
judged.loadState(submission, { ignoreWatchers: true })
const { state } = judged.getWidget('order')!
console.log(state.carrier.get()) // null
state.country.set('JP')
console.log(state.carrier.get()) // courier

// These values are only a part, and the carrier should follow: no option.
const prefilled = blueprint.createRuntime()
prefilled.loadState({ order: { country: 'TW' } })
console.log(prefilled.getWidget('order')!.state.carrier.get()) // post
```

- **When not to use it.** When the values are only a part and the rest should follow from them, as in a link that
  prefills one field, or in values from an older document whose new fields a watcher fills in.
- A State that is not listed is not written, here too. In a new Runtime it has its `default`, or what an `immediate`
  watcher wrote at creation. To restore a session exactly, save it with `snapshotState({ includeNull: true })`.
- Called while another operation is in progress (from an Event listener or a State inspection listener), the load
  ignores only its own changes. A trigger that the other operation had changed before the load is compared when that
  operation ends, as usual, with the value it has then, so its watcher runs and can replace a loaded value. A watcher
  that this one triggers runs, too. A State or Property subscriber is called after the watchers, so a load from there
  leaves none to run.
- What a State inspection listener writes while the values are set counts as part of the load.
- The load reads what the watchers compare with where it is called. Deep in a recursion, where a Property that `on` picks
  overflows the stack, that is not possible, and the watcher can run after all. So it is with `runtime.resetState()`.

#### Reusing a Runtime: `resetState()`

```ts
runtime.resetState() // every widget
widget.resetState() // one widget with a state capability
```

Hosts that evaluate many independent inputs against one Blueprint (server-side
validation, batch checks) can keep one Runtime and reset it between inputs
instead of calling `createRuntime()` each time. `resetState()` restores every
State member of every widget to its initialization outcome: the same value and
the same diagnostic snapshot the member had when this Runtime was created,
whatever was written or loaded since, and a default that failed validation included. It
does not run `validate` again, so a validator never needs to accept a
placeholder value only to support resets. `widget.resetState()` does the same
for that one widget (it exists on every widget with a state capability).

With [watchers](#watchers), the State that `runtime.resetState()` restores includes what the `immediate`
ones wrote at creation, and no watcher runs during the reset. `widget.resetState()` is an ordinary operation:
watchers of any widget may run after it.

All restored writes form one batch: dependents recompute once, and State
subscribers are notified only for members whose value changed. Property and
Method diagnostic snapshots are not reset; Properties re-evaluate through
ordinary invalidation, so every value read after a reset equals the value a
freshly created Runtime would return for the same subsequent writes. The
restored value is the *same reference* the member initialized with (see
[State](#state)). Called from a listener, or anywhere else while another Runtime
call is in progress, a reset notifies its subscribers like any other nested
write (see [Writing from a listener](#writing-from-a-listener)). After
`dispose()`, `resetState()` throws `WidgetSystemRuntimeDisposedError`.

#### Snapshotting state: `snapshotState()`

```ts
const saved = runtime.snapshotState() // Record<WidgetId, Record<string, unknown>>
const copy = blueprint.createRuntime()
copy.loadState(saved)
```

`runtime.snapshotState()` returns a fresh plain object holding the current value
of every State member, keyed by widget id and then member key. Members whose
value is `null` are omitted, and so are widgets left with no entry. The shape is
exactly what `loadState()` accepts, so the result can be loaded into another
Runtime directly (see [Persisted documents](#persisted-documents)); with
[watchers](#watchers), load it with
[`ignoreWatchers`](#loading-complete-values-ignorewatchers), or a value the user had edited after one is replaced. The object is
owned by the caller, but the values inside it are the Runtime's own references,
not clones. It throws `WidgetSystemRuntimeDisposedError` after `dispose()`.

`snapshotState({ includeNull: true })` also lists the members that are `null`. Use it
when a State has a `default` and the user can clear it: without its `null` in the
snapshot, loading would leave the `default` in place. It lists every `null` State of the
Runtime, a State without a `default` that was never set included. When such a State's
`validate` rejects `null`, loading the snapshot leaves it `null` and gives it an
`invalid-state-value` diagnostic.

### Runtime State

```ts
widget.state.count.get() // T | null — a direct read, not an ExecutionResult
widget.state.count.set(5) // ExecutionResult<number, RuntimeStateDiagnostic>
widget.state.count.subscribe(listener) // listener: (value: T | null) => void
widget.state.count.getDiagnostics()
widget.state.count.subscribeDiagnostics(listener)
```

- An invalid `set()` preserves the previously accepted value and returns
  `{ ok: false, failure: { diagnostics } }`; a successful `set()` commits the candidate
  and clears the latest diagnostic snapshot.
- Change detection is strict `!==`: writing `NaN` again still counts as
  changed (`NaN !== NaN` is `true`), while `+0` and `-0` count as unchanged. See
  [State](#state) for what this means for objects and arrays.
- Subscriptions never emit immediately upon subscribing.

#### Writing from a listener

A listener may call `set()` or a Method. The write takes effect immediately
(a following `get()` returns it), and Core guarantees only this much about
notification:

- A subscriber is notified with the value that is current when it runs;
  notifications are not a log of every intermediate write. A subscriber can
  observe `2` without ever being called with the `1` that a listener wrote and
  then replaced. Within one outermost call it is notified again when another
  listener changes what it observes after it has run.
- A write made while another Runtime call is in progress (a listener's `set()`,
  Method call, `loadState()` or `resetState()`) does not notify anyone on its own: its
  subscribers are notified later in that same outermost call, after the write
  has returned and before the host's own call into the Runtime returns. A
  write with no Runtime call in progress notifies before it returns.
- Once the outermost write or Method call has returned, every subscriber whose
  value changed has been scheduled; the order **between different subscribers**
  is not part of the contract (today it follows subscription order). This
  includes a subscriber whose listener was still running when another
  subscription's listener (State, Property or diagnostics) wrote back what it
  observes. It does not include a write-back made while the first listener is
  still running further up the stack, and in these cases that subscriber is not
  told:
  - an Event listener writes it back during an emit that the first listener
    caused through a Method;
  - a State inspection listener writes it back during a write the first
    listener made;
  - the first listener sets a `signal` of the host that an effect or a `computed` of the host, or any Property, subscribed or not,
    has read, whether or not it has to do with the member: `alien-signals` then runs the subscribers that
    are still waiting at once, inside that listener, and one of them writes it back;
  - the host holds its own `alien-signals` batch around the write, so the
    notifications run when the host ends that batch, outside any Runtime call.
- A listener that writes the member it observes is not guaranteed to be called
  again for its own write, so its argument can be stale after it writes. It is
  called again when anything reads that member later in the same outermost
  call: another subscriber of it, a subscribed Property that depends on it, or a
  plain `get()` from any other listener that runs in the flush of a write.
  Property inspection listeners and the isolated-error handler run after the last flush of that call: a read by
  them counts as one after it, and so does a read by a State inspection listener of a `set()` that the host calls, for a
  listener that sets a `signal` of the host. It is not called again when it read the member itself
  after its write, which a second `set()` of a State it observes does too, and so does a read by a watcher, an Event listener or a
  State or Event inspection listener that runs during its own write or Method call: then
  only a later change of the member calls it. The same goes for a listener that sets a
  `signal` of the host which the member reads, when another subscriber reads the member after it. When the read comes after that call has
  returned (a `get()` by the host), the listener is called during a later call,
  on this Runtime or another: today a Method call, a `loadState()`, a `resetState()`, a write
  that notifies a subscriber, or a write that changes that member's diagnostics
  (a rejected `set()`, or a valid `set()` that clears earlier diagnostics, even
  when nothing observes the member) delivers it, while a `get()`, a write that
  changes nothing, or a plain write that nothing observes does not (in a Runtime with
  [watchers](#watchers) every write does). Read the current value with `get()`
  when it matters, or defer the write (for example to a microtask) so the write
  is an ordinary top-level operation.
- If a listener writes and then disposes the Runtime in the same call, the
  subscribers of that write are not notified: they are detached before the
  notifications of the call are delivered.
- A listener that throws never affects the write that triggered it or any other
  listener (see [Runtime diagnostics](#runtime-diagnostics) for where the error
  is reported).

Listeners that keep changing what they observe never settle. A listener that
writes a fresh object or array every time (a sorted copy, `{ ...value }`) always
writes a value that differs, even when its contents are the same, so with
anything else reading that member, or with a second listener mirroring it back,
the writes go on. Within one call the host makes into the Runtime, including
the Property inspection deliveries that call causes before it returns, a
subscription's listener is called at most 10 000 times (an internal limit that
may change; a converging cascade of listeners would need thousands of steps in
one call to reach it, a loop reaches it within milliseconds). Beyond that it is
not called again until that call returns, and a `RangeError` saying which
widget and member the subscription observes and how often it was notified is
reported the way an exception thrown by a listener is (see
[Host requirements](#host-requirements)); when an isolated-error handler is
set, that `RangeError` is one of the reports it receives (see
[Receiving isolated errors](#receiving-isolated-errors)). The host's call
returns normally, State and Property values stay consistent, and the next call
counts from zero. That limit is for the listeners of Core only: an `effect` of your own
(`alien-signals`) that writes a new object or array over what it reads can run without end
beside a subscriber or another `effect` that reads it, and the host's call then never returns. A hand-over pass of the isolated-error handler that starts
while no Runtime call is in progress is a call of its own for this count, so
what the handler's own calls notify is counted apart from the host's other
calls. A pass that runs at the end of a Runtime call counts in that call: when
the call notified a subscription 9 990 times and the handler's writes in that
pass notify it 10 more times, the subscription is stopped at 10 000 and the
`RangeError` is handed to the handler. The stopped subscriber's last delivered value may not be the current one,
and a later call delivers the current one only when what the subscription
observes changes again. The limit applies to every subscription Core creates
(State, Property and diagnostics subscriptions), whether the loop writes through
`set()`, `loadState()`, `resetState()` or Methods. A
listener of [State inspection](#runtime-inspection) has the same limit, but counts only the notifications
that State inspection listeners caused. Each subscription has its own count, including
one created during the call, so a listener that creates new looping subscriptions
on every notification is bounded per subscription, not in total. Because the
count belongs to the host's call, including the inspection deliveries it causes,
a single call that completes more than 10 000 Properties whose Property
inspection listeners each write the same State stops that State's subscriber at
10 000 notifications (measured: 10 100 subscribed Properties, one
`resetState()`, each inspection listener writing one `log` State: the `log`
subscriber last saw 10 000 while the value was 10 100, with one report). An
inspection listener that records every completion should collect in its own
memory and write State once, or not at all.

- Write from a listener only when the contents actually differ: compare objects
  and arrays by their contents, not by identity.
- When a value must be derived or normalised, declare a Property that computes
  it instead of writing it back from a listener. A Property cannot loop, and a
  mutual dependency between Properties is reported when the Blueprint is
  compiled (`property-evaluation-cycle`). Listeners are host code the compiler
  never sees: only the runtime limit protects them.
- When the user may edit the value as well, declare a [watcher](#watchers). Core runs it before anything is
  notified, and the compiler reports a cycle.

### Runtime Properties

```ts
widget.properties.doubled.get() // ExecutionResult<T, RuntimePropertyDiagnostic>
widget.properties.doubled.subscribe(listener) // listener: (result) => void
widget.properties.doubled.getDiagnostics()
widget.properties.doubled.subscribeDiagnostics(listener)
```

Properties are lazily evaluated and cached through `alien-signals`.
`subscribe()` activates observation but never emits immediately; every
*actual* completed recompute notifies exactly once, even when the recomputed
value compares equal to the previous one. `subscribeDiagnostics()` observes a
separate diagnostic channel and never triggers a property evaluation.

A `compute` that **throws** (an implementation exception, not a Diagnostic)
never breaks the writer that invalidated it: `state.set`, a Method call,
`loadState()` and `resetState()` return normally, and the other subscribers are still notified.
Core reports the exception separately (a queued microtask, or the host's
isolated-error handler, see [Receiving isolated errors](#receiving-isolated-errors)),
once even when several subscriptions (the Property's own and its dependents')
re-read it: once per synchronous turn, or with a handler once per hand-over pass; that
subscription is skipped for this recompute and resumes on the next completed
recompute. A direct `get()` and a dependency read of the Property still rethrow
synchronously, and `subscribe()` whose first evaluation throws still returns a
live handle. The exception stays the Property's cached outcome until a
dependency changes, so reads in between rethrow it without running `compute`
again.

A long chain of Properties that each depend on the previous one is not bounded
by the engine stack when it is read: Core limits how deeply Property
evaluations nest and completes the rest of the chain in a loop, so within one
read a `compute` may run more than once. See
[Call-stack depth](#call-stack-depth) for the cost and for the limits that
remain. An engine stack overflow can still happen, for example when the host
itself calls from a deep stack. It is the one exception that is not kept as a
cached outcome: it reflects how deep the read was, not the Property's inputs, and
`compute` may not have read all of them yet. So each of these evaluates the
Property again:

- a read of a later call into the Runtime;
- a read after a State of the same Runtime changed, whichever State that is;
- a new subscription, and each watcher trigger and subscriber that is notified of a
  write, when the Property overflowed before that, for example under the deep
  recursion of a Method or of the subscriber before it (if Core itself still had
  some stack there, see limit 4 of [Call-stack depth](#call-stack-depth)). Within
  one call Core does so about 100 times while no State changes.

Otherwise the overflow is the outcome within the call, as any other exception is: a
Method that catches it and reads the Property once more gets it again. A Property
whose `compute` caught the overflow keeps the value it made of it until the
overflowed Property was evaluated again and did not overflow. One that overflows again
is no change, also after a write of a State that it reads: nobody is notified, and the
isolated-error handler does not hear of it a second time. In a call that changed
a State, Core therefore makes the overflowed Properties of that Runtime stale once
more before a watcher's triggers are read, and before the call returns it evaluates
those again that a subscriber waits for, itself or through other Properties. The call
has no more stack than there, so watchers and subscribers get what a shallower read
gives, also when a listener or a watcher had read it deep in a recursion. A subscriber can
hear of what the `compute` made of that overflow first, and of the right value right after. That can fail
for a `compute` that itself reads another Property deep in a recursion: each time
that one is evaluated again there, it can overflow once more, and after a few rounds
Core keeps what the `compute` made of the overflow. The same goes for a `compute`, or an `effect` of the host, that
writes a State or creates a Runtime and then overflows there each time it runs. When no
State changed since a subscriber was last notified, evaluating again, in whichever
Runtime, notifies it only of another value: if a signal of the host that a `compute`
reads has changed meanwhile, but the result is the same, that is not notified then. Nor is a change of such a signal that a listener
makes while `subscribe()` is running, if an overflow was evaluated again in that call, too. In some rare graphs of many
Properties that catch one another's overflows, a subscriber can hear of an equal value, also before `subscribe()` returns.

### Runtime Methods

```ts
widget.methods.increment() // ExecutionResult<number, RuntimeMethodDiagnostic>
widget.methods.increment.getDiagnostics()
widget.methods.increment.subscribeDiagnostics(listener)
```

Every invocation runs `validateArgs` before `execute`; on failure, `execute`
never runs and the result carries an `invalid-method-arguments` diagnostic. A successful
`execute` whose plugin/dependency diagnostics were still recorded becomes a
failure with an `invalid-method-result` diagnostic attached — the returned value in that
case is diagnostic context only, never a degraded ok value. The ok value is
typed exactly as the Method declares (a `void` Method has `{ ok: true,
value: undefined }`). Only Method and Property results are frozen.

Every `RuntimeMethod` invocation opens a batch boundary around its
dependency/state writes (including dependency-invoked methods, which nest);
only the outermost invocation flushes propagation. A Method invoked while
another Runtime operation is in progress (from a Property evaluation through a
declared dependency, or from a listener) does not notify subscribers on its own:
they are notified later in the same outermost operation, after the Method has
returned and before the host's own call into the Runtime returns. Batching means
propagation atomicity, not a transaction: writes performed before a later
failure or a thrown callback remain committed, and the batch still ends via
`finally`.

A Method that recurses without bound (a valid Method-to-Method cycle) surfaces
as a `RangeError` to the caller. The Runtime can still be called afterwards, but
when the recursion wrote State and read Properties, values may be out of date:
dispose it (see limit 4 of [Call-stack depth](#call-stack-depth)). Other Runtimes
are not affected.

### Events

An Event is a public semantic notification declared by the plugin. Its
arguments are a typed tuple in the plugin's `events` interface, and the builder
documents each Event in `.events({ ... })`. The `counter` in the
[Quick start](#quick-start) declares `changed: [count: number]` and emits it from
`increment`, which lists it in `emits`. A self-contained example with a second plugin registered, so that
`getWidget` returns a union that must be narrowed on `type`:

<!-- sample: events run -->
```ts
import { createWidgetPlugin, createWidgetSystem, undocumented } from '@deviltea/widget-core'

interface NotifierInterfaces {
	methods: { fire: (value: string) => void }
	events: { change: [value: string] }
}

const notifierPlugin = createWidgetPlugin('notifier')
	.description(undocumented)
	.interfaces<NotifierInterfaces>()
	.methods(methods =>
		methods.fire({
			description: undocumented,
			validateArgs: (args): args is [string] =>
				args.length === 1 && typeof args[0] === 'string',
			emits: ['change'],
			execute: ({ args, emit }) => emit.change(args[0]),
		}),
	)
	.events({ change: undocumented })
	.done()

// A second plugin: with more than one plugin registered, `getWidget` returns a union.
const labelPlugin = createWidgetPlugin('label')
	.description(undocumented)
	.interfaces<{ state: { text: string } }>()
	.state(state => state.text({
		description: undocumented,
		validate: (input): input is string => typeof input === 'string',
		default: () => '',
	}))
	.done()

const system = createWidgetSystem({ plugins: [notifierPlugin, labelPlugin] })
const blueprint = system.createBlueprint({ id: 'notifier-1', type: 'notifier' })
if (blueprint.status !== 'valid')
	throw new Error('invalid')

const runtime = blueprint.createRuntime()
const widget = runtime.getWidget('notifier-1')
if (widget?.type !== 'notifier') // narrow the union before using `events` / `methods`
	throw new Error('notifier-1 is not a notifier')

const received: string[] = []
// By default isolated listener errors are rethrown in a microtask; in Node they arrive as uncaught exceptions.
process.on('uncaughtException', error => console.log('reported:', (error as Error).message))
widget.events.change.subscribe(() => {
	throw new Error('a faulty listener') // isolated: reported asynchronously, never reaches `fire`
})
const unsubscribe = widget.events.change.subscribe((value) => {
	received.push(value) // still runs after the faulty listener
})

console.log(widget.methods.fire('hello').ok) // true: the emitting Method completed
console.log(received) // [ 'hello' ]
unsubscribe()
runtime.dispose()
```

- Consumers subscribe through `runtime.getWidget(id).events[name].subscribe(listener)`,
  which returns an unsubscribe function. A public event surface is
  subscribe-only.
- Emit authority belongs to Widget implementation contexts: the `emit` object
  passed to the `execute` of a Method or a [watcher](#watchers), limited to the
  Events it lists in its `emits` (see [Methods](#methods)), and renderer adapters through
  [`@deviltea/widget-core/integration`](#renderer-adapter-integration).
- A Method that declares an Event in `emits`, and a Method that invokes one, is
  not read-only, so no Property may depend on it: reading a Property never emits
  an Event through its declared dependencies (see [Methods](#methods) for what
  the rule does not cover). Compared with `0.0.6`, where the compiler treated a Method that only
  emits as read-only, a Property could depend on it, and a read that evaluated
  the Property emitted the Event (the first `get()` did, a second `get()` with
  nothing changed did not), so whether a read emitted depended on caching and
  on subscriptions.
- A Method's `emit` works only while that Method's own callback is the
  innermost running callback. An `emit` that one Method retained does not work
  while a different Method of the same widget runs, even one that declares the
  same Event (see [Callback context lifetime](#callback-context-lifetime)).
- Argument types are checked by TypeScript only; there is no runtime payload
  validation.
- Delivery is synchronous. A nested emit is delivered depth-first, and the
  public listener list is snapshotted when `emit` starts. The Events of [watchers](#watchers) are the
  exception: they are queued and delivered in order when the watchers are done.
- A public listener that throws is isolated like every other listener: the
  remaining listeners captured at emit start still run, the emitting Method
  completes normally, and the error is reported separately (see
  [Receiving isolated errors](#receiving-isolated-errors)).
- A listener may call a Method that emits again, a few levels deep. A loop that
  never ends — a listener that keeps re-invoking the Method that emitted — is
  cut off by a safety guard: when one Runtime's emits nest more than 128 levels
  deep, the next `emit` throws `WidgetSystemRuntimeReentrancyError` (a
  `RangeError`, `code: 'emit-depth-exceeded'`). That error, and an engine stack
  overflow raised inside a listener, are the only exceptions Event listener
  isolation does not swallow: every emit of the Runtime still on the stack
  rethrows it, even if listener code caught it, so it reaches the call that
  started the loop after work proportional to the depth. The guard bounds work;
  it does not make any Blueprint invalid. 128 levels is generous for real
  re-entrancy (an event bubbled through the deepest widget tree `MAX_JSON_DEPTH`
  admits, one Method per level, fits) and far below the roughly 650 nested
  emits at which a minimal loop exhausts Node's default stack.
- Subscriptions are scoped to the Runtime and cleared by `runtime.dispose()`.
  Calling `emit` after disposal throws `WidgetSystemRuntimeDisposedError`.
- Events are host-facing. A widget's callbacks cannot subscribe to an Event, and
  an Event can never be the target of a dependency (`registerDeps` offers only
  State, Properties and Methods). To make one widget react to another, depend on
  its State or Property (in a Property, or in a [watcher](#watchers) when State has to change), or let the host
  subscribe to the Event and call a Method.

Events can additionally be observed passively through
[Runtime inspection](#runtime-inspection) (`getEvent(name)`).

### Runtime diagnostics

Every state write, property evaluation, and method invocation keeps only its
**latest completed** operation's diagnostic snapshot — never a history. A
callback throw discards the in-progress collector and preserves the previous
completed snapshot; it is an implementation exception, not a diagnostic and not
an `ExecutionResult.failure`. An exception thrown by a listener is not a
diagnostic either: Core isolates it and reports it separately (see
[Receiving isolated errors](#receiving-isolated-errors)).

A primitive's diagnostics use these codes. The one a plugin callback produces
is decided by the callback, not by the plugin: a `reason` a plugin supplies
through `addDiagnostic` is carried verbatim, with its `details`, and never
defines a code.

| `code` | Owner | Reported when | Extra fields |
|---|---|---|---|
| `invalid-state-value` | State member | a candidate (`default`, `loadState()`, or `set()`) failed `validate` | `candidate`, `path?`, `reason?`, `details?` |
| `invalid-property-result` | Property | `compute` reported a diagnostic through `addDiagnostic` | `result`, `path?`, `reason?`, `details?` |
| `invalid-method-arguments` | Method | `validateArgs` returned `false` or reported a diagnostic | `args`, `path?`, `reason?`, `details?` |
| `invalid-method-result` | Method | `execute` reported a diagnostic, or a dependency failed during the call | `result`, `path?`, `reason?`, `details?` |
| `invalid-watcher-result` | Watcher | `execute` reported a diagnostic | `path?`, `reason?`, `details?` |
| `dependency-target-failed` | Property, Method or watcher | a dependency the callback used failed | `dependency`, `related`, `cause` |
| `dependency-value-rejected` | Property, Method or watcher | a `.validate()` refinement rejected a dependency's value | `dependency`, `related`, `received` |

What `loadState()` skipped is returned by that call and is not part of any aggregate (the five codes are listed in
[Loading state](#loading-state-loadstate)).

Every `RuntimeWidget` also exposes its own aggregate, present regardless of
declared capabilities:

```ts
widget.getDiagnostics() // readonly RuntimeWidgetDiagnostic[]
widget.subscribeDiagnostics(listener)
```

`RuntimeWidgetDiagnostic` is the union of only that widget's own primitive-owned
diagnostics (`RuntimeStateDiagnostic | RuntimePropertyDiagnostic | RuntimeMethodDiagnostic | RuntimeWatcherDiagnostic`).
The snapshot order is deterministic: state members -> property
members -> method members -> watchers, plugin declaration order within each capability,
and each primitive's own local diagnostic order preserved. A widget with no
capabilities, or with every primitive currently succeeding, aggregates to
`[]`. A watcher has no channel of its own: its diagnostics are in the aggregates only, and stay until its next run.

```ts
runtime.getDiagnostics() // each widget's snapshot, in Blueprint semantic order
runtime.subscribeDiagnostics(listener)
```

The Runtime aggregate lists widgets in the Blueprint's semantic pre-order (a
parent before its children). That differs from `blueprint.diagnostics`, which
is a post-order walk followed by the duplicate, JSON, structure and dependency
phases (see [Diagnostics](#diagnostics)). The aggregate is incremental:
repeated `getDiagnostics()` calls return the same cached snapshot while nothing
has changed.

**What the aggregate does and does not contain.** It reports the latest
completed diagnostics of each primitive, and a Property is lazy: its
diagnostics exist only once it has been evaluated. A freshly created Runtime
therefore reports no Property diagnostics, except of what its
[watchers](#watchers) read, and a Property nobody read is
invisible, even if reading it would fail. `resetState()` deliberately does not
clear retained Property, Method or watcher diagnostics either, so a retained diagnostic
can describe a state that has since been reset until the Property is
re-evaluated.

To validate a Runtime headlessly (a server-side check, a test), read every
Property you rely on first, then read the aggregate:

<!-- sample: headless run -->
```ts
import type { WidgetSystemRuntime } from '@deviltea/widget-core'
import { createWidgetPlugin, createWidgetSystem, undocumented } from '@deviltea/widget-core'
import { inspectRuntime } from '@deviltea/widget-core/inspection'

interface ScoreInterfaces {
	state: { score: number }
	properties: { grade: string }
}

const scorePlugin = createWidgetPlugin('score')
	.description(undocumented)
	.interfaces<ScoreInterfaces>()
	.state(state => state.score({
		description: undocumented,
		validate: (input): input is number => typeof input === 'number',
		default: () => -1,
	}))
	.properties(properties => properties.grade({
		description: undocumented,
		registerDeps: ({ dep }) => ({ score: dep.self.state.get('score') }),
		compute: ({ deps, addDiagnostic }) => {
			const score = deps.score()
			if (score.ok && (score.value ?? 0) < 0)
				addDiagnostic({ message: 'The score must not be negative.', reason: 'negative-score' })
			return 'ok'
		},
	}))
	.done()

const system = createWidgetSystem({ plugins: [scorePlugin] })
const blueprint = system.createBlueprint({ id: 'score-1', type: 'score' })
if (blueprint.status !== 'valid')
	throw new Error('invalid')
const runtime = blueprint.createRuntime()

console.log(runtime.getDiagnostics().length) // 0: the Property has not been evaluated yet

// Read every Property, then the aggregate. The inspection surface only enumerates the members.
function collectDiagnostics(runtime: WidgetSystemRuntime) {
	for (const node of inspectRuntime(runtime).blueprint.nodes) {
		if (!node.resolved)
			continue
		const widget = runtime.getWidget(node.node.id)
		if (widget !== null && 'properties' in widget) {
			for (const { name } of node.properties)
				(widget.properties as Record<string, { get: () => unknown }>)[name]!.get()
		}
	}
	return runtime.getDiagnostics()
}

console.log(collectDiagnostics(runtime)
	.map(d => d.code)) // [ 'invalid-property-result' ]

runtime.resetState() // does not clear Property or Method diagnostics
console.log(runtime.getDiagnostics().length) // 1: the latest Property diagnostic is retained
```

#### Dependency failures fail the consumer

When a Property's `compute` or a Method's `execute` reads, writes or invokes
a dependency that fails (`dependency-target-failed`) or whose value fails a
`.validate()` refinement (`dependency-value-rejected`), Core adds a
consumer-local dependency diagnostic to the consumer's **active** diagnostic
collector at the moment of the call. The callback still receives the failed
`ExecutionResult` and may continue, for example by computing a fallback value.
That does not make the consumer's operation successful:

- a Property whose evaluation recorded any diagnostic returns
  `{ ok: false, failure }`, and the computed fallback value is not exposed as
  `value`;
- a Method whose invocation recorded any diagnostic returns a failure with an
  `invalid-method-result` diagnostic, as described in [Runtime Methods](#runtime-methods);
- a watcher has no result: the diagnostic is in its widget's aggregate, and what it wrote stays.

Handling a failed dependency therefore never hides it. To succeed without the
dependency, the consumer must avoid the failing call; for a target that may be
absent, declare the dependency `.optional()`. `ctx.hasAnyDiagnostic()` tells
the callback whether its current operation has already recorded a diagnostic.

`RuntimeWidget.getDiagnostics()` / `subscribeDiagnostics()` and
`WidgetSystemRuntime.getDiagnostics()` / `subscribeDiagnostics()`
read diagnostic signals only and never activate property evaluation. When a listener
reads a Property whose evaluation then records other diagnostics, it is not guaranteed to be
called again for those, as for [its own write](#writing-from-a-listener). The aggregate may legitimately list both a failing
primitive's own diagnostic and a consumer's wrapped dependency diagnostic that points back at it — that is causal context,
not duplication.

### Disposal

```ts
runtime.dispose() // idempotent
runtime.subscribeDisposal(listener) // returns an idempotent unsubscribe function
```

After disposal, `runtime.isDisposed` and `runtime.blueprint` remain readable,
and previously obtained `RuntimeWidget.id` / `.type` / `.blueprintNode` stay
readable. Every live query/operation (`runtime.getWidget`, state/property
reads and writes, method invocations, `runtime.snapshotState()`, `resetState()`,
`RuntimeWidget.getDiagnostics()`) and every
*new* subscription (including `RuntimeWidget.subscribeDiagnostics()`) throws
`WidgetSystemRuntimeDisposedError`; previously returned unsubscribe functions
remain safe, idempotent no-ops. Disposal sends no State, Property, Event or
diagnostic notification and creates no diagnostic. A dependency or `emit`
callable used after disposal throws the same error.

The error's `code` is `'runtime-disposed'`.

<!-- sample: disposed run -->
```ts
import { createWidgetPlugin, createWidgetSystem, undocumented, WidgetSystemRuntimeDisposedError } from '@deviltea/widget-core'

const plugin = createWidgetPlugin('note')
	.description(undocumented)
	.interfaces<Record<never, never>>()
	.done()
const blueprint = createWidgetSystem({ plugins: [plugin] })
	.createBlueprint({ id: 'note-1', type: 'note' })
if (blueprint.status !== 'valid')
	throw new Error('invalid')

const runtime = blueprint.createRuntime()
runtime.dispose()

try {
	runtime.getWidget('note-1')
}
catch (error) {
	if (error instanceof WidgetSystemRuntimeDisposedError) {
		// `instanceof` is the stable discriminator; `error.code` is 'runtime-disposed'.
		console.log(error.code)
	}
}
```

`runtime.subscribeDisposal(listener)` is the one disposal signal. A host that
owns asynchronous work (a request, a timer, a worker) uses it to cancel that
work when the Runtime goes away:

- Each listener runs exactly once, synchronously, inside the first `dispose()`
  call, with no arguments. Later `dispose()` calls do nothing.
- By then the Runtime is already fully disposed: `runtime.isDisposed` is
  `true` and every Runtime-owned subscription is torn down. A live operation
  attempted from the listener throws `WidgetSystemRuntimeDisposedError`,
  `runtime.dispose()` does nothing, and the metadata listed above stays
  readable. A listener cancels the host's own work; it cannot read or write the
  Runtime.
- Listeners run in subscription order. Delivery uses the list as it stood when
  disposal began, as Event delivery does: a listener unsubscribed meanwhile
  still runs, and none can be added meanwhile, because subscribing to a
  disposed Runtime throws.
- A throwing listener never reaches the `dispose()` caller and never stops the
  remaining listeners; it is reported like every other listener exception
  (see [Receiving isolated errors](#receiving-isolated-errors)).
- `subscribeDisposal()` on an already disposed Runtime throws
  `WidgetSystemRuntimeDisposedError`; the listener is never invoked
  immediately, so check `runtime.isDisposed` first when the Runtime may already
  be gone.
- The returned unsubscribe function is idempotent and safe before or after
  disposal; once the listener has run it does nothing. Registering the same
  function twice makes two independent registrations.
- The Runtime keeps no reference to a listener once it has run.

<!-- sample: disposal-listener run -->
```ts
import { createWidgetPlugin, createWidgetSystem, undocumented } from '@deviltea/widget-core'

const plugin = createWidgetPlugin('profile')
	.description(undocumented)
	.interfaces<{ state: { title: string } }>()
	.state(state => state
		.title({ description: undocumented, validate: (input): input is string => typeof input === 'string' }))
	.done()
const blueprint = createWidgetSystem({ plugins: [plugin] })
	.createBlueprint({ id: 'profile-1', type: 'profile' })
if (blueprint.status !== 'valid')
	throw new Error('invalid')

const runtime = blueprint.createRuntime()

// The host owns the pending work; the Runtime only tells it when to stop.
const controller = new AbortController()
runtime.subscribeDisposal(() => controller.abort())

function pause(milliseconds: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(resolve, milliseconds)
		signal.addEventListener('abort', () => {
			clearTimeout(timer)
			reject(signal.reason)
		}, { once: true })
	})
}

async function loadTitle(): Promise<void> {
	try {
		await pause(1000, controller.signal)
		runtime.getWidget('profile-1')?.state.title.set('Ada')
	}
	catch {
		console.log('loading cancelled')
	}
}

const loading = loadTitle()
runtime.dispose() // aborts the pending work synchronously
await loading
```

## Renderer adapter integration

`@deviltea/widget-core/integration` is a deliberately narrow adapter-only subpath.
It is not re-exported from the package root. Renderer integrations use
`getWidgetEventEmitter(runtime, widget)` to obtain scoped Event emit authority;
ordinary Runtime consumers remain subscribe-only. It returns `null` when the
widget's plugin declares no `events` capability.

Passing a `RuntimeWidget` from a different Runtime instance is rejected with a
stable coded integration exception (`runtime-widget-mismatch`):

<!-- sample: integration run -->
```ts
import { createWidgetPlugin, createWidgetSystem, undocumented } from '@deviltea/widget-core'
import {
	getWidgetEventEmitter,
	WidgetIntegrationError,
} from '@deviltea/widget-core/integration'

const buttonPlugin = createWidgetPlugin('button')
	.description(undocumented)
	.interfaces<{ events: { press: [] } }>()
	.events({ press: undocumented })
	.done()
const labelPlugin = createWidgetPlugin('label')
	.description(undocumented)
	.interfaces<Record<never, never>>()
	.done()

const system = createWidgetSystem({ plugins: [buttonPlugin, labelPlugin] })
function createRuntime(id: string, type: 'button' | 'label') {
	const blueprint = system.createBlueprint({ id, type })
	if (blueprint.status !== 'valid')
		throw new Error('invalid')
	return blueprint.createRuntime()
}

const runtime = createRuntime('b', 'button')
const button = runtime.getWidget('b')
if (button?.type !== 'button')
	throw new Error('missing')

button.events.press.subscribe(() => console.log('pressed'))
getWidgetEventEmitter(runtime, button)
	?.press() // pressed

// A widget without an events capability has no emitter.
const labelRuntime = createRuntime('l', 'label')
const label = labelRuntime.getWidget('l')
console.log(label !== null && getWidgetEventEmitter(labelRuntime, label)) // null

// A widget that belongs to another Runtime is rejected with a coded error.
try {
	getWidgetEventEmitter(createRuntime('b', 'button'), button)
}
catch (error) {
	if (error instanceof WidgetIntegrationError && error.code === 'runtime-widget-mismatch')
		console.log(error.code) // runtime-widget-mismatch
}
```

A Runtime that was not produced by this loaded module instance (another module
instance or a structural look-alike) is rejected with code `foreign-runtime`
before any pairing check. Pairing is then validated against Core-owned state,
never the caller-supplied objects' public shape.

`assertCoreRuntime(runtime)` performs only that provenance check: it throws
`WidgetIntegrationError` with code `foreign-runtime` unless `runtime` was
produced by this loaded copy of Core, and otherwise returns nothing. It is
passive — it reads no Runtime state, grants no emit authority, and also accepts a
disposed Runtime — so an adapter can call it when it mounts to fail fast when the
application and the adapter resolved two different copies of
`@deviltea/widget-core`:

<!-- sample: integration-assert run -->
```ts
import { createWidgetPlugin, createWidgetSystem, undocumented } from '@deviltea/widget-core'
import { assertCoreRuntime, WidgetIntegrationError } from '@deviltea/widget-core/integration'

const plugin = createWidgetPlugin('label')
	.description(undocumented)
	.interfaces<Record<never, never>>()
	.done()
const blueprint = createWidgetSystem({ plugins: [plugin] })
	.createBlueprint({ id: 'l', type: 'label' })
if (blueprint.status !== 'valid')
	throw new Error('invalid')

assertCoreRuntime(blueprint.createRuntime()) // passes: produced by this copy of Core

try {
	assertCoreRuntime({ getWidget: () => null }) // a structural look-alike
}
catch (error) {
	if (error instanceof WidgetIntegrationError)
		console.log(error.code) // foreign-runtime
}
```

The error message is descriptive only; consumers discriminate by class and
`code`. Runtime disposal continues to use `WidgetSystemRuntimeDisposedError`
rather than being wrapped as an integration error.

### Writing an adapter

A renderer adapter (such as `@deviltea/widget-vue`) consumes a Runtime and
should rely only on the following, which is what the current implementation
provides and which Core's own tests exercise:

- **Stable identities.** `runtime.getWidget(id)` returns the same object every
  time. While nothing has changed, repeated reads return identical references:
  a Property's `get()` result, every `getDiagnostics()` snapshot (primitive,
  widget and Runtime aggregate). After a write that changes a Property's value,
  its `get()` returns a new result object. An adapter may therefore use
  reference equality as a cheap "changed" check for these snapshots. The
  guarantee is the implemented behavior, not a promise that a recompute with an
  equal value reuses the old object.
- **`subscribe()` evaluates.** Subscribing to a Property evaluates it
  immediately (it activates the dependency graph) but never calls your listener
  for that first evaluation, so read the current value with `get()` yourself
  when you subscribe. `subscribeDiagnostics()` and Event subscriptions never
  evaluate anything. Subscribing to State, Properties or diagnostics does not
  emit an initial value either.
- **Disposal.** Core does not notify State, Property, Event or diagnostic
  subscribers when a Runtime is disposed (their listeners just stop being
  called). An adapter that can outlive its Runtime learns of disposal through
  `runtime.subscribeDisposal()` (see [Disposal](#disposal)), and checks
  `runtime.isDisposed` before a live read, because a live read on a disposed
  Runtime throws `WidgetSystemRuntimeDisposedError`.
- **Listener exceptions are isolated.** A throwing listener never disturbs the
  writer or other listeners (see [Runtime diagnostics](#runtime-diagnostics)),
  so an adapter's listeners need not guard against each other. The one
  exception is a runaway Event loop: the emit re-entrancy guard's
  `WidgetSystemRuntimeReentrancyError` (and an engine stack overflow) passes
  through Event listeners, including through an emitter obtained from
  `getWidgetEventEmitter` (see [Events](#events)).
- **Do not mutate what you read.** State values and the resolved config are
  passed by reference.

## Inspection

`@deviltea/widget-core/inspection` is a dedicated, strictly readonly subpath
and a supported, semver-governed observation surface for any host: DevTools,
prototype players, test harnesses, and other inspectors over the compiler and
Runtime. "DevTools" describes where it came from, not a lower support tier. It
is not re-exported from the root entrypoint:

```ts
import { inspectBlueprint, inspectPlugin, inspectRuntime } from '@deviltea/widget-core/inspection'
```

The inspection surface only ever reports facts the core already knows or
already computed; it never sets State, invokes a Method, forces Property
evaluation, or otherwise changes the semantic behavior being inspected —
including when a subscription is active.

### Plugin inspection

`inspectPlugin(plugin)` projects everything passive that one completed plugin
declares, before any authored View or Blueprint exists. It is a superset of the
plugin's `system.catalog` entry (`type`, `capabilities`, slot names), so a host
that holds a plugin needs no System to list its members. Like the catalog it
carries semantic facts only: the prose is on `plugin.docs`, and the schema is
inferred from the plugin's interfaces type by tooling; neither is here.

```ts
const inspection = inspectPlugin(plugin)

inspection.type // the plugin type
inspection.capabilities // the same seven booleans as plugin.capabilities
inspection.slots // ReadonlyMap<string, PluginInspectionSlot> | null
// { type: 'slot', name: 'content' }

inspection.state
	?.get('count')
// { type: 'state', name: 'count', authorWritable: true | false }

inspection.properties
	?.get('label')
// { type: 'property', name: 'label', valueContractId: string | null }

inspection.events
	?.get('change')
// { type: 'event', name: 'change' }
```

The facade is identity-stable for the exact Plugin object and never executes
Plugin semantics. State, Property, and Event member facts with demonstrated
pre-Blueprint consumers are projected here; this is not speculative reflection
of every Plugin definition. A member map is `null` when that capability was not
declared; an explicitly declared empty capability produces an empty readonly
map. Declaration order and arbitrary string member names are preserved.

Contract descriptor object identity is deliberately not exposed. Integrations
compare `valueContractId` strings, so dynamically loaded/duplicated module
instances do not need to share the same JavaScript token object.

### Foreign inputs

`inspectPlugin`, `inspectBlueprint`, and `inspectRuntime` throw
`WidgetInspectionError` (exported from the inspection subpath, not the root)
when the argument was not produced by this loaded module instance, with `code`
`foreign-plugin`, `foreign-blueprint`, or `foreign-runtime` respectively. A
well-formed look-alike or an object from another `@deviltea/widget-core` copy is
rejected the same way. Discriminate by class and `code`.

### Blueprint inspection

```ts
const inspection = inspectBlueprint(blueprint)

inspection.rootNodeId // InspectionNodeId
inspection.nodes // every recovered source node, pre-order, including unresolved nodes
inspection.invalidCycles // Property-containing invalid evaluation SCCs
inspection.getNode(nodeId)
inspection.getNodeId(node) // null for a foreign/forged node
```

- `inspectBlueprint(blueprint)` is lazy opt-in but eager once called: the
  first call materializes one complete, frozen snapshot, cached per Blueprint
  instance (`inspectBlueprint(blueprint) === inspectBlueprint(blueprint)`).
  Building/reading it performs zero semantic execution.
- `InspectionNodeId` is a snapshot-local diagnostic identity only — unique
  within one snapshot, valid for resolved and unresolved nodes alike, with no
  stability guarantee across `recompile()` or separate snapshots. It is not a
  domain identifier and must never be used as a dependency target.
- Each node carries the existing public `BlueprintWidgetNode` (`node`) rather
  than a duplicate DTO, its `sourcePath` (the same structured path as
  `blueprint.getSourcePath(node)`), plus `sourceSlots` (recovered source topology, each
  entry's `placement` is `'slot'` when the raw slot key is plugin-declared and
  `'raw-slot'` otherwise — an unresolved node's slots are always `'raw-slot'`,
  and a malformed raw slot value produces no entry at all).
- A resolved node additionally carries `capabilities` (declared vs
  explicitly-empty presence for `config` / `slots` / `state` / `properties` /
  `methods` / `watchers` / `events`), `semanticSlots`, and `state` / `properties` /
  `methods` / `watchers` / `events` member inventories in declaration order. An Event
  member projects its `name` only; no argument metadata is invented. State members project normalized
  `authorWritable`; Property members project `valueContractId` alongside their
  compiler-derived dependencies. A method's `transitivelyWrites` (the Method
  writes State, itself or through the Methods it invokes), its
  `transitivelyEmits` (the Method declares an Event in `emits`, or invokes a
  Method that does, transitively) and the Blueprint's `invalidCycles` are read
  directly off the existing compiler graph analysis — inspection never re-runs
  its own SCC, write-effect or emit-effect traversal. A Method is read-only,
  and so usable by a Property, exactly when both facts are `false`: a tool
  that filtered candidate Methods on `transitivelyWrites === false` alone must
  also test `transitivelyEmits === false`. Inspection does not list the
  `emits` a Method declares, and `inspectPlugin` has no Method or watcher inventory.
- A watcher member projects `immediate`, and each of its dependencies carries
  `triggers`: whether its `on` picked it.
- Each `property`/`method`/`watcher` member exposes its declared dependencies, flattened
  to `{ path, reference, status, ... }` facts: `path` is the exact container
  path from the `registerDeps()` return root (object keys stay strings
  verbatim, array/tuple indices stay numbers — never stringified). `status` is
  `'resolved'` (with the semantically-resolved `target`), `'absent'` (legal
  optional cardinality-0 target, no Diagnostic), or `'invalid'` (every other
  resolution failure — ambiguous/missing targets carry no `targetNodeId`;
  unique-but-unresolved-target/missing-capability/missing-member failures do).
  Status is always read from compiler-authoritative data, never reconstructed
  from Diagnostics; the existing Blueprint Diagnostic surface remains the authoritative
  human-readable explanation.

### Runtime inspection

```ts
const inspection = inspectRuntime(runtime)

inspection.blueprint // === inspectBlueprint(runtime.blueprint)
inspection.getWidget(nodeId) // RuntimeWidgetInspection | null
```

```ts
const widgetInspection = inspection.getWidget(nodeId)!
widgetInspection.getState('count')
	?.getSnapshot() // { value: T | null }
widgetInspection.getProperty('doubled')
	?.getSnapshot() // never-evaluated | completed
widgetInspection.getEvent('change')
	?.subscribe((args) => { /* readonly occurrence args */ })
```

- `getState` / `getProperty` return `null` only when the member/capability
  does not exist; values are dynamically `unknown`-typed (strongly-typed
  access remains the job of the ordinary Runtime surface). There is
  deliberately no Method runtime inspection in v1 — no `getMethod`, no
  invocation facts, no history.
- Both `RuntimeStateInspection`/`RuntimePropertyInspection` follow the same
  `{ getSnapshot(), subscribe(listener) }` shape: `getSnapshot()` is a passive
  read, and `subscribe()` observes *future* changes only — no immediate
  emission, and never an event log.
- Retained facts start at Runtime creation, independent of whether/when
  `inspectRuntime()` is first called. State inspection reflects the current
  authoritative value, publishing a fresh `{ value }` snapshot only when a
  write actually changes it (a rejected write publishes nothing). When a subscriber
  that hears of a write sets the State again before that call has returned, the value that was replaced is published first, except
  after a `set()` of your own in a Runtime without watchers: a value of that `set()` which a subscriber of a State or
  a Property, or an effect, has replaced is not published there. Property
  inspection starts `{ status: 'never-evaluated' }` and publishes a fresh
  `{ status: 'completed', result }` on every naturally completed evaluation
  attempt (ok or semantic failure) — two equal completions still notify
  twice, and a callback throw or thenable violation never replaces the latest
  snapshot. The snapshot is current as soon as the evaluation completes; its
  listeners are notified once the Runtime call in progress has finished (see
  [When Property inspection listeners run](#when-property-inspection-listeners-run)).
- Reading or subscribing through inspection never activates a Property, never
  executes a Method, and never creates a tracked `alien-signals` dependency —
  even a `getSnapshot()` call made from inside an external `effect`/`computed`
  is an untracked read.
- Already-retained facts (and not-yet-obtained member facades) stay readable
  after `runtime.dispose()`, including the very first `inspectRuntime(runtime)`
  call happening after disposal — this is deliberately different from the
  live Runtime surface. Only `subscribe()` is gated on disposal: a *new*
  subscription after `dispose()` throws `WidgetSystemRuntimeDisposedError`,
  while subscriptions made before disposal are silently detached (no final
  emission) and their unsubscribe functions stay safe/idempotent. Inspection
  retains no history, method calls, timestamps, or profiling data beyond the
  already-documented current/last facts.

#### When Property inspection listeners run

A completed evaluation becomes the Property's inspection fact at once: from
then on `getSnapshot()` returns it. Its listeners are notified later, when the
outermost Runtime call in progress (the `get()`, `subscribe()`, `set()`, Method
call, `loadState()` or `resetState()` that caused the evaluation) has finished its work, and
before that call returns. A listener therefore never runs while Core is still
evaluating Properties or notifying subscribers. It may read Properties, write
State or call Methods: what it reads is current, and what it writes is
propagated like any other write. A subscription created by `subscribe()`
already exists when those listeners run, so it is notified of what they write.

- The completions of one call are delivered in the order they happened, each
  with its own snapshot. When a Property completes twice in one call (a Method
  reads it, writes a State it depends on and reads it again), its listeners are
  called twice, and during the first call `getSnapshot()` already returns the
  second completion.
- Within one call, Property inspection listeners run after that call's State
  and Property subscribers, diagnostics listeners and State inspection
  listeners. A State inspection listener still runs when the write happens.
- A listener unsubscribed before its turn is not called. A listener subscribed
  after a completion is not called for it, even when that completion has not
  been delivered yet.
- If the Runtime is disposed later in the same call (for example by a
  subscriber), the completions not delivered yet are dropped, because
  subscriptions are detached without a final call. `getSnapshot()` still
  returns them.
- What a listener does can complete more Properties. Those completions are
  delivered in the same call, after the ones already waiting. A listener that
  keeps changing what it observes (on every completion it writes a State its
  own Property depends on) is stopped after an internal number of rounds, or of
  notifications when each causes several more: every
  notification of that call not delivered yet is dropped, including those of
  other listeners and other Properties, and a `RangeError` is reported the way
  an exception thrown by a listener is (see
  [Receiving isolated errors](#receiving-isolated-errors)). Facts (`getSnapshot()`), State
  values and subscribers stay consistent, and later calls deliver as usual.

**Not supported.** Some code runs while a Property is being evaluated, and Core
cannot postpone it: a `compute`, a dependency `.validate()` refinement, the
`validateArgs` of a Method a Property depends on. Through its declared
dependencies a Property can reach only read-only Methods, which emit nothing
(see [Methods](#methods)), so no Event listener runs there. Event listeners and
Event inspection listeners do run during an evaluation when a `compute` (or
other plugin code) invokes a Method through a Runtime it holds by closure, or
emits through a renderer emitter from
[`@deviltea/widget-core/integration`](#renderer-adapter-integration): neither
route is covered by the read-only rule. When this code uses a Runtime it holds
by closure instead of its declared dependencies, the outcome is not guaranteed
if it:

- reads, with `get()` or `subscribe()`, a Property whose evaluation is in
  progress or that depends on one (a cycle the Blueprint cannot see). The read
  can return the previous value, which can then stay cached until a write
  reaches it. On a first evaluation the read can recurse until the engine's
  stack overflows;
- writes State, calls a Method, or calls `loadState()` or `resetState()`. Other values can stay
  out of date until a later write reaches them, and subscribers can miss a
  notification;
- calls `dispose()`. When the evaluation is one that a write's flush started
  for a subscription, the write in progress can throw an internal
  `TypeError` instead of `WidgetSystemRuntimeDisposedError`.

A `compute` that reads, the same way, a Property that does not depend on the
one being evaluated (for example in another Runtime) gets that Property's
current value, but the read becomes a dependency the Blueprint does not show:
whenever that Property changes, a subscribed reading Property is evaluated again
and its subscribers are notified, even with an equal value (an unsubscribed one is
evaluated on its next read); and once that other Runtime
is disposed, the `compute` throws `WidgetSystemRuntimeDisposedError`, which the
reading Property's `get()` rethrows (its subscriptions skip that recompute, see
[Runtime Properties](#runtime-properties)). Each such read also goes through everything
that is out of date below the Property it reads: many of them above many Properties take time
that grows with the product of both numbers. And when the reading Property depends on one that
overflows the stack, an `effect` that reads both through a `computed` of your own can miss
a change. Declare the dependency instead when
you can, and do the rest from a subscriber, from an inspection listener or
later, for example in a microtask.

Also not supported: wrapping Runtime calls in your own `alien-signals` batch
(`startBatch()` and `endBatch()` of the same `alien-signals` copy Core imports).
The flush then happens after every Runtime call has returned, so subscribers and
inspection listeners can again run while Core is notifying, and a listener that
writes can make another subscriber miss its last value.

A `compute` that reads a `signal` of your own, made with that copy, is evaluated again
when the signal changes, and its subscribers are notified. But that write is not a call
into the Runtime: `alien-signals` starts the evaluation itself, while it notifies, so
Core cannot postpone what the evaluation causes until everything is settled. Other
effects and subscribers can then keep an old value, and `get()` can return one, also
after later writes of that `signal`, when:

- the evaluation changes the diagnostics of a Property, or of a Method that a `compute`
  calls, while a listener is subscribed to them, or an effect or a `computed` of your own
  has read them, alone or as part of the diagnostics of the widget or the Runtime;
- an inspection listener of a Property that is evaluated there does more than read
  States: it reads other Properties, calls a Method or writes;
- a `compute` that is evaluated there creates a Runtime, subscribes to it or reads it, and writes it then;
- a listener of a Property that is notified there writes a State or calls a Method, and
  that comes back to the Property, for example through another listener that writes;
- a `computed` of your own calls a Method, also one that only reads, `loadState()` or `resetState()`, or sets a State that
  something observes, or with a value that is rejected or that clears the diagnostics of a rejected one;
- a Property below overflowed the stack.

A listener that runs there must not end another subscription either, or the write of the
`signal` can throw an error of `alien-signals`; and the isolated-error handler can run
between two subscribers.

Put the value in a State instead, and write that: Core then settles what the evaluation causes before anyone is told.
What stays is a limit of `computed`s of your own that you read outside every effect, or for the first time in one: reading one
that is stale, `alien-signals` itself can start what is below it, too, such as the evaluation of a Property.

- When that leads to a write of a State that a chain of `computed`s reads too (by an inspection listener of the Property, by an
  effect that hears of its changed diagnostics, or by a `computed` that sets the State), a `computed` further up in the chain can
  keep the old value until something below it changes again.
- When the evaluation calls an inspection listener that reads another Property which depends on that one, the other Property can keep the old
  value, and miss later changes in the same way.

Before you read the `computed`, read on its own what is below it: the Property, or the `computed` that sets the State.

Whatever is written, an `effect` of your own that both reads a value and writes a State
or calls a Method can miss a value, or even hear of no later one. The write notifies the others at once, while the
effect still runs, and `alien-signals` does not run an effect again for what one of them
changes meanwhile. Give the write an effect of its own that reads only what it writes from. In the same way, an effect
whose first run evaluates a Property does not hear of what an inspection listener of that Property writes then: read
the Property once before you create the effect.

#### Event inspection: `getEvent(name)`

`RuntimeWidgetInspection.getEvent(name)` is a passive occurrence channel for
Events (see [Events](#events)). Unlike State and Property inspection it has no
`getSnapshot()`: it reports occurrences only. It makes these guarantees:

1. It returns `null` only when the Event member or capability is absent. The
   facade is identity-stable and can still be obtained after dispose.
2. It is passive: it grants no emit authority and never changes emission,
   public listener membership or order, or any exception the emitter sees.
3. For one emit, all inspection listeners run **before** any public listener.
   The public audience is snapshotted before inspection listeners run, so an
   inspection callback cannot join the current public delivery.
4. The inspection audience is snapshotted per occurrence. Subscribing or
   unsubscribing during delivery affects only later emits.
5. A throwing inspection listener is isolated. The error does not reach the
   emitter, other inspection listeners, or public listeners, and it is
   reported outside the emit call, except that an isolated-error handler
   receives it at once when no Runtime call is in progress (an emit made
   through `/integration` outside one; see
   [Receiving isolated errors](#receiving-isolated-errors)). The reporting
   mechanism is not normative.
6. Each occurrence passes one **shallow-frozen** args array, shared by that
   occurrence's inspection listeners. The elements are the emitted references;
   Core does not clone or deep-freeze them. Core retains nothing after `emit`
   returns.
7. The occurrence is published when `emit` starts. Inspection observes it even
   if a later public listener throws.
8. Future occurrences only: no replay, history, or immediate emission.
9. After dispose, a new `subscribe()` throws `WidgetSystemRuntimeDisposedError`.
   Earlier subscriptions are detached without a final call, and unsubscribe
   stays idempotent.
10. Listeners run untracked: reading Runtime facts inside one adds no reactive
    dependency.

Not guaranteed: what happens when an inspection listener synchronously writes
State or invokes Methods, beyond ordinary Runtime rules. Hosts that react to
an occurrence should defer the work, for example to a microtask.

## Guides

### Async work

Core is synchronous by design, and that is a deliberate boundary rather than a
missing feature. Every semantic callback is synchronous, a returned Promise is a
contract violation, and a callback's dependency and `emit` callables stop working
when the callback returns (see
[Callback context lifetime](#callback-context-lifetime)). Asynchronous work
therefore lives in the **host**: the host awaits it, and the result re-enters
Core through ordinary synchronous State writes and Method calls, made from the
host's own code and never from inside a Core callback.

**The simplest form.** Model the work's progress as State (a `status` member plus
whatever data the result needs), await the work in the host, and write the
outcome through the public Runtime surface. Write the data before the status, so
that anything observing `ready` finds the data already in place.

<!-- sample: async run -->
```ts
import { createWidgetPlugin, createWidgetSystem, undocumented } from '@deviltea/widget-core'

type Status = 'idle' | 'loading' | 'ready' | 'failed'

const profilePlugin = createWidgetPlugin('profile')
	.description(undocumented)
	.interfaces<{ state: { status: Status, title: string | null } }>()
	.state(state => state
		.status({
			description: undocumented,
			validate: (input): input is Status =>
				input === 'idle' || input === 'loading' || input === 'ready' || input === 'failed',
			default: () => 'idle',
		})
		.title({
			description: undocumented,
			validate: (input): input is string | null => input === null || typeof input === 'string',
			default: () => null,
		}))
	.done()

const blueprint = createWidgetSystem({ plugins: [profilePlugin] })
	.createBlueprint({ id: 'profile-1', type: 'profile' })
if (blueprint.status !== 'valid')
	throw new Error('invalid')
const runtime = blueprint.createRuntime()
const profile = runtime.getWidget('profile-1')
if (profile?.type !== 'profile')
	throw new Error('not found')
const { state } = profile

// The host owns the effect: it awaits, then writes the outcome back into State.
async function load(fetchTitle: () => Promise<string>): Promise<void> {
	state.status.set('loading')
	try {
		const title = await fetchTitle()
		state.title.set(title)
		state.status.set('ready')
	}
	catch {
		state.status.set('failed')
	}
}

await load(() => Promise.resolve('Ada Lovelace'))
console.log(state.status.get(), state.title.get()) // ready Ada Lovelace

await load(() => Promise.reject(new Error('offline')))
console.log(state.status.get(), state.title.get()) // failed Ada Lovelace
```

`status` is an ordinary State member, so a renderer, a Property or a host
subscriber observes loading, ready and failed like any other change.

**When several members change together.** Each `state.set()` is its own write and
notifies its subscribers on its own, so a Property that reads two members is
recomputed, and its subscribers are called, once per write, and the first call
sees a half-updated result. One Method invocation is one batch: the writes inside
it are applied together, dependents recompute once, and subscribers are notified
once with the final values. When a result touches more than one member, commit it
through a single Method.

<!-- sample: async-batch run -->
```ts
import { createWidgetPlugin, createWidgetSystem, undocumented } from '@deviltea/widget-core'

type Status = 'loading' | 'ready'

interface ProfileInterfaces {
	state: { status: Status, title: string | null }
	properties: { headline: string }
	methods: { commit: (title: string) => null }
}

const profilePlugin = createWidgetPlugin('profile')
	.description(undocumented)
	.interfaces<ProfileInterfaces>()
	.state(state => state
		.status({
			description: undocumented,
			validate: (input): input is Status => input === 'loading' || input === 'ready',
			default: () => 'loading',
		})
		.title({
			description: undocumented,
			validate: (input): input is string | null => input === null || typeof input === 'string',
			default: () => null,
		}))
	.properties(properties => properties
		.headline({
			description: undocumented,
			registerDeps: ({ dep }) => ({
				status: dep.self.state.get('status'),
				title: dep.self.state.get('title'),
			}),
			compute: ({ deps }) => {
				const status = deps.status()
				const title = deps.title()
				return `${status.ok ? status.value : '?'}: ${title.ok ? title.value : '?'}`
			},
		}))
	.methods(methods => methods
		// One invocation is one batch: both writes land together.
		.commit({
			description: undocumented,
			validateArgs: (args): args is [string] => args.length === 1 && typeof args[0] === 'string',
			registerDeps: ({ dep }) => ({
				setStatus: dep.self.state.set('status'),
				setTitle: dep.self.state.set('title'),
			}),
			execute: ({ args: [title], deps }) => {
				deps.setTitle(title)
				deps.setStatus('ready')
				return null
			},
		}))
	.done()

function createProfile() {
	const blueprint = createWidgetSystem({ plugins: [profilePlugin] })
		.createBlueprint({ id: 'profile-1', type: 'profile' })
	if (blueprint.status !== 'valid')
		throw new Error('invalid')
	const widget = blueprint.createRuntime()
		.getWidget('profile-1')
	if (widget?.type !== 'profile')
		throw new Error('not found')
	return widget
}

// Two separate writes: the Property subscriber runs twice, and the first run sees a mix.
const separate = createProfile()
separate.properties.headline.subscribe((result) => {
	console.log('separate:', result.ok ? result.value : 'failed')
})
separate.state.title.set('Ada Lovelace') // separate: loading: Ada Lovelace
separate.state.status.set('ready') // separate: ready: Ada Lovelace

// One Method invocation: one batch, one notification, final values only.
const batched = createProfile()
batched.properties.headline.subscribe((result) => {
	console.log('batched:', result.ok ? result.value : 'failed')
})
batched.methods.commit('Ada Lovelace') // batched: ready: Ada Lovelace
```

**Cancelling on disposal.** `runtime.subscribeDisposal(listener)` runs a listener
once, synchronously, when the Runtime is disposed (see [Disposal](#disposal)).
Pair it with a host-side `AbortController` to stop pending work: pass the
controller's `signal` to the work, abort it from the listener, and unsubscribe
when the work settles so a long-lived Runtime does not accumulate listeners. The
listener cancels the host's own work; it cannot touch the Runtime, which is
already disposed by then.

<!-- sample: async-cancel run -->
```ts
import { createWidgetPlugin, createWidgetSystem, undocumented } from '@deviltea/widget-core'

const plugin = createWidgetPlugin('profile')
	.description(undocumented)
	.interfaces<{ state: { title: string | null } }>()
	.state(state => state
		.title({
			description: undocumented,
			validate: (input): input is string | null => input === null || typeof input === 'string',
			default: () => null,
		}))
	.done()
const blueprint = createWidgetSystem({ plugins: [plugin] })
	.createBlueprint({ id: 'profile-1', type: 'profile' })
if (blueprint.status !== 'valid')
	throw new Error('invalid')
const runtime = blueprint.createRuntime()

// Stands in for `fetch(url, { signal })`: settles later, rejects when aborted.
function fetchTitle(title: string, milliseconds: number, signal: AbortSignal): Promise<string> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(resolve, milliseconds, title)
		signal.addEventListener('abort', () => {
			clearTimeout(timer)
			reject(signal.reason)
		}, { once: true })
	})
}

async function load(title: string, milliseconds: number): Promise<void> {
	const controller = new AbortController()
	const stopOnDisposal = runtime.subscribeDisposal(() => controller.abort())
	try {
		const result = await fetchTitle(title, milliseconds, controller.signal)
		runtime.getWidget('profile-1')?.state.title.set(result)
		console.log('loaded', result)
	}
	catch {
		console.log('cancelled')
	}
	finally {
		stopOnDisposal() // the work has settled: stop listening
	}
}

await load('Ada', 5) // loaded Ada
const pending = load('Grace', 1000)
runtime.dispose() // aborts the pending request synchronously
await pending // cancelled
```

`runtime.isDisposed` still has a job. Work that cannot be cancelled (a promise
that takes no `AbortSignal`, or a callback that is already queued) resumes after
its `await` whether or not the Runtime is still alive, and a State write or a
Method call on a disposed Runtime throws. Check `runtime.isDisposed` before the
write for such work. `subscribeDisposal()` also throws on a Runtime that is
already disposed, so check there first when the Runtime may already be gone.

**When requests can overlap.** If the host can start a second request before the
first one settles, a slow first response can arrive after a fast second one and
overwrite it. Aborting the old request is the best fix when the work supports it.
When it does not, make the commit Method ignore a response whose ticket is no
longer the newest. This is the heaviest form and is only needed for overlapping,
uncancellable work: a `begin` Method issues a ticket (the next number, kept in
State), and `settle` takes the ticket together with the result and ignores it
when it is stale.

<!-- sample: async-ticket run -->
```ts
import { createWidgetPlugin, createWidgetSystem, undocumented } from '@deviltea/widget-core'

type Status = 'idle' | 'loading' | 'ready' | 'failed'

interface ProfileInterfaces {
	state: { status: Status, requestId: number, data: string | null }
	methods: {
		begin: () => number
		settle: (requestId: number, data: string | null) => boolean
	}
}

const profilePlugin = createWidgetPlugin('profile')
	.description(undocumented)
	.interfaces<ProfileInterfaces>()
	.state(state => state
		.status({
			description: undocumented,
			validate: (input): input is Status =>
				input === 'idle' || input === 'loading' || input === 'ready' || input === 'failed',
			default: () => 'idle',
		})
		.requestId({ description: undocumented, validate: (input): input is number => typeof input === 'number', default: () => 0 })
		.data({ description: undocumented, validate: (input): input is string | null => input === null || typeof input === 'string', default: () => null }))
	.methods(methods => methods
		// Marks a load as started and hands the host a ticket.
		.begin({
			description: undocumented,
			validateArgs: (args): args is [] => args.length === 0,
			registerDeps: ({ dep }) => ({
				requestId: dep.self.state.get('requestId'),
				setRequestId: dep.self.state.set('requestId'),
				setStatus: dep.self.state.set('status'),
			}),
			execute: ({ deps }) => {
				const current = deps.requestId()
				const next = (current.ok ? current.value ?? 0 : 0) + 1
				deps.setRequestId(next)
				deps.setStatus('loading')
				return next
			},
		})
		// Commits a result (`null` means the request failed); a stale ticket is ignored.
		.settle({
			description: undocumented,
			validateArgs: (args): args is [number, string | null] =>
				args.length === 2 && typeof args[0] === 'number' && (args[1] === null || typeof args[1] === 'string'),
			registerDeps: ({ dep }) => ({
				requestId: dep.self.state.get('requestId'),
				setStatus: dep.self.state.set('status'),
				setData: dep.self.state.set('data'),
			}),
			execute: ({ args: [requestId, data], deps }) => {
				const current = deps.requestId()
				if (!current.ok || current.value !== requestId)
					return false
				if (data === null) {
					deps.setStatus('failed')
					return true
				}
				deps.setData(data)
				deps.setStatus('ready')
				return true
			},
		}))
	.done()

const blueprint = createWidgetSystem({ plugins: [profilePlugin] })
	.createBlueprint({ id: 'profile-1', type: 'profile' })
if (blueprint.status !== 'valid')
	throw new Error('invalid')
const runtime = blueprint.createRuntime()
const profile = runtime.getWidget('profile-1')
if (profile?.type !== 'profile')
	throw new Error('not found')

async function load(fetchProfile: () => Promise<string>): Promise<void> {
	const ticket = profile!.methods.begin()
	if (!ticket.ok)
		return
	let data: string | null
	try {
		data = await fetchProfile()
	}
	catch {
		data = null
	}
	if (runtime.isDisposed) // uncancellable work resumes here, and a Method call would throw
		return
	profile!.methods.settle(ticket.value, data)
}

const slow = load(() => new Promise<string>(resolve => setTimeout(resolve, 20, 'old')))
const fast = load(() => Promise.resolve('new'))
await Promise.all([slow, fast])
console.log(profile.state.status.get(), profile.state.data.get()) // ready new (the stale response was ignored)

const late = load(() => new Promise<string>(resolve => setTimeout(resolve, 10, 'late')))
runtime.dispose()
await late // no throw after disposal
```

Events are host-facing notifications. They cannot be dependency targets, so
"loading finished" is observed by subscribing to the `status` State (or to a
Property derived from it), or to an Event, from the host or an adapter.

### Persisted documents

Validity is all-or-nothing: a Blueprint is `'valid'` only when its whole tree is
valid, and only a valid Blueprint creates a Runtime. A source saved earlier can
become invalid when the code moves on: it may reference a plugin type that was
removed, or carry a config shape that changed. Core does not migrate or
version documents; the host repairs the stored source and Core tells it where
the problems are. The tools are the Blueprint's diagnostics,
`blueprint.getSourcePath(node)` (the exact path of a diagnostic's node inside the
source), and `SourcePatch` through a `WidgetDocument`, which re-compiles after
every committed patch.

The recipe below repairs one diagnostic per pass until the document is valid or
a pass makes no progress (the pass limit bounds a repair that never converges).
It drops widgets whose plugin type no longer exists and migrates an old config
shape (`stepSize` to `step`). The stored input is never modified, because
patches are copy-on-write.

<!-- sample: persisted run -->
```ts
import type { SourcePatch, WidgetChild, WidgetDocument } from '@deviltea/widget-core'
import { createWidgetDocument, createWidgetPlugin, createWidgetSystem, undocumented } from '@deviltea/widget-core'

interface CounterInterfaces {
	config: { raw: { step: number } | null, resolved: { step: number } }
	state: { count: number }
}
interface PanelInterfaces { slots: { content: WidgetChild } }

const counterPlugin = createWidgetPlugin('counter')
	.description(undocumented)
	.interfaces<CounterInterfaces>()
	.config({
		description: undocumented,
		validate: (input): input is { step: number } | null =>
			input === null || (typeof input === 'object' && !Array.isArray(input) && typeof (input as { step?: unknown }).step === 'number'),
		resolve: rawConfig => ({ step: rawConfig?.step ?? 1 }),
	})
	.state(state => state.count({
		description: undocumented,
		validate: (input): input is number => typeof input === 'number',
		default: () => 0,
	}))
	.done()
const panelPlugin = createWidgetPlugin('panel')
	.description(undocumented)
	.interfaces<PanelInterfaces>()
	.slots({ content: { description: undocumented } })
	.done()

const system = createWidgetSystem({ plugins: [counterPlugin, panelPlugin] })

/** Returns the repair for the first diagnostic it understands, or `null` when it cannot help. */
function repair(blueprint: ReturnType<WidgetDocument['getSnapshot']>['blueprint']): SourcePatch | null {
	for (const diagnostic of blueprint.diagnostics) {
		if (!('node' in diagnostic.location))
			continue // a whole-source diagnostic (for example a non-JSON value) has no node to repair
		const node = diagnostic.location.node
		const path = blueprint.getSourcePath(node) // a SourcePatch path addressing exactly this node

		// A plugin type that no longer exists: drop the widget from its slot (the root cannot be dropped).
		if (diagnostic.code === 'unknown-widget-type')
			return path !== null && path.length > 0 ? [{ op: 'remove', path }] : null

		// An old config shape: migrate `stepSize` to `step`, or drop a config we cannot read.
		if (diagnostic.code === 'invalid-widget-config' && node.resolved && node.type === 'counter' && path !== null) {
			const old = (node.source as { config?: { stepSize?: unknown } }).config
			if (typeof old?.stepSize === 'number')
				return [{ op: 'replace', path: [...path, 'config'], value: { step: old.stepSize } }]
			return [{ op: 'remove', path: [...path, 'config'] }]
		}
		return null // anything else is not something this migration knows how to fix
	}
	return null
}

/** Repairs a stored source. Returns the repaired document, or `null` when it cannot be made valid. */
function sanitize(stored: unknown) {
	const document = createWidgetDocument({ system, source: stored })
	for (let pass = 0; pass < 100; pass++) {
		const { blueprint } = document.getSnapshot()
		if (blueprint.status === 'valid')
			return document
		const patch = repair(blueprint)
		if (patch === null || !document.applyPatch(patch).ok)
			return null
	}
	return null
}

const stored = {
	id: 'panel-1',
	type: 'panel',
	slots: {
		content: [
			{ id: 'banner-1', type: 'legacy-banner' }, // plugin removed since the document was saved
			{ id: 'counter-1', type: 'counter', config: { stepSize: 5 } }, // config renamed since
		],
	},
}

console.log(system.createBlueprint(stored).status) // invalid
const document = sanitize(stored)
if (document === null)
	throw new Error('unrecoverable')
const repaired = document.getSnapshot()
console.log(repaired.blueprint.status, JSON.stringify(repaired.blueprint.source))
// valid {"id":"panel-1","type":"panel","slots":{"content":[{"id":"counter-1","type":"counter","config":{"step":5}}]}}
console.log(JSON.stringify(stored)
	.includes('legacy-banner')) // true: the stored input itself is untouched
```

A repair that cannot make the document valid should leave it invalid and
surface the diagnostics (to the author, or to a recovery screen) instead of
guessing; an invalid Blueprint stays fully navigable for exactly that purpose.

**Carrying State across versions.** Runtime State is never part of the source.
To keep it when the source is replaced, take `runtime.snapshotState()` from the
old Runtime and pass it to `loadState()` of the next one. The snapshot
is keyed by widget id and member key, so it follows widgets whose ids survive the
edit. Entries for widgets or members that no longer exist are not an error:
`loadState()` skips them, sets the rest, and returns one `unknown-state-widget` /
`unknown-state-member` diagnostic for each, which you can ignore or log. A value
the new Blueprint's `validate` rejects leaves that State at its `default`. If a
State with a `default` can be cleared to `null`, take the snapshot with
`{ includeNull: true }` (see [`snapshotState()`](#snapshotting-state-snapshotstate) for
what that does to other `null` States), or the next Runtime starts it at its `default`
again. A [watcher](#watchers) that the load triggers writes its State after the snapshot did,
so a value the user had edited there is replaced. Pass
[`{ ignoreWatchers: true }`](#loading-complete-values-ignorewatchers) to keep it, unless watchers of the new
Blueprint should fill in what the snapshot does not have.

<!-- sample: state-carry-over run -->
```ts
import type { WidgetChild } from '@deviltea/widget-core'
import { createWidgetPlugin, createWidgetSystem, undocumented } from '@deviltea/widget-core'

const counterPlugin = createWidgetPlugin('counter')
	.description(undocumented)
	.interfaces<{ state: { count: number } }>()
	.state(state => state.count({
		description: undocumented,
		validate: (input): input is number => typeof input === 'number',
		default: () => 0,
	}))
	.done()
const panelPlugin = createWidgetPlugin('panel')
	.description(undocumented)
	.interfaces<{ slots: { content: WidgetChild } }>()
	.slots({ content: { description: undocumented } })
	.done()
const system = createWidgetSystem({ plugins: [counterPlugin, panelPlugin] })

function createRuntime(source: unknown) {
	const blueprint = system.createBlueprint(source)
	if (blueprint.status !== 'valid')
		throw new Error('invalid')
	return blueprint
}

const first = createRuntime({
	id: 'panel-1',
	type: 'panel',
	slots: { content: [{ id: 'counter-1', type: 'counter' }] },
})
	.createRuntime()
const counter = first.getWidget('counter-1')
if (counter?.type !== 'counter')
	throw new Error('missing')
counter.state.count.set(7)
const saved = first.snapshotState() // { 'counter-1': { count: 7 } }; members that are null are omitted

// The edited source keeps counter-1 and adds counter-2.
const nextBlueprint = createRuntime({
	id: 'panel-1',
	type: 'panel',
	slots: { content: [{ id: 'counter-1', type: 'counter' }, { id: 'counter-2', type: 'counter' }] },
})
const next = nextBlueprint.createRuntime()
const skipped = next.loadState(saved)
const carried = next.getWidget('counter-1')
console.log(carried?.type === 'counter' ? carried.state.count.get() : 'missing') // 7
console.log(skipped.length, next.getDiagnostics().length) // 0 0
```

### Editing a document that is currently invalid

An editor or live preview spends much of its time in a document that does not
compile: a plugin type is half typed, a config value is mid-edit. Core's rule for
this is fixed. Validity is all-or-nothing: a Blueprint with any diagnostic creates
no Runtime, Core does not run part of an invalid document, and it does not
quarantine or prune the invalid part. What to show while a document is invalid is
the host's decision. The tools are the ones the
[Persisted documents](#persisted-documents) guide already uses: the Blueprint's
diagnostics, `blueprint.getSourcePath(node)`, and a `WidgetDocument`, which
re-compiles after every committed patch.

The usual pattern keeps the last valid state on screen and treats an invalid
commit as information to display, not as a reason to tear anything down:

1. Keep the last valid Blueprint's Runtime running and rendered.
2. When a commit produces an invalid Blueprint, leave that Runtime alone and
   present the new Blueprint's diagnostics next to it. For each diagnostic,
   `blueprint.getSourcePath(node)` gives the path of the offending node in the
   source, so the editor can point at it.
3. When a later commit is valid again, create the next Runtime from it, carry
   State over by passing the old Runtime's `snapshotState()` to its
   `loadState()` (see
   [Carrying State across versions](#persisted-documents)), and dispose the
   previous Runtime.

The session below implements exactly that on top of `createWidgetDocument`.
`apply(patch)` commits a patch, and a document subscriber decides between
"promote" and "keep what is showing", so every edit goes through the same rule.
The script walks valid, invalid, valid again and prints what a UI would show at
each step.

<!-- sample: editing-invalid run -->
```ts
import type { SourcePatch, WidgetChild, WidgetSystemRuntime } from '@deviltea/widget-core'
import { createWidgetDocument, createWidgetPlugin, createWidgetSystem, undocumented } from '@deviltea/widget-core'

const counterPlugin = createWidgetPlugin('counter')
	.description(undocumented)
	.interfaces<{ state: { count: number } }>()
	.state(state => state.count({
		description: undocumented,
		validate: (input): input is number => typeof input === 'number',
		default: () => 0,
	}))
	.done()
const panelPlugin = createWidgetPlugin('panel')
	.description(undocumented)
	.interfaces<{ slots: { content: WidgetChild } }>()
	.slots({ content: { description: undocumented } })
	.done()
const plugins = [counterPlugin, panelPlugin] as const
const system = createWidgetSystem({ plugins })

function createEditingSession(source: unknown) {
	const document = createWidgetDocument({ system, source })
	let runtime: WidgetSystemRuntime<typeof plugins> | null = null // the last valid Runtime, if any
	let problems: string[] = [] // the diagnostics of the newest revision, empty while it is valid

	function show({ blueprint }: ReturnType<typeof document.getSnapshot>): void {
		if (blueprint.status === 'invalid') {
			// Keep the last valid Runtime running; only the problems change.
			problems = blueprint.diagnostics.map((diagnostic) => {
				const node = 'node' in diagnostic.location ? diagnostic.location.node : blueprint.root
				return `${diagnostic.code} at /${(blueprint.getSourcePath(node) ?? []).join('/')}`
			})
			return
		}
		problems = []
		// Valid again: carry State over to the next Runtime, then dispose the previous one.
		const next = blueprint.createRuntime()
		if (runtime !== null) {
			next.loadState(runtime.snapshotState())
			runtime.dispose()
		}
		runtime = next
	}

	show(document.getSnapshot())
	document.subscribe(snapshot => show(snapshot))

	return {
		apply: (patch: SourcePatch) => document.applyPatch(patch),
		get runtime() { return runtime },
		get problems() { return problems },
	}
}

const session = createEditingSession({
	id: 'panel-1',
	type: 'panel',
	slots: { content: [{ id: 'counter-1', type: 'counter' }] },
})

// What a UI would show: the live Runtime's state, and the problems with the newest edit.
function render(label: string): void {
	const counter = session.runtime?.getWidget('counter-1')
	const count = counter?.type === 'counter' ? counter.state.count.get() : 'none'
	console.log(`${label}: showing count=${count}; problems: ${session.problems.length === 0 ? 'none' : session.problems.join(', ')}`)
}

const first = session.runtime
const counter = first?.getWidget('counter-1')
if (counter?.type !== 'counter')
	throw new Error('missing')
counter.state.count.set(3)
render('valid') // valid: showing count=3; problems: none

// A half-typed plugin type: the document is invalid, the last valid Runtime keeps running.
session.apply([{ op: 'replace', path: '/slots/content/0/type', value: 'count' }])
render('invalid') // invalid: showing count=3; problems: unknown-widget-type at /slots/content/0
console.log(session.runtime === first) // true: nothing was torn down

// The user keeps interacting with what is still showing.
counter.state.count.set(4)

// The edit is completed: a new Runtime carries the State over and the old one is disposed.
session.apply([{ op: 'replace', path: '/slots/content/0/type', value: 'counter' }])
render('valid again') // valid again: showing count=4; problems: none
console.log(session.runtime === first, first?.isDisposed) // false true

// A document that is invalid from the start has no Runtime to keep showing.
const broken = createEditingSession({ id: 'panel-1', type: 'panel', slots: { content: [{ id: 'x', type: 'oops' }] } })
console.log(broken.runtime, broken.problems) // null [ 'unknown-widget-type at /slots/content/0' ]
```

Three details of the session are choices rather than requirements. Creating the
next Runtime before disposing the previous one means a failure while creating it
leaves what is showing intact. Snapshot entries for widgets or members the edit
removed come back as the Runtime diagnostics described under
[Carrying State across versions](#persisted-documents), so filter them out of the
snapshot if the preview should not report them. And the subscriber runs inside
`applyPatch`, so a host that renders from the session should read `runtime` and
`problems` after `apply` returns, not from inside the subscriber.

**When there is no last valid state.** A stored document that is already invalid
on first load has no Runtime to keep showing. Either run the repair loop from
[Persisted documents](#persisted-documents) first, or show the diagnostics (as
`broken` does above) until an edit makes the document valid.

### Generic plugin factories

A plugin factory that is generic over a type (`createListPlugin<Item>()`) hits
a TypeScript limit: `.interfaces<I>()` returns a conditional type that checks the
interfaces for unsupported shapes, and TypeScript cannot evaluate that
conditional while `I` still contains a type parameter. The next phase then
does not exist on the result (`Property 'state' does not exist on type ...`).
Cast the result of `.interfaces()` to the phase it resolves to for any concrete
type, `WidgetPluginConfigPhase<Type, I>`; the rest of the chain is checked
normally against `I`:

<!-- sample: generic-factory run -->
```ts
import type { WidgetPluginConfigPhase, WidgetValueDocs } from '@deviltea/widget-core'
import { createWidgetPlugin, createWidgetSystem } from '@deviltea/widget-core'

interface BoxInterfaces<Value> {
	state: { value: Value }
}

export function createBoxPlugin<const Type extends string, Value>(spec: {
	readonly type: Type
	readonly description: string
	// The docs of the value: a description, plus field docs when `Value` has fields.
	readonly value: WidgetValueDocs<Value>
	readonly isValue: (input: unknown) => input is Value
	readonly initial: Value
}) {
	return (createWidgetPlugin(spec.type)
		.description(spec.description)
		.interfaces<BoxInterfaces<Value>>() as WidgetPluginConfigPhase<Type, BoxInterfaces<Value>>)
		.state(state => state.value({ ...spec.value, validate: spec.isValue, default: () => spec.initial }))
		.done()
}

const numberBox = createBoxPlugin({
	type: 'number-box',
	description: 'A box that holds a number.',
	value: { description: 'The number; 0 at first.' },
	isValue: (input: unknown): input is number => typeof input === 'number',
	initial: 0,
})
const blueprint = createWidgetSystem({ plugins: [numberBox] })
	.createBlueprint({ id: 'box-1', type: 'number-box' })
if (blueprint.status !== 'valid')
	throw new Error('invalid')
const box = blueprint.createRuntime()
	.getWidget('box-1')
console.log(box?.state.value.get()) // 0
```

The cast is only needed for a generic factory, and it turns off the checks that
need to see the concrete interfaces (the synchronous-value and member-key checks)
until the factory is instantiated, so test the factory with the concrete types
it is used with. A Method's `emits` is still inferred inside the factory: its
`emit` carries only the declared Events, and an Event whose argument tuple
mentions the type parameter keeps that tuple (`emit.added(item)` takes an
`Item`).

The factory takes the prose of each plugin it builds as part of its spec, typed
over its own type parameters (`WidgetValueDocs<Value>` for a State member or a
Property, `FieldDocs<Raw>` for a config). The docs need no cast of their own,
and each call site must document its own type completely: a
`createBoxPlugin` for a `{ x: number, y: number }` value takes
`value: { description: …, fields: { x: …, y: … } }`, and leaving `y` out is a
type error. TypeScript infers the type parameters from the spec's callbacks,
not from the docs, so annotate the callbacks' parameters at the call site.
[Migrating from 0.3 to 0.4](../migration/0.4#plugin-factories) has a factory
that takes the field docs of its config.

### Using a schema library (Zod, Valibot, ArkType)

Core accepts plain functions for validation. It does not accept a Zod, Valibot
or ArkType object in those places, and it carries no JSON Schema. This is by design: Core adds no support for schema libraries and ships
no adapter package, and this section documents the pattern instead.

- **No coupling.** Core depends on no schema library and does not follow their
  releases. A schema library is an external authoring source whose validator
  you hand to Core; a JSON Schema it exports is yours to publish, and Core
  neither stores nor transports it.
- **Synchronous semantics.** Every semantic callback is synchronous (see
  [Design constraints](#design-constraints)), while schema libraries may
  validate asynchronously.
- **Small embedded hosts.** Plugins have to run in minimal engines such as
  QuickJS (see [Host requirements](#host-requirements)); how a library behaves
  there is not something Core can promise.

You can still keep one schema object as the source of the runtime validator,
the TypeScript type and the JSON Schema, with a small function in your own
project. Libraries that implement [Standard Schema](https://standardschema.dev)
v1 (Zod 3.24+, Valibot 1.0+, ArkType 2.0+ and others) expose the same
`~standard.validate`. Those that also implement Standard JSON Schema v1 expose
`~standard.jsonSchema` (natively Zod 4.2+ classic and ArkType 2.1.28+; Valibot
through `toStandardJsonSchema()` from `@valibot/to-json-schema`).

| Slot | Core expects | The wrapper |
|---|---|---|
| `config.validate` | `(input, ctx) => input is Raw` | reports each issue with `ctx.addDiagnostic({ message, path })`, then returns `false` |
| State `validate` | `(input, ctx) => input is T` | the same; the previous value is kept |
| Method `validateArgs` | `(args, ctx) => args is Args` | the same, from a tuple schema (`z.tuple([...])`, `v.tuple([...])`); `execute` does not run |

A dependency `.validate()` refinement is a plain predicate without a
collector; the same wrapper works there if you drop the reporting.

The sample defines a tiny Standard Schema object by hand, which stands in for
what Zod or Valibot would give you, so that the pattern compiles and runs
against Core without either library as a dependency.

<!-- sample: standard-schema run -->
```ts
import type { DiagnosticCollector, RelativeValueDiagnosticInput } from '@deviltea/widget-core'
import { createWidgetPlugin, createWidgetSystem, undocumented } from '@deviltea/widget-core'

// The Standard Schema interface, trimmed. The spec recommends copying it
// instead of depending on `@standard-schema/spec`.
interface Issue { readonly message: string, readonly path?: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }> }
type Result<Value> = { readonly value: Value, readonly issues?: undefined } | { readonly issues: readonly Issue[] }
interface StandardSchema<Input = unknown, Output = Input> {
	readonly '~standard': {
		readonly version: 1
		readonly vendor: string
		readonly validate: (value: unknown) => Result<Output> | PromiseLike<Result<Output>>
		readonly types?: { readonly input: Input, readonly output: Output } | undefined
		readonly jsonSchema?: { readonly input: (options: { readonly target: string }) => Record<string, unknown> } | undefined
	}
}
type InferInput<Schema extends StandardSchema> = NonNullable<Schema['~standard']['types']>['input']
type InferOutput<Schema extends StandardSchema> = NonNullable<Schema['~standard']['types']>['output']
// Core keeps the validated input, so a schema that changes it (transform, default, coercion) is refused.
type KeepsInput<Schema extends StandardSchema> = [InferInput<Schema>] extends [InferOutput<Schema>]
	? ([InferOutput<Schema>] extends [InferInput<Schema>] ? unknown : never)
	: never

// The wrapper: a Standard Schema in, a predicate that Core accepts out.
function guard<Schema extends StandardSchema>(schema: Schema & KeepsInput<Schema>) {
	return (input: unknown, ctx: DiagnosticCollector<RelativeValueDiagnosticInput>): input is InferInput<Schema> => {
		const result = schema['~standard'].validate(input)
		// Core is synchronous. A Promise is truthy and carries no `issues`, so ignoring it would accept every input.
		if (typeof (result as { then?: unknown }).then === 'function')
			throw new TypeError(`The ${schema['~standard'].vendor} schema validated asynchronously; Core accepts only synchronous validation.`)
		const { issues } = result as Exclude<typeof result, PromiseLike<unknown>>
		if (issues === undefined)
			return true
		for (const issue of issues) {
			// A Standard Schema path segment is a key or a `{ key }` object; a Core path holds keys.
			const path = issue.path?.map(segment => typeof segment === 'object' ? segment.key : segment)
			ctx.addDiagnostic(path === undefined || path.length === 0 ? { message: issue.message } : { message: issue.message, path })
		}
		return false
	}
}

// Authoring guidance for your own tools, taken from the schema when it offers one; Core does not carry it.
function jsonSchemaOf(schema: StandardSchema) {
	return schema['~standard'].jsonSchema?.input({ target: 'draft-2020-12' })
}

// Stands in for `z.strictObject({ step: z.number(), label: z.string().optional() })`.
function defineSchema<Input>(check: (value: unknown) => Issue[], jsonSchema: Record<string, unknown>): StandardSchema<Input> {
	return {
		'~standard': {
			version: 1,
			vendor: 'hand-written',
			validate: value => (issues => issues.length === 0 ? { value: value as Input } : { issues })(check(value)),
			jsonSchema: { input: () => jsonSchema },
		},
	}
}
interface CounterConfig { step: number, label?: string }
const counterConfig = defineSchema<CounterConfig>((value) => {
	if (typeof value !== 'object' || value === null || Array.isArray(value))
		return [{ message: 'Expected an object.' }]
	const { step, label, ...extra } = value as Record<string, unknown>
	return [
		...typeof step === 'number' ? [] : [{ message: 'Expected a number.', path: [{ key: 'step' }] }],
		...label === undefined || typeof label === 'string' ? [] : [{ message: 'Expected a string.', path: ['label'] }],
		...Object.keys(extra)
			.map(key => ({ message: 'Unknown key.', path: [{ key }] })),
	]
}, {
	$schema: 'https://json-schema.org/draft/2020-12/schema',
	type: 'object',
	properties: { step: { type: 'number' }, label: { type: 'string' } },
	required: ['step'],
	additionalProperties: false,
})
const countSchema = defineSchema<number>(value => typeof value === 'number' ? [] : [{ message: 'Expected a number.' }], { type: 'number' })
const addArgsSchema = defineSchema<[number]>(value => Array.isArray(value) && value.length === 1 && typeof value[0] === 'number' ? [] : [{ message: 'Expected [number].' }], {})

interface CounterInterfaces {
	config: { raw: InferInput<typeof counterConfig>, resolved: { step: number } }
	state: { count: InferInput<typeof countSchema> }
	methods: { add: (amount: number) => number }
}
const counterPlugin = createWidgetPlugin('counter')
	.description(undocumented)
	.interfaces<CounterInterfaces>()
	.config({
		description: undocumented,
		validate: guard(counterConfig),
		resolve: rawConfig => ({ step: rawConfig?.step ?? 1 }),
	})
	.state(state => state.count({ description: undocumented, validate: guard(countSchema), default: () => 0 }))
	.methods(methods => methods.add({
		description: undocumented,
		validateArgs: guard(addArgsSchema),
		registerDeps: ({ dep }) => ({ count: dep.self.state.get('count'), setCount: dep.self.state.set('count') }),
		execute: ({ args: [amount], deps }) => {
			const current = deps.count()
			const next = (current.ok ? current.value ?? 0 : 0) + amount
			deps.setCount(next)
			return next
		},
	}))
	.done()

const system = createWidgetSystem({ plugins: [counterPlugin] })
console.log(JSON.stringify(jsonSchemaOf(counterConfig))
	.includes('"additionalProperties":false')) // true: the JSON Schema comes from the schema object, outside Core

const invalid = system.createBlueprint({ id: 'c', type: 'counter', config: { step: 'two', extra: true } })
console.log(invalid.status) // invalid

// One diagnostic per issue, with its `{ key }` path segments turned into keys (relative to `config`).
for (const diagnostic of invalid.diagnostics)
	console.log(diagnostic.code, 'path' in diagnostic ? diagnostic.path : undefined, diagnostic.message)
// invalid-widget-config [ 'step' ] Expected a number.
// invalid-widget-config [ 'extra' ] Unknown key.

const blueprint = system.createBlueprint({ id: 'c', type: 'counter', config: { step: 2 } })
if (blueprint.status !== 'valid')
	throw new Error('invalid')
const counter = blueprint.createRuntime()
	.getWidget('c')
if (counter === null || !('state' in counter) || !('methods' in counter))
	throw new Error('missing capability')
console.log(counter.state.count.set('three' as unknown as number).ok) // false: the State validator rejected it
console.log(counter.methods.add(5).ok) // true
console.log(counter.methods.add('5' as unknown as number).ok) // false: validateArgs rejected the arguments
console.log(counter.state.count.get()) // 5
```

The same plugin with Zod looks like this. It is not compiled here, because Zod
is not a dependency of this repository:

<!-- sample: standard-schema-zod skip -->
```ts
import { z } from 'zod'

const CounterConfig = z.strictObject({ step: z.number(), label: z.string()
	.optional() })

createWidgetPlugin('counter')
	.description(undocumented)
	.interfaces<{ config: { raw: z.input<typeof CounterConfig>, resolved: { step: number } } }>()
	.config({
		description: undocumented,
		validate: guard(CounterConfig),
		resolve: rawConfig => ({ step: rawConfig?.step ?? 1 }),
	})
```

Keeping the type in sync:

- Core infers the type from the validator you pass, and `.interfaces<...>()`
  declares the raw type, so the two must agree. The wrapper's return type
  `input is InferInput<Schema>` (the spec's `StandardSchemaV1.InferInput`)
  makes the schema the single source: derive the declared raw type from
  the same schema, as the sample does, and a mismatch is an ordinary
  type-predicate error at the slot.
- Only the validated **input** is kept. Core stores the raw config, the State
  candidate and the Method arguments as they were validated, never a schema's
  output. Transforms, `.default()`, coercion and morphs change the output and
  do not belong in these slots: normalise and default in `resolve`, and give
  State its `default`. The `KeepsInput` check in the sample turns a schema whose
  input and output types differ into a type error; untyped code that passes one
  anyway gets the unchanged input, with no transform applied.
- Use the strict object form (`z.strictObject`, `v.strictObject`, ArkType's
  `'+': 'reject'`). The plain object forms of Zod and Valibot silently strip
  unknown keys, so a misspelt key would validate.

Caveats:

- An exported JSON Schema is looser than the validator: refinements and
  cross-field checks are dropped (Zod, ArkType) or make the converter throw
  (Valibot, unless you ask it to ignore them). It is authoring guidance only;
  `validate` stays the authority and JSON-Schema-valid does not imply
  Widget-valid.
- Any async part (an async refinement, `parseAsync`-only checks) makes
  `~standard.validate` return a Promise. Throwing is the right answer: Core
  cannot await it, and a Promise carries no `issues`, so treating it as success
  would accept invalid input.
- Zod's `~standard.validate` turns a synchronous exception, such as a
  refinement that throws or a stack overflow, into a rejected Promise. Your
  `TypeError` then hides the real cause behind an unhandled rejection; call the
  library's own synchronous parse to see it.
- Library messages are not Core's English diagnostic messages, depend on the
  library's global locale, and have no stable codes. Tooling that matches
  `reason` needs its own mapping from the issue to a `reason` string. Zod also
  reports an unknown key once at the object's path, where Valibot and ArkType
  report it at the key, and unions collapse to one message.
- QuickJS gaps (measured with QuickJS-ng 0.18.0): there is no `URL`, so
  `z.url()` and `v.url()` reject valid input; ArkType fails to load without web
  globals such as `Blob` and `Request` defined by the host; recursive schemas
  overflow the default 1 MiB stack at about 220 levels, below the 256 levels of
  JSON depth Core accepts, so a deeply nested but valid document can throw
  instead of producing a diagnostic.
- Size and cost, measured in QuickJS on one machine (one run on a loaded
  Apple-silicon laptop; compare the ratios, not the absolute numbers). The
  wrapper adds about 0.6 KB gzip. A bundle of Core plus one small plugin grows
  by about 30 KB gzip with Zod 4 classic, 9 KB with Zod Mini, 3.5 KB with
  Valibot (about 7 KB with its JSON Schema converter) and about 49 KB with
  ArkType. A guard that takes tens of nanoseconds by hand takes about 0.5 to 1
  microsecond through a library, so a `state.set` through Core costs about 25%
  more and a Method call about 30% more. A nested config is roughly 4 to 9 times
  slower than a hand-written checker (microseconds to hundreds of
  microseconds). Prefer a hand-written guard for large State values written at
  high frequency.

Copying the Standard Schema interface types into your project, as the sample
does, is the spec's recommended approach when you do not want the
`@standard-schema/spec` dependency. If you use the package instead, make it a
regular dependency, not a dev dependency, because its types become part of your
public API.

### Writing plugin libraries

Core identifies its own plugins, Blueprints and Runtimes with brands that are
private to one loaded copy of the module, so exactly one copy of
`@deviltea/widget-core` must exist in an application. A library that ships
plugins or a renderer adapter must therefore declare `@deviltea/widget-core` as a
**peer dependency** (and as a dev dependency for its own tests), never as a
regular dependency, and must not bundle it. `@deviltea/widget-vue` and
`@deviltea/widget-inspector` do this themselves. If two copies do load, the
second copy's objects are rejected as foreign (see
[Plugin registration errors](#plugin-registration-errors)).

While Core is `0.x` a breaking change bumps the **minor** version (`0.N.0`), so a
`^0.N.0` peer range accepts only the Core line a library was written against.
Release a library's own dependents after Core, never before.

## Agent Skills

> **New in 0.4.0.**

The package ships the Agent Skill `widget-plugin-authoring` in `skills/widget-plugin-authoring/`, with two
references (the documentation rules, and the Interfaces of a small System that uses every capability and slot form).
It teaches an agent what [Defining a plugin](#defining-a-plugin) covers: the Interfaces type, the builder phases with
their docs, synchronous callbacks, diagnostics and reasons, why a failing Method is not rolled back, read-only
Methods, watchers for State that follows a dependency, async work at the host, and registering plugins in a System.
It describes the version it is installed with: its code samples are compiled and run against the package before each
release, like the samples of this guide. Install it with the
[`skills` CLI](https://github.com/vercel-labs/skills):

```bash
# Links the skills of your installed packages into .agents/skills/ and your agents' folders; they update with the package.
npx skills experimental_sync
# Or installs them from the release tag of your version (with @deviltea/widget-vue's widget-vue-renderer).
npx skills add DevilTea/widget@v<version>
```

`experimental_sync` is experimental in `skills` 1.9.0, so its name and options may change; `skills add` is the stable
path. Use the tag of the version you installed. The skills that describe one System (authoring its documents,
implementing its renderers) are generated by [`@deviltea/widget-docs-generator`](./widget-docs-generator#agent-skills).

## Design constraints

- **Synchronous boundary.** Every framework-owned semantic callback
  (`validate`, `resolve`, `default`, `validateStructure`, `registerDeps`,
  `compute`, `validateArgs`, `on`, `execute`) is synchronous. A returned
  Promise/thenable is a contract violation on the plugin author's side, not
  a diagnostic and not an `ExecutionResult.failure`. An `execute` or
  structure validator (slot, plugin, system) written into the builder or the
  System options that returns a thenable is rejected by the type checker too,
  whatever the declared return type; a callback typed only by a standalone
  definition type is caught by the runtime guard alone. Asynchronous work
  stays outside Core: the host awaits it and re-enters through ordinary
  synchronous State writes and Method calls (see [Async work](#async-work)).
- **All-or-nothing validity.** A Blueprint with any diagnostic creates no
  Runtime. Core does not run, quarantine or prune part of an invalid document;
  tolerating one, for example by keeping the last valid Runtime on screen, is
  the host's job (see
  [Editing a document that is currently invalid](#editing-a-document-that-is-currently-invalid)).
- **Callback-context lifetime.** A callback's `addDiagnostic` /
  `hasAnyDiagnostic`, its dependency callables and its `emit` callables belong
  to that synchronous call (see
  [Callback context lifetime](#callback-context-lifetime)).
- **Renderer-agnostic.** The core has no concept of an editor, a document
  envelope, persistence versioning/migration, or UI. A `WidgetSystemRuntime`
  is the only thing an integration/renderer layer consumes; how it's drawn is
  entirely outside this package.
- **Dependency-mediated interaction.** All cross-widget reads/writes go
  through dependencies declared in `registerDeps`; there is no ambient way
  for one widget's callback to reach into another widget's state.
- **Reactive ownership.** `alien-signals` owns dependency tracking, laziness,
  caching, invalidation, and batching; this package only builds observable
  semantics on top of it and does not implement a second reactive engine.

### Error taxonomy

Failures reach callers through four distinct channels; which one you get tells
you who is responsible.

| Channel | What it is | Examples |
|---|---|---|
| Diagnostics | facts about authored data and runtime values; a normal result, never thrown | every code in [Diagnostics](#diagnostics) and [Runtime diagnostics](#runtime-diagnostics) |
| Result envelopes | `ExecutionResult` from Runtime operations (`ok`, `value` or `failure.diagnostics`); `{ ok, changed }` or a single coded failure from `WidgetDocument.applyPatch`; `{ ..., diagnostics }` returns from the separated-source tools | `state.set()`, a Method call, `applyPatch()` |
| Coded `Error` classes | a boundary was used wrongly; discriminate by class and `code`, never by `message` | `WidgetSystemConfigurationError` (`invalid-options`, `foreign-plugin`, `duplicate-plugin-type`) from `createWidgetSystem`; `WidgetSystemRuntimeDisposedError` (`runtime-disposed`) from a disposed Runtime; `WidgetSystemRuntimeReentrancyError` (`emit-depth-exceeded`, a `RangeError`) from the emit re-entrancy guard; `WidgetInspectionError` (`foreign-plugin`, `foreign-blueprint`, `foreign-runtime`) from `@deviltea/widget-core/inspection`; `WidgetIntegrationError` (`runtime-widget-mismatch`, `foreign-runtime`) from `@deviltea/widget-core/integration` |
| Uncoded `TypeError` and others | a plugin or callback broke its contract: a malformed declaration, a returned thenable, a closed collector or callable used late, a structure validator reporting a location that does not exist | thrown at plugin build, compile or call time; an implementation bug, not a Diagnostic |

Plugin exceptions are not wrapped or converted: a `compute` or `execute` that
throws propagates unchanged to the caller that triggered it (for a Method call
and for `get()`), and `createBlueprintFromJson` throws the `SyntaxError` from
`JSON.parse` unchanged. Runaway recursion surfaces as a `RangeError`; a runaway
Event loop surfaces as `WidgetSystemRuntimeReentrancyError` (see
[Events](#events)). Listener exceptions are the exception to propagation: they
are isolated (see [Receiving isolated errors](#receiving-isolated-errors)), except that Event
listener isolation lets that guard error and an engine stack overflow through.

There are two different `reason` fields. On a diagnostic a plugin authored
(`invalid-widget-config`, `invalid-widget-structure`, `invalid-state-value`,
and the other value diagnostics) `reason` is a **string chosen by the plugin
author** (one of the keys of its `reasons` declaration when it has one),
carried verbatim with its `details` and never interpreted by Core. On
`json-incompatible-value` (and on the separated-source diagnostics) `reason` is
a **closed enum** defined by Core.

### Receiving isolated errors

Some exceptions must not break the call that caused them, so Core isolates
them: an exception thrown by a State, Property or diagnostics listener
(`subscribe`, `subscribeDiagnostics`), a public Event listener, a disposal
listener, an inspection listener or a `WidgetDocument` subscriber; a Property
`compute` that throws while a subscription re-evaluates it; an exception of a [watcher](#watchers), or of a
Property in its `on`; and the `RangeError` that reports a runaway loop Core has stopped (see
[When Property inspection listeners run](#when-property-inspection-listeners-run)).
By default Core rethrows each one in a queued microtask, so the host sees it as
an uncaught error (`uncaughtException` in Node, an `error` event on `window` in
a browser) after its own call has returned, with nothing that says which call
caused it. `setIsolatedErrorHandler(handler)` hands them to a function instead:

<!-- sample: isolated-error-handler run -->
```ts
import { createWidgetPlugin, createWidgetSystem, setIsolatedErrorHandler, undocumented } from '@deviltea/widget-core'

const counterPlugin = createWidgetPlugin('counter')
	.description(undocumented)
	.interfaces<{ state: { count: number } }>()
	.state(state => state.count({
		description: undocumented,
		validate: (input): input is number => typeof input === 'number',
		default: () => 0,
	}))
	.done()

const blueprint = createWidgetSystem({ plugins: [counterPlugin] })
	.createBlueprint({ id: 'counter-1', type: 'counter' })
if (blueprint.status !== 'valid')
	throw new Error('invalid')
const runtime = blueprint.createRuntime()
const widget = runtime.getWidget('counter-1')!

const reported: unknown[] = []
setIsolatedErrorHandler(error => reported.push(error))

widget.state.count.subscribe(() => {
	throw new Error('a faulty listener')
})
console.log(widget.state.count.set(1).ok) // true: the write is not affected
console.log(reported.length) // 1: handed over before set() returned

setIsolatedErrorHandler(null) // back to the default microtask rethrow
runtime.dispose()
```

- **One call per report**, with the exception exactly as it was thrown. The
  handler receives only the exception: nothing says which Runtime, member or
  call isolated it.
- **One hand-over pass, in order.** An exception isolated during a Runtime call
  (`set()`, a Method call, `loadState()`, `resetState()`, a Property's `get()` or
  `subscribe()`) is handed over once the outermost Runtime call in progress has
  finished its work, after every subscriber was notified, and before that call
  returns, also when it throws. That is the outermost call whichever Runtime
  isolated the exception: when a listener of Runtime B writes Runtime A, A's
  exception is handed over when the call into B ends. Within the pass, reports
  and Property inspection deliveries are handed over one at a time, in the
  order Core produced them. The handler is never re-entered: what its own calls
  isolate while it runs is handed over after it returns, behind what was
  already waiting, still before the host's call returns.
- **At once when no Runtime call is in progress.** A `WidgetDocument`
  subscriber of an `applyPatch()` made outside any Runtime call, a disposal
  listener of a top-level `dispose()`, and a listener of an emit made through
  [`@deviltea/widget-core/integration`](#renderer-adapter-integration) outside
  any Runtime call start the pass where they throw, before the next listener
  runs. The same listeners inside a Runtime call (for example an `applyPatch()`
  made by a State subscriber) wait for the end of that call like every other
  report.
- **A cached `compute` exception** that several subscriptions re-read is
  handed over once per pass, whatever else is handed over around it, even when
  the handler's own calls re-read it. A later Runtime call that reads it again
  hands it over again.
- **What the handler can rely on.** It never runs while a Runtime is
  evaluating Properties or notifying its subscribers, so it may read
  Properties, write State and call Methods on any Runtime. There are two exceptions
  (see [When Property inspection listeners run](#when-property-inspection-listeners-run)),
  where it can run between two subscribers: a host that holds its own `alien-signals`
  batch around Runtime calls, which is not supported, since the notifications then run
  when the host ends its batch; and the write of a `signal` of the host that a `compute`
  reads. Otherwise it depends on where the pass runs:
  - after an outermost Runtime call (most reports): nothing of Core is in
    progress, and the handler can do anything top-level host code can;
  - during the notification of an `applyPatch()`: that document is still
    notifying, so an `applyPatch()` on it returns the `reentrant-apply`
    failure, and its remaining subscribers run after the handler;
  - during a top-level `dispose()`: the Runtime is already disposed, so a live
    operation on it throws `WidgetSystemRuntimeDisposedError`;
  - between the listeners of a top-level emit through `/integration`: the emit
    goes on after the handler and its later listeners see what the handler
    did. A handler that disposes the Runtime there makes a later listener's
    Method call throw `WidgetSystemRuntimeDisposedError`, which is isolated and
    handed to the handler in turn.
- **Bounds on what its handling causes.** A handler that keeps causing what it
  handles (on every report it writes a State whose subscriber throws) is
  stopped. A chain of reports in which each was caused by the handler's
  handling of the previous one is handed over to a depth of 100. Beyond that
  the handler receives one `RangeError` saying so, and the exceptions further
  down the chain are rethrown in a microtask. Independent reports do not
  count toward the depth: when 150 listeners throw in one call and the handler
  causes one new exception for each, all 300 are handed over. They do count
  toward the total below, through the exceptions their handling causes. A
  handler whose handling of each report causes two new ones keeps every chain
  short, so a second limit stops it after 10,000 exceptions caused by its
  handling in one pass, with its own `RangeError`. Once that limit is reached,
  the reports caused by the handler's handling that are still queued (up to
  about 10,000) are all rethrown in microtasks, and in Node the first one ends
  the process when no `uncaughtException` handler is installed. What a Property inspection listener throws while
  it receives a notification that the handler's handling caused counts as an independent report: the inspection
  delivery bound ends such a loop. All these limits are internal and may change. When the
  inspection delivery bound stops a pass, the reports still waiting are handed
  over, not dropped, followed by that bound's `RangeError`; what the handler's
  handling causes after that is rethrown in a microtask.
- **A handler that throws** breaks nothing: its exception is rethrown in a
  queued microtask, and the remaining reports are still handed over. Catch
  inside the handler when the host has no `queueMicrotask` (see
  [Host requirements](#host-requirements)).
- **An exhausted engine stack inside the pass.** The handler's own exceptions
  are caught, but if the engine stack is exhausted in Core's own hand-over
  machinery, the exception surfaces in the host's call, and the pass's cleanup
  discards what was still queued: the reports and Property inspection
  deliveries not handed over yet are lost. Call Core with enough stack left
  (see [Call-stack depth](#call-stack-depth)).
- **Replacing or removing it.** `setIsolatedErrorHandler(null)` (or
  `undefined`) restores the default. A report still waiting when the handler is
  replaced goes to the new handler; one still waiting when it is removed is
  rethrown in a microtask. Any other value that is not a function throws a
  `TypeError` and leaves the handler as it was. Every call returns the handler
  it replaced (`null` for the default), so code that sets one for a while (a
  test, a story, a hot-reloaded module) can put back what the application set:

  <!-- sample: isolated-error-handler-restore run -->
  ```ts
  import { setIsolatedErrorHandler } from '@deviltea/widget-core'

  export function captureIsolatedErrors(run: () => void): unknown[] {
  	const captured: unknown[] = []
  	const previous = setIsolatedErrorHandler(error => captured.push(error))
  	try {
  		run()
  	}
  	finally {
  		setIsolatedErrorHandler(previous)
  	}
  	return captured
  }
  ```

  Used inside a Runtime call (for example in a subscriber), it captures
  nothing: reports are handed over when the outermost Runtime call ends, by
  which time `finally` has already restored the previous handler, so the
  previous handler receives them. Use it from the top level, around calls
  that are not nested in another Runtime call.
- **One handler per loaded Core.** It applies to every System, Blueprint,
  Runtime and `WidgetDocument` of that copy of Core (an application loads
  exactly one). It belongs to the host: a plugin library or renderer library
  must not set it, and code that sets one for a while restores the previous
  one.

### Host requirements

Core is platform-neutral and runs in browsers, Node.js, and embedded engines
such as QuickJS (for example through `rquickjs`, or a bundled single-file
IIFE). The current implementation needs:

- **ES2022.** The published build targets `es2022`. The packages declare
  `engines.node` `>=22.14.0` and `sideEffects: false`.
- **A global `queueMicrotask` and a drained job queue, while no isolated-error
  handler is set.** By default Core reports an exception it has isolated from
  the current operation by rethrowing it in a queued microtask. That covers a
  throwing State, Property or diagnostic listener (`subscribe` /
  `subscribeDiagnostics`), a throwing public Event listener, a throwing disposal
  listener (`subscribeDisposal`), a throwing inspection listener, a throwing
  `WidgetDocument` subscriber, a Property `compute` that throws while a
  subscription re-evaluates it (one report per exception and synchronous turn,
  however many subscriptions re-read it), and the `RangeError` of a stopped
  runaway loop. An embedded host must then run its pending jobs (for example
  `rquickjs`'s pending-job execution, or `JS_ExecutePendingJob` in QuickJS);
  otherwise these errors never surface. Without a global `queueMicrotask`, the
  rethrow itself fails with a `ReferenceError` at the point of the failure.

  A host that sets a handler with `setIsolatedErrorHandler` receives these
  exceptions synchronously instead (see
  [Receiving isolated errors](#receiving-isolated-errors)). Core then queues a
  microtask only for what the handler does not take: an exception the handler
  itself throws, a report still waiting when the handler is removed, and an
  exception the handler's handling causes beyond one of its bounds (a chain
  deeper than its limit, more than its total in one pass, or after the
  inspection delivery bound stopped the pass). Without `queueMicrotask`, Core
  drops exactly those reports, one by one: the host's call returns or throws
  what it would have, and every other report and inspection delivery is still
  handed over. That holds only while the handler stays set until the Runtime
  call that is running ends: when the handler is removed during a Runtime
  call, the rest of that call is back in the default mode, whose
  `queueMicrotask` call is not guarded, so an exception isolated in the rest
  of that call throws at the point of the failure (a `ReferenceError` when
  the global is missing). So an embedded host needs neither
  `queueMicrotask` nor a drained job queue as long as its handler stays set
  while Runtime calls run, catches its own exceptions, and does not keep
  causing what it handles. Catch inside the handler, so that its own
  exceptions are not lost.
- **Enough call stack for what you subscribe to.** Compiling and reading do not
  depend on the stack size, but tearing down a long subscribed chain does. See
  [Call-stack depth](#call-stack-depth).

Core does not use timers, `console`, `process`, DOM globals, or Promises at
runtime. These are requirements of the current implementation, not
architecture rules: a `queueMicrotask` rethrow is how isolated errors are
reported when no handler is set, and that default may change.

The design decisions behind this guide are recorded in
[DevilTea/widget Discussion #12](https://github.com/DevilTea/widget/discussions/12).
The opening comments of its topics
[Core composition architecture](https://github.com/DevilTea/widget/discussions/12#discussioncomment-18398999)
and [Authored source, Blueprint, WidgetDocument, and SourcePatch](https://github.com/DevilTea/widget/discussions/12#discussioncomment-18399189)
state the current contract, and their replies are the individual decisions.
They are authoritative over this guide.

#### Call-stack depth

Compiling a Blueprint and reading Properties do not depend on the engine's
call-stack size, however long a chain of Properties that read each other is.
The cycle analysis in `createBlueprint` is iterative. A read of a Property
(`get()` or a subscription) bounds how deeply Property evaluations nest with an
internal limit and completes the rest of a long chain in a loop. This holds when
the chain was never evaluated, when writes invalidated it, and after
`resetState()`. Earlier versions recursed once per link: with QuickJS's default
1 MiB stack, compiling failed above about 850 chained Properties and a first
read above about 128. The limit is internal: it is not API, not configurable and
may change, and Core stays synchronous.

On QuickJS (quickjs-ng 0.18.0), compiling, the first read of the head of a
chain, a read after writing the tail and a read after writing every State all
worked at every length tried, up to 65,536 chained Properties and 32,768 survey
questions (the shape is described under the table below), at stack sizes of
256 KB, 512 KB, 1 MiB (the engine default) and 4 MiB. 256 KB is the smallest
size verified, not a minimum; smaller sizes were not measured.

The main effect a plugin author can see is cost: within one read, a Property's
`compute` may run more than once, roughly twice per Property on a long chain. A
Property that directly reads K dependencies that are each long chains may run up
to about K times. `compute` must already be free of side effects, so this only
matters for how much work it does. A `compute` that catches what a dependency
read throws can also catch an internal exception that ends such a run: what it
returns then is discarded, a Method it invokes then throws without running, and
the `compute` runs again later. Let exceptions it does not know pass.

The stack still limits these cases:

1. **Tearing down a long chain.** When the last subscriber of the head of a
   long chain unsubscribes, when a Runtime with such a subscriber is disposed,
   or when a Property stops reading a long chain it used to read (a conditional
   dependency), `alien-signals` unlinks the chain recursively, one level per
   link. This can throw the engine's `RangeError`, and Core cannot remove it
   because it happens inside `alien-signals`. Largest lengths that worked on
   QuickJS:

   | QuickJS stack | Chain: unsubscribe from the head | Chain: dispose with a subscriber | Survey: unsubscribe | Survey: dispose with a subscriber |
   | --- | ---: | ---: | ---: | ---: |
   | 256 KB | 75 Properties | 74 | 37 questions | 37 |
   | 512 KB | 154 | 153 | 77 | 76 |
   | 1 MiB (default) | 312 | 309 | 156 | 154 |
   | 4 MiB | 1,262 | 1,250 | 631 | 625 |

   "Survey" is a document where each question's visibility reads the next
   question's value. A host that only reads and never subscribes (create or
   reuse a Runtime, write State, read Properties) is not affected.
2. **Method recursion.** A Method that invokes Methods is ordinary recursion and
   uses the engine stack, by design.
3. **Chains that alternate between Properties and Methods.** The bound applies
   to Properties reading Properties through declared dependencies. A chain
   Property, Method, Property and so on, or a `compute` that calls another
   Property's public `get()` instead of a declared dependency, starts a new
   bounded segment at every hop, so it is still limited by the stack.
4. **A host that is nearly out of stack.** If the host, or a Method or listener at
   the bottom of its own recursion, calls Core with almost no
   stack left, the engine can still overflow, and Core lets its `RangeError`
   through. Afterwards cached Property values may be out of date, also after a
   later write, and subscribers may miss changes: dispose the Runtime.
5. **Very long dependency cycles in an invalid document.** Compilation reports
   every Property of a cycle with a `property-evaluation-cycle` diagnostic. All
   the diagnostics of one cycle share one frozen `related` list that names every
   member of the cycle, so time and memory grow with the cycle length, not with
   its square. Compiling a ring of Properties, one per widget, took in Node 24
   about 40 ms and 100 MB of resident memory for 4,000 members, about 240 ms and
   290 MB for 30,000, and about 2.3 s and 1.5 GB for 300,000. Each member still
   costs one diagnostic, one `related` entry and its own Blueprint node, so the
   document size still sets the cost, and a host that compiles untrusted
   documents should still bound it (see the advice below). Code that copies or
   serializes each diagnostic's `related` list, for example to send it to
   another process, repeats the whole list once per diagnostic and is still
   quadratic.

The Inspector's projection of a very long chain of failing Properties (each
failure wraps its dependency's failure as its `cause`) is also still bounded by
the stack.

Advice for hosts:

- If you subscribe to long chains, size the engine stack for teardown using the
  table. In `rquickjs` the stack size is set with `Runtime::set_max_stack_size`.
  V8 allows longer chains, but its limit moves with JIT state, so do not rely on
  a number there.
- Treat a `RangeError` thrown by a Runtime call as fatal for that Runtime:
  dispose it and create a new one from the Blueprint. A fresh Runtime is always
  correct.
- A host that compiles untrusted documents should bound the document size
  (number of widgets) before compiling.
