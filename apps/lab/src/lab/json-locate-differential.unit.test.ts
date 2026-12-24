/**
 * The locator's scanner against `JSON.parse`, the parser the Lab's text actually goes through: the two must agree on
 * which texts are JSON, and the span found for a path must hold exactly the value at that path.
 */
import type { JsonPath } from './json-locate'
import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { locateJsonValue, scanJsonSyntaxError } from './json-locate'

function parses(text: string): boolean {
	try {
		JSON.parse(text)
		return true
	}
	catch {
		return false
	}
}

/** Every path into `value`, with the value there. */
function pathsOf(value: unknown, path: JsonPath = []): [JsonPath, unknown][] {
	const here: [JsonPath, unknown][] = [[path, value]]
	if (Array.isArray(value))
		return [...here, ...value.flatMap((item, index) => pathsOf(item, [...path, index]))]
	if (typeof value === 'object' && value !== null) {
		return [...here, ...Object.entries(value)
			.flatMap(([key, entry]) => pathsOf(entry, [...path, key]))]
	}
	return here
}

const value = fc.jsonValue({ maxDepth: 3 })
const indent = fc.constantFrom(undefined, 0, 2, '\t', ' \r\n ')
const text = fc.tuple(value, indent)
	.map(([parsed, spacing]) => JSON.stringify(parsed, null, spacing))

/** Number-like text, where a scanner's grammar most easily drifts from the standard. */
const numberText = fc.oneof(
	fc.tuple(fc.stringMatching(/^-?\d{1,3}(?:\.\d{0,2})?(?:e[+-]?\d{0,2})?$/), fc.boolean())
		.map(([number, upper]) => upper ? number.toUpperCase() : number),
	fc.stringMatching(/^-?\d{60,80}$/),
	fc.constantFrom('-', '-0', '00', '01', '1.', '.5', '1e', '1e+', '-.5', '0x1', 'Infinity', 'NaN', 'tru', 'nul'),
)

/** A text, then one character inserted, removed or replaced somewhere. */
const mutated = fc.tuple(text, fc.nat(), fc.constantFrom('', ',', ':', '"', '\\', '[', ']', '{', '}', '0', '-', '.', 'e', ' ', '\u0001'), fc.boolean())
	.map(([source, at, insert, replace]) => {
		const index = source.length === 0 ? 0 : at % source.length
		return source.slice(0, index) + insert + source.slice(replace ? index + 1 : index)
	})

describe('the JSON locator agrees with JSON.parse', () => {
	it('finds a syntax error exactly in the texts JSON.parse rejects', async () => {
		await fc.assert(fc.property(fc.oneof(text, mutated, numberText, numberText.map(number => `[${number}]`)), (candidate) => {
			expect(scanJsonSyntaxError(candidate) === null)
				.toBe(parses(candidate))
		}))
	})

	it('locates for every path the span that parses to the value there', async () => {
		await fc.assert(fc.property(value, indent, (parsed, spacing) => {
			const source = JSON.stringify(parsed, null, spacing)
			const document = JSON.parse(source) as unknown
			for (const [path, expected] of pathsOf(document)) {
				const span = locateJsonValue(source, path)
				expect(span)
					.not
					.toBeNull()
				expect(JSON.stringify(JSON.parse(source.slice(span!.start, span!.end))))
					.toBe(JSON.stringify(expected))
			}
		}))
	})
})
