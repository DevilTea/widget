/**
 * Conformance: a read of a long chain of Properties completes, whatever computeds of the host (alien-signals)
 * are between them (https://github.com/DevilTea/widget/discussions/12#discussioncomment-19593596). alien-signals evaluates
 * such a computed while it checks a Property, also in the middle of an abandoned evaluation, and the computed then
 * reads Properties in an operation of its own. "A Runtime" in the guide: other Runtimes are not affected by a read that throws.
 */

import { computed, effect, endBatch, signal, startBatch } from 'alien-signals'
import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { createWidgetPlugin, createWidgetSystem, undocumented } from '../index'

const engineOverflow = (() => {
	const recurse = (): number => 1 + recurse()
	try {
		recurse()
	}
	catch (error) {
		return error
	}
	throw new Error('Expected a stack overflow.')
})()

type Read = (name: string) => any
type Members = Record<string, readonly [reads: readonly string[], run: (read: Read) => unknown]>

const anything = { description: undocumented, validate: (_input: unknown): _input is number => true, default: () => 0 }

/** `reads` name States, Properties and Methods, which take no arguments. */
function createWidget(states: readonly string[], properties: Members, methods: Members = {}): any {
	const registerDeps = (reads: readonly string[]) => ({ dep }: any) => Object.fromEntries(reads.map(read => [read, read in methods
		? dep.self.methods.invoke(read)
		: states.includes(read) ? dep.self.state.get(read) : dep.self.properties.get(read)]))
	const readFrom = (deps: any): Read => name => deps[name]().value
	const plugin = (createWidgetPlugin('host')
		.description(undocumented)
		.interfaces<any>() as any)
		.state((builder: any) => states.reduce((next, name) => next[name](anything), builder))
		.methods((builder: any) => Object.entries(methods)
			.reduce((next, [name, [reads, run]]) => next[name]({
				description: undocumented,
				returns: undocumented,
				validateArgs: () => true,
				registerDeps: registerDeps(reads),
				execute: ({ deps }: any) => run(readFrom(deps)),
			}), builder))
		.properties((builder: any) => Object.entries(properties)
			.reduce((next, [name, [reads, run]]) => next[name]({
				description: undocumented,
				registerDeps: registerDeps(reads),
				compute: ({ deps }: any) => run(readFrom(deps)),
			}), builder))
		.done()
	const blueprint = createWidgetSystem({ plugins: [plugin] })
		.createBlueprint({ id: 'host', type: 'host' })
	if (blueprint.status !== 'valid')
		throw new Error('Expected a valid Blueprint.')
	return blueprint.createRuntime()
		.getWidget('host')
}

/** `c0` to `c<length - 1>`: each reads the State `input` and then the one before, and adds the two. */
function chain(length: number): Members {
	return Object.fromEntries(Array.from({ length }, (_, index) => {
		const reads = index === 0 ? ['input'] : ['input', `c${index - 1}`]
		return [`c${index}`, [reads, (read: Read) => reads.reduce((sum, name) => sum + read(name), 0)]]
	}))
}

const LENGTHS = Array.from({ length: 40 }, (_, index) => index + 1)

/** What `get()` and a subscriber of `name` have after each of `values` was written to `input`. */
function follow(create: () => any, name: string, values: readonly number[]) {
	const read = create()
	read.properties[name].get()
	const got = values.map((value) => {
		read.state.input.set(value)
		return read.properties[name].get().value
	})
	const observed = create()
	const heard: unknown[] = []
	observed.properties[name].subscribe((result: any) => heard.push(result.value))
	values.forEach(value => observed.state.input.set(value))
	return { got, heard }
}

describe('a Property above a long chain that also reads a computed of the host', () => {
	const values = [1, 2, 3]

	it.each(['before', 'after'])('has the current value when it reads it %s the chain', (place) => {
		for (const length of LENGTHS) {
			const create = () => {
				const head = `c${length - 1}`
				let hosted: () => any = () => undefined
				const widget = createWidget(['input'], {
					...chain(length),
					other: [['input'], read => read('input') * 10],
					top: [[head], read => place === 'after' ? read(head) + hosted() : hosted() + read(head)],
				})
				hosted = computed(() => widget.state.input.get() + widget.properties.other.get().value)
				return widget
			}
			const expected = values.map(value => value * length + value * 11)
			expect(follow(create, 'top', values), `length=${length}`)
				.toEqual({ got: expected, heard: expected })
		}
	})

	it('has it when the computed has the same value as before, and a Method reads another Property below', () => {
		for (const length of LENGTHS) {
			const create = () => {
				const head = `c${length - 1}`
				const links = chain(length)
				const [reads, run] = links[head]!
				let hosted: () => any = () => undefined
				const widget = createWidget(['input'], {
					...links,
					[head]: [['viaMethod', ...reads], read => read('input') * 0 + read('viaMethod') + run(read)],
					other: [['input'], read => read('input')],
					sign: [['input'], read => Math.sign(read('input'))],
					top: [[head], read => `${read(head)}/${hosted()}`],
				}, { viaMethod: [['other'], read => read('other')] })
				widget.state.input.set(7)
				hosted = computed(() => widget.properties.sign.get().value)
				return widget
			}
			const expected = values.map(value => `${value * length + value}/1`)
			expect(follow(create, 'top', values), `length=${length}`)
				.toEqual({ got: expected, heard: expected })
		}
	})

	it('has it when the computed reads the chain, and an evaluation deep in it was abandoned meanwhile', () => {
		for (const length of LENGTHS) {
			const create = () => {
				const head = `c${length - 1}`
				const links = Object.fromEntries(Array.from({ length }, (_, index): [string, Members[string]] => index === 0
					? ['c0', [['input', 'copy', 'double'], read => read('input') * 0 + read('copy') * 1000 + read('double')]]
					: [`c${index}`, [['input', 'other', `c${index - 1}`], read => read('other') + read(`c${index - 1}`)]]))
				let hosted: () => any = () => undefined
				const widget = createWidget(['input'], {
					...links,
					double: [['input'], read => read('input') * 2],
					copy: [['double'], read => read('double')],
					other: [['input'], read => read('input')],
					top: [['input'], read => read('input') + hosted()],
				})
				hosted = computed(() => widget.properties[head].get().value + widget.properties.other.get().value)
				return widget
			}
			const expected = values.map(value => 2002 * value + (length + 1) * value)
			expect(follow(create, 'top', values), `length=${length}`)
				.toEqual({ got: expected, heard: expected })
		}
	})
})

describe('a Property in a long chain that reads a computed of the host', () => {
	it('is completed when the read of the computed, too, evaluates a Property that nobody declared', () => {
		for (const length of LENGTHS.slice(3)) {
			let evaluations = 0
			const create = () => {
				const links = chain(length)
				let hosted: () => any = () => undefined
				const widget = createWidget(['input'], {
					...Object.fromEntries(Object.entries(links)
						.map(([name, [reads, run]]) => [name, [name === 'c3' ? ['next', ...reads] : reads, (read: Read) => {
							evaluations++
							return (name === 'c3' ? hosted() + read('next') : 0) + (run(read) as number)
						}]] as const)),
					other: [['input'], read => read('input') * 10],
					next: [['input'], read => read('input') + 1],
				})
				hosted = computed(() => widget.properties.other.get().value)
				return widget
			}
			const expected = [1, 2, 3].map(value => length * value + 10 * value + value + 1)
			expect(follow(create, `c${length - 1}`, [1, 2, 3]), `length=${length}`)
				.toEqual({ got: expected, heard: expected })
			// Eight times the chain, each link at most four times.
			expect(evaluations, `length=${length}`)
				.toBeLessThanOrEqual(8 * 4 * length)
		}
	})
})

describe('a compute that catches what the read of a long chain throws, and reads another Property by closure', () => {
	it('leaves no Property with the value from before the write', () => {
		for (const length of LENGTHS) {
			const bottom: Members[string] = [['input', 'copy', 'double'], read => read('copy') * 1000 + read('double')]
			const create = () => {
				const widget = createWidget(['input'], {
					...chain(length),
					c0: bottom,
					double: [['input'], read => read('input') * 2],
					copy: [['double'], read => read('double')],
					aside: bottom,
					top: [['input', `c${length - 1}`], (read) => {
						try {
							return read('input') + read(`c${length - 1}`)
						}
						catch {
							return widget.properties.aside.get().value
						}
					}],
				})
				return widget
			}
			const expected = [1, 2].map(value => value * length + 2002 * value)
			expect(follow(create, 'top', [1, 2]), `length=${length}`)
				.toEqual({ got: expected, heard: expected })
		}
	})
})

describe('a read that throws', () => {
	it('leaves the subscribers of another Runtime hearing of every write', () => {
		const text = signal('1')
		const parsed = computed(() => JSON.parse(text()))
		const failing = createWidget([], { parsed: [[], () => parsed()] })
		const other = createWidget(['input'], chain(14))
		const heard: unknown[] = []
		other.properties.c13.subscribe((result: any) => heard.push(result.value))
		expect(failing.properties.parsed.get().value)
			.toBe(1)
		text('{')
		expect(() => failing.properties.parsed.get())
			.toThrow(SyntaxError)
		for (const value of [1, 2, 3])
			other.state.input.set(value)
		expect(heard)
			.toEqual([14, 28, 42])
	})

	it('leaves the subscribers of a State that it wrote in another Runtime told of it', () => {
		for (const length of LENGTHS) {
			const text = signal('1')
			const other = createWidget(['input'], chain(length))
			const parsed = computed(() => {
				const value = JSON.parse(text())
				if (value > 1) {
					other.state.input.set(value)
					throw new SyntaxError('Too much.')
				}
				return value
			})
			const failing = createWidget([], { parsed: [[], () => parsed()] })
			const heard: unknown[] = []
			other.properties[`c${length - 1}`].subscribe((result: any) => heard.push(result.value))
			failing.properties.parsed.get()
			for (const value of ['2', '3']) {
				text(value)
				expect(() => failing.properties.parsed.get())
					.toThrow(SyntaxError)
			}
			expect([length, heard])
				.toEqual([length, [2 * length, 3 * length]])
		}
	})
})

describe('an effect of the host that reads two Runtimes, each with a Property that overflows', () => {
	it('hears of every write of the one while it writes the other', () => {
		const overflow: Members[string] = [['input'], (read) => {
			read('input')
			throw engineOverflow
		}]
		const caught = (read: Read, name: string) => {
			try {
				return read(name)
			}
			catch {
				return 1
			}
		}
		const lower = createWidget(['input', 'added'], {
			low: overflow,
			caught: [['low'], read => caught(read, 'low')],
			sum: [['caught', 'added'], read => read('caught') * 100 + read('added')],
		})
		const upper = createWidget(['input', 'count'], {
			low: overflow,
			top: [['low'], (read) => {
				caught(read, 'low')
				return lower.properties.sum.get().value
			}],
		})
		const seen: unknown[] = []
		const dispose = effect(() => {
			seen.push(upper.properties.top.get().value)
			upper.state.count.set(seen.length)
		})
		for (const value of [1, 2, 3, 4, 5, 6])
			lower.state.added.set(value)
		expect(seen)
			.toEqual([100, 101, 102, 103, 104, 105, 106])
		dispose()
	})
})

describe('random long chains of Properties and computeds of the host', () => {
	interface Node { readonly isComputed: boolean, readonly reads: readonly string[], readonly modulus: number, readonly isConditional: boolean, readonly isCatching: boolean, readonly throwsAt: number }
	/** Writes in one batch; then every node is read, or only what the effects observe. */
	interface Step { readonly writes: readonly (readonly [name: string, value: number])[], readonly isRead: boolean }
	interface Graph { readonly states: number, readonly nodes: readonly Node[], readonly steps: readonly Step[], readonly observed: readonly number[] }

	const failure = new Error('A node failed.')

	/**
	 * What a node makes of what it reads. A conditional one leaves out what comes after an odd sum, and one with `throwsAt` throws
	 * when its sum can be divided by that, which one that is catching takes for a number.
	 */
	function evaluate(node: Node, read: Read): number {
		let sum = node.modulus + 1
		const valueOf = (name: string): number => {
			try {
				return read(name)
			}
			catch (error) {
				if (error !== failure || !node.isCatching)
					throw error
				return 13
			}
		}
		node.reads.forEach((name, index) => {
			sum = (node.isConditional && index > 0 && sum % 2 === 1 ? sum * 5 + 1 : sum * 3 + valueOf(name)) % 97
		})
		if (node.throwsAt > 0 && sum % node.throwsAt === 0)
			throw failure
		return sum % node.modulus
	}

	function valueOrFailure(read: () => unknown): unknown {
		try {
			return read()
		}
		catch (error) {
			if (error !== failure)
				throw error
			return 'failed'
		}
	}

	function check({ states, nodes, steps, observed }: Graph): void {
		const isComputed = (name: string) => name.startsWith('n') && nodes[Number(name.slice(1))]!.isComputed
		const computeds = new Map<string, () => number>()
		const properties: Members = {}
		nodes.forEach((node, index) => {
			if (!node.isComputed)
				properties[`n${index}`] = [node.reads.filter(name => !isComputed(name)), read => evaluate(node, name => isComputed(name) ? computeds.get(name)!() : read(name))]
		})
		const names = Array.from({ length: states }, (_, index) => `s${index}`)
		const widget = createWidget(names, properties)
		const readPublic: Read = name => name.startsWith('s')
			? widget.state[name].get()
			: isComputed(name) ? computeds.get(name)!() : widget.properties[name].get().value
		nodes.forEach((node, index) => {
			if (node.isComputed)
				computeds.set(`n${index}`, computed(() => evaluate(node, readPublic)))
		})
		const written = new Map(names.map(name => [name, 0]))
		const model = () => {
			const values = new Map<string, unknown>(written)
			nodes.forEach((node, index) => values.set(`n${index}`, valueOrFailure(() => evaluate(node, (name) => {
				const value = values.get(name)
				if (value === 'failed')
					throw failure
				return value
			}))))
			return values
		}
		const seen = new Map<string, unknown>()
		const disposers = observed.map(index => `n${index}`)
			.map(name => effect(() => {
				seen.set(name, valueOrFailure(() => readPublic(name)))
			}))
		for (const { writes, isRead } of steps) {
			startBatch()
			for (const [name, value] of writes) {
				widget.state[name].set(value)
				written.set(name, value)
			}
			endBatch()
			const expected = model()
			expect([...seen])
				.toEqual([...seen.keys()].map(key => [key, expected.get(key)]))
			const read = isRead ? [...nodes.keys()].reverse() : []
			for (const index of read) {
				expect([index, valueOrFailure(() => readPublic(`n${index}`))])
					.toEqual([index, expected.get(`n${index}`)])
			}
		}
		disposers.forEach(dispose => dispose())
	}

	/** Nodes written as what they are, what they read and their modulus. */
	function parse(nodes: readonly string[]): Node[] {
		return nodes.map((text) => {
			const words = text.split(' ')
			return {
				isComputed: words.includes('computed'),
				isConditional: words.includes('conditional'),
				isCatching: words.includes('catching'),
				throwsAt: Number(text.match(/throws at (\d+)/)?.[1] ?? 0),
				reads: words.filter(word => /^[ns]\d/.test(word)),
				modulus: Number(words.at(-1)),
			}
		})
	}

	// Shrunk from random ones.
	it('have them when a computed evaluates in the middle of an unwinding', () => {
		check({
			states: 2,
			nodes: parse([
				's1 % 4',
				's1 n0 % 8',
				's1 n1 % 7',
				'computed s0 s1 n2 % 7',
				's1 % 6',
				's0 n4 % 3',
				's1 n5 % 8',
				's1 n6 % 6',
				's0 n7 % 3',
				's0 n8 n3 % 8',
				'n9 % 7',
				'n10 n3 % 8',
				'conditional s0 n8 s1 n11 % 6',
				's1 n12 % 4',
				's1 n13 % 4',
				'n14 % 8',
				'n15 % 5',
				'conditional s0 n16 % 5',
				's1 n17 n0 n4 n14 % 4',
			]),
			steps: [{ writes: [['s0', 5]], isRead: false }, { writes: [['s1', 4], ['s0', 2]], isRead: true }],
			observed: [18],
		})
	})

	it('have them when the computed evaluates what was abandoned just before', () => {
		check({
			states: 2,
			nodes: parse([
				's1 % 7',
				'n0 s0 % 6',
				's0 n1 % 7',
				'n2 s1 % 5',
				'conditional s0 % 3',
				's1 n3 % 4',
				's0 n5 % 4',
				'conditional s1 n1 n4 n6 % 6',
				'conditional n7 s1 % 3',
				'n8 s1 % 7',
				'conditional s0 n9 n4 % 6',
				'n10 s0 n3 n1 n4 n0 % 7',
				'computed n11 s0 % 7',
				'n10 n12 % 4',
				'n13 s1 % 3',
				'n14 s0 % 8',
				's0 n15 % 8',
			]),
			steps: [{ writes: [['s1', 5]], isRead: true }, { writes: [['s1', 4]], isRead: false }, { writes: [['s1', 2]], isRead: false }, { writes: [['s0', 1]], isRead: true }],
			observed: [],
		})
	})

	it('have them when a computed reads after an unwinding that no evaluation in progress is below', () => {
		check({
			states: 1,
			nodes: parse([
				's0 % 3',
				'n0 % 3',
				'n1 % 3',
				'n2 % 3',
				'n3 % 3',
				'n4 % 3',
				'n5 % 3',
				'n6 % 3',
				's0 n7 % 3',
				's0 n8 % 3',
				'n9 % 3',
				'n10 % 3',
				'n11 % 3',
				'n12 % 3',
				'n13 % 3',
				'n14 % 3',
				'n15 % 3',
				's0 n16 % 3',
				'n17 % 3',
				'n18 % 3',
				'n19 % 3',
				's0 n20 % 3',
				'n21 % 3',
				'n22 % 3',
				'n23 % 3',
				'n24 % 3',
				's0 n25 % 3',
				'n26 % 3',
				's0 n27 % 3',
				's0 n28 % 3',
				's0 n29 % 3',
				'n30 % 3',
				's0 n31 % 3',
				's0 n32 % 3',
				's0 n33 % 3',
				's0 n34 % 3',
				'computed catching n35 n0 s0 % 3',
				'n36 % 3',
			]),
			steps: [{ writes: [['s0', 0]], isRead: true }, { writes: [['s0', 1]], isRead: true }, { writes: [['s0', 0]], isRead: false }],
			observed: [],
		})
	})

	it('have them when what the computed reads changes something that is being checked', () => {
		check({
			states: 1,
			nodes: parse([
				's0 % 3',
				'computed s0 n0 % 3',
				'n1 % 3',
				'n2 % 3',
				'n3 % 3',
				'n4 % 3',
				'n5 % 3',
				'conditional s0 n6 % 3',
				'n7 n0 n2 % 3',
				'n8 % 3',
				's0 n9 % 3',
				's0 n10 % 3',
				's0 n11 % 3',
				's0 n12 % 3',
				's0 n13 % 3',
				's0 n14 % 3',
				's0 n15 % 3',
				's0 n16 % 3',
			]),
			steps: [{ writes: [['s0', 1]], isRead: false }, { writes: [['s0', 0]], isRead: true }],
			observed: [17],
		})
	})

	it('have them when another evaluation would start after the one that was abandoned', () => {
		check({
			states: 1,
			nodes: parse([
				's0 % 7',
				'n0 % 8',
				's0 n1 % 6',
				'n2 s0 % 4',
				'catching s0 n3 % 4',
				's0 n4 % 5',
				'catching s0 n5 % 7',
				's0 n6 % 6',
				's0 n7 % 4',
				's0 n8 n0 n1 % 7',
				'catching s0 n9 % 8',
				'catching s0 n10 % 4',
				's0 n11 % 3',
				's0 n12 throws at 5 % 6',
				'n13 n3 % 8',
				'computed catching s0 n14 % 7',
				'catching n15 % 7',
			]),
			steps: [{ writes: [['s0', 2]], isRead: true }],
			observed: [16],
		})
	})

	it('have the values that a fresh evaluation gives', async () => {
		// A computed always catches and never throws: alien-signals gives the value from before to a second read of one that threw.
		// Left out: signals of the host, effects that write and overflows, for which the guide names limits.
		const graph = fc.record({ states: fc.integer({ min: 1, max: 3 }), length: fc.integer({ min: 14, max: 45 }) })
			.chain(({ states, length }) => {
				const state = fc.nat({ max: states - 1 })
					.map(index => `s${index}`)
				const node = (index: number) => fc.record({
					isComputed: fc.nat({ max: 4 })
						.map(value => value === 1),
					// The one before, so that the chain is long, and up to two others.
					reads: fc.tuple(fc.array(state, { maxLength: 2 }), fc.array(fc.nat({ max: Math.max(0, index - 1) }), { maxLength: 2 }), fc.boolean())
						.map(([first, others, isStateLast]) => {
							const nodes = index === 0 ? [] : [index - 1, ...others].map(other => `n${other}`)
							const reads = isStateLast ? [...nodes, ...first] : [...first, ...nodes]
							return reads.length === 0 ? ['s0'] : [...new Set(reads)]
						}),
					modulus: fc.integer({ min: 3, max: 8 }),
					isConditional: fc.nat({ max: 3 })
						.map(value => value === 1),
					isCatching: fc.boolean(),
					throwsAt: fc.nat({ max: 60 })
						.map(value => value > 1 && value < 6 ? value : 0),
				})
					.map(one => one.isComputed ? { ...one, isCatching: true, throwsAt: 0 } : one)
				return fc.record({
					states: fc.constant(states),
					nodes: fc.tuple(...Array.from({ length }, (_, index) => node(index))),
					steps: fc.array(fc.record({
						writes: fc.array(fc.tuple(state, fc.nat({ max: 5 })), { minLength: 1, maxLength: 3 }),
						isRead: fc.boolean(),
					}), { minLength: 1, maxLength: 8 }),
					observed: fc.uniqueArray(fc.integer({ min: Math.floor(length / 2), max: length - 1 }), { maxLength: 3 }),
				})
			})
		await fc.assert(fc.property(graph, check))
	})
})
