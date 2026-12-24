import type { InspectorClient } from '@deviltea/widget-inspector/client'
import type { InspectorBlueprintSnapshot } from '@deviltea/widget-inspector/protocol'
import type { LabLocale } from '../i18n/locale'
import type { LabTheme } from '../theme/theme'
import type { PreviewHostClient } from './client'
import type { PreviewHostDescriptor, PreviewTourId } from './protocol'
import { createMessagePortChannelHub } from '@deviltea/widget-inspector/channel'
import { createInspectorClient } from '@deviltea/widget-inspector/client'
import { createInspectorFrameBootstrapRequest } from '@deviltea/widget-inspector/frame-bootstrap'
import { createPreviewHostClient, PreviewHostClientError } from './client'
import { PREVIEW_HOST_CHANNEL, PREVIEW_INSPECTOR_CHANNEL } from './protocol'

export interface PreviewFrameConnection {
	readonly generation: number
	readonly revision: number
	readonly runtimeId: string
	readonly blueprint: InspectorBlueprintSnapshot
	readonly inspectorClient: InspectorClient
	readonly hostClient: PreviewHostClient
}

export interface PreviewFrameDriver {
	mount: (descriptor: PreviewHostDescriptor) => Promise<PreviewFrameConnection>
	updatePresentation: (locale: LabLocale, theme: LabTheme) => void
	setTutorialSpotlight: (target: string | null) => void
	evaluateTutorial: (tourId: PreviewTourId, stepIndex: number, progress: number) => Promise<number>
	onTutorialObservation: (listener: (tourId: PreviewTourId) => void) => () => void
	/**
	 * Called when the frame's connection closes by itself (the Preview document went away without this driver
	 * having navigated, replaced or disposed it). Not called for a close the driver caused.
	 */
	onUnexpectedClose: (listener: () => void) => () => void
	dispose: () => void
}

export interface PreviewFrameDriverOptions {
	/** Exact origin that serves preview-frame.html. Defaults to the parent document's origin. */
	readonly frameOrigin?: string
	/** How long the frame has to answer the mount before the attempt fails. Defaults to 15 s. */
	readonly readinessTimeoutMs?: number
}

const DEFAULT_PREVIEW_READINESS_TIMEOUT_MS = 15_000

class PreviewFrameReadinessTimeoutError extends Error {
	constructor(timeoutMs: number) {
		super(`Preview iframe did not become ready within ${timeoutMs} ms.`)
		this.name = 'PreviewFrameReadinessTimeoutError'
	}
}

interface PhysicalConnection {
	readonly generation: number
	readonly hub: ReturnType<typeof createMessagePortChannelHub>
	readonly hostClient: PreviewHostClient
	readonly inspectorClient: InspectorClient
}

function createSessionId(): string {
	try {
		if (typeof crypto.randomUUID === 'function')
			return `preview-${crypto.randomUUID()}`
	}
	catch {
		// Fall through to a document-scoped opaque token.
	}
	return `preview-${Date.now()}-${Math.random()
		.toString(36)
		.slice(2)}`
}

function frameUrl(sessionId: string, generation: number, targetOrigin: string): string {
	const url = new URL(`${import.meta.env.BASE_URL}preview-frame.html`, targetOrigin)
	url.searchParams.set('session', sessionId)
	url.searchParams.set('generation', String(generation))
	return url.href
}

/** Browser-only owner of one Preview iframe and its transferred MessagePort. */
export function createPreviewFrameDriver(
	iframe: HTMLIFrameElement,
	presentation: () => { readonly locale: LabLocale, readonly theme: LabTheme },
	options: PreviewFrameDriverOptions = {},
): PreviewFrameDriver {
	const readinessTimeoutMs = options.readinessTimeoutMs ?? DEFAULT_PREVIEW_READINESS_TIMEOUT_MS
	if (!Number.isFinite(readinessTimeoutMs) || readinessTimeoutMs <= 0)
		throw new TypeError('Preview frame readiness timeout must be a positive finite number.')
	const sessionId = createSessionId()
	const parentOrigin = location.origin
	const targetOrigin = new URL(options.frameOrigin ?? parentOrigin).origin
	if (targetOrigin === 'null')
		throw new TypeError('Preview frame origin must be a non-opaque origin.')
	const observationListeners = new Set<(tourId: PreviewTourId) => void>()
	const closeListeners = new Set<() => void>()
	let generation = 0
	let physical: PhysicalConnection | null = null
	let connecting: Promise<PhysicalConnection> | null = null
	let disposed = false

	function teardownPhysical(): void {
		const current = physical
		physical = null
		connecting = null
		if (current === null)
			return
		current.inspectorClient.close()
		current.hostClient.close()
		if (!current.hub.closed)
			current.hub.close()
	}

	function onFrameLoad(): void {
		if (physical === null)
			return
		generation++
		teardownPhysical()
	}

	async function awaitReadiness<T>(current: PhysicalConnection, operation: Promise<T>): Promise<T> {
		let timeout: ReturnType<typeof setTimeout> | null = null
		const deadline = new Promise<never>((_resolve, reject) => {
			timeout = setTimeout(() => reject(new PreviewFrameReadinessTimeoutError(readinessTimeoutMs)), readinessTimeoutMs)
		})
		try {
			return await Promise.race([operation, deadline])
		}
		catch (cause) {
			// A frame that did not answer in time, or that says it cannot recover in place (a lazy module failed to load and
			// stays failed in its document), is dropped: the next mount loads a new frame document.
			const unusable = cause instanceof PreviewFrameReadinessTimeoutError || (cause instanceof PreviewHostClientError && cause.discardFrame)
			if (unusable && physical === current)
				teardownPhysical()
			throw cause
		}
		finally {
			if (timeout !== null)
				clearTimeout(timeout)
		}
	}

	iframe.addEventListener('load', onFrameLoad)

	async function connect(): Promise<PhysicalConnection> {
		if (disposed)
			throw new Error('Preview frame driver is disposed.')
		if (physical !== null && !physical.hub.closed)
			return physical
		if (connecting !== null)
			return connecting

		connecting = new Promise<PhysicalConnection>((resolve, reject) => {
			generation++
			const targetGeneration = generation
			let onLoad: () => void
			const onError = () => {
				iframe.removeEventListener('load', onLoad)
				connecting = null
				reject(new Error('Preview iframe failed to load.'))
			}
			onLoad = () => {
				iframe.removeEventListener('error', onError)
				if (disposed || targetGeneration !== generation) {
					reject(new Error('Preview iframe load became stale.'))
					return
				}
				const target = iframe.contentWindow
				if (target === null) {
					reject(new Error('Preview iframe has no contentWindow.'))
					return
				}
				const native = new MessageChannel()
				// JSON text: the host page and this frame are one build, so both sides read it (faster for snapshots).
				const hub = createMessagePortChannelHub(native.port1, { encoding: 'json-text' })
				const hostTransport = hub.openChannel(PREVIEW_HOST_CHANNEL)
				const inspectorTransport = hub.openChannel(PREVIEW_INSPECTOR_CHANNEL)
				const hostClient = createPreviewHostClient(hostTransport)
				const inspectorClient = createInspectorClient(inspectorTransport)
				const result: PhysicalConnection = {
					generation: targetGeneration,
					hub,
					hostClient,
					inspectorClient,
				}
				hostClient.onEvent((event) => {
					if (event.kind === 'tutorial.observation-changed') {
						for (const listener of [...observationListeners])
							listener(event.tourId)
					}
				})
				hostTransport.subscribeClose(() => {
					if (physical !== result)
						return
					// Closed under us: nothing in this driver tore the connection down (that clears `physical` first).
					physical = null
					if (!disposed) {
						for (const listener of [...closeListeners])
							listener()
					}
				})
				target.postMessage(
					createInspectorFrameBootstrapRequest(sessionId, targetGeneration),
					targetOrigin,
					[native.port2],
				)
				physical = result
				connecting = null
				resolve(result)
			}
			iframe.addEventListener('load', onLoad, { once: true })
			iframe.addEventListener('error', onError, { once: true })
			// Let the child bind bootstrap to the browser-reported origin of its actual embedding parent,
			// without disclosing this shell's path. This is an integration boundary, not a general frame
			// allowlist or security-sandbox policy.
			iframe.referrerPolicy = 'origin'
			iframe.src = frameUrl(sessionId, targetGeneration, targetOrigin)
		})
		return connecting
	}

	async function mount(descriptor: PreviewHostDescriptor): Promise<PreviewFrameConnection> {
		const current = await connect()
		return await awaitReadiness(current, (async () => {
			const currentPresentation = presentation()
			current.hostClient.updatePresentation(currentPresentation.locale, currentPresentation.theme)
			const mounted = await current.hostClient.mount(sessionId, current.generation, descriptor)
			await current.inspectorClient.handshake()
			const blueprint = await current.inspectorClient.request('blueprint.getSnapshot', { runtimeId: mounted.runtimeId })
			return {
				generation: current.generation,
				revision: mounted.revision,
				runtimeId: mounted.runtimeId,
				blueprint,
				inspectorClient: current.inspectorClient,
				hostClient: current.hostClient,
			}
		})())
	}

	return {
		mount,
		updatePresentation(locale, theme) {
			physical?.hostClient.updatePresentation(locale, theme)
		},
		setTutorialSpotlight(target) {
			physical?.hostClient.setTutorialSpotlight(target)
		},
		async evaluateTutorial(tourId, stepIndex, progress) {
			const current = physical
			if (current === null)
				return progress
			const response = await current.hostClient.evaluateTutorial(tourId, stepIndex, progress)
			return response.progress
		},
		onTutorialObservation(listener) {
			observationListeners.add(listener)
			return () => observationListeners.delete(listener)
		},
		onUnexpectedClose(listener) {
			closeListeners.add(listener)
			return () => closeListeners.delete(listener)
		},
		dispose() {
			if (disposed)
				return
			disposed = true
			observationListeners.clear()
			closeListeners.clear()
			teardownPhysical()
			iframe.removeEventListener('load', onFrameLoad)
			iframe.removeAttribute('src')
		},
	}
}
