/**
 * `Delivery`: pick up at the shop, or have it brought by courier for a flat fee that is waived from a subtotal
 * on. State `method` is the customer's choice; Property `adjustment` is the fee.
 *
 * The watcher `rushByCourier` sets `method` to `courier` when the quote becomes a rush order, and the customer can still
 * change it. A computed method could not do this, because the choice is State. What triggers it is a switch: a watcher on
 * something the customer types (a subtotal, say) would also run at the values in between and replace their choice.
 */

import type { WidgetInterfaces } from '@deviltea/widget-core'
import type { DeliveryConfig } from '../config'
import type { Adjustment } from '../domain'
import type { DeliveryRawConfig } from '../raw-config'
import { createWidgetPlugin } from '@deviltea/widget-core'
import { resolveDeliveryConfig } from '../config'
import { adjustmentDocs, deliveryConfigDocs, deliveryRawConfigDocs } from '../docs'
import { deliveryConfigSchema, deliveryMethodSchema } from '../schemas'
import { guard } from '../standard-schema'
import { childIds, isBoolean, subtotalReads, valueOr } from './reads'
import { checkInsideQuote } from './structure'

export interface DeliveryInterfaces extends WidgetInterfaces {
	config: { raw: DeliveryRawConfig, resolved: DeliveryConfig }
	state: {
		method: 'pickup' | 'courier'
	}
	properties: {
		rush: boolean
		adjustment: Adjustment
	}
	watchers: {
		rushByCourier: void
	}
}

export const DeliveryPlugin = createWidgetPlugin('Delivery')
	.description('Pick-up or courier delivery. Config: `label`, `courierCents`, an optional `freeOverCents` and the starting `method`. State `method`: `pickup` or `courier`. Property `adjustment`: the courier fee, waived from `freeOverCents` on (`reason: free-over-threshold`). Property `rush`: whether the quote is a rush order; when it becomes one, `method` changes to `courier`, and the customer can change it back.')
	.interfaces<DeliveryInterfaces>()
	.config({
		description: 'The label, the courier fee, the subtotal from which it is free and the starting method. Validated by a Valibot schema through Standard Schema.',
		raw: deliveryRawConfigDocs,
		resolved: deliveryConfigDocs,
		validate: guard(deliveryConfigSchema),
		resolve: resolveDeliveryConfig,
	})
	.structure(ctx => checkInsideQuote(ctx, 'Delivery'))
	.state(state => state.method({
		description: 'How the order reaches the customer: `pickup` or `courier`.',
		validate: guard(deliveryMethodSchema),
		default: ({ config }) => config.method,
	}))
	.properties(properties => properties.rush({
		description: 'Whether the `RushSurcharge` of the quote is switched on; `false` when the quote has none.',
		registerDeps: ({ dep, blueprint }) => ({
			enabled: childIds(blueprint, 'rules', ['RushSurcharge'])
				.map(id => dep.widget(id)
					.state
					.get('enabled')
					.validate(isBoolean)),
		}),
		compute: ({ deps }) => deps.enabled.some(read => valueOr(read, false)),
	})
		.adjustment({
			description: 'The courier fee in minor units, waived from `freeOverCents` on; 0 for pick-up.',
			ref: adjustmentDocs,
			registerDeps: ({ dep, blueprint }) => ({
				method: dep.self.state.get('method'),
				...subtotalReads(dep, blueprint),
			}),
			compute: ({ deps, config }): Adjustment => {
				const method = deps.method()
				if (!method.ok || method.value !== 'courier')
					return { type: 'Delivery', kind: 'fee', label: config.label, applied: false, percent: null, cents: 0, reason: null }
				if (config.freeOverCents !== null && valueOr(deps.subtotalCents, 0) >= config.freeOverCents)
					return { type: 'Delivery', kind: 'fee', label: config.label, applied: true, percent: null, cents: 0, reason: 'free-over-threshold' }
				return { type: 'Delivery', kind: 'fee', label: config.label, applied: true, percent: null, cents: config.courierCents, reason: null }
			},
		}))
	.watchers(watchers => watchers.rushByCourier({
		description: 'Sets `method` to `courier` when the quote becomes a rush order. The customer can change it afterwards.',
		registerDeps: ({ dep }) => ({
			rush: dep.self.properties.get('rush'),
			setMethod: dep.self.state.set('method'),
		}),
		on: ({ deps }) => [deps.rush],
		execute: ({ deps }) => {
			if (valueOr(deps.rush, false))
				deps.setMethod('courier')
		},
	}))
	.done()
