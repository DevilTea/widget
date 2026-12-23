import type { AnyWidgetPlugin, AnyWidgetPluginTuple, WidgetSystem, WidgetSystemConfigurationErrorCode } from './index'
import type { WidgetChild } from './types'
import { describe, expect, expectTypeOf, it, vi } from 'vitest'
import * as core from './index'
import { createWidgetPlugin, createWidgetSystem, undocumented, WidgetSystemConfigurationError } from './index'

function plain(type: string) {
	return createWidgetPlugin(type)
		.description(undocumented)
		.interfaces<Record<never, never>>()
		.done()
}

function capture(run: () => unknown): unknown {
	try {
		run()
	}
	catch (error) {
		return error
	}
	return undefined
}

/** A separately evaluated copy of the module: its brand Symbols differ from this instance's. */
async function loadForeignCore(): Promise<typeof core> {
	vi.resetModules()
	return await import('./index')
}

describe('createWidgetSystem plugin registration errors', () => {
	it('is exported from the package root with its code union', () => {
		expect(typeof core.WidgetSystemConfigurationError)
			.toBe('function')
	})

	it('rejects a plugin completed by another module instance with foreign-plugin', async () => {
		const foreign = await loadForeignCore()
		const foreignPlugin = foreign.createWidgetPlugin('alien')
			.description(foreign.undocumented)
			.interfaces<Record<never, never>>()
			.done()

		const error = capture(() => createWidgetSystem({ plugins: [plain('ok'), foreignPlugin] as never }))

		expect(error)
			.toBeInstanceOf(WidgetSystemConfigurationError)
		expect(error)
			.toMatchObject({ code: 'foreign-plugin', pluginIndex: 1, pluginType: 'alien' })
	})

	it('rejects null and structural look-alike entries with foreign-plugin', () => {
		const nullError = capture(() => createWidgetSystem({ plugins: [null] as never }))
		expect(nullError)
			.toBeInstanceOf(WidgetSystemConfigurationError)
		expect(nullError)
			.toMatchObject({ code: 'foreign-plugin', pluginIndex: 0, pluginType: null })

		const lookAlike = { type: 'X', capabilities: {} }
		const lookAlikeError = capture(() => createWidgetSystem({ plugins: [plain('ok'), lookAlike] as never }))
		expect(lookAlikeError)
			.toBeInstanceOf(WidgetSystemConfigurationError)
		expect(lookAlikeError)
			.toMatchObject({ code: 'foreign-plugin', pluginIndex: 1, pluginType: 'X' })
	})

	it('still throws foreign-plugin when the foreign entry has a throwing type getter', () => {
		const hostile = Object.defineProperty({}, 'type', {
			get() {
				throw new Error('boom')
			},
		})

		const error = capture(() => createWidgetSystem({ plugins: [hostile] as never }))

		expect(error)
			.toBeInstanceOf(WidgetSystemConfigurationError)
		expect(error)
			.toMatchObject({ code: 'foreign-plugin', pluginIndex: 0, pluginType: null, firstPluginIndex: null })
	})

	it('lets a foreign plugin at index 0 win over a later valid duplicate', () => {
		const error = capture(() => createWidgetSystem({ plugins: [{ type: 'd' }, plain('d'), plain('d')] as never }))

		expect(error)
			.toMatchObject({ code: 'foreign-plugin', pluginIndex: 0, pluginType: 'd' })
	})

	it('reports duplicate-plugin-type with both indexes', () => {
		const error = capture(() => createWidgetSystem({ plugins: [plain('a'), plain('dup'), plain('b'), plain('dup')] }))

		expect(error)
			.toBeInstanceOf(WidgetSystemConfigurationError)
		expect(error)
			.toMatchObject({ code: 'duplicate-plugin-type', pluginIndex: 3, pluginType: 'dup', firstPluginIndex: 1 })
	})

	it('rejects a malformed options value with invalid-options', () => {
		const malformed: readonly unknown[] = [
			undefined,
			null,
			'plugins',
			{},
			{ plugins: undefined },
			{ plugins: 'a' },
			{ plugins: new Set([plain('a')]) },
			{ plugins: [plain('a')], validateStructure: 42 },
			{ plugins: [plain('a')], validateStructure: {} },
		]

		for (const options of malformed) {
			const error = capture(() => createWidgetSystem(options as never))
			expect(error)
				.toBeInstanceOf(WidgetSystemConfigurationError)
			expect(error)
				.toMatchObject({ code: 'invalid-options', pluginIndex: null, pluginType: null, firstPluginIndex: null })
		}
		expectTypeOf<'invalid-options'>()
			.toExtend<WidgetSystemConfigurationErrorCode>()
	})

	it('checks the options shape before any plugin entry', () => {
		const error = capture(() => createWidgetSystem({ plugins: [null, plain('d'), plain('d')], validateStructure: 42 } as never))

		expect(error)
			.toMatchObject({ code: 'invalid-options' })
	})

	it('accepts an omitted or null validateStructure', () => {
		expect(createWidgetSystem({ plugins: [plain('a')] }).validateStructure)
			.toBeNull()
		expect(createWidgetSystem({ plugins: [plain('a')], validateStructure: null } as never).validateStructure)
			.toBeNull()
	})

	it('throws for the first offending index, and provenance precedes the duplicate check', () => {
		const dupThenForeign = capture(() => createWidgetSystem({ plugins: [plain('d'), plain('d'), null] as never }))
		expect(dupThenForeign)
			.toMatchObject({ code: 'duplicate-plugin-type', pluginIndex: 1 })

		const foreignThenDup = capture(() => createWidgetSystem({ plugins: [plain('d'), { type: 'd' }, plain('d')] as never }))
		expect(foreignThenDup)
			.toMatchObject({ code: 'foreign-plugin', pluginIndex: 1, pluginType: 'd' })
	})
})

describe('widgetSystem.getPlugin', () => {
	function literal<const Type extends string>(type: Type) {
		return createWidgetPlugin(type)
			.description(undocumented)
			.interfaces<Record<never, never>>()
			.done()
	}
	const button = literal('button')
	const label = literal('label')
	const system = createWidgetSystem({ plugins: [button, label] })

	it('returns the registered plugin, or null for an unregistered type', () => {
		expect(system.getPlugin('button'))
			.toBe(button)
		expect(system.getPlugin('nope' as string))
			.toBeNull()
		expect(system.getPlugin('__proto__' as string))
			.toBeNull()
	})

	it('types a registered literal of a precisely typed System as that exact plugin', () => {
		expectTypeOf(system.getPlugin('button'))
			.toEqualTypeOf<typeof button>()
		expectTypeOf(system.getPlugin('button' as 'button' | 'label'))
			.toEqualTypeOf<typeof button | typeof label>()
		// @ts-expect-error an unregistered literal on a precisely typed System is a type error
		expect(system.getPlugin('nope'))
			.toBeNull()
	})

	it('admits absence for a `string` argument and on a loosely typed System', () => {
		const loose: WidgetSystem = system
		const erased: WidgetSystem<AnyWidgetPluginTuple> = system
		const type: string = 'button'

		expectTypeOf(system.getPlugin(type))
			.toEqualTypeOf<AnyWidgetPlugin | null>()
		expectTypeOf(loose.getPlugin('button'))
			.toEqualTypeOf<AnyWidgetPlugin | null>()
		expectTypeOf(loose.getPlugin(type))
			.toEqualTypeOf<AnyWidgetPlugin | null>()
		expect(erased.getPlugin('label'))
			.toBe(label)
		expect(loose.getPlugin('nope'))
			.toBeNull()
	})

	it('admits absence for any literal on a System of plugins typed with a broad `string` type', () => {
		const broad = createWidgetSystem({ plugins: [plain('button')] })

		expectTypeOf(broad.getPlugin('button'))
			.toEqualTypeOf<AnyWidgetPlugin | null>()
		expect(broad.getPlugin('nope'))
			.toBeNull()
	})
})

describe('widgetSystem catalog', () => {
	it('rejects plugins with duplicate types', () => {
		const first = createWidgetPlugin('duplicate')
			.description(undocumented)
			.interfaces<Record<never, never>>()
			.done()
		const second = createWidgetPlugin('duplicate')
			.description(undocumented)
			.interfaces<Record<never, never>>()
			.done()

		expect(capture(() => createWidgetSystem({ plugins: [first, second] })))
			.toBeInstanceOf(WidgetSystemConfigurationError)
	})

	it('projects the type, capability presence and slot names in registration order', () => {
		interface CardInterfaces {
			config: {
				raw: { readonly label?: string }
				resolved: { readonly label: string }
			}
			slots: { content: WidgetChild }
			events: {
				press: []
				change: [value: string]
			}
		}

		const card = createWidgetPlugin('card')
			.description(undocumented)
			.interfaces<CardInterfaces>()
			.config({
				description: undocumented,
				validate: (input): input is { readonly label?: string } => typeof input === 'object' && input !== null,
				resolve: raw => ({ label: raw?.label ?? 'Card' }),
			})
			.slots({ content: { description: undocumented } })
			.events({ press: undocumented, change: undocumented })
			.done()
		const label = createWidgetPlugin('label')
			.description(undocumented)
			.interfaces<Record<never, never>>()
			.done()
		const system = createWidgetSystem({ plugins: [card, label] })

		expect(system.catalog.widgets.map(widget => widget.type))
			.toEqual(['card', 'label'])
		// Semantic facts only: type, capability presence and slot names.
		expect(system.catalog.widgets[0])
			.toEqual({
				type: 'card',
				capabilities: { config: true, slots: true, state: false, properties: false, methods: false, watchers: false, events: true },
				slots: ['content'],
			})
		expect(system.catalog.widgets[0]!.capabilities)
			.toBe(card.capabilities)
		expect(system.catalog.widgets[1])
			.toEqual({
				type: 'label',
				capabilities: { config: false, slots: false, state: false, properties: false, methods: false, watchers: false, events: false },
				slots: null,
			})
		expect(Object.isFrozen(system.catalog.widgets[0]))
			.toBe(true)
		expect(Object.isFrozen(system.catalog.widgets[0]!.slots))
			.toBe(true)
		expect(Object.isFrozen(system.catalog))
			.toBe(true)
		expect(Object.isFrozen(system.catalog.widgets))
			.toBe(true)
	})
})
