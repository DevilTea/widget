/**
 * Upgrade guard for the alien-signals internals the Property primitive relies on (`property.ts`, ALIEN-SIGNALS
 * COUPLING). Not a test of Core: each case pins one behaviour of the pinned alien-signals@3.2.1 that is not part
 * of its public API, so that an upgrade that changes it fails here, by name, instead of silently breaking how
 * Core bounds and completes deep Property evaluations.
 */

import { computed, effect, endBatch, getActiveSub, getBatchDepth, setActiveSub, signal, startBatch } from 'alien-signals'
import { describe, expect, it } from 'vitest'

interface Link { readonly dep: object, readonly nextDep: Link | undefined, readonly sub: object, readonly nextSub: Link | undefined, readonly version: number }
interface ComputedNode { deps: Link | undefined, depsTail: Link | undefined, flags: number, readonly subs?: Link, readonly value?: unknown }

/** alien-signals@3.2.1 `ReactiveFlags.Dirty`. */
const DIRTY = 16

/** alien-signals@3.2.1 `ReactiveFlags.Pending`. */
const PENDING = 32

/** alien-signals@3.2.1 `ReactiveFlags.Recursed`. */
const RECURSED = 8

/** alien-signals@3.2.1 `ReactiveFlags.RecursedCheck`. */
const RECURSED_CHECK = 4

/** alien-signals@3.2.1 `ReactiveFlags.Watching`. */
const WATCHING = 2

function lastLink(node: ComputedNode): Link | undefined {
	let link = node.depsTail ?? node.deps
	while (link?.nextDep !== undefined)
		link = link.nextDep
	return link
}

function linkCount(node: ComputedNode): number {
	let count = 0
	for (let link = node.deps; link !== undefined; link = link.nextDep)
		count++
	return count
}

describe('alien-signals internals Core relies on (ALIEN-SIGNALS COUPLING in property.ts)', () => {
	it('1: calls a computed\'s getter as a method of the computed\'s node', () => {
		const nodes: unknown[] = []
		const a = signal(1)
		const c = computed(function (this: unknown) {
			nodes.push(this)
			return a()
		})
		c()
		a(2)
		c()

		expect(nodes)
			.toHaveLength(2)
		expect(nodes[0])
			.toBe(nodes[1])
		expect(typeof nodes[0])
			.toBe('object')
	})

	it('2: keeps every dependency link when the getter sets `depsTail` to the last link, drops them all when it resets it', () => {
		const a = signal(1)
		const b = signal(1)
		let mode: 'read both' | 'keep' | 'drop' = 'read both'
		let runs = 0
		const holder: { node: ComputedNode | null } = { node: null }
		const c = computed(function (this: ComputedNode) {
			holder.node = this
			runs++
			const sum = a()
			if (mode === 'read both')
				return sum + b()
			if (mode === 'keep')
				this.depsTail = lastLink(this)
			else
				this.depsTail = undefined
			return sum + 100 + runs
		})
		c()
		expect(linkCount(holder.node!))
			.toBe(2)

		mode = 'keep'
		a(2)
		c()
		expect(linkCount(holder.node!))
			.toBe(2)
		// Still linked to `b`, which this run did not read: writing it makes the computed evaluate again.
		mode = 'read both'
		const runsBefore = runs
		b(2)
		c()
		expect(runs)
			.toBe(runsBefore + 1)

		mode = 'drop'
		a(3)
		c()
		expect(holder.node!.deps)
			.toBeUndefined()
		const runsAfterDrop = runs
		a(4)
		b(3)
		c()
		expect(runs)
			.toBe(runsAfterDrop)
	})

	it('3: leaves a computed dirty when its getter sets `Dirty`, so the next read evaluates it again', () => {
		const a = signal(1)
		let runs = 0
		let dirty = true
		const c = computed(function (this: ComputedNode) {
			runs++
			const value = a()
			if (dirty)
				this.flags |= DIRTY
			return value
		})
		c()
		c()
		expect(runs)
			.toBe(2)
		dirty = false
		c()
		c()
		expect(runs)
			.toBe(3)
	})

	it('4: empties the dependency list of a computed it tears down', () => {
		const a = signal(1)
		const holder: { node: ComputedNode | null } = { node: null }
		const c = computed(function (this: ComputedNode) {
			holder.node = this
			return a()
		})
		const dispose = effect(() => {
			c()
		})
		expect(holder.node!.deps)
			.toBeDefined()

		dispose()

		expect(holder.node!.deps)
			.toBeUndefined()
	})

	it('5: links nothing when a computed is read with no active subscriber, and links the reader only once the read returns', () => {
		const a = signal(1)
		const readerHolder: { node: ComputedNode | null } = { node: null }
		let readerLinksWhileTrackedReadRuns = -1
		const untracked = computed(() => a())
		const tracked = computed(() => {
			readerLinksWhileTrackedReadRuns = linkCount(readerHolder.node!)
			return a()
		})
		const reader = computed(function (this: ComputedNode) {
			readerHolder.node = this
			const previous = setActiveSub(undefined)
			try {
				untracked()
			}
			finally {
				setActiveSub(previous)
			}
			return tracked()
		})
		reader()

		expect(readerLinksWhileTrackedReadRuns)
			.toBe(0)
		// `untracked` was read with no active subscriber: the reader depends on `tracked` only.
		expect(linkCount(readerHolder.node!))
			.toBe(1)
		expect(readerHolder.node!.deps!.dep)
			.not
			.toBe(undefined)
	})

	it('6: leaves a computed `Pending` when a dependency it has already read is written while it is evaluated, tells no reader, and checks it again when read', () => {
		const shared = signal(0)
		const early = computed(() => shared())
		const holder: { node: ComputedNode | null } = { node: null }
		let writes = 1
		const reader = computed(function (this: ComputedNode) {
			holder.node = this
			const value = early()
			if (writes-- > 0)
				shared(value + 1)
			return value
		})
		const outer = computed(() => reader())

		expect(outer())
			.toBe(0)
		expect(holder.node!.flags & PENDING)
			.toBe(PENDING)
		expect(outer())
			.toBe(0)
		expect(reader())
			.toBe(1)
	})

	it('7: passes a write through a computed that an effect made stale by writing twice only when that is `Recursed`', () => {
		const reachedBy = (mark: boolean): number => {
			const source = signal(0)
			const holder: { node: ComputedNode | null } = { node: null }
			const reader = computed(function (this: ComputedNode) {
				holder.node = this
				return source()
			})
			let runs = 0
			effect(() => {
				reader()
				if (++runs === 1) {
					source(1)
					source(2)
				}
			})
			expect(runs)
				.toBe(1)
			expect(holder.node!.flags & (PENDING | RECURSED))
				.toBe(PENDING)
			if (mark)
				holder.node!.flags |= RECURSED
			source(3)
			return runs
		}

		expect([reachedBy(false), reachedBy(true)])
			.toEqual([1, 2])
	})

	it('7: marks a computed `Recursed` for a write made while any effect runs, and for no other', () => {
		const source = signal(0)
		const holder: { node: ComputedNode | null } = { node: null }
		const unobserved = computed(function (this: ComputedNode) {
			holder.node = this
			return source()
		})
		const flagsAfter = (write: () => void): number => {
			unobserved()
			write()
			return holder.node!.flags & (PENDING | RECURSED)
		}
		expect(flagsAfter(() => source(1)))
			.toBe(PENDING)
		expect(flagsAfter(() => effect(() => source(2))))
			.toBe(PENDING | RECURSED)
	})

	it('7: passes a write to an effect that was marked `Dirty` while it ran only when that is `Recursed`', () => {
		const runsAfter = (mark: number): number => {
			const source = signal(0)
			let runs = 0
			effect(() => {
				source()
				const node = getActiveSub() as unknown as ComputedNode
				expect(node.flags & RECURSED_CHECK)
					.toBe(RECURSED_CHECK)
				if (++runs === 1)
					node.flags |= mark
			})
			source(1)
			return runs
		}
		expect([runsAfter(DIRTY), runsAfter(DIRTY | RECURSED)])
			.toEqual([1, 2])
	})

	it('8: gives the link of a reader no lower version than the evaluation it read has, and a lower one than the next evaluation', () => {
		const source = signal(0)
		const unrelated = signal(0)
		const nodes: ComputedNode[] = []
		const lower = computed(function (this: ComputedNode) {
			nodes[0] = this
			return source() + unrelated()
		})
		const upper = computed(function (this: ComputedNode) {
			nodes[1] = this
			return lower()
		})
		const other = computed(function (this: ComputedNode) {
			nodes[2] = this
			return lower() + 1
		})
		upper()
		other()
		const [lowerNode, upperNode, otherNode] = nodes as [ComputedNode, ComputedNode, ComputedNode]
		/** Who has read the present value of `lower`, by the versions. */
		const upToDate = (): object[] => {
			const readers: object[] = []
			for (let link = lowerNode.subs; link !== undefined; link = link.nextSub) {
				if (link.version >= lowerNode.deps!.version)
					readers.push(link.sub)
			}
			return readers
		}
		expect([lowerNode.value, upToDate()])
			.toEqual([0, [upperNode, otherNode]])
		source(1)
		lower()
		expect([lowerNode.value, upToDate()])
			.toEqual([1, []])
		upper()
		expect(upToDate())
			.toEqual([upperNode])
	})

	it('8: leaves the version of a link when its dependency is read twice in a row, and marks what has a value `Mutable`', () => {
		const source = signal(0)
		const versions: number[] = []
		const nodes: ComputedNode[] = []
		let effectFlags = 0
		const lower = computed(function (this: ComputedNode) {
			nodes[0] = this
			return source()
		})
		const upper = computed(function (this: ComputedNode) {
			lower()
			versions.push(this.depsTail!.version)
			source(1)
			lower()
			versions.push(this.depsTail!.version)
		})
		const dispose = effect(() => {
			effectFlags = (getActiveSub() as unknown as ComputedNode).flags
		})
		upper()
		const lowerNode = nodes[0]!
		expect([versions[0] === versions[1], versions[1]! < lowerNode.deps!.version])
			.toEqual([true, true])
		expect([lowerNode.flags & 1, effectFlags & 1])
			.toEqual([1, 0])
		dispose()
	})

	it('9: makes a new link for a dependency read at another place, and works on without the old one once it is out of both lists', () => {
		const sources = [signal(0), signal(0), signal(0)]
		const order = { isReversed: false }
		let runs = 0
		const nodes: ComputedNode[] = []
		const read = computed(function (this: ComputedNode) {
			nodes[0] = this
			runs++
			for (const source of order.isReversed ? sources.toReversed() : sources)
				source()
			// Keeps every link, as Core does.
			while (order.isReversed && this.depsTail!.nextDep !== undefined)
				this.depsTail = this.depsTail!.nextDep
			return runs
		})
		const dispose = effect(() => void read())
		const node = nodes[0]!
		expect(linkCount(node))
			.toBe(3)
		order.isReversed = true
		sources[0]!(1)
		expect(linkCount(node))
			.toBeGreaterThan(3)
		interface MutableLink { dep: { subs?: MutableLink, subsTail?: MutableLink }, prevDep?: MutableLink, nextDep?: MutableLink, prevSub?: MutableLink, nextSub?: MutableLink }
		const seen = new Set<object>()
		let last: MutableLink | undefined
		for (let link = node.deps as MutableLink | undefined; link !== undefined; link = link.nextDep) {
			if (!seen.has(link.dep)) {
				seen.add(link.dep)
				last = link
				continue
			}
			last!.nextDep = link.nextDep
			if (link.nextDep !== undefined)
				link.nextDep.prevDep = last
			if (link.nextSub !== undefined)
				link.nextSub.prevSub = link.prevSub
			else
				link.dep.subsTail = link.prevSub
			if (link.prevSub !== undefined)
				link.prevSub.nextSub = link.nextSub
			else
				link.dep.subs = link.nextSub
		}
		node.depsTail = last as unknown as Link
		expect(linkCount(node))
			.toBe(3)
		for (const [index, source] of sources.entries()) {
			const before = runs
			source(index + 10)
			expect(runs)
				.toBe(before + 1)
		}
		dispose()
		expect(node.deps)
			.toBeUndefined()
	})

	it('10: takes `Watching` from an effect while it is queued, and runs what is queued meanwhile in the same flush, with a batch open, too', () => {
		const source = signal(0)
		const last = signal(0)
		const flags: number[] = []
		const order: string[] = []
		const holder: { node: ComputedNode | null } = { node: null }
		const observed = computed(() => {
			const value = source()
			if (holder.node !== null)
				flags.push(holder.node.flags & WATCHING)
			if (value > 0) {
				startBatch()
				last(value)
			}
			return value
		})
		effect(() => {
			last()
			order.push('last')
			while (getBatchDepth() > 0)
				endBatch()
		})
		effect(() => {
			holder.node = getActiveSub() as unknown as ComputedNode
			observed()
			order.push('observer')
		})
		const watching = holder.node!.flags & WATCHING
		order.length = 0
		flags.length = 0
		source(1)
		expect({ watching, flags, order })
			.toEqual({ watching: WATCHING, flags: [0], order: ['observer', 'last'] })
	})
})
