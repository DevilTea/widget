/** The types of a watcher definition, and the checks its declaration gets when the plugin is built. */
import type { WidgetPluginConfigPhase } from './plugin'
import type { WidgetChild, WidgetInterfaces } from './types'
import { describe, expect, expectTypeOf, it } from 'vitest'
import { createWidgetPlugin, undocumented } from './index'

const description = undocumented

interface FieldInterfaces extends WidgetInterfaces {
	config: { raw: { source: string }, resolved: { source: string } }
	slots: { items: WidgetChild }
	state: { answer: string, count: number }
	properties: { visible: boolean }
	methods: { fill: (value: string | null) => void }
	watchers: { sync: void }
	events: { filled: readonly [], cleared: readonly [] }
}

function field() {
	return createWidgetPlugin('field')
		.description(undocumented)
		.interfaces<FieldInterfaces>()
		.config({ description, validate: (_input): _input is { source: string } => true, resolve: raw => raw ?? { source: '' } })
		.slots({ items: { description } })
		.state(state => state
			.answer({ description, validate: (_input): _input is string => true })
			.count({ description, validate: (_input): _input is number => true }))
		.properties(properties => properties.visible({ description, compute: () => true }))
		.methods(methods => methods.fill({ description, params: [undocumented], validateArgs: (_args): _args is [string | null] => true, execute: () => {} }))
}

describe('the types of a watcher', () => {
	it('infers `deps` in `on` and `execute` from `registerDeps`', () => {
		const plugin = field()
			.watchers(watchers => watchers.sync({
				description,
				registerDeps: ({ dep, slot, config }) => ({
					visible: dep.self.properties.get('visible'),
					children: slot('items')
						.map(child => child.properties.get('visible')),
					pair: { count: dep.self.state.get('count') },
					other: dep.widget(config.source).state.get('answer')
						.validate(value => typeof value === 'string'),
					fill: dep.self.methods.invoke('fill'),
					setAnswer: dep.self.state.set('answer'),
				}),
				on: ({ deps }) => [deps.visible, deps.children, deps.pair, deps.other],
				emits: ['filled'],
				execute: (ctx) => {
					const { deps, emit, config, widget } = ctx
					expectTypeOf(ctx).not.toHaveProperty('args')
					expectTypeOf(config)
						.toEqualTypeOf<{ source: string }>()
					expectTypeOf(widget.id)
						.toEqualTypeOf<string>()
					const visible = deps.visible()
					if (visible.ok) {
						expectTypeOf(visible.value)
							.toEqualTypeOf<boolean>()
					}
					else {
						expectTypeOf(visible.failure.diagnostics[0].location.type)
							.toEqualTypeOf<'watcher'>()
					}
					const count = deps.pair.count()
					if (count.ok) {
						expectTypeOf(count.value)
							.toEqualTypeOf<number | null>()
					}
					deps.children[0]?.()
					deps.fill('x')
					// @ts-expect-error the Method takes a string or null
					deps.fill(1)
					emit.filled()
					// @ts-expect-error `cleared` is not in `emits`
					emit.cleared()
				},
			}))
			.events({ filled: undocumented, cleared: undocumented })
			.done()
		expect(plugin.capabilities.watchers)
			.toBe(true)
	})

	it('rejects a definition that cannot work', () => {
		// Never invoked: this only has to type-check.
		const definitions = ({ watchers, events }: ReturnType<typeof field>): void => {
			// @ts-expect-error `on` before `registerDeps`: nothing to infer `deps` from yet
			watchers(w => w.sync({ description, on: ({ deps }) => [deps.answer], registerDeps: ({ dep }) => ({ answer: dep.self.state.get('answer') }), execute: () => {} }))
			// @ts-expect-error `on` picks something `registerDeps` did not register
			watchers(w => w.sync({ description, registerDeps: ({ dep }) => ({ answer: dep.self.state.get('answer') }), on: ({ deps }) => [deps.other], execute: () => {} }))
			// @ts-expect-error a Method cannot trigger
			watchers(w => w.sync({ description, registerDeps: ({ dep }) => ({ fill: dep.self.methods.invoke('fill') }), on: ({ deps }) => [deps.fill], execute: () => {} }))
			// @ts-expect-error a write cannot trigger
			watchers(w => w.sync({ description, registerDeps: ({ dep }) => ({ set: dep.self.state.set('answer') }), on: ({ deps }) => [deps.set], execute: () => {} }))
			// @ts-expect-error at least one trigger
			watchers(w => w.sync({ description, registerDeps: ({ dep }) => ({ answer: dep.self.state.get('answer') }), on: () => [], execute: () => {} }))
			// @ts-expect-error `on` names a dependency and does not read it
			watchers(w => w.sync({ description, registerDeps: ({ dep }) => ({ answer: dep.self.state.get('answer') }), on: ({ deps }) => [deps.answer()], execute: () => {} }))
			// @ts-expect-error `on` is required
			watchers(w => w.sync({ description, registerDeps: ({ dep }) => ({ answer: dep.self.state.get('answer') }), execute: () => {} }))
			// @ts-expect-error `description` is required
			watchers(w => w.sync({ registerDeps: ({ dep }) => ({ answer: dep.self.state.get('answer') }), on: ({ deps }) => [deps.answer], execute: () => {} }))
			// @ts-expect-error `execute` is synchronous
			watchers(w => w.sync({ description, registerDeps: ({ dep }) => ({ answer: dep.self.state.get('answer') }), on: ({ deps }) => [deps.answer], execute: async () => {} }))
			// @ts-expect-error `sync` is declared and not defined
			watchers(w => w)
			// @ts-expect-error `.watchers()` comes before `.events()`
			events({ filled: undocumented, cleared: undocumented })
		}
		void definitions
		expect(true)
			.toBe(true)
	})

	it('offers `.watchers()` only to a plugin that declares watchers', () => {
		type Stage = WidgetPluginConfigPhase<'p', { watchers: { w: void }, state: { a: number } }>
		type AfterState = ReturnType<Stage['state']>
		expectTypeOf<AfterState>()
			.toHaveProperty('watchers')
		expectTypeOf<AfterState>().not.toHaveProperty('done')
		expectTypeOf<ReturnType<AfterState['watchers']>>()
			.toHaveProperty('done')
		expectTypeOf<WidgetPluginConfigPhase<'p', { state: { a: number } }>>().not.toHaveProperty('watchers')
		expect(true)
			.toBe(true)
	})
})

describe('a watcher declaration at run time', () => {
	const build = (definition: Record<string, unknown>) => () => createWidgetPlugin('declared')
		.description(undocumented)
		.interfaces<{ state: { a: number }, watchers: { w: void }, events: { ran: readonly [] } }>()
		.state(state => state.a({ description, validate: (_input): _input is number => true }))
		.watchers(watchers => watchers.w({
			description,
			registerDeps: ({ dep }: any) => ({ a: dep.self.state.get('a') }),
			on: ({ deps }: any) => [deps.a],
			execute: () => {},
			...definition,
		} as never))
		.events({ ran: undocumented })
		.done()

	it('accepts a complete one', () => {
		expect(build({ immediate: true, emits: ['ran'] }))
			.not
			.toThrow()
	})

	it.each([
		['registerDeps', undefined],
		['on', undefined],
		['on', ['a']],
		['execute', undefined],
		['immediate', 'yes'],
		['emits', 'ran'],
		['emits', ['nope']],
		['emits', ['ran', 'ran']],
		['description', undefined],
	])('names plugin, watcher and field for a malformed `%s` (%j)', (key, value) => {
		expect(build({ [key]: value }))
			.toThrow(TypeError)
		expect(build({ [key]: value }))
			.toThrow(new RegExp(`"declared".*"w".*${key}`))
	})
})
