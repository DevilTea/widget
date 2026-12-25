/**
 * The `json-text` encoding of the MessagePort transport and channel hub: a message travels as its JSON text,
 * wrapped in an envelope so that it cannot be confused with a message that is itself a string. The peer
 * parses the text, so it receives exactly `JSON.parse(JSON.stringify(message))`, the JSON semantics the
 * default encoding gets by JSON-cloning the message before posting it; posting one string instead of a
 * whole object graph is what makes it faster.
 *
 * Every receiver decodes the envelope whichever encoding it sends with. A peer built before the encoding
 * existed (0.5 and earlier) passes the envelope on as an ordinary message, which no client or Agent
 * answers: turn the encoding on only when both sides are built from a release that has it.
 */

const JSON_TEXT_TYPE = '@deviltea/widget-inspector/json-text'

export type MessagePortEncoding = 'structured-clone' | 'json-text'

export interface MessagePortEncodingOptions {
	/**
	 * How a message is posted. `structured-clone` (the default) JSON-clones the message and posts the copy;
	 * `json-text` posts its JSON text, which is faster for large messages but needs a peer that decodes it
	 * (every peer from the same release on). Both deliver `JSON.parse(JSON.stringify(message))`, except that
	 * with `structured-clone` a message that itself equals a JSON text envelope is read as one, and one that equals
	 * the close envelope of `createMessagePortInspectorTransport` closes that transport.
	 */
	readonly encoding?: MessagePortEncoding
}

interface JsonTextEnvelope {
	readonly type: typeof JSON_TEXT_TYPE
	readonly version: 1
	readonly text: string
}

export function readEncoding(options: MessagePortEncodingOptions | undefined): MessagePortEncoding {
	const encoding = options?.encoding ?? 'structured-clone'
	if (encoding !== 'structured-clone' && encoding !== 'json-text')
		throw new TypeError(`Unknown MessagePort encoding ${JSON.stringify(encoding)}; use "structured-clone" or "json-text".`)
	return encoding
}

/** The envelope carrying the JSON text of `message`. Throws a `TypeError` for a message that has no JSON text. */
export function encodeJsonText(message: unknown, what: string): JsonTextEnvelope {
	const text = JSON.stringify(message)
	if (text === undefined)
		throw new TypeError(`${what} must be JSON-serializable.`)
	return { type: JSON_TEXT_TYPE, version: 1, text }
}

export function isJsonTextEnvelope(value: unknown): value is JsonTextEnvelope {
	if (typeof value !== 'object' || value === null || Array.isArray(value))
		return false
	const candidate = value as Partial<JsonTextEnvelope>
	return candidate.type === JSON_TEXT_TYPE
		&& candidate.version === 1
		&& typeof candidate.text === 'string'
}

/**
 * The message a received value stands for: the parsed text of a JSON text envelope, anything else as it is.
 * A text that does not parse comes from a broken or hostile peer and is dropped without a word, like any
 * other malformed input from the peer.
 */
export function decodeMessage(value: unknown): { readonly ok: true, readonly value: unknown } | { readonly ok: false } {
	if (!isJsonTextEnvelope(value))
		return { ok: true, value }
	try {
		return { ok: true, value: JSON.parse(value.text) as unknown }
	}
	catch {
		return { ok: false }
	}
}
