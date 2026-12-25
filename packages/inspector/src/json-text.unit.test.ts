import type { MessagePortEncoding } from './json-text'
import type { InspectorTransport } from './transport'
import { isDeepStrictEqual } from 'node:util'
import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { createMessagePortChannelHub } from './channel'
import { createMessagePortInspectorTransport } from './transport'

/**
 * The MessagePort transport and channel hub keep JSON semantics (only JSON crosses the boundary, Discussion
 * #12, "Preview isolation and Inspector"): whatever the encoding, the peer receives
 * `JSON.parse(JSON.stringify(message))`.
 */
function jsonRoundTrip(value: unknown): unknown {
	return JSON.parse(JSON.stringify(value)) as unknown
}

interface Link {
	readonly sender: InspectorTransport
	readonly receiver: InspectorTransport
	/** Every value the receiving port got, before the transport decoded it. */
	readonly raw: unknown[]
	readonly close: () => void
}

function transportLink(sent: MessagePortEncoding, received: MessagePortEncoding): Link {
	const channel = new MessageChannel()
	const raw: unknown[] = []
	channel.port2.addEventListener('message', event => raw.push(event.data))
	const sender = createMessagePortInspectorTransport(channel.port1, { encoding: sent })
	const receiver = createMessagePortInspectorTransport(channel.port2, { encoding: received })
	return { sender, receiver, raw, close: () => {
		sender.close()
		receiver.close()
	} }
}

function channelLink(sent: MessagePortEncoding, received: MessagePortEncoding): Link {
	const native = new MessageChannel()
	const raw: unknown[] = []
	native.port2.addEventListener('message', event => raw.push((event.data as { payload?: unknown }).payload))
	const left = createMessagePortChannelHub(native.port1, { encoding: sent })
	const right = createMessagePortChannelHub(native.port2, { encoding: received })
	return { sender: left.openChannel('inspector'), receiver: right.openChannel('inspector'), raw, close: () => {
		left.close()
		right.close()
	} }
}

async function deliver(link: Link, message: unknown): Promise<unknown> {
	const received = new Promise<unknown>(resolve => link.receiver.subscribe(resolve))
	link.sender.send(message)
	return received
}

class Point {
	constructor(readonly x: number, readonly y: number) {}
}

function sharedTwice(): unknown {
	const shared = { value: 1 }
	return { left: shared, right: shared }
}

/** Messages whose JSON round trip is not the message itself. */
const NOT_PLAIN_JSON: readonly [string, unknown][] = [
	['an undefined property', { kept: 1, dropped: undefined }],
	['NaN and -0', [Number.NaN, -0]],
	['a Date', { at: new Date(0) }],
	['a toJSON method', { value: 1, toJSON: () => 'replaced' }],
	['a class instance', { point: new Point(1, 2) }],
	['a Map', { map: new Map([['a', 1]]) }],
	['a function property', { value: 1, call: () => {} }],
	['a Proxy', new Proxy({ a: [1, 2] }, {})],
	['an array with a property that is not an index', { list: Object.assign([1, 2], { extra: 'x' }) }],
	['a shared object', sharedTwice()],
	['a string', 'text'],
]

const LINKS = [['transport', transportLink], ['channel', channelLink]] as const
const ENCODINGS: readonly MessagePortEncoding[] = ['structured-clone', 'json-text']

describe.each(LINKS)('the messagePort %s', (_name, link) => {
	describe.each(ENCODINGS)('sending with %s', (sent) => {
		it.each(ENCODINGS)('delivers the JSON round trip to a peer that sends with %s', async (received) => {
			const connection = link(sent, received)
			try {
				for (const [, message] of NOT_PLAIN_JSON) {
					const value = await deliver(connection, message)
					expect(isDeepStrictEqual(value, jsonRoundTrip(message)))
						.toBe(true)
				}
			}
			finally {
				connection.close()
			}
		})

		it('copies a shared object into each place it is referenced from', async () => {
			const connection = link(sent, sent)
			try {
				const value = await deliver(connection, sharedTwice()) as { left: unknown, right: unknown }
				expect(value.left).not.toBe(value.right)
			}
			finally {
				connection.close()
			}
		})

		it('throws a TypeError for a cyclic message or a bigint, and sends nothing', async () => {
			const connection = link(sent, sent)
			const cyclic: Record<string, unknown> = {}
			cyclic.self = cyclic
			try {
				expect(() => connection.sender.send(cyclic))
					.toThrow(TypeError)
				expect(() => connection.sender.send({ big: 1n }))
					.toThrow(TypeError)
				// A message sent afterwards is the first one the peer sees.
				expect(await deliver(connection, { after: true }))
					.toEqual({ after: true })
				expect(connection.raw)
					.toHaveLength(1)
			}
			finally {
				connection.close()
			}
		})

		// The generator's values cover nested objects, arrays, null prototypes, dates, boxed values and sparse
		// arrays. It leaves out what JSON.stringify throws for or has no text for (bigint, cycles, a top-level
		// undefined, function or symbol), covered by the examples above and below, and Proxies and shared
		// references, which it cannot generate, covered by NOT_PLAIN_JSON.
		it('delivers the JSON round trip of generated messages', async () => {
			const connection = link(sent, sent)
			try {
				await fc.assert(fc.asyncProperty(
					fc.oneof(fc.jsonValue(), fc.anything({ withDate: true, withNullPrototype: true, withSparseArray: true, withBoxedValues: true }))
						.filter(message => message !== undefined),
					async (message) => {
						const value = await deliver(connection, message)
						expect(isDeepStrictEqual(value, jsonRoundTrip(message)))
							.toBe(true)
					},
				))
			}
			finally {
				connection.close()
			}
		})
	})

	it('posts the JSON text with json-text and a copy of the message with structured-clone', async () => {
		const message = { nested: { list: [1, 'two', null] } }
		const text = link('json-text', 'structured-clone')
		const clone = link('structured-clone', 'json-text')
		try {
			await deliver(text, message)
			await deliver(clone, message)
			expect(text.raw)
				.toEqual([{ type: '@deviltea/widget-inspector/json-text', version: 1, text: JSON.stringify(message) }])
			expect(clone.raw)
				.toEqual([message])
		}
		finally {
			text.close()
			clone.close()
		}
	})

	it('throws a TypeError, with json-text, for a message that has no JSON text', () => {
		const connection = link('json-text', 'json-text')
		try {
			for (const message of [undefined, () => {}, Symbol('s')]) {
				expect(() => connection.sender.send(message))
					.toThrow(TypeError)
			}
		}
		finally {
			connection.close()
		}
	})

	it('rejects an unknown encoding', () => {
		const { port1 } = new MessageChannel()
		try {
			expect(() => link === transportLink
				? createMessagePortInspectorTransport(port1, { encoding: 'json' as MessagePortEncoding })
				: createMessagePortChannelHub(port1, { encoding: 'json' as MessagePortEncoding }))
				.toThrow(TypeError)
		}
		finally {
			port1.close()
		}
	})

	it('reads a message that equals a JSON text envelope as one with structured-clone, and delivers it as it is with json-text', async () => {
		const message = { type: '@deviltea/widget-inspector/json-text', version: 1, text: '{"x":1}' }
		const clone = link('structured-clone', 'structured-clone')
		const text = link('json-text', 'json-text')
		try {
			expect(await deliver(clone, message))
				.toEqual({ x: 1 })
			expect(await deliver(text, message))
				.toEqual(message)
		}
		finally {
			clone.close()
			text.close()
		}
	})
})

describe('a message that equals the close envelope of the MessagePort transport', () => {
	const message = { type: '@deviltea/widget-inspector/message-port-inspector-transport', version: 1, kind: 'close' }

	it('is delivered with json-text', async () => {
		const connection = transportLink('json-text', 'json-text')
		try {
			expect(await deliver(connection, message))
				.toEqual(message)
			expect(connection.receiver.closed)
				.toBe(false)
		}
		finally {
			connection.close()
		}
	})

	it('closes the peer with structured-clone', async () => {
		const connection = transportLink('structured-clone', 'json-text')
		try {
			const received: unknown[] = []
			connection.receiver.subscribe(value => received.push(value))
			const closed = new Promise<void>(resolve => connection.receiver.subscribeClose(resolve))
			connection.sender.send(message)
			await closed
			expect(received)
				.toEqual([])
		}
		finally {
			connection.close()
		}
	})
})

describe('a JSON text that does not parse', () => {
	it('is dropped by the transport, which goes on delivering', async () => {
		const channel = new MessageChannel()
		const receiver = createMessagePortInspectorTransport(channel.port2)
		try {
			const received: unknown[] = []
			const next = new Promise<void>(resolve => receiver.subscribe((message) => {
				received.push(message)
				resolve()
			}))
			channel.port1.postMessage({ type: '@deviltea/widget-inspector/json-text', version: 1, text: '{ not json' })
			channel.port1.postMessage({ type: '@deviltea/widget-inspector/json-text', version: 1, text: '{"ok":true}' })
			await next
			expect(received)
				.toEqual([{ ok: true }])
		}
		finally {
			receiver.close()
			channel.port1.close()
		}
	})

	it('leaves no state behind in the channel hub for a channel nobody opened', async () => {
		const native = new MessageChannel()
		const hub = createMessagePortChannelHub(native.port2)
		try {
			// More broken messages, each for a new name, than the hub keeps unopened channels for.
			for (let index = 0; index < 20; index++)
				native.port1.postMessage({ type: '@deviltea/widget-inspector/message-port-channel', channel: `broken-${index}`, kind: 'message', payload: { type: '@deviltea/widget-inspector/json-text', version: 1, text: '{' } })
			native.port1.postMessage({ type: '@deviltea/widget-inspector/message-port-channel', channel: 'later', kind: 'message', payload: { type: '@deviltea/widget-inspector/json-text', version: 1, text: '[1]' } })
			await new Promise(resolve => setTimeout(resolve, 20))
			// The message for `later` was buffered: no broken message used up an unopened channel.
			const message = await new Promise<unknown>(resolve => hub.openChannel('later')
				.subscribe(resolve))
			expect(message)
				.toEqual([1])
		}
		finally {
			hub.close()
			native.port1.close()
		}
	})
})

it.each([
	[{ text: 'plain' }],
	[{ version: 1, text: '{"x":1}' }],
	[{ type: '@deviltea/widget-inspector/json-text', version: 2, text: '{"x":1}' }],
	[{ type: '@deviltea/widget-inspector/json-text', version: 1, text: 5 }],
	[null],
	['text'],
])('%j is an ordinary message, not a JSON text envelope', async (message) => {
	const { port1, port2 } = new MessageChannel()
	const [sender, receiver] = [createMessagePortInspectorTransport(port1), createMessagePortInspectorTransport(port2)]
	try {
		const received: unknown[] = []
		const done = new Promise<void>(resolve => receiver.subscribe((value) => {
			received.push(value)
			if (value === 'end')
				resolve()
		}))
		sender.send(message)
		sender.send('end')
		await done
		expect(received)
			.toEqual([message, 'end'])
	}
	finally {
		sender.close()
		receiver.close()
	}
})
