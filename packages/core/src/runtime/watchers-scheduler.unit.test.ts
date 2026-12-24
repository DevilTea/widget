/**
 * The scheduler alone, for a pass cut off by an exception that escapes it: through a Runtime only a stack overflow
 * does that, and not reliably, so this drives `WatcherScheduler` with stand-ins for the registry and the watchers.
 * A trigger read that throws cuts the pass where it is; what the pass had not reached runs at the next operation,
 * in order, as on a pass that was not cut off.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { setIsolatedErrorHandler } from '../index'
import { WatcherScheduler } from './watchers'

let reported: unknown[]
beforeEach(() => {
	reported = []
	setIsolatedErrorHandler(error => reported.push(error))
})
afterEach(() => {
	setIsolatedErrorHandler(null)
})

/** `size` watchers; watcher `i` is triggered by State `v` of node `i`, whose value is `version[i]`. */
function harness(size: number) {
	const log: number[] = []
	const version = Array.from<number>({ length: size })
		.fill(0)
	let throwAt = -1
	let onRun = (_index: number): void => {}
	const registry = new Map<number, unknown>()
	for (let index = 0; index < size; index++) {
		registry.set(index, {
			state: new Map([['v', {
				internal: {
					get: () => {
						if (throwAt === index) {
							throwAt = -1
							throw new Error(`cut at ${index}`)
						}
						return version[index]
					},
				},
			}]]),
		})
	}
	const watchers = Array.from({ length: size }, (_, index) => ({
		compiled: { on: [{ status: 'resolved', targetNodeId: index, reference: { operation: { type: 'state-get', key: 'v' } } }], definition: {} },
		getDiagnostics: () => [],
		run: () => {
			log.push(index)
			onRun(index)
		},
	}))
	const scheduler = new WatcherScheduler({ isDisposed: () => false } as any, registry as any, watchers as any)
	scheduler.initialize()
	return {
		log,
		scheduler,
		version,
		touch: (...indexes: number[]) => scheduler.run(() => {
			for (const index of indexes)
				version[index] = (version[index] ?? 0) + 1
			scheduler.mark(indexes)
		}, undefined),
		cutAt: (index: number) => {
			throwAt = index
		},
		onRun: (listener: (index: number) => void) => {
			onRun = listener
		},
	}
}

describe('a pass cut off by an exception', () => {
	it('leaves what it had not reached to the next operation, in order', () => {
		const h = harness(6)
		h.cutAt(2)
		expect(() => h.touch(1, 2, 3, 5))
			.toThrow('cut at 2')
		expect(h.log)
			.toEqual([1])
		h.log.length = 0
		h.touch()
		expect(h.log)
			.toEqual([3, 5])
		h.log.length = 0
		h.touch(0, 4)
		expect(h.log)
			.toEqual([0, 4])
		expect(reported)
			.toEqual([])
	})

	it('keeps a mark made behind the cursor for the next operation', () => {
		const h = harness(6)
		let once = true
		h.onRun((index) => {
			if (index === 3 && once) {
				once = false
				h.version[0] = (h.version[0] ?? 0) + 1
				h.scheduler.mark([0])
				h.cutAt(4)
			}
		})
		expect(() => h.touch(3, 4, 5))
			.toThrow('cut at 4')
		expect(h.log)
			.toEqual([3])
		h.log.length = 0
		h.touch()
		expect(h.log)
			.toEqual([0, 5])
		expect(reported)
			.toEqual([])
	})

	it('runs the rest together with a later mark beyond it', () => {
		const h = harness(8)
		h.cutAt(1)
		expect(() => h.touch(1, 2, 3))
			.toThrow('cut at 1')
		h.log.length = 0
		h.touch(7)
		expect(h.log)
			.toEqual([2, 3, 7])
		expect(reported)
			.toEqual([])
	})
})
