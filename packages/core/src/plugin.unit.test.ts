/**
 * Runtime conformance of the plugin builder: section builders register only real member declarations,
 * seal once their build callback returns, and capture member definitions by value, so a completed
 * plugin cannot change after `done()`.
 */

import type { WidgetChild } from './types'
import { describe, expect, it } from 'vitest'
import { createWidgetPlugin, createWidgetSystem, undocumented } from './index'
import { inspectPlugin } from './inspection/index'

interface CountInterfaces {
	state: { count: number }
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

/** A contract violation is an uncoded `TypeError` whose message names every listed identifier. */
function expectContractViolation(error: unknown, names: readonly string[]): void {
	expect(error)
		.toBeInstanceOf(TypeError)
	for (const name of names) {
		expect((error as TypeError).message)
			.toContain(name)
	}
}

function runtimeStateKeys(plugin: ReturnType<typeof countPlugin>): string[] {
	const blueprint = createWidgetSystem({ plugins: [plugin] })
		.createBlueprint({ id: 'w', type: plugin.type })
	if (blueprint.status !== 'valid')
		throw new Error('expected a valid Blueprint')
	return Object.keys(blueprint.createRuntime()
		.getWidget('w')!.state)
}

function countPlugin(type: string, probe: (section: unknown) => void = () => {}) {
	return createWidgetPlugin(type)
		.description(undocumented)
		.interfaces<CountInterfaces>()
		.state((state) => {
			probe(state)
			return state.count({ description: undocumented, validate: (input): input is number => typeof input === 'number', default: () => 0 })
		})
		.done()
}

describe('section builders register only real member declarations', () => {
	it('rejects a JSON.stringify probe of the section with a TypeError and registers nothing', () => {
		const error = capture(() => countPlugin('json-probe', section => JSON.stringify(section)))

		expectContractViolation(error, ['json-probe', 'state', 'toJSON'])
	})

	it('rejects string coercion of the section with a TypeError and registers nothing', () => {
		const error = capture(() => countPlugin('string-probe', section => `${String(section)}`))

		expectContractViolation(error, ['string-probe', 'state', 'toString'])
	})

	it('keeps a JSON.stringify probe that the build callback catches from registering a member', () => {
		const plugin = countPlugin('caught-probe', (section) => {
			expect(capture(() => JSON.stringify(section)))
				.toBeInstanceOf(TypeError)
		})

		expect([...inspectPlugin(plugin).state!.keys()])
			.toEqual(['count'])
		expect(runtimeStateKeys(plugin))
			.toEqual(['count'])
	})

	it('rejects a non-object member definition for every section', () => {
		const notObjects: readonly unknown[] = [undefined, null, 'definition', 1, () => ({})]

		for (const value of notObjects) {
			expectContractViolation(capture(() => createWidgetPlugin('state-arg')
				.description(undocumented)
				.interfaces<{ state: { a: number } }>()
				.state(state => state.a(value as never))), ['state-arg', 'state', '"a"'])
			expectContractViolation(capture(() => createWidgetPlugin('properties-arg')
				.description(undocumented)
				.interfaces<{ properties: { a: number } }>()
				.properties(properties => properties.a(value as never))), ['properties-arg', 'properties', '"a"'])
			expectContractViolation(capture(() => createWidgetPlugin('methods-arg')
				.description(undocumented)
				.interfaces<{ methods: { a: () => void } }>()
				.methods(methods => methods.a(value as never))), ['methods-arg', 'methods', '"a"'])
		}
	})

	it('rejects an events declaration that is not an object of Event docs, and a malformed entry', () => {
		const notRecords: readonly unknown[] = [undefined, null, 'a', ['a'], 1]

		for (const value of notRecords) {
			expectContractViolation(capture(() => createWidgetPlugin('events-arg')
				.description(undocumented)
				.interfaces<{ events: { a: [] } }>()
				.events(value as never)), ['events-arg', 'events'])
		}
		const badEntries: readonly unknown[] = [null, 'prose', 1, [], { description: 1 }, {}, { description: 'a', payload: {} }, { description: 'a', paylod: [] }]
		for (const entry of badEntries) {
			expectContractViolation(capture(() => createWidgetPlugin('events-entry')
				.description(undocumented)
				.interfaces<{ events: { a: [] } }>()
				.events({ a: entry } as never)), ['events-entry', 'events', '"a"'])
		}
	})

	it('captures the events record by value', () => {
		const definitions: { a: { description: string }, b: typeof undocumented } = { a: { description: 'A.' }, b: undocumented }
		const plugin = createWidgetPlugin('events-captured')
			.description(undocumented)
			.interfaces<{ events: { a: [], b: [] } }>()
			.events(definitions)
			.done()
		definitions.a.description = 'changed'
		delete (definitions as Partial<typeof definitions>).b

		expect([...inspectPlugin(plugin).events!.keys()])
			.toEqual(['a', 'b'])
		expect(plugin.docs.events)
			.toEqual({ a: { description: 'A.' }, b: { description: null } })
	})

	it('keeps JavaScript-special member names legal when they are declared with a definition object', () => {
		interface SpecialInterfaces {
			state: { then: number, toJSON: number, toString: number, constructor: number }
		}
		const validate = (input: unknown): input is number => typeof input === 'number'

		const plugin = createWidgetPlugin('special-names')
			.description(undocumented)
			.interfaces<SpecialInterfaces>()
			.state(state => state
				.then({ description: undocumented, validate })
				.toJSON({ description: undocumented, validate })
				.toString({ description: undocumented, validate })
				.constructor({ description: undocumented, validate }))
			.done()

		expect([...inspectPlugin(plugin).state!.keys()])
			.toEqual(['then', 'toJSON', 'toString', 'constructor'])
	})
})

describe('a section is sealed once its build callback returns', () => {
	it('throws for a retained section after done() and leaves the plugin unchanged', () => {
		let retained: any
		const plugin = countPlugin('retained', (section) => {
			retained = section
		})

		const error = capture(() => retained.injected({ description: undocumented, validate: () => true, default: () => 'surprise' }))

		expectContractViolation(error, ['retained', 'state', 'injected'])
		expect([...inspectPlugin(plugin).state!.keys()])
			.toEqual(['count'])
		expect(runtimeStateKeys(plugin))
			.toEqual(['count'])
	})

	it('settles a thenable probe of the section by rejecting, without adding a `then` member after done()', async () => {
		let probe: Promise<unknown> | undefined
		const plugin = countPlugin('thenable-probe', (section) => {
			probe = Promise.resolve(section)
		})

		await expect(probe)
			.rejects
			.toBeInstanceOf(TypeError)
		expect([...inspectPlugin(plugin).state!.keys()])
			.toEqual(['count'])
		expect(runtimeStateKeys(plugin))
			.toEqual(['count'])
	})

	it('seals the section even when the build callback throws', () => {
		let retained: any
		const builder = createWidgetPlugin('throwing-build')
			.description(undocumented)
			.interfaces<CountInterfaces>()

		expect(capture(() => builder.state((state) => {
			retained = state
			throw new Error('build failed')
		})))
			.toEqual(new Error('build failed'))
		expectContractViolation(capture(() => retained.count({ description: undocumented, validate: () => true })), ['throwing-build', 'state', 'count'])
	})
})

describe('member definitions are captured by value at registration', () => {
	it('ignores later mutation of the author\'s member and slot definition objects', () => {
		interface Interfaces {
			slots: { body: WidgetChild }
			state: { count: number }
		}
		const countDefinition = { description: undocumented, validate: (input: unknown): input is number => typeof input === 'number', default: () => 1 }
		const bodyDefinition: { description: typeof undocumented, validateStructure?: () => void } = { description: undocumented }

		const plugin = createWidgetPlugin('captured')
			.description(undocumented)
			.interfaces<Interfaces>()
			.slots({ body: bodyDefinition })
			.state(state => state.count(countDefinition))
			.done()

		countDefinition.default = () => 999
		bodyDefinition.validateStructure = () => {
			throw new Error('a definition mutated after registration must not run')
		}
		Object.assign(countDefinition, { authorWritable: true })

		const blueprint = createWidgetSystem({ plugins: [plugin] })
			.createBlueprint({ id: 'w', type: 'captured', slots: { body: [] } })
		if (blueprint.status !== 'valid')
			throw new Error('expected a valid Blueprint')
		expect(blueprint.createRuntime()
			.getWidget('w')!.state.count.get())
			.toBe(1)
		expect(inspectPlugin(plugin).state?.get('count')?.authorWritable)
			.toBe(false)
	})
})

describe('declared member shapes are validated before done() returns', () => {
	/** The builder as an untyped (JavaScript / dynamically loaded) author sees it. */
	function untyped(type: string): any {
		return createWidgetPlugin(type)
			.description(undocumented)
			.interfaces()
	}
	const fn = () => true

	it('rejects a member missing a required callback, naming plugin, section, member and field', () => {
		const cases: ReadonlyArray<readonly [run: () => unknown, names: readonly string[]]> = [
			[() => untyped('u1')
				.state((s: any) => s.count({})), ['u1', 'state', 'count', 'validate']],
			[() => untyped('u2')
				.properties((p: any) => p.label({})), ['u2', 'properties', 'label', 'compute']],
			[() => untyped('u3')
				.methods((m: any) => m.run({ description: undocumented, execute: fn })), ['u3', 'methods', 'run', 'validateArgs']],
			[() => untyped('u4')
				.methods((m: any) => m.run({ description: undocumented, validateArgs: fn })), ['u4', 'methods', 'run', 'execute']],
			[() => untyped('u8')
				.config({ resolve: fn }), ['u8', 'config', 'validate']],
			[() => untyped('u9')
				.config({ description: undocumented, validate: fn }), ['u9', 'config', 'resolve']],
		]

		for (const [run, names] of cases)
			expectContractViolation(capture(run), names)
	})

	it('type-checks optional fields only when they are present', () => {
		const cases: ReadonlyArray<readonly [run: () => unknown, names: readonly string[]]> = [
			[() => untyped('o1')
				.state((s: any) => s.count({ description: undocumented, validate: fn, default: 1 })), ['o1', 'state', 'count', 'default']],
			[() => untyped('o2')
				.state((s: any) => s.count({ description: undocumented, validate: fn, authorWritable: 'yes' })), ['o2', 'state', 'count', 'authorWritable']],
			[() => untyped('o3')
				.properties((p: any) => p.label({ description: undocumented, compute: fn, registerDeps: {} })), ['o3', 'properties', 'label', 'registerDeps']],
			[() => untyped('o4')
				.properties((p: any) => p.label({ description: undocumented, compute: fn, valueContract: 'x' })), ['o4', 'properties', 'label', 'valueContract']],
			[() => untyped('o5')
				.properties((p: any) => p.label({ description: undocumented, compute: fn, valueContract: {} })), ['o5', 'properties', 'label', 'valueContract']],
			[() => untyped('o6')
				.methods((m: any) => m.run({ description: undocumented, validateArgs: fn, execute: fn, registerDeps: 1 })), ['o6', 'methods', 'run', 'registerDeps']],
			[() => untyped('o7')
				.slots({ body: { description: undocumented, validateStructure: 1 } }), ['o7', 'slots', 'body', 'validateStructure']],
		]

		for (const [run, names] of cases)
			expectContractViolation(capture(run), names)

		const plugin = untyped('optional-undefined')
			.config({ description: undocumented, validate: fn, resolve: () => ({}) })
			.slots({ body: { description: undocumented, validateStructure: undefined }, bare: { description: undocumented } })
			.state((s: any) => s.count({ description: undocumented, validate: fn, default: undefined, authorWritable: undefined }))
			.properties((p: any) => p.label({ description: undocumented, compute: fn, registerDeps: undefined, valueContract: undefined }))
			.methods((m: any) => m.run({ description: undocumented, validateArgs: fn, execute: fn, registerDeps: undefined }))
			.done()
		expect(plugin.capabilities)
			.toEqual({ config: true, slots: true, state: true, properties: true, methods: true, watchers: false, events: false })
	})

	it('rejects non-object config, slots and slot definitions', () => {
		expectContractViolation(capture(() => untyped('c1')
			.config(undefined)), ['c1', 'config'])
		expectContractViolation(capture(() => untyped('s1')
			.slots(undefined)), ['s1', 'slots'])
		expectContractViolation(capture(() => untyped('s2')
			.slots({ body: 'Body' })), ['s2', 'slots', 'body'])
	})

	it('fails an untyped plugin with missing callbacks before done() returns instead of at first interaction', () => {
		let reachedDone = false
		const error = capture(() => {
			untyped('untyped')
				.state((s: any) => s.count({}))
				.done()
			reachedDone = true
		})

		expectContractViolation(error, ['untyped', 'state', 'count', 'validate'])
		expect(reachedDone)
			.toBe(false)
	})
})

describe('the optional `.structure()` phase', () => {
	function leafPlugin(type: string, withStructure: boolean) {
		const afterInterfaces = createWidgetPlugin(type)
			.description(undocumented)
			.interfaces<CountInterfaces>()
		const afterStructure = withStructure
			? afterInterfaces.structure((ctx) => {
					if (ctx.blueprint.getLocation(ctx.widget)?.type === 'root')
						ctx.addDiagnostic({ message: 'a leaf cannot be the root' })
				})
			: afterInterfaces
		return afterStructure
			.state(state => state.count({ description: undocumented, validate: (input): input is number => typeof input === 'number', default: () => 0 }))
			.done()
	}

	it('lets a plugin without slots validate its own placement', () => {
		const blueprint = createWidgetSystem({ plugins: [leafPlugin('leaf', true)] })
			.createBlueprint({ id: 'root', type: 'leaf' })

		expect(blueprint.status)
			.toBe('invalid')
		expect(blueprint.diagnostics.map(({ code, message }) => ({ code, message })))
			.toEqual([{ code: 'invalid-widget-structure', message: 'a leaf cannot be the root' }])
	})

	it('is not a capability: capabilities, catalog entry and plugin inspection are unaffected', () => {
		const withStructure = leafPlugin('leaf', true)
		const withoutStructure = leafPlugin('leaf', false)

		expect(withStructure.capabilities)
			.toEqual(withoutStructure.capabilities)
		expect(withStructure.capabilities.slots)
			.toBe(false)
		expect(createWidgetSystem({ plugins: [withStructure] }).catalog)
			.toEqual(createWidgetSystem({ plugins: [withoutStructure] }).catalog)
		expect([...inspectPlugin(withStructure).state!.entries()])
			.toEqual([...inspectPlugin(withoutStructure).state!.entries()])
		expect(Object.keys(inspectPlugin(withStructure)))
			.toEqual(Object.keys(inspectPlugin(withoutStructure)))
	})

	it('rejects a non-function validator, and a validator still passed to `.slots()`, with a TypeError', () => {
		const untyped: any = createWidgetPlugin('structure-arg')
			.description(undocumented)
			.interfaces()

		expectContractViolation(capture(() => untyped.structure(42)), ['structure-arg', 'structure'])
		expectContractViolation(capture(() => untyped.slots({ body: { description: undocumented } }, () => {})), ['structure-arg', 'slots', 'structure'])
	})
})
