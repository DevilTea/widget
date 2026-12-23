/**
 * `@deviltea/widget-vue` public contract.
 *
 * A thin Vue 3 integration over `@deviltea/widget-core` Runtime semantics. The normative contract is the
 * current state of the "Vue adapter and Widget Lab" topic of `DevilTea/widget` Discussion #12 (its opening
 * comment). The `diagnostic #13` and `diagnostic #10` decisions that comments in this package cite are history;
 * see `docs/migration/source-history.md`. Core semantics are never reimplemented or reinterpreted here.
 */

export { WidgetVueIntegrationError } from './errors'

export type { WidgetVueIntegrationErrorCode } from './errors'

export { createWidgetVueRenderer } from './renderer'

export type {
	WidgetVueRenderer,
	WidgetVueRendererEntry,
	WidgetVueRendererProps,
	WidgetVueRendererSection,
	WidgetVueRendererSectionMarker,
} from './renderer'

export type {
	ReadonlyRef,
	ReasonedDiagnostic,
	UseWidgetConfigAccessor,
	UseWidgetDiagnosticsAccessor,
	UseWidgetEventEmitter,
	UseWidgetEventEmitterAccessor,
	UseWidgetIdentityAccessor,
	UseWidgetMethodDiagnosticsAccessor,
	UseWidgetMethodDiagnosticsSurface,
	UseWidgetMethodsAccessor,
	UseWidgetMethodsSurface,
	UseWidgetPropertiesAccessor,
	UseWidgetPropertiesSurface,
	UseWidgetPropertyDiagnosticsAccessor,
	UseWidgetPropertyDiagnosticsSurface,
	UseWidgetResult,
	UseWidgetSlotAccessor,
	UseWidgetStateAccessor,
	UseWidgetStateDiagnosticsAccessor,
	UseWidgetStateDiagnosticsSurface,
	UseWidgetStateSurface,
	WidgetSlotChildComponent,
	WidgetSlotChildTypeOf,
	WidgetSlotChildTypesOf,
	WidgetSlotComponent,
	WidgetSlotScope,
} from './types'

export { useWidget } from './use-widget'
