import type { MessagePortEncodingOptions } from './json-text'
import { decodeMessage, encodeJsonText, readEncoding } from './json-text'

export type { MessagePortEncoding, MessagePortEncodingOptions } from './json-text'

export interface InspectorTransport {
	send: (message: unknown) => void
	subscribe: (listener: (message: unknown) => void) => () => void
	subscribeClose: (listener: () => void) => () => void
	close: () => void
	readonly closed: boolean
}

export interface InProcessInspectorTransportPair {
	readonly client: InspectorTransport
	readonly agent: InspectorTransport
}

const MESSAGE_PORT_INSPECTOR_TRANSPORT_TYPE = '@deviltea/widget-inspector/message-port-inspector-transport'

interface MessagePortInspectorTransportCloseEnvelope {
	readonly type: typeof MESSAGE_PORT_INSPECTOR_TRANSPORT_TYPE
	readonly version: 1
	readonly kind: 'close'
}

function isMessagePortInspectorTransportCloseEnvelope(value: unknown): value is MessagePortInspectorTransportCloseEnvelope {
	if (typeof value !== 'object' || value === null || Array.isArray(value))
		return false
	const candidate = value as Partial<MessagePortInspectorTransportCloseEnvelope>
	return candidate.type === MESSAGE_PORT_INSPECTOR_TRANSPORT_TYPE
		&& candidate.version === 1
		&& candidate.kind === 'close'
}

function cloneJson(value: unknown): unknown {
	return JSON.parse(JSON.stringify(value)) as unknown
}

export function createInProcessInspectorTransportPair(): InProcessInspectorTransportPair {
	const clientListeners = new Set<(message: unknown) => void>()
	const agentListeners = new Set<(message: unknown) => void>()
	const closeListeners = new Set<() => void>()
	let closed = false

	function endpoint(
		ownListeners: Set<(message: unknown) => void>,
		peerListeners: Set<(message: unknown) => void>,
	): InspectorTransport {
		return {
			get closed() {
				return closed
			},
			send(message) {
				if (closed)
					throw new Error('Inspector transport is closed.')
				const cloned = cloneJson(message)
				for (const listener of [...peerListeners])
					listener(cloned)
			},
			subscribe(listener) {
				if (closed)
					return () => {}
				ownListeners.add(listener)
				return () => ownListeners.delete(listener)
			},
			subscribeClose(listener) {
				if (closed) {
					listener()
					return () => {}
				}
				closeListeners.add(listener)
				return () => closeListeners.delete(listener)
			},
			close() {
				if (closed)
					return
				closed = true
				clientListeners.clear()
				agentListeners.clear()
				const listeners = [...closeListeners]
				closeListeners.clear()
				for (const listener of listeners)
					listener()
			},
		}
	}

	return {
		client: endpoint(clientListeners, agentListeners),
		agent: endpoint(agentListeners, clientListeners),
	}
}

/**
 * Adapts a dedicated MessagePort to the same transport contract used by the in-process A1 bridge.
 *
 * Messages are JSON-cloned before posting even though MessagePort supports the wider structured-clone
 * algorithm. The Inspector protocol intentionally keeps a JSON-safe baseline so iframe and future
 * extension transports cannot observe different wire semantics. With `encoding: 'json-text'` a message
 * is posted as its JSON text instead (see `MessagePortEncodingOptions`): the peer receives the same JSON round trip,
 * faster for a large message, but only a peer from a release that has the encoding can read it. Either
 * way, a received JSON text is decoded.
 *
 * The explicit close envelope notifies the peer before the local native port is closed. Browser
 * integration coverage pins delivery order on Chromium; native peer `close` events remain an
 * additional signal where the platform implements them.
 */
export function createMessagePortInspectorTransport(port: MessagePort, options?: MessagePortEncodingOptions): InspectorTransport {
	const encoding = readEncoding(options)
	const messageListeners = new Set<(message: unknown) => void>()
	const closeListeners = new Set<() => void>()
	let closed = false

	function markClosed(): void {
		if (closed)
			return
		closed = true
		port.removeEventListener('message', onMessage)
		port.removeEventListener('close', onClose)
		messageListeners.clear()
		const listeners = [...closeListeners]
		closeListeners.clear()
		for (const listener of listeners)
			listener()
	}

	function onMessage(event: MessageEvent<unknown>): void {
		if (closed)
			return
		// Checked before decoding: a message that travels as JSON text is a message, whatever it equals.
		if (isMessagePortInspectorTransportCloseEnvelope(event.data)) {
			try {
				markClosed()
			}
			finally {
				port.close()
			}
			return
		}
		const decoded = decodeMessage(event.data)
		if (!decoded.ok)
			return
		for (const listener of [...messageListeners])
			listener(decoded.value)
	}

	function onClose(): void {
		markClosed()
	}

	port.addEventListener('message', onMessage)
	// TypeScript's DOM event map has historically lagged the HTML Standard's MessagePort `close`
	// event, so use the generic EventTarget overload rather than weakening the transport contract.
	port.addEventListener('close', onClose)
	port.start()

	return {
		get closed() {
			return closed
		},
		send(message) {
			if (closed)
				throw new Error('Inspector transport is closed.')
			port.postMessage(encoding === 'json-text' ? encodeJsonText(message, 'MessagePort Inspector transport messages') : cloneJson(message))
		},
		subscribe(listener) {
			if (closed)
				return () => {}
			messageListeners.add(listener)
			return () => messageListeners.delete(listener)
		},
		subscribeClose(listener) {
			if (closed) {
				listener()
				return () => {}
			}
			closeListeners.add(listener)
			return () => closeListeners.delete(listener)
		},
		close() {
			if (closed)
				return
			const envelope: MessagePortInspectorTransportCloseEnvelope = {
				type: MESSAGE_PORT_INSPECTOR_TRANSPORT_TYPE,
				version: 1,
				kind: 'close',
			}
			try {
				port.postMessage(envelope)
			}
			catch {
				// The local endpoint still closes if the peer has already detached.
			}
			try {
				markClosed()
			}
			finally {
				port.close()
			}
		},
	}
}
