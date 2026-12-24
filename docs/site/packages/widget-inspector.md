---
title: '@deviltea/widget-inspector'
---

# @deviltea/widget-inspector

> **Upgrading?** The [migration guides](../migration/) go one minor line at a time; `0.5` brought protocol `1.1`
> ([Inspector](../migration/0.5#inspector)).

`@deviltea/widget-inspector` is the single published Inspector boundary for Widget: a read-only, versioned protocol, a client, a DOM agent, transports, and the inspect-anchor attribute contract. It is `0.x` experimental with a **protocol-major guarantee only**: while on `0.x` an npm minor release may break the TypeScript API, and cross-realm compatibility is governed by the protocol version.

For installation and a minimal example, see the
[package README](https://github.com/DevilTea/widget/tree/main/packages/inspector#readme), which also carries the complete reference for everything summarized here.

## Shape

```text
Inspector UI -> InspectorClient -> InspectorTransport -> InspectorAgent
                                                          |
                              @deviltea/widget-core/inspection + inspected DOM
```

The Agent projects authoritative Core inspection facts, and each Method's current diagnostic snapshot (read from Core's public `RuntimeMethod.getDiagnostics()`), into serializable DTOs and owns inspected-document hit testing, pointer suppression, and highlight chrome. The client never receives Runtime, Blueprint, or DOM objects. The boundary is read-only: no state mutation, Method invocation, eval, or generic object RPC.

`@deviltea/widget-core` is a **peer dependency**. A second bundled Core copy would make the Agent reject the host's Runtime as foreign. Only the Agent side (`/agent`) imports Core: the protocol, client, transports, channel, bootstrap, value and anchor modules import nothing from it, so a client-only consumer needs no Core, even for types.

**One Agent per transport per Runtime.** An Inspector transport has one peer, and that peer talks to one Agent; two Agents on one transport both answer every request. To replace a Runtime binding on a shared transport, dispose the old Agent first (`closeTransportOnDispose: false` keeps the transport open).

## Public subpaths

There is no root entry. The public subpaths are exactly:

- `/protocol`: protocol version, DTO types, and message validators.
- `/client`: the inspecting-side client.
- `/transport`: the transport interface plus in-process and MessagePort transports.
- `/channel`: logical channels multiplexed over one MessagePort.
- `/frame-bootstrap`: the one-time frame bootstrap envelope.
- `/agent`: the Agent bound to one Runtime and, optionally, one inspected DOM root.
- `/value`: the bounded `InspectableValue` display encoding.
- `/anchor`: `inspectAnchorAttributes` and the anchor attribute names.

Everything else in the package is internal.

An Agent created without `dom` serves the Runtime-level methods only. The DOM-dependent methods (`inspect.enable`, `inspect.disable`, `highlight.show`, `highlight.clear`, `inspect.hitTest`, `geometry.resolve`) are not advertised and answer `unknown-method`.

## Two version axes

- **npm semver** governs the TypeScript API.
- **Protocol `major.minor`** governs cross-realm compatibility. Minors only add negotiated capabilities, and every params validator ignores unknown extra fields, so a newer peer's additions never break an older one; a peer negotiated at an older minor of the same major sees exactly the wire shapes of that minor. A breaking DTO change bumps the major, and a peer of another major is answered `unsupported-version`. Only the handshake sets the negotiated minor. A peer that never performs the handshake is served at the Agent's highest minor for events, and its responses use the lower of that and the request envelope's minor, including the error answer to a request rejected while it is classified (an unknown method or invalid params). The one gate today is the watchers of `1.1`.

The protocol is currently `1.1` (since the packages' `0.5.0`). It adds the watchers of a Blueprint: `capabilities.watchers`, the `watchers` of each node, with their dependencies and which of those trigger, and the diagnostic location `{ type: 'watcher', nodeId, name }`. A `1.0` peer gets the shapes of `1.0`, without them, and both fields are optional in the types because an Agent of `1.0` does not send them. The Runtime diagnostics of a watcher are not sent, since a watcher is no Runtime member. See [Migrating from 0.4 to 0.5](../migration/0.5#inspector).

`1.0` came with the packages' `0.3.0`. The protocol `0.5` to `1.0` change is a major bump because it removes required DTO fields: the config metadata (`InspectorBlueprintNode.config`, with its `description` and JSON Schema) and the Event `description` leave the Blueprint snapshot, and diagnostics gain an optional encoded `details`. The Agent answers every request of a `0.x` peer, the handshake included, with `unsupported-version` at its own envelope and serves nothing, and a client rejects a response or event of another major the same way, so an Agent and a Client on different majors cannot talk: upgrade both sides together. `1.0` is the baseline: everything the `0.x` minors added (event subscriptions, geometry, `subscription-limit`, `runtime.disposed` and `runtime-disposed`, `keyTruncated`, the member metadata fields, Method members) is always present. The migration note is [Migrating from 0.2 to 0.3](../migration/0.3#inspector).

The Core peer is published as `^<version>` (`workspace:^` in the workspace). The Inspector is released together with Core, `@deviltea/widget-vue` and `@deviltea/widget-docs-generator` under one version, and a breaking change in Core's inspection surface bumps the minor of all of them, so an Inspector release works with the Core minor it was released with. An Inspector at `0.1.1` accepts Core `>=0.1.1 <0.2.0`, so install the packages at the same version. A `^0.0.N` range would pin exactly one Core patch, so the release scripts refuse a `0.0.x` version.

## Cross-frame setup

Run the Runtime and the Agent in the frame that owns the inspected DOM and the Client in the host page. Only the one-time bootstrap message travels on the global window `message` bus; all Inspector traffic uses a dedicated `MessagePort`.

Host side:

```ts
import { createMessagePortChannelHub } from '@deviltea/widget-inspector/channel'
import { createInspectorClient } from '@deviltea/widget-inspector/client'
import { createInspectorFrameBootstrapRequest } from '@deviltea/widget-inspector/frame-bootstrap'

iframe.referrerPolicy = 'origin' // so the frame can learn this page's origin
iframe.src = `${frameUrl}?session=${sessionId}&generation=${generation}`
iframe.addEventListener('load', () => {
	const channel = new MessageChannel()
	const hub = createMessagePortChannelHub(channel.port1)
	const client = createInspectorClient(hub.openChannel('inspector'), { requestTimeoutMs: 5000 })
	iframe.contentWindow!.postMessage(
		createInspectorFrameBootstrapRequest(sessionId, generation),
		new URL(frameUrl).origin, // the exact frame origin, never '*'
		[channel.port2],
	)
}, { once: true })
```

Frame side:

```ts
import { createInspectorAgent } from '@deviltea/widget-inspector/agent'
import { createMessagePortChannelHub } from '@deviltea/widget-inspector/channel'
import { acceptInspectorFrameBootstrap } from '@deviltea/widget-inspector/frame-bootstrap'

const parentOrigin = document.referrer ? new URL(document.referrer).origin : null
window.addEventListener('message', (event) => {
	if (parentOrigin === null || parentOrigin === 'null')
		return
	const accepted = acceptInspectorFrameBootstrap(event, {
		expectedSource: window.parent,
		expectedOrigin: parentOrigin,
		sessionId,
		expectedGeneration: generation,
	})
	if (accepted === null)
		return
	const hub = createMessagePortChannelHub(accepted.port)
	createInspectorAgent({ runtime, transport: hub.openChannel('inspector'), dom: { root: appElement } })
})
```

- **Never post the bootstrap with a `'*'` target origin.** Port possession is the only authentication, so pass the exact frame origin; an opaque origin cannot be targeted.
- **`expectedOrigin`** must come from somewhere the sender cannot choose. The reference setup reads `document.referrer`, which is the embedding parent's origin when the iframe sets `referrerPolicy = 'origin'` before navigating; an empty or opaque referrer authorizes nothing. A frame served from a fixed host may hard-code the host's origin. The check pins the integration to its intended parent; it is not a frame-ancestors allowlist or a sandbox.
- **`sessionId`** identifies one host-owned connection attempt; the frame receives it out of band (the frame URL). **`generation`** counts reloads of the frame, so a bootstrap prepared for an earlier document is rejected.
- **Channel ordering.** Either side may send first. A message for a channel the other side has not opened yet is buffered (64 per channel, oldest dropped on overflow) and delivered in order to the first subscriber once it opens the channel; at most 16 unopened channel names hold state per peer, and further unknown names are dropped. `openChannel` after a close returns a fresh transport. Still set `requestTimeoutMs`: nothing else bounds a request to a peer that never appears.
- **Encoding.** Only JSON crosses the boundary: a peer always receives `JSON.parse(JSON.stringify(message))`. By default (`encoding: 'structured-clone'`) a MessagePort transport or hub JSON-clones each message and posts the copy, which the browser then copies again. `createMessagePortChannelHub(port, { encoding: 'json-text' })` (and the same option of `createMessagePortInspectorTransport`) posts the message's JSON text instead, about twice as fast for a large message such as a Blueprint snapshot, with the same result. Every hub and transport reads both encodings, whichever it sends with, but a peer from a release before 0.6 cannot read `json-text`: turn it on when both sides are built from 0.6 or later, for example when the host page and the frame are one application. With the default encoding, a message that itself equals a JSON text envelope (`type` `@deviltea/widget-inspector/json-text`) is read as one and decoded, as a message that equals the transport's close envelope closes it; `json-text` always wraps the message, so it delivers exactly the round trip. A JSON text that does not parse is dropped, like any other malformed message from the peer.

## Client API

`createInspectorClient(transport, { requestTimeoutMs? })` returns:

- `handshake()` negotiates the protocol minor and resolves the Agent's `capabilities` (`methods` and `events` available in the negotiated version; anything not listed answers `unknown-method`).
- `request(method, params)` resolves the typed result or rejects with `InspectorClientError`.
- `on(event, listener)` and `subscribe(listener)` return unsubscribe functions; a throwing listener does not affect the others.
- `close()` / `dispose()` (the same function) reject pending requests with `disconnected` and close the transport.

`InspectorClientError.code` is one of `invalid-message`, `unsupported-version`, `unknown-method`, `invalid-params`, `runtime-not-found`, `widget-not-found`, `member-not-found`, `event-not-found`, `disconnected`, `subscription-limit`, `runtime-disposed`, `internal-error`, the client-only `timeout`, or `unknown-error` for a code a newer Agent sends (the peer's code is in `peerCode`, its message preserved).

A `WidgetRef` is `{ runtimeId, nodeId }`: `runtime.list` gives each Runtime's `runtimeId` and `rootNodeId`, and `blueprint.getSnapshot` lists every node with its `nodeId`, `widgetId` and `widgetType`; `inspect.hitTest` and the `inspect.hovered` / `inspect.selected` events carry ready-made refs. `runtime.subscribeMember` / `runtime.subscribeEvent` return a `subscriptionId` that later `runtime.memberChanged` / `runtime.eventOccurred` events carry; release it with the matching unsubscribe request. The Agent releases everything when it is disposed or the transport closes.

**Method members.** `runtime.getWidgetSnapshot` lists one `{ type: 'method', name, diagnostics }` member per Method after the State and Property members, in declaration order; `runtime.subscribeMember` accepts `{ type: 'method', name }`, answers with the current snapshot and later sends `runtime.memberChanged` with the latest one. `diagnostics` is the Method's current diagnostic snapshot (Core `RuntimeMethod.getDiagnostics()`): the diagnostics of its latest invocation that returned a result, projected field by field into `InspectorRuntimeDiagnostic` (`code`, `message`, `location`, `path`, `reason`, the encoded `details`, `dependency`, `related`, `cause`, and for a rejected call the encoded `args`, for a failed call the encoded `result`, within `valueLimits`). It is empty before an invocation has returned and after one that succeeded, and an invocation that threw leaves it unchanged, so it is a current fact and not a call log: every failing call notifies, including a repeat of the same failure, the first success after a failure notifies with `[]`, and changes made inside one Runtime call (a Method that invokes other Methods) arrive as one message with the final snapshot. A Method that is not declared answers `member-not-found`, and Method subscriptions count against `maxSubscriptions`. The Agent reads the facts through Core's public `RuntimeMethod.getDiagnostics()` / `subscribeDiagnostics()` and never invokes a Method.

## Lifecycle

The Agent subscribes to Runtime disposal (`runtime.subscribeDisposal()`). Once the peer has sent the Agent any request, the peer is told inside the `runtime.dispose()` call, not at its next request: the Agent sends one `runtime.disposed` event at that moment, releases its subscriptions and clears its highlight overlay, `runtime.list` stops listing the Runtime, and requests addressed to it, plus `inspect.hitTest`, `inspect.enable` and `highlight.clear`, answer `runtime-disposed` (releasing calls such as `runtime.unsubscribe*` and `inspect.disable` stay answerable). Inspect mode, if enabled, then stops emitting `inspect.hovered` / `inspect.selected` and stops suppressing the page's own pointer and click activation, until the peer disables it. A peer that has sent a request but not completed the handshake is told inside `runtime.dispose()` too, at the Agent's highest minor, like any other event. A peer the Agent has not heard from yet (for example one that attaches after the Runtime was disposed, since a transport may drop messages nobody is subscribed to) is told on its first request instead, before the Agent emits another event and, for a handshake, before the minor is negotiated; if it never sends one, the Agent announces when it is disposed. An event that cannot be delivered (a closed or throwing transport) is dropped and never reaches the `runtime.dispose()` caller. An Agent created on a Runtime that is already disposed cannot subscribe, so it announces on its first request in the same way. Disposing the Agent while the transport stays open sends the same event with `reason: 'agent-disposed'`; a Runtime disposed after its Agent causes no send. Dispose the Agent when you dispose the Runtime: the Runtime's disposal does not release the Agent's transport subscription, DOM listeners or highlight overlay.

## Inspect anchors

A renderer marks its DOM for a Widget with `inspectAnchorAttributes({ widgetId, widgetType })` from `/anchor`.

- An anchor is any renderer-owned element carrying both attributes. Several elements may mark one Widget, and each contributes a rect to `rects[]` in document order. No wrapper element is required.
- The innermost resolvable anchor wins hit-testing.
- Anchors live and die with the renderer's DOM. There is no register or cleanup API.
- Anchors carry identity only. They never carry Runtime or root identity: the Agent binds one Runtime to one root and resolves the attributes against Core inspection, so stale values resolve to no target.

[`@deviltea/widget-vue`](./widget-vue) deliberately stamps no DOM attributes or directives. A Vue renderer projects `useWidget()` identity through `inspectAnchorAttributes` itself.

## Highlight, geometry and subscription cap

The highlight is drawn by the Agent in its own ShadowRoot overlay attached to the inspected document, from geometry rects. The Agent never mutates renderer elements, and a renderer re-render does not clear the highlight.

Rects and points use the `preview-viewport` coordinate space: CSS pixels relative to the top-left of the inspected document's viewport (the frame's viewport when the Agent runs in an iframe), as `getClientRects()` reports them. Document-wide geometry observation starts on the first geometry, hit-test, inspect or highlight use. `visibility` is `visible`, `clipped`, `hidden` (no anchor currently has a rect, which also covers "no anchor element exists") or `missing`.

`createInspectorAgent({ maxSubscriptions })` optionally bounds live Runtime subscriptions. There is no default limit; `subscription-limit` is returned only when a cap is configured.

## Value encoding limits

Runtime values and event arguments are encoded as bounded, accessor-safe `InspectableValue`s. Defaults, overridable through the Agent's `valueLimits` option: `maxDepth` 4 (container nesting), `maxEntries` 50 (per array or object; objects keep their smallest keys in sorted order), `maxStringLength` 500 (string values and object keys; a cut key sets `keyTruncated: true`), and `maxNodes` 1000 (total encoded values per value; once spent, remaining entries are left out and their container reports `truncated: true`). Truncation is always explicit. The `details` a plugin reports with a diagnostic (a JSON value in Core) are encoded the same way and within the same limits, for Blueprint diagnostics as well as Runtime ones; a diagnostic without details has no `details` field. The Blueprint snapshot carries no config schema or description: a node reports `capabilities.config` for the presence of a config declaration, and an Event member is just `{ type: 'event', name }`. A plugin's prose is on `plugin.docs` and its JSON Schema is inferred from its types; neither is in the protocol.

## Security model

- **Port possession is the only authentication.** Whoever holds the transport can issue every request; the bootstrap checks only decide who receives the port.
- **A peer can read** the full Blueprint structure, every State value, every Property result and diagnostic, every Method's latest diagnostics (including the arguments of a rejected call and the value a failed call returned) and every event argument of the inspected Runtime, within the limits above. There is no redaction hook: do not attach an Agent to a Runtime holding secrets you would not show the Inspector's user.
- **A peer cannot** mutate State, invoke Methods, evaluate code, or reach Runtime, Blueprint or DOM objects: only JSON DTOs cross the boundary.
- **The Runtime is read-only; the page is not untouched.** While Inspect mode is enabled the Agent installs capture-phase `pointerdown`, `pointerup` and `click` handlers on the inspected root that stop activation of anchored elements, a capture-phase Escape `keydown` handler on the document, and a fixed overlay element in the inspected document. Renderer elements are never modified.
- Any failure while handling a request answers `internal-error` for that request and the Agent keeps serving. The peer never sees the cause; the Agent reports the original exception in its own realm with a queued rethrow (`queueMicrotask(() => { throw error })`), so it surfaces as an uncaught error in the host. A subscribe request whose success response cannot be sent is rolled back, leaving no subscription under an id the peer never learned.

## Known limitations

- **Single DOM root.** Anchors are only read inside the one `dom.root`; Teleport/portal content is not inspectable and its clicks are not suppressed in Inspect mode.
- **`hidden` is ambiguous**: it covers both "no layout rect" and "no anchor element".
- **Opaque class instances.** `Date`, `Map`, `Set`, `Error` and other class instances encode as `{ type: 'opaque', kind: 'class-instance' }`.
- **Method diagnostics are read through tracked Core calls.** The inspection facades behind State and Property subscriptions run their listeners with no active subscriber, but a Method's public `getDiagnostics()` reads a signal and `subscribeDiagnostics()` creates a reactive effect. If a request is handled synchronously (the in-process transport delivers inside the sender's call) from inside a reactive effect that shares Core's alien-signals instance, `runtime.getWidgetSnapshot` subscribes that effect to the Method diagnostics, and a Method `runtime.subscribeMember` made there is parented to that effect and disposed when it re-runs: no further `runtime.memberChanged` arrives for it, although it still counts toward `maxSubscriptions`. Send requests from outside such effects; the MessagePort transport delivers asynchronously and is not affected. Core is unchanged by decision, and the Agent cannot untrack from outside Core.
- **Not provided:** State diagnostics on the wire (a rejected `state.set()`), Method invocation facts (every call with its arguments and result, successes included), a redaction hook, new value kinds, multiple DOM roots, and any kind of mutation.

The private [Widget Lab](../lab/){target="_self"} consumes only these public subpaths for its Inspect mode.
