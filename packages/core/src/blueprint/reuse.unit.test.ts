import { describe, expect, it } from 'vitest'
import { copyOfData, copyOfRecorded } from './reuse'

function nested(depth: number): unknown[] {
	let value: unknown[] = []
	for (let index = 0; index < depth; index++)
		value = [value]
	return value
}

describe('a copy that runs out of stack', () => {
	it('is no plain data when a result is recorded, and the error of the engine when a recorded one is copied', () => {
		expect(copyOfData(nested(10)))
			.toEqual(nested(10))
		expect(copyOfRecorded(nested(10)))
			.toEqual(nested(10))

		expect(copyOfData(nested(200_000)))
			.toBeNull()
		expect(() => copyOfRecorded(nested(200_000)))
			.toThrow(RangeError)
	})
})
