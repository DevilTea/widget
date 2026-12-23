/**
 * `Delivery`: pick up at the shop, or have it brought by courier for a flat fee that is waived from a subtotal
 * on. State `method` is the customer's choice; Property `adjustment` is the fee.
 *
 * The watcher `preselect` moves the choice when the courier becomes free (to `courier`) and when it stops being free
 * (back to `pickup`, so nobody is charged a fee they did not ask for). It runs only when `free` changes, so in between
 * the customer's own choice stands. A computed method could not do this: the choice is State the customer can change.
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
import { subtotalReads, valueOr } from './reads'
import { checkInsideQuote } from './structure'

export interface DeliveryInterfaces extends WidgetInterfaces {
	config: { raw: DeliveryRawConfig, resolved: DeliveryConfig }
	state: {
		method: 'pickup' | 'courier'
	}
	properties: {
		free: boolean
		adjustment: Adjustment
	}
	watchers: {
		preselect: void
	}
}

export const DeliveryPlugin = createWidgetPlugin('Delivery')
	.description('Pick-up or courier delivery. Config: `label`, `courierCents`, an optional `freeOverCents` and the starting `method`. State `method`: `pickup` or `courier`. Property `adjustment`: the courier fee, waived from `freeOverCents` on (`reason: free-over-threshold`). Property `free`: whether the courier is free now; when that changes, `method` moves to `courier` or back to `pickup`.')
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
	.properties(properties => properties.free({
		description: 'Whether the subtotal has reached `freeOverCents`; always `false` when the config has none.',
		registerDeps: ({ dep, blueprint }) => subtotalReads(dep, blueprint),
		compute: ({ deps, config }) => config.freeOverCents !== null && valueOr(deps.subtotalCents, 0) >= config.freeOverCents,
	})
		.adjustment({
			description: 'The courier fee in minor units, waived from `freeOverCents` on; 0 for pick-up.',
			ref: adjustmentDocs,
			registerDeps: ({ dep }) => ({
				method: dep.self.state.get('method'),
				free: dep.self.properties.get('free'),
			}),
			compute: ({ deps, config }): Adjustment => {
				const method = deps.method()
				if (!method.ok || method.value !== 'courier')
					return { type: 'Delivery', kind: 'fee', label: config.label, applied: false, percent: null, cents: 0, reason: null }
				if (valueOr(deps.free, false))
					return { type: 'Delivery', kind: 'fee', label: config.label, applied: true, percent: null, cents: 0, reason: 'free-over-threshold' }
				return { type: 'Delivery', kind: 'fee', label: config.label, applied: true, percent: null, cents: config.courierCents, reason: null }
			},
		}))
	.watchers(watchers => watchers.preselect({
		description: 'Chooses `courier` when it becomes free and `pickup` when it stops being free. The customer can change it afterwards.',
		registerDeps: ({ dep }) => ({
			free: dep.self.properties.get('free'),
			setMethod: dep.self.state.set('method'),
		}),
		on: ({ deps }) => [deps.free],
		execute: ({ deps }) => {
			const free = deps.free()
			if (free.ok)
				deps.setMethod(free.value ? 'courier' : 'pickup')
		},
	}))
	.done()
