/**
 * Public Blueprint/Runtime surface plus the framework-internal Blueprint -> Runtime data model.
 *
 * Normative contract: DevilTea/widget Discussion #12, Core composition architecture topic. Historical source (migrated): diagnostic #10 checkpoint B/C/E/F, amendments "Blueprint recovery edge-case contract",
 * "dependency resolution and compiled-edge invariants", "simplify method graph semantics",
 * "disposed Runtime exact error surface" and consolidated
 * handoff §6/§9/§11/§13/§14/§15/§19/§20.
 *
 * The public interfaces in this module are re-exported from the package entry. The `Compiled*` model
 * is produced by the Blueprint compiler (U2) and consumed by the Runtime factory (U3); it is not part
 * of the published contract and may be extended additively by the compiler as long as the Runtime's
 * needs keep being satisfied.
 */

import type { DependencyRefinement } from '../dep'
import type {
	BlueprintDependencyMember,
	BlueprintDependencyReference,
	BlueprintDiagnostic,
	BlueprintNodeDiagnostic,
	LoadStateDiagnostic,
	RuntimeDiagnostic,
	RuntimeMethodDiagnostic,
	RuntimePropertyDiagnostic,
	RuntimeStateDiagnostic,
	RuntimeWidgetDiagnostic,
} from '../diagnostic'
import type { ExecutionResult } from '../execution-result'
import type { JsonValue } from '../json'
import type {
	AnyWidgetPlugin,
	AnyWidgetPluginTuple,
	ErasedWidgetMethodDefinition,
	ErasedWidgetPropertyDefinition,
	ErasedWidgetStateMemberDefinition,
	ErasedWidgetWatcherDefinition,
	WidgetInterfacesOf,
	WidgetPlugin,
	WidgetPluginTypeOf,
} from '../plugin'
import type { WidgetSystem } from '../system'
import type {
	HasWidgetCapability,
	WidgetEventArgsOf,
	WidgetEventKeyOf,
	WidgetExpectedPluginTypeOf,
	WidgetId,
	WidgetInterfaces,
	WidgetMemberKey,
	WidgetMethodKeyOf,
	WidgetMethodOf,
	WidgetPropertyKeyOf,
	WidgetPropertyValueOf,
	WidgetRawConfigOf,
	WidgetResolvedConfigOf,
	WidgetSlotExpectedOf,
	WidgetSlotNameOf,
	WidgetStateKeyOf,
	WidgetStateValueOf,
} from '../types'

// -------------------------------------------------------------------------------------------------
// Public Blueprint nodes and navigation
// -------------------------------------------------------------------------------------------------

export type WidgetSystemBlueprintStatus = 'valid' | 'invalid'

/**
 * The structured (array form) `SourcePath` of one Blueprint node's authored object within `blueprint.source`,
 * e.g. `[]` for the root and `['slots', 'children', 0]` for its first child. Used verbatim as a `SourcePatch`
 * path against the same source it addresses exactly that node.
 */
export type BlueprintSourcePath = readonly (string | number)[]

export interface BlueprintWidgetNodeBase<
	Plugins extends AnyWidgetPluginTuple = AnyWidgetPluginTuple,
	Source = unknown,
> {
	/**
	 * The exact source fragment for this recovered node. Never mutated, cloned or frozen by the core.
	 */
	readonly source: Source
	readonly diagnostics: readonly BlueprintNodeDiagnostic<Plugins>[]
}

/**
 * A node whose widget semantic identity could not be established (missing/invalid `id`,
 * missing/invalid `type`, or unknown plugin type).
 */
export interface UnresolvedBlueprintWidgetNode<Plugins extends AnyWidgetPluginTuple = AnyWidgetPluginTuple, Source = unknown> extends BlueprintWidgetNodeBase<Plugins, Source> {
	readonly resolved: false
	/** Best-effort identity hint: the authored `id` when it is a string, else `null`. */
	readonly id: string | null
	/** Best-effort identity hint: the authored `type` when it is a string (even an unknown one), else `null`. */
	readonly type: string | null
}

/**
 * Complete declared semantic slot map. Only declared slots appear, every declared slot exists, and an
 * empty slot is an empty array. A plugin without slot capability has `{}`.
 */
export type BlueprintSemanticSlots<
	Interfaces extends WidgetInterfaces,
	Plugins extends AnyWidgetPluginTuple,
	Source = unknown,
> = {
	readonly [Name in WidgetSlotNameOf<Interfaces>]: readonly BlueprintWidgetNode<Plugins, Source>[]
}

export type BlueprintNodeConfigFields<Interfaces extends WidgetInterfaces> = HasWidgetCapability<Interfaces, 'config'> extends true
	? {
			/**
			 * Typed raw config, or `null` when the raw config was omitted or invalid. The exact source
			 * fragment always stays available through `source`.
			 */
			readonly rawConfig: WidgetRawConfigOf<Interfaces> | null
			readonly config: WidgetResolvedConfigOf<Interfaces>
		}
	: unknown

/**
 * A node with established widget semantic identity. Later config/slot/structure/dependency errors keep
 * the node resolved while the Blueprint becomes invalid.
 */
export type ResolvedBlueprintWidgetNodeFor<
	Plugin extends AnyWidgetPlugin,
	Plugins extends AnyWidgetPluginTuple = AnyWidgetPluginTuple,
	Source = unknown,
>
	= & BlueprintWidgetNodeBase<Plugins, Source>
		& {
			readonly resolved: true
			readonly id: WidgetId
			readonly type: WidgetPluginTypeOf<Plugin>
			readonly plugin: Plugin
			readonly slots: BlueprintSemanticSlots<WidgetInterfacesOf<Plugin>, Plugins, Source>
		}
		& BlueprintNodeConfigFields<WidgetInterfacesOf<Plugin>>

export type ResolvedBlueprintWidgetNode<Plugins extends AnyWidgetPluginTuple = AnyWidgetPluginTuple, Source = unknown> = Plugins[number] extends infer Plugin
	? Plugin extends AnyWidgetPlugin
		? ResolvedBlueprintWidgetNodeFor<Plugin, Plugins, Source>
		: never
	: never

export type BlueprintWidgetNode<Plugins extends AnyWidgetPluginTuple = AnyWidgetPluginTuple, Source = unknown>
	= | UnresolvedBlueprintWidgetNode<Plugins, Source>
		| ResolvedBlueprintWidgetNode<Plugins, Source>

/**
 * The semantic node type a plugin author sees for its own widget.
 */
export type SelfBlueprintWidgetNode<Interfaces extends WidgetInterfaces> = ResolvedBlueprintWidgetNodeFor<WidgetPlugin<string, Interfaces>, AnyWidgetPluginTuple, JsonValue>

/**
 * Compile-time view of {@link BlueprintSemanticSlots}: same complete declared-slot map, but every
 * child is a {@link BlueprintWidgetNodeView} instead of a full node — the view is recursive all the
 * way down, not just at the top level.
 */
export type BlueprintSemanticSlotsView<
	Interfaces extends WidgetInterfaces,
	Plugins extends AnyWidgetPluginTuple,
	Source = unknown,
> = {
	readonly [Name in WidgetSlotNameOf<Interfaces>]: readonly BlueprintWidgetNodeView<Plugins, Source>[]
}

/**
 * Compile-time view of {@link ResolvedBlueprintWidgetNodeFor}: no `diagnostics`, and `.slots`'
 * children are themselves views (recursive), not full nodes.
 */
export type ResolvedBlueprintWidgetNodeViewFor<
	Plugin extends AnyWidgetPlugin,
	Plugins extends AnyWidgetPluginTuple = AnyWidgetPluginTuple,
	Source = unknown,
>
	= & Omit<ResolvedBlueprintWidgetNodeFor<Plugin, Plugins, Source>, 'diagnostics' | 'slots'>
		& {
			readonly slots: BlueprintSemanticSlotsView<WidgetInterfacesOf<Plugin>, Plugins, Source>
		}

/**
 * The resolved-only compile-time node view, distributed over the registered plugin tuple, for
 * compile-time locations that are only reachable from a resolved node (slot / slot-child).
 */
export type ResolvedBlueprintWidgetNodeView<Plugins extends AnyWidgetPluginTuple = AnyWidgetPluginTuple, Source = unknown> = Plugins[number] extends infer Plugin
	? Plugin extends AnyWidgetPlugin
		? ResolvedBlueprintWidgetNodeViewFor<Plugin, Plugins, Source>
		: never
	: never

/**
 * Compile-time view of {@link BlueprintWidgetNode}: same navigation shape, but with `diagnostics`
 * removed recursively — including through `.slots`' children — not just at the top level.
 *
 * Used only for the types compile-time callbacks (`validateStructure`, `registerDeps`) and
 * {@link BlueprintCompileView} see. Backed by a genuinely restricted, frozen runtime facade object —
 * not the same node object the finalized Blueprint later exposes — so a facade never physically has
 * `diagnostics` and no callback can reassign a navigation method to corrupt the view later callbacks in
 * the same compile pass observe. Facade identity is snapshot-local to one compile pass; the finalized
 * Blueprint's nodes (which do carry `diagnostics`) are separate full-node objects built once
 * compilation completes, because no final diagnostic snapshot exists yet while compilation is in progress.
 */
export type BlueprintWidgetNodeView<Plugins extends AnyWidgetPluginTuple = AnyWidgetPluginTuple, Source = unknown>
	= | Omit<UnresolvedBlueprintWidgetNode<Plugins, Source>, 'diagnostics'>
		| ResolvedBlueprintWidgetNodeView<Plugins, Source>

/**
 * Compile-time view of {@link SelfBlueprintWidgetNode}, for the same reason as
 * {@link BlueprintWidgetNodeView}.
 */
export type SelfBlueprintWidgetNodeView<Interfaces extends WidgetInterfaces> = ResolvedBlueprintWidgetNodeViewFor<WidgetPlugin<string, Interfaces>>

/**
 * Topology/navigation placement of a recovered node.
 *
 * `slot` is a confirmed semantic slot edge; `raw-slot` is a recovered source edge that was not
 * confirmed semantically.
 */
export type WidgetLocation<Plugins extends AnyWidgetPluginTuple = AnyWidgetPluginTuple, Source = unknown>
	= | {
		readonly type: 'root'
	}
	| {
		readonly type: 'slot'
		readonly parent: ResolvedBlueprintWidgetNode<Plugins, Source>
		readonly slot: WidgetMemberKey
		readonly index: number
	}
	| {
		readonly type: 'raw-slot'
		readonly parent: BlueprintWidgetNode<Plugins, Source>
		readonly slot: string
		readonly index: number
	}

/**
 * Compile-time view of {@link WidgetLocation}: same topology shape, but `parent` is a
 * {@link BlueprintWidgetNodeView} / {@link ResolvedBlueprintWidgetNodeView} rather than a full node —
 * a `validateStructure`/`registerDeps` author reaching a location through `BlueprintCompileView`
 * cannot get from there to `diagnostics` either.
 */
export type WidgetLocationView<Plugins extends AnyWidgetPluginTuple = AnyWidgetPluginTuple, Source = unknown>
	= | {
		readonly type: 'root'
	}
	| {
		readonly type: 'slot'
		readonly parent: ResolvedBlueprintWidgetNodeView<Plugins, Source>
		readonly slot: WidgetMemberKey
		readonly index: number
	}
	| {
		readonly type: 'raw-slot'
		readonly parent: BlueprintWidgetNodeView<Plugins, Source>
		readonly slot: string
		readonly index: number
	}

/**
 * Read-only semantic view handed to compile-time callbacks (`validateStructure`, `registerDeps`).
 *
 * It intentionally exposes no `diagnostics`, no final status, and no runtime machinery, because
 * compilation is still in progress. Every field is `readonly` — the concrete runtime object the
 * compiler hands out is additionally frozen, so plugin code cannot reassign a navigation method to
 * corrupt the view later callbacks in the same compile pass see.
 */
export interface BlueprintCompileView<Plugins extends AnyWidgetPluginTuple = AnyWidgetPluginTuple> {
	readonly root: BlueprintWidgetNodeView<Plugins>
	readonly getWidget: (id: WidgetId) => BlueprintWidgetNodeView<Plugins> | null
	readonly getParent: (node: BlueprintWidgetNodeView<Plugins>) => BlueprintWidgetNodeView<Plugins> | null
	readonly getLocation: (node: BlueprintWidgetNodeView<Plugins>) => WidgetLocationView<Plugins> | null
	readonly getChildren: (node: BlueprintWidgetNodeView<Plugins>) => readonly BlueprintWidgetNodeView<Plugins>[]
	readonly getChildrenAt: (node: BlueprintWidgetNodeView<Plugins>, slot: WidgetMemberKey) => readonly BlueprintWidgetNodeView<Plugins>[]
}

/**
 * Read-only valid-Blueprint view handed to runtime semantic callbacks (`compute`, `execute`).
 */
export interface BlueprintRuntimeView<Plugins extends AnyWidgetPluginTuple = AnyWidgetPluginTuple> {
	readonly root: ResolvedBlueprintWidgetNode<Plugins, JsonValue>
	getWidget: (id: WidgetId) => ResolvedBlueprintWidgetNode<Plugins, JsonValue> | null
	getParent: (node: ResolvedBlueprintWidgetNode<Plugins>) => ResolvedBlueprintWidgetNode<Plugins, JsonValue> | null
	getLocation: (node: ResolvedBlueprintWidgetNode<Plugins>) => WidgetLocation<Plugins, JsonValue> | null
	getChildren: (node: ResolvedBlueprintWidgetNode<Plugins>) => readonly ResolvedBlueprintWidgetNode<Plugins, JsonValue>[]
	getChildrenAt: (node: ResolvedBlueprintWidgetNode<Plugins>, slot: WidgetMemberKey) => readonly ResolvedBlueprintWidgetNode<Plugins, JsonValue>[]
}

// -------------------------------------------------------------------------------------------------
// Public Blueprint
// -------------------------------------------------------------------------------------------------

/**
 * Typed raw representation of one widget. Not the compiler input type: `createBlueprint` takes
 * `unknown` because JSON-parsed/untrusted input is the real boundary.
 */
export type WidgetSourceFor<
	Plugin extends AnyWidgetPlugin,
	Plugins extends AnyWidgetPluginTuple,
> = WidgetSourceNodeFor<Plugin, Plugins, false>

/**
 * One widget's source. `Narrow` selects what a slot accepts: any registered plugin's source (`false`, what
 * a compiled Blueprint's `source` is typed as, because slot expectations are never checked), or only the
 * sources the slot expects (`true`, for TypeScript-authored sources; see {@link WidgetSourceOf}).
 */
type WidgetSourceNodeFor<
	Plugin extends AnyWidgetPlugin,
	Plugins extends AnyWidgetPluginTuple,
	Narrow extends boolean,
>
	= & {
		readonly id: WidgetId
		readonly type: WidgetPluginTypeOf<Plugin>
		/**
		 * The reserved extension key: any JSON value, preserved in `source` and never interpreted by
		 * Core. Every other unrecognized own key is diagnosed as `unexpected-widget-field`.
		 */
		readonly meta?: JsonValue
	}
	& (HasWidgetCapability<WidgetInterfacesOf<Plugin>, 'config'> extends true
		// An omitted config is validated as `null`, so it may be omitted only when the raw type admits `null`.
		? [null] extends [WidgetRawConfigOf<WidgetInterfacesOf<Plugin>>]
				? { readonly config?: WidgetRawConfigOf<WidgetInterfacesOf<Plugin>> }
				: { readonly config: WidgetRawConfigOf<WidgetInterfacesOf<Plugin>> }
		: unknown)
	& (HasWidgetCapability<WidgetInterfacesOf<Plugin>, 'slots'> extends true
		? {
				// Explicit-empty slots (`slots: never`) still gets an optional `slots` field here, typed
				// `{}` (zero valid names) — present but only satisfiable by an empty object, distinct from a
				// plugin without slots capability, which has no `slots` field on its authored source at all.
				readonly slots?: {
					readonly [Name in WidgetSlotNameOf<WidgetInterfacesOf<Plugin>>]?: readonly (Narrow extends true
						? WidgetSlotChildSource<Plugins, WidgetSlotExpectedOf<WidgetInterfacesOf<Plugin>, Name>>
						: WidgetSource<Plugins>)[]
				}
			}
		: unknown)

export type WidgetSource<Plugins extends AnyWidgetPluginTuple> = Plugins[number] extends infer Plugin
	? Plugin extends AnyWidgetPlugin
		? WidgetSourceFor<Plugin, Plugins>
		: never
	: never

/**
 * The typed source of one widget of `Plugin` for TypeScript-authored sources: {@link WidgetSourceFor} with
 * the children of each slot narrowed to what the slot expects, at every depth.
 */
export type WidgetTypedSourceFor<
	Plugin extends AnyWidgetPlugin,
	Plugins extends AnyWidgetPluginTuple,
> = WidgetSourceNodeFor<Plugin, Plugins, true>

/** The typed source of any registered plugin's widget; see {@link WidgetTypedSourceFor}. */
export type WidgetTypedSource<Plugins extends AnyWidgetPluginTuple> = Plugins[number] extends infer Plugin
	? Plugin extends AnyWidgetPlugin
		? WidgetTypedSourceFor<Plugin, Plugins>
		: never
	: never

/**
 * The authored source a slot accepts for one child in a TypeScript-authored source. A slot that names plugin
 * types (a plain union, or the `Types` of a `WidgetContract`) takes the sources of exactly those registered
 * plugins; a slot that names none (`WidgetChild`, a contract without `Types`), and every slot of a loosely
 * typed System (a plugin typed with a broad `string`), takes any registered plugin's source. It is an authoring aid only: the compiler input stays `unknown`, Core
 * checks no slot expectation at run time, and a compiled Blueprint's `source` is typed by the unnarrowed
 * {@link WidgetSource}.
 */
export type WidgetSlotChildSource<Plugins extends AnyWidgetPluginTuple, Expected> = string extends WidgetPluginTypeOf<Plugins[number]>
	? WidgetTypedSource<Plugins>
	: [WidgetExpectedPluginTypeOf<Expected>] extends [never]
			? WidgetTypedSource<Plugins>
			: Extract<Plugins[number], { readonly type: WidgetExpectedPluginTypeOf<Expected> }> extends infer Plugin
				? Plugin extends AnyWidgetPlugin
					? WidgetTypedSourceFor<Plugin, Plugins>
					: never
				: never

/**
 * The typed source of one widget of `System`, for sources written in TypeScript: the node grammar (`id`,
 * `type`, `config`, `slots`, `meta`) with `config` typed per plugin `type` (its `raw` config) and the
 * children of each slot typed by what the slot expects. Assignable to {@link WidgetSource}, which is what
 * `blueprint.source` of a valid Blueprint is typed as.
 */
export type WidgetSourceOf<System extends WidgetSystem<any>> = System extends WidgetSystem<infer Plugins extends AnyWidgetPluginTuple>
	? WidgetTypedSource<Plugins>
	: never

export interface WidgetSystemBlueprintBase<Plugins extends AnyWidgetPluginTuple, Source = unknown> {
	readonly system: WidgetSystem<Plugins>
	/**
	 * The exact entire unknown input this Blueprint was compiled from: the same reference that was
	 * passed in, never cloned or frozen by Core. Callers and readers must not mutate it; ownership of
	 * the graph transferred to Core when it was handed over (behavior after mutation is unspecified).
	 */
	readonly source: Source
	readonly sourceJsonCompatible: boolean
	/**
	 * Observably equivalent to `blueprint.system.createBlueprint(next)`. `definition` is retained by
	 * reference and ownership transfers exactly as for `createBlueprint`.
	 */
	recompile: (definition: unknown) => WidgetSystemBlueprint<Plugins>
}

export interface ValidWidgetSystemBlueprint<Plugins extends AnyWidgetPluginTuple = AnyWidgetPluginTuple> extends WidgetSystemBlueprintBase<Plugins, WidgetSource<Plugins>> {
	readonly status: 'valid'
	readonly sourceJsonCompatible: true
	readonly root: ResolvedBlueprintWidgetNode<Plugins, JsonValue>
	getWidget: (id: WidgetId) => ResolvedBlueprintWidgetNode<Plugins, JsonValue> | null
	getParent: (node: BlueprintWidgetNode<Plugins>) => ResolvedBlueprintWidgetNode<Plugins, JsonValue> | null
	getLocation: (node: BlueprintWidgetNode<Plugins>) => WidgetLocation<Plugins, JsonValue> | null
	getSourcePath: (node: BlueprintWidgetNode<Plugins>) => BlueprintSourcePath | null
	getChildren: (node: BlueprintWidgetNode<Plugins>) => readonly ResolvedBlueprintWidgetNode<Plugins, JsonValue>[]
	getChildrenAt: (node: BlueprintWidgetNode<Plugins>, slot: WidgetMemberKey) => readonly ResolvedBlueprintWidgetNode<Plugins, JsonValue>[]
	readonly diagnostics: readonly never[]
	createRuntime: () => WidgetSystemRuntime<Plugins>
}

export interface InvalidWidgetSystemBlueprint<Plugins extends AnyWidgetPluginTuple = AnyWidgetPluginTuple, Source = unknown, Compatible extends boolean = boolean> extends WidgetSystemBlueprintBase<Plugins, Source> {
	readonly status: 'invalid'
	readonly sourceJsonCompatible: Compatible
	readonly root: BlueprintWidgetNode<Plugins, Source>
	getWidget: (id: WidgetId) => BlueprintWidgetNode<Plugins, Source> | null
	getParent: (node: BlueprintWidgetNode<Plugins>) => BlueprintWidgetNode<Plugins, Source> | null
	getLocation: (node: BlueprintWidgetNode<Plugins>) => WidgetLocation<Plugins, Source> | null
	getSourcePath: (node: BlueprintWidgetNode<Plugins>) => BlueprintSourcePath | null
	getChildren: (node: BlueprintWidgetNode<Plugins>) => readonly BlueprintWidgetNode<Plugins, Source>[]
	getChildrenAt: (node: BlueprintWidgetNode<Plugins>, slot: WidgetMemberKey) => readonly BlueprintWidgetNode<Plugins, Source>[]
	readonly diagnostics: readonly BlueprintDiagnostic<Plugins>[]
}

/**
 * Immutable compiled semantic snapshot of one unknown/raw widget tree.
 *
 * A valid Blueprint narrows every node query to resolved nodes, narrows collected diagnostics to empty and
 * is the only variant exposing `createRuntime`.
 */
export type WidgetSystemBlueprint<Plugins extends AnyWidgetPluginTuple = AnyWidgetPluginTuple>
	= | ValidWidgetSystemBlueprint<Plugins>
		| InvalidWidgetSystemBlueprint<Plugins, JsonValue, true>
		| InvalidWidgetSystemBlueprint<Plugins, unknown, false>

// -------------------------------------------------------------------------------------------------
// Public Runtime
// -------------------------------------------------------------------------------------------------

export interface LoadStateOptions {
	/**
	 * Run no watcher because of the load, and compare with the loaded values from then on. For values that are already
	 * the outcome (a complete saved session, a submission to judge), not for a part from which the rest should follow.
	 * Watchers that an operation in progress had triggered before the load still run when that operation ends.
	 * Default: `false`.
	 */
	readonly ignoreWatchers?: boolean
}

export interface SnapshotStateOptions {
	/** Also list the State members whose value is `null`. Default: `false`. */
	readonly includeNull?: boolean
}

export interface RuntimeState<T> {
	get: () => T | null
	set: (value: T) => ExecutionResult<T, RuntimeStateDiagnostic>
	subscribe: (listener: (value: T | null) => void) => () => void
	getDiagnostics: () => readonly RuntimeStateDiagnostic[]
	subscribeDiagnostics: (listener: (diagnostics: readonly RuntimeStateDiagnostic[]) => void) => () => void
}

/** A completed result's ok value is exactly what `compute` returned (never an added `null`). */
export interface RuntimeProperty<T> {
	get: () => ExecutionResult<T, RuntimePropertyDiagnostic>
	subscribe: (listener: (result: ExecutionResult<T, RuntimePropertyDiagnostic>) => void) => () => void
	getDiagnostics: () => readonly RuntimePropertyDiagnostic[]
	subscribeDiagnostics: (listener: (diagnostics: readonly RuntimePropertyDiagnostic[]) => void) => () => void
}

/** A successful invocation's ok value is exactly what `execute` returned (never an added `null`). */
export interface RuntimeMethod<Fn extends (...args: any[]) => any> {
	(...args: Parameters<Fn>): ExecutionResult<ReturnType<Fn>, RuntimeMethodDiagnostic>
	getDiagnostics: () => readonly RuntimeMethodDiagnostic[]
	subscribeDiagnostics: (listener: (diagnostics: readonly RuntimeMethodDiagnostic[]) => void) => () => void
}

export interface RuntimeEvent<Args extends readonly unknown[]> {
	subscribe: (listener: (...args: Args) => void) => () => void
}

export type RuntimeStateSurface<Interfaces extends WidgetInterfaces> = HasWidgetCapability<Interfaces, 'state'> extends true
	? {
			readonly state: {
				readonly [Key in WidgetStateKeyOf<Interfaces>]: RuntimeState<WidgetStateValueOf<Interfaces, Key>>
			}
			/**
			 * `WidgetSystemRuntime.resetState()` scoped to this widget: restores its State members to their
			 * initialization outcome without running `validate`, in one batch; Property/Method diagnostic
			 * snapshots are not reset. Throws `WidgetSystemRuntimeDisposedError` after dispose.
			 */
			resetState: () => void
		}
	: unknown

export type RuntimePropertySurface<Interfaces extends WidgetInterfaces> = HasWidgetCapability<Interfaces, 'properties'> extends true
	? {
			readonly properties: {
				readonly [Name in WidgetPropertyKeyOf<Interfaces>]: RuntimeProperty<WidgetPropertyValueOf<Interfaces, Name>>
			}
		}
	: unknown

/**
 * Gated on declaration presence so an explicitly empty events capability remains observable as an
 * empty `events` surface, distinct from an absent events capability.
 */
export type RuntimeEventSurface<Interfaces extends WidgetInterfaces> = HasWidgetCapability<Interfaces, 'events'> extends true
	? {
			readonly events: {
				readonly [Name in WidgetEventKeyOf<Interfaces>]: RuntimeEvent<WidgetEventArgsOf<Interfaces, Name>>
			}
		}
	: unknown

/**
 * Gated on declaration presence so an explicitly empty methods capability remains observable as an
 * empty `methods` surface, distinct from an absent methods capability.
 */
export type RuntimeMethodSurface<Interfaces extends WidgetInterfaces> = HasWidgetCapability<Interfaces, 'methods'> extends true
	? {
			readonly methods: {
				readonly [Name in WidgetMethodKeyOf<Interfaces>]: RuntimeMethod<WidgetMethodOf<Interfaces, Name>>
			}
		}
	: unknown

export type RuntimeWidgetFor<
	Plugin extends AnyWidgetPlugin,
	Plugins extends AnyWidgetPluginTuple = AnyWidgetPluginTuple,
>
	= & {
		readonly id: WidgetId
		readonly type: WidgetPluginTypeOf<Plugin>
		readonly blueprintNode: ResolvedBlueprintWidgetNodeFor<Plugin, Plugins>
		/**
		 * This widget's own aggregate diagnostic snapshot: state members -> property members -> method
		 * members, declaration order within each capability, each primitive's own local diagnostic order.
		 * Present regardless of declared capabilities (a widget with none aggregates to `[]`).
		 */
		getDiagnostics: () => readonly RuntimeWidgetDiagnostic[]
		subscribeDiagnostics: (listener: (diagnostics: readonly RuntimeWidgetDiagnostic[]) => void) => () => void
	}
	& RuntimeStateSurface<WidgetInterfacesOf<Plugin>>
	& RuntimePropertySurface<WidgetInterfacesOf<Plugin>>
	& RuntimeMethodSurface<WidgetInterfacesOf<Plugin>>
	& RuntimeEventSurface<WidgetInterfacesOf<Plugin>>

export type RuntimeWidget<Plugins extends AnyWidgetPluginTuple = AnyWidgetPluginTuple> = Plugins[number] extends infer Plugin
	? Plugin extends AnyWidgetPlugin
		? RuntimeWidgetFor<Plugin, Plugins>
		: never
	: never

/**
 * Executable instance of a valid Blueprint.
 *
 * After `dispose()`, `isDisposed` and `blueprint` stay readable while every live query/operation and
 * every new subscription throws `WidgetSystemRuntimeDisposedError`. Disposal notifies only the listeners
 * registered with `subscribeDisposal()`; it emits no State, Property, Event or diagnostic notification.
 */
export interface WidgetSystemRuntime<Plugins extends AnyWidgetPluginTuple = AnyWidgetPluginTuple> {
	readonly blueprint: ValidWidgetSystemBlueprint<Plugins>
	readonly isDisposed: boolean
	getWidget: (id: WidgetId) => RuntimeWidget<Plugins> | null
	/**
	 * Restores every State member of every widget to its initialization outcome (its `default`, else
	 * `null`, as validated when this Runtime was created), whatever was written or loaded since: the same
	 * value and the same diagnostic snapshot, without running `validate` again. All writes form one batch, so dependents recompute and subscribers
	 * are notified once. Property and Method diagnostic snapshots are not reset; Properties re-evaluate
	 * through ordinary invalidation.
	 */
	resetState: () => void
	/**
	 * Sets several States as one operation: `values` is keyed by widget id and then member key, the shape
	 * `snapshotState()` returns. Every listed value goes through the State's `validate` and commits or is
	 * rejected exactly as with `RuntimeState.set()`; then dependents recompute and the subscribers of States and
	 * Properties are notified, once. A State that is not listed is not written, and an explicit `undefined` or `null` is a value like any
	 * other. A widget or key this Runtime does not have is skipped and returned as a diagnostic, so an empty
	 * result means that every listed State was attempted, not that every value was accepted. The values
	 * themselves are passed by reference, not cloned. `resetState()` still goes back to the creation outcome.
	 * Watchers run after the writes and can replace a listed value, unless `ignoreWatchers` is `true`.
	 */
	loadState: (values: Readonly<Record<WidgetId, Readonly<Record<WidgetMemberKey, unknown>>>>, options?: LoadStateOptions) => readonly LoadStateDiagnostic[]
	/**
	 * The current value of every State member, keyed by widget id and then member key, in exactly the
	 * shape `loadState()` accepts. Members whose value is `null` are omitted, and so are widgets left with no
	 * entry; `includeNull: true` lists them too, which is needed to restore a State that has a `default` and
	 * was cleared, and also lists the States that were never set. Returns a fresh plain object owned by the caller; the values themselves are passed by
	 * reference, not cloned.
	 */
	snapshotState: (options?: SnapshotStateOptions) => Record<WidgetId, Record<WidgetMemberKey, unknown>>
	/**
	 * The current state/property/method diagnostic snapshots of every widget, in deterministic order. Never
	 * history, and never activates property evaluation.
	 */
	getDiagnostics: () => readonly RuntimeDiagnostic[]
	subscribeDiagnostics: (listener: (diagnostics: readonly RuntimeDiagnostic[]) => void) => () => void
	/**
	 * Registers a listener that runs exactly once, synchronously, inside the first `dispose()` call, with no
	 * arguments — for a host to cancel the asynchronous work it owns. By then the Runtime is already fully
	 * disposed: `isDisposed` is `true`, every Runtime-owned subscription is torn down, a live operation throws
	 * `WidgetSystemRuntimeDisposedError`, `dispose()` is a no-op, and `blueprint` and a widget's `id`,
	 * `type` and `blueprintNode` stay readable. Listeners run in subscription order, like Event listeners from
	 * a list fixed when delivery starts: one removed meanwhile still runs, and none can be added meanwhile,
	 * because subscribing to a disposed Runtime throws `WidgetSystemRuntimeDisposedError`, as it does after
	 * disposal in general (the listener is never invoked immediately). A throwing listener never reaches the
	 * `dispose()` caller or stops the remaining listeners; it is reported asynchronously like any other
	 * isolated listener exception. Registering the same function twice makes two independent registrations.
	 * The returned unsubscribe function is idempotent and safe to call before or after disposal; once the
	 * listener has run it does nothing, and the Runtime keeps no reference to the listener.
	 */
	subscribeDisposal: (listener: () => void) => () => void
	dispose: () => void
}

// -------------------------------------------------------------------------------------------------
// Internal compiled model (Blueprint -> Runtime)
// -------------------------------------------------------------------------------------------------

/**
 * Compiler-internal node identity. Never public.
 */
export type InternalNodeId = number

export const compiledDependencyBrand: unique symbol = Symbol('@deviltea/widget-core:compiled-dependency')

export interface CompiledDependencyBase {
	readonly [compiledDependencyBrand]: true
	readonly reference: BlueprintDependencyReference
	readonly refinements: readonly DependencyRefinement[]
}

/**
 * A dependency whose target node, capability and member were all resolved.
 */
export interface ResolvedCompiledDependency extends CompiledDependencyBase {
	readonly status: 'resolved'
	readonly targetNodeId: InternalNodeId
}

/**
 * The only legal non-resolved-non-invalid compiled leaf: an optional `parent` / `widget(id)` target
 * with zero cardinality. It contributes no graph edge, no effect and no cycle.
 */
export interface AbsentCompiledDependency extends CompiledDependencyBase {
	readonly status: 'absent'
}

/**
 * Every other ordinary dependency-resolution failure: required target missing, ambiguous target,
 * unique-but-unresolved target, missing capability, or missing member. Always accompanied by a
 * Blueprint dependency Diagnostic, so a Blueprint carrying one is always `invalid`. `targetNodeId` is
 * present only when target cardinality resolved to exactly one recovered node before the later
 * resolution step failed (unresolved target / missing capability / missing member); it is absent for
 * missing/ambiguous targets, where cardinality itself never reached one.
 *
 * Distinct from `absent` (diagnostic #10 inspection amendment "inspection exact API v1 part 1"): `absent` is
 * legal, Diagnostic-free, optional-cardinality-0 absence; `invalid` is always a diagnosed failure. Runtime
 * materialization never reaches this state — Runtime is only ever created from a valid Blueprint, and
 * every `invalid` leaf implies an invalid Blueprint.
 */
export interface InvalidCompiledDependency extends CompiledDependencyBase {
	readonly status: 'invalid'
	readonly targetNodeId?: InternalNodeId
}

export type CompiledDependency = ResolvedCompiledDependency | AbsentCompiledDependency | InvalidCompiledDependency

/**
 * Registered dependency container with every branded expression leaf replaced by its compiled leaf.
 */
export type CompiledDependencyTree
	= | CompiledDependency
		| { readonly [key: string]: CompiledDependencyTree }
		| readonly CompiledDependencyTree[]

export function isCompiledDependency(value: unknown): value is CompiledDependency {
	return typeof value === 'object' && value !== null && compiledDependencyBrand in value
}

export interface CompiledStateMember {
	readonly key: WidgetMemberKey
	readonly definition: ErasedWidgetStateMemberDefinition
}

export interface CompiledPropertyMember {
	readonly name: WidgetMemberKey
	readonly definition: ErasedWidgetPropertyDefinition
	readonly deps: CompiledDependencyTree
}

export interface CompiledMethodMember {
	readonly name: WidgetMemberKey
	readonly definition: ErasedWidgetMethodDefinition
	readonly deps: CompiledDependencyTree
	/**
	 * Transitive write effect from the Method write-effect fixed point. A writeful Method is valid;
	 * only a Property depending on one is not.
	 */
	readonly transitivelyWrites: boolean
	/** The Method declares an Event in `emits`, or invokes a Method that does, transitively. */
	readonly transitivelyEmits: boolean
}

export interface CompiledWatcherMember {
	readonly nodeId: InternalNodeId
	readonly name: WidgetMemberKey
	readonly definition: ErasedWidgetWatcherDefinition
	readonly deps: CompiledDependencyTree
	/** The leaves of `deps` that `on` picked, each once: State and Property reads only. */
	readonly on: readonly CompiledDependency[]
}

export interface CompiledRawSlot {
	readonly slot: string
	/**
	 * One entry per recovered source position, including malformed values and sparse holes.
	 */
	readonly childNodeIds: readonly InternalNodeId[]
}

export interface CompiledWidgetNodeBase<Plugins extends AnyWidgetPluginTuple = AnyWidgetPluginTuple> {
	readonly nodeId: InternalNodeId
	readonly publicNode: BlueprintWidgetNode<Plugins>
	readonly source: unknown
	readonly parentNodeId: InternalNodeId | null
	readonly location: WidgetLocation<Plugins>
	readonly sourcePath: BlueprintSourcePath
	readonly rawSlots: readonly CompiledRawSlot[]
	readonly diagnostics: readonly BlueprintNodeDiagnostic<Plugins>[]
}

export interface CompiledUnresolvedWidgetNode<Plugins extends AnyWidgetPluginTuple = AnyWidgetPluginTuple> extends CompiledWidgetNodeBase<Plugins> {
	readonly resolved: false
	/**
	 * A valid string id participates in the id index even when the node itself is unresolved.
	 */
	readonly id: WidgetId | null
	/** The authored `type` when it is a string, even though no plugin resolved from it. */
	readonly type: string | null
}

export interface CompiledResolvedWidgetNode<Plugins extends AnyWidgetPluginTuple = AnyWidgetPluginTuple> extends CompiledWidgetNodeBase<Plugins> {
	readonly resolved: true
	readonly id: WidgetId
	readonly type: string
	readonly plugin: AnyWidgetPlugin
	readonly rawConfig: unknown
	readonly config: unknown
	/**
	 * Declared semantic slots only, complete, in declaration order.
	 */
	readonly semanticSlots: ReadonlyMap<WidgetMemberKey, readonly InternalNodeId[]>
	readonly state: ReadonlyMap<WidgetMemberKey, CompiledStateMember>
	readonly properties: ReadonlyMap<WidgetMemberKey, CompiledPropertyMember>
	readonly methods: ReadonlyMap<WidgetMemberKey, CompiledMethodMember>
	readonly watchers: ReadonlyMap<WidgetMemberKey, CompiledWatcherMember>
}

export type CompiledWidgetNode<Plugins extends AnyWidgetPluginTuple = AnyWidgetPluginTuple>
	= | CompiledUnresolvedWidgetNode<Plugins>
		| CompiledResolvedWidgetNode<Plugins>

export interface CompiledMemberRef {
	readonly nodeId: InternalNodeId
	readonly member: Exclude<BlueprintDependencyMember, { readonly type: 'watcher' }>
}

/**
 * Graph analysis outcome. The SCC decomposition itself has no public/domain meaning; only the
 * derived facts do.
 */
export interface CompiledGraphAnalysis {
	/**
	 * Cyclic SCCs containing at least one Property. Each one invalidates the Blueprint.
	 */
	readonly invalidCycles: readonly (readonly CompiledMemberRef[])[]
	/** Every watcher, in the order they run: one that reads what another writes comes after it. */
	readonly watchers: readonly CompiledWatcherMember[]
	/**
	 * By State (`${nodeId}:${key}`), the ascending indexes into `watchers` of those whose `on` reads it, directly or
	 * through Properties and Methods.
	 */
	readonly watchersByState: ReadonlyMap<string, readonly number[]>
}

/**
 * The compiled snapshot the Runtime factory consumes.
 */
export interface CompiledBlueprint<Plugins extends AnyWidgetPluginTuple = AnyWidgetPluginTuple> {
	readonly system: WidgetSystem<Plugins>
	readonly source: unknown
	readonly sourceJsonCompatible: boolean
	readonly status: WidgetSystemBlueprintStatus
	readonly rootNodeId: InternalNodeId
	/**
	 * Indexed by `InternalNodeId`.
	 */
	readonly nodes: readonly CompiledWidgetNode<Plugins>[]
	readonly nodeIdByPublicNode: ReadonlyMap<BlueprintWidgetNode<Plugins>, InternalNodeId>
	/**
	 * Cardinality index over valid string ids, including unresolved nodes.
	 */
	readonly nodeIdsByWidgetId: ReadonlyMap<WidgetId, readonly InternalNodeId[]>
	/**
	 * Semantic traversal order, used for deterministic diagnostic aggregation.
	 */
	readonly semanticOrder: readonly InternalNodeId[]
	readonly diagnostics: readonly BlueprintDiagnostic<Plugins>[]
	readonly analysis: CompiledGraphAnalysis
}

export const blueprintInternals: unique symbol = Symbol('@deviltea/widget-core:blueprint-internals')

/**
 * Attached by the Blueprint compiler to every Blueprint it produces. Not part of the published
 * Blueprint contract.
 */
export interface BlueprintInternalsCarrier<Plugins extends AnyWidgetPluginTuple = AnyWidgetPluginTuple> {
	readonly [blueprintInternals]: CompiledBlueprint<Plugins>
}

/**
 * Provenance probe: true only for Blueprints produced by this loaded module instance.
 */
export function isCoreBlueprint(value: unknown): boolean {
	if (typeof value !== 'object' || value === null)
		return false
	return (value as Partial<BlueprintInternalsCarrier>)[blueprintInternals] !== undefined
}

/**
 * Reads the compiled snapshot carried by a Blueprint.
 */
export function readCompiledBlueprint<Plugins extends AnyWidgetPluginTuple>(
	blueprint: WidgetSystemBlueprint<Plugins>,
): CompiledBlueprint<Plugins> {
	const carrier = blueprint as unknown as Partial<BlueprintInternalsCarrier<Plugins>>
	const compiled = carrier[blueprintInternals]

	if (compiled === undefined)
		throw new Error('The blueprint was not produced by this widget core build.')

	return compiled
}

/**
 * Signature the Blueprint compiler (U2) implements in `./blueprint/index.ts`.
 */
export type CompileBlueprintFn = <Plugins extends AnyWidgetPluginTuple>(
	system: WidgetSystem<Plugins>,
	definition: unknown,
) => WidgetSystemBlueprint<Plugins>

/**
 * Signature the Runtime factory (U3) implements in `./runtime/index.ts`.
 */
export type CreateWidgetSystemRuntimeFn = <Plugins extends AnyWidgetPluginTuple>(
	blueprint: ValidWidgetSystemBlueprint<Plugins>,
) => WidgetSystemRuntime<Plugins>
