# Transport adapter

The web interface reaches the mesh through one interface, the transport adapter: every request,
every terminal connection and every document goes through it or is refused. The default adapter
is the local one, which talks to the page's own origin; nothing needs to be configured for it.
This page is for someone who writes another adapter (to drive the interface in a test, or to
integrate another client): what the interface guarantees, what an adapter must do, what an
adapter cannot do in version 1, and which test checks each of these points.

The authoritative types and their comments are in
[`static/transport-contract.ts`](../static/transport-contract.ts). This page summarises them and
does not replace them; where the two differ, the source is right and this page is out of date.

For an already associated remote source that provides session requests and terminal frames,
[`createReadOnlyRemoteTransport`](../static/readonly-remote-transport.ts) supplies the version 1
output-only adapter. It refuses request bodies and methods other than GET, exposes no terminal
input, and requires an exact session incarnation. The source remains responsible for peer
verification, authorization, scope, frame ordering and outage closure. The browser test uses an
injected `MessageChannel` to prove that a received marker renders on desktop and phone while a
separate local Mesh page remains usable after the remote source becomes unavailable. That fixture
is not a network protocol or a test of a real runner connection.

The Account page has an opt-in registration discovery view. A trusted same-document account host
must emit `mesh-login-ready` with a `detail.readDiscovery(signal)` function after authentication,
and `mesh-login-ended` whenever that browser session ends. The host function owns the authenticated
`POST /discovery` request and CSRF; the Mesh UI only parses its response. The ending event clears
rendered runner IDs and aborts in-flight discovery. Registrations do not imply presence, association
or remote terminal authority. The local entry emits neither event and makes no discovery request.
A host that cannot provide both lifecycle events and the narrow read capability must leave the
view inactive.

## Experimental output-only runner

For a managed connection, `answerPinnedRunnerOffer` in
`static/runner-offer-answer.ts` accepts a runner-created SDP offer in the browser.
The caller supplies the runner's SHA-256 DTLS fingerprint from an independent
trusted pairing record; it must never derive that pin from the received SDP.
The helper compares the pin before `setRemoteDescription`, refuses candidates
embedded in the offer, and returns a candidate-free answer. The authenticated
signaling path must carry candidates separately and bind the offer, answer and
candidates to the same authorized connection. This helper does not authorize a
runner, exchange signaling messages, or enable terminal input. The runner must
independently verify the browser's answer fingerprint against its own trusted
pairing record before setting its remote description.

The bundled `mesh-readonly-runner` command is a manual runner-side producer for one exact PTY
session incarnation. It is not connected to the Account workspace, does not associate identities,
and does not provide a signaling service or browser adapter. An operator must provide the runner
certificate and key, the browser's SHA-256 certificate fingerprint, the runner fingerprint to the
browser, and a way to exchange SDP. The two fingerprints are configured separately from SDP. The runner checks the offer's SHA-256
fingerprint before its `setRemoteDescription`; a missing, malformed, unsupported, conflicting or
mismatched fingerprint refuses the connection. A browser integration MUST check the answer's
fingerprint against the independently provisioned runner pin before its own `setRemoteDescription`.
The Chromium test fixture demonstrates that browser-side check; this change does not ship a browser
integration.

Managed runner configuration may also set `allowedPrivateCidrs` to an array of at most 16 aligned
RFC 1918 IPv4 or IPv6 ULA CIDRs, for example `10.20.0.0/16` or `fd12:3456::/48`. Omit it to
reject loopback, private, link-local and multicast ICE destinations. The allowlist cannot enable
loopback or link-local destinations. Remote signaling is limited to 32 ICE candidates per
connection.

In product mode, the authenticated `/accept` response supplies the paired browser's SHA-256 pin.
An optional configured `remoteFingerprint` must match it. Lab mode may continue using a static
`remoteFingerprint` with the legacy `{ "status": "accepted" }` response. If neither source provides
a pin, or both pins differ, the runner closes before applying the answer SDP. Without a configured
`remoteFingerprint`, the runner trusts the coordinator to supply the intended browser pin.

Create a config file with these fields:

```json
{
  "version": 1,
  "name": "session-name",
  "created": 1234567890.125,
  "socketPath": "/absolute/path/to/ptyhost.sock",
  "localFingerprint": "00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00",
  "remoteFingerprint": "11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11",
  "certificatePath": "runner-cert.pem",
  "privateKeyPath": "runner-key.pem"
}
```

Replace the example identity values with the exact session name and numeric `created` value from
the runner's session listing and with the operator-provisioned fingerprints. Certificate paths are
relative to the config file; `socketPath` is absolute. The local certificate's SHA-256 fingerprint
must match `localFingerprint`. Optional `iceServers` can be supplied in Werift's `RTCIceServer` shape
when the network requires STUN or TURN.

Run `mesh-readonly-runner --config FILE`. It reads one JSON offer line from stdin and writes one
JSON answer line to stdout. Those control streams carry SDP only. The runner opens the PTY host's
read-only `observe` operation with exactly `name` and `created`; a stale or missing incarnation is
refused. History and live terminal bytes travel on the WebRTC data channel. The runner sends no
terminal input, resize, acknowledgement or request, and closes if the browser sends a data-channel
message or the peer disconnects. Output is split into bounded 16 KiB channel messages, with the
existing `history_end` marker after the replay. Treat this direct-channel framing as provisional;
this command does not define a versioned network protocol. `mesh-readonly-runner` is included in
the Linux and macOS bundles and uses their bundled Node runtime.

For a managed connection, launch `mesh-readonly-runner --managed` and send one JSON object on
standard input. It accepts `version: 1`, the HTTPS `url`, an in-memory runner `bearer`, the exact
`runnerId` and `registrationId`, `socketPath`, both
independently provisioned `localFingerprint` and `remoteFingerprint` values, and the runner's
`certificatePath` and `privateKeyPath`. `iceServers` and an exact `allowedSessions` scope are optional.
The runner waits for an invitation
addressed to that registration, accepts it once, and exchanges the bounded version 1 offer,
answer, and ICE messages through the coordinator. It then opens the same read-only PTY observation
channel described below. Its bearer is never accepted in command-line arguments. A supervisor must
provide the certificate and approve the browser fingerprint before launch when independent peer
verification is required. A configured `remoteFingerprint` checks the coordinator's `/accept` value;
without it, the authenticated coordinator is the trust source for that browser fingerprint. The
browser must verify the runner certificate against its separately provisioned pin.

Managed `--managed` connections use a version 2 direct-channel protocol. The runner reads the
local PTY host inventory, reduces each item to its exact `{name, created}` identity, and filters it
through the supervisor-provided `allowedSessions` list. A missing or empty scope exposes no
sessions. The bounded inventory frame is `{v:2,t:"inventory",sessions:[...]}` (at most 256
identities and 64 KiB); the browser may send exactly one `{v:2,t:"select",name,created}` identity
from that list. Before attaching, the runner re-reads the local inventory and confirms the same
incarnation is still present and allowed. It then streams only binary PTY output, followed by
`{"v":2,"t":"history_end"}`. Other browser data-channel messages close the channel and never
reach the PTY. The signaling service handles runner and registration identifiers only; session
names and creation times remain on the pinned direct channel. The manual `--config` mode retains
its original output-only framing.

The separately paired `--managed-v1` runner has an experimental interactive option. It is off
unless its configuration explicitly sets `interactiveV1: true`; existing managed and local modes
stay output-only. After signed pairing, `pairing_ready`, exact session selection, and the normal
history stream, the browser may send one version 3 `interactive_request` for that same `{name,
created}`. Unless a local owner grant matches the signed approval (see [managed runner](managed-runner-launch.md)), the operator must approve a second, short-lived command on the runner's controlling
terminal. This prompt shows the selected session incarnation and the observed browser certificate
fingerprint. Pairing approval alone never grants input or resize. Closing the channel, stopping
the runner, or denying the prompt prevents an interactive attachment.

An approved connection opens a separate native `attach_if` writer with acknowledged input v2;
the output observer remains separate. `input` carries a positive signed 32-bit sequence and 1 to
8192 bytes in canonical base64url. The runner sends `input_ack` only after the PTY host answers
its `I` frame; an ACK means the host accepted the bytes, not that the program processed them.
`resize` accepts rows and columns from 2 to 1000 and claims size only when free or already owned
by this writer. Its `resize_ack` follows a request-correlated native host reply. Size notifications
describe the current state but cannot acknowledge a particular resize; a fenced or refused request
receives `accepted: false`.
The browser must keep at most one control request in flight. A lost ACK is uncertain: it must
not automatically replay input. Input and resize use separate sequences starting at 1. A rejected
input keeps its sequence for a later explicit attempt; a rejected resize consumes its sequence.
Neither operation is replayed automatically after a missing ACK. This provisional direct channel does not yet expose the full
Mesh UI API or claim interactive `MeshTransport` support.

## Starting the interface with an adapter

The page loads `static/app.js`, which defines `globalThis.MeshUI`. The local mesh's entry script,
[`static/local-entry.js`](../static/local-entry.js), calls `MeshUI.startLocalMesh()`. Another
integration replaces that script with its own, which calls `MeshUI.start`:

```js
const started = MeshUI.start({
  transport: myAdapter,        // a MeshTransport, version 1
  storagePrefix: "my-client",  // required for any adapter but the local one
  unauthenticated: () => {},   // called on a 401; null for none
});
started.then(({refresh, dispose}) => { /* the first listing attempt is over */ },
             (error) => { /* TransportUnavailableError, its cause is what the adapter threw */ });
```

| Option | Meaning |
|---|---|
| `transport` | The adapter. `start` runs `checkTransport` on it once and keeps the frozen copy it returns for the page's life. Left out, the local adapter is used. |
| `storagePrefix` | The namespace of this browser's saved state: 1 to 64 characters among `A-Z a-z 0-9 _ -`. The local mesh uses `"mesh"`. Any other adapter must give its own prefix: left out or `"mesh"`, `start` rejects, so that the adapter never rewrites the local mesh's pinned sessions. |
| `unauthenticated` | Called when the mesh answers 401. The local mesh's default leaves for `/login`; another adapter's default does nothing. `null` turns the hook off. |

Any other option, or a value of the wrong type, throws a `TypeError` at once: a programming
error, never shown to the user. A transport that fails `checkTransport` throws a `TypeError` whose
message is a code such as `transport-invalid:capabilities.documents`.

`start` returns a promise that resolves to `{refresh, dispose}` once the first session listing
attempt is over, whether it succeeded or not: when that attempt fails (an HTTP 500, for one), a retry
is scheduled and `start` resolves all the same, so its resolution does not prove that sessions were
loaded. It rejects with `TransportUnavailableError` when `open()` rejects, when the adapter reports
itself unavailable during startup, or when the storage prefix is missing as above. The interface
then shows that the transport is unavailable and sends nothing. It never falls back to another
adapter.

## What an adapter implements

```ts
interface MeshTransport {
  readonly version: 1;
  readonly capabilities: {
    documents: "same-origin" | "unsupported" | "request";
    push: boolean;
    terminalMode?: "interactive" | "output-only";
    terminalHistory?: "first-frame" | "blocks";   // "blocks" only with "output-only"
  };
  open(): Promise<void>;
  request(input: string, init?: TransportRequestInit): Promise<Response>;
  openTerminal(spec: TerminalOpen, events: TerminalEvents): TerminalChannel;
  onUnavailable(listener: (reason: string) => void): () => void;
  dispose(): void;
}
```

`checkTransport` reads each property once, `capabilities` and its fields included. A value the
adapter changes afterwards, or a getter that answers differently on a second read, has no effect.

### Lifecycle

1. The interface first subscribes with `onUnavailable`, once. The listener fires at most once;
   afterwards every `request` rejects and every terminal channel closes with the reason
   `"unavailable"`. An adapter must accept the subscription before `open()`: when `onUnavailable`
   throws, or reports the adapter unavailable, `open()` is not called and the page is unavailable.
2. It then calls `open()`, before any other effect. Until `open()` resolves, nothing is requested and
   no terminal is opened. A rejection leaves the page unavailable.
3. When the page is disposed, the interface first disposes its terminal handles, then calls the
   function `onUnavailable` returned, then `dispose()`. `dispose()` is called last, even when an
   earlier step of the disposal throws or `onUnavailable` returned something other than a function.

### Requests

`request` has the shape of `fetch`. `input` is a path, or an absolute URL on the page's origin.

- The answer is a standard `Response`: every status and header unchanged
  (`RESPONSE_HEADERS` lists those the interface reads), and the body a `ReadableStream` filled as
  the reader pulls, never buffered whole.
- Request bodies are a string, a `Blob` or `File`, a `Uint8Array`, or a `ReadableStream` sent as it
  is read.
- `signal` aborts the request, before the response or while its body is read; the promise or the
  read rejects with a `DOMException` named `"AbortError"`, and the adapter stops the transfer.
- `redirect: "error"` is binding: a 3xx rejects.
- `destination` is what the request is for, as the browser's `Sec-Fetch-Dest` header names it.
  An adapter that is not the page's own `fetch` sends it to the server as `Sec-Fetch-Dest`, `"empty"`
  included, because the server reads a missing header as `"document"`. The `/view` routes choose
  between a viewer page and a file's bytes from it.
- A failure rejects and is never turned into an HTTP status, because the interface reads a 4xx as a
  refusal and a 5xx as an uncertain outcome. The rejections are `AbortError`,
  `TransportNetworkError` (a `TypeError`, as `fetch` rejects) and `TransportUnavailableError`;
  `transportErrorKind` classifies them.
- Once unavailable or disposed, every request rejects. An adapter never falls back to another path,
  such as the page's own `fetch`.
- The contract sets no size limit and no cache: limits belong to the caller and the server, and an
  adapter keeps no response beyond the request that asked for it.

### Terminal channel

The interface opens one channel per attachment with `openTerminal(spec, events)`. The `spec`
carries the session name, its geometry (`rows`, `cols`), the session incarnation to bind to
(`created`, or `null`) and the input acknowledgment state (`inputAck`, version 1 or 2). The
interface keeps the binding checks, replay handling and input acknowledgment; the channel only
carries frames.

| Member | Contract |
|---|---|
| `events.opened()` | The channel is open. |
| `events.frame(data)` | Every server frame, text or binary, once, in arrival order, never coalesced or split. |
| `events.closed({opened, code, reason})` | Fires exactly once, and never after the adapter's `dispose()` returned. `opened: false` means the channel never opened; the interface reads it as a refused attachment. |
| `channel.state` | `"connecting"`, `"open"`, `"closing"` or `"closed"`. |
| `channel.send(frame)` | Throws unless open. Returning means queued locally, not delivered. |
| `channel.close()` | Closes the channel; `closed` follows. |

An adapter calls no event during `openTerminal` itself. One that does is not lost: the interface
delivers it, in order, once `openTerminal` has returned.

The close reason decides what the interface does next. The adapter never reconnects, resends, or
creates or drops acknowledgments on its own.

| Reason | Meaning | The interface |
|---|---|---|
| `"closed"` | Either end closed the channel. | Opens another channel through the same adapter, with a backoff. |
| `"restarting"` | The server is restarting (close code 1012 on the local socket). | Opens another, with a backoff, and notes the restart. |
| `"unavailable"` | The transport is gone. | Opens none. |
| `"disposed"` | `dispose()` closed the channel before returning. | Nothing. |

A `send` that throws leaves acknowledged input uncertain. The interface never resends that input
by itself after a reconnection.

### Output-only terminals and history in blocks

An adapter that declares `terminalMode: "output-only"` gets read-only terminals: the interface
opens channels, shows the history and live output, and reconnects, but sends no frame on them. When
a channel opens it issues no command: no size, no mode or size query, no focus report. `spec.mode`
is `"output-only"`, and `rows` and `cols` are display hints that must not resize the PTY. The
adapter does not need to send a `bound` frame.

`capabilities.terminalHistory` says how a channel delivers the session's history:

| Value | The channel sends | The interface |
|---|---|---|
| `"first-frame"` (also when absent; the local adapter) | The whole history as its first binary frame, then live output. | Treats the first binary frame as the history. |
| `"blocks"` (only with `"output-only"`) | Zero or more binary frames of history, in order, then the text frame `{"t":"history_end"}` (`HISTORY_END_FRAME`), also when the history is empty or the terminal silent, then live output. | Shows "loading history…" until the marker, then the pane as connected and idle. |

The interface creates no frame of its own. Under `"blocks"` it waits at most 15 seconds from the
channel's opening (`HISTORY_END_TIMEOUT_MS` in `static/app.js`) for the marker. Past that it ends
the history itself, shows "history may be incomplete; showing live output" as a plain status, and
shows every later frame as live output; a marker arriving after that is ignored. A channel that
closes during the history drops it, and the next channel starts its own. `checkTransport` rejects
`"blocks"` without `"output-only"`, because an interactive pane releases held input at the first
frame.

| Behaviour | Checked by |
|---|---|
| 0, 1 and N blocks, with and without live output, end at the marker | `tests/transport-terminal.test.ts` › output-only history in 0, 1 and N blocks, with and without live output, ends at the marker |
| A marker that never comes ends at the bound; later frames are live | `tests/transport-terminal.test.ts` › a blocks channel whose marker never comes ends its history at the bound and keeps live output<br>`tests/transport-terminal-browser.test.ts` › output-only history whose marker never comes ends at the bound, live output kept |
| A silent terminal | `tests/transport-terminal.test.ts` › a silent blocks channel stays loading until the bound, then shows an empty, idle terminal |
| A close during the history | `tests/transport-terminal.test.ts` › a close during the history drops it, and the next channel loads its own |
| The default first-frame history is unchanged | `tests/transport-terminal.test.ts` › without blocks, the first binary frame is the whole history and a history_end frame means nothing |
| No command at open and no input path sends, on desktop and phone | `tests/transport-terminal-browser.test.ts` › output-only history in blocks: loading until the marker, idle after, nothing sent |

### Document modes

Frames, new tabs and downloads are loaded by the browser, not by a script, so a request wrapper
does not see that traffic. `capabilities.documents` says how an adapter handles them.

| Mode | Panes (file, whiteboard, demo) | New tab, Ctrl/Cmd-click, download | What the adapter must carry |
|---|---|---|---|
| `"same-origin"` | The browser loads the frame from the page's origin, as the local mesh does. | Loaded from the page's origin. | Nothing beyond requests: the browser reaches the origin itself. |
| `"unsupported"` | Show the message `transport.documentsUnsupported` and set no frame source. The Projects document panel and the pane's reload do the same. | Refused with that message. | Nothing. `POST /api/view`, which describes a document, still goes through `request`. |
| `"request"` | The interface reads the document through `request` and shows it in a `srcdoc` frame with an empty sandbox (no script, no access to the page) and its own Content-Security-Policy that allows inline style only. Markdown is rendered and sanitized in the page; HTML is shown without its scripts; other UTF-8 text, SVG included, as text. Images, PDFs, binary files, the whiteboard and interactive demo scenes are refused with a message; a static demo scene is shown. | Refused with `transport.documentsInPane`. | `GET` of the `/view/<capability>/<path>` URLs that `/api/view` returns, with the query flags `raw` and `static` and the destination `"empty"`; `GET` of `/demo-scene/...` with the destination `"iframe"`. Each body streamed, every status and header unchanged. |

In `"request"` mode the frame's document is written out again from an allowlist of plain HTML
elements and attributes: no URL attribute, no loading element and no live link (a link becomes
text). Relative links and images are therefore not followed, and the frame says so.

The interface reads any mode it does not know as `"unsupported"`. `/view` itself does not change
with the mode.

### Push

`capabilities.push` says whether the interface registers the push service worker (`/sw.js`) and
offers Web Push. That worker is the local mesh's and talks to the page's origin directly, outside
the adapter: an adapter that does not carry it declares `push: false`. The interface then
registers no worker and offers no push, even if the adapter changes its capabilities later.

## Bounds

| Bound | Value | Where |
|---|---|---|
| Document read in `"request"` mode | 4 MiB, counted on the stream and on a declared `Content-Length`; a larger document is refused with a message | `DOCUMENT_MAX_BYTES`, [`static/transport-documents.ts`](../static/transport-documents.ts) |
| Request and response bodies | No limit from the contract; callers bound what they read | `static/transport-contract.ts` |
| `storagePrefix` | 1 to 64 characters among `A-Z a-z 0-9 _ -`; not `"mesh"` under another adapter | `start`, [`static/app.js`](../static/app.js) |
| Saved state | Under another adapter, nothing from the listing, the sessions or the documents is kept in browser storage, the URL or its history; pins keep only `{agent, id}` | [`static/page-persistence.ts`](../static/page-persistence.ts) |

## What an adapter cannot do in version 1

The browser does some things for a document it loads itself that a document rebuilt from a
`request` response (a `blob:` URL or `srcdoc`) does not get. Each row names the limit, what the
interface does about it, and the test that checks that behaviour. Test names are those of
`node:test`; in the browser tests, each test runs once per layout (desktop 1000×700, phone 390×800
with touch), and the layout prefix (`desktop: `, `phone: `) is left out here.
`tests/transport-docs.test.ts` fails when a test named here no longer exists.

| Limit | What the interface does | Checked by |
|---|---|---|
| The response headers that confine a document (its Content-Security-Policy, the `sandbox` directive, `nosniff`) are lost when a document is rebuilt from a response. | `"request"` mode supplies its own: an empty sandbox attribute and a frame policy that allows inline style only. | `tests/transport-documents.test.ts` › the frame gets every sandbox restriction and a policy that allows inline style only<br>`tests/transport-documents-browser.test.ts` › documents are read through the adapter into a sandboxed srcdoc frame, and nothing loads from the origin |
| The browser's `Sec-Fetch-Dest`, from which `/view` chooses between the viewer page and the file's bytes, is not set by a script. | The adapter sends `destination` as `Sec-Fetch-Dest`; `"request"` mode asks for each view with a query flag. | `tests/transport-contract.test.ts` › request destinations are Sec-Fetch-Dest values covering what the /view routes distinguish<br>`tests/transport-documents.test.ts` › each file gets the view it is shown with, read through the adapter as GET with no redirect |
| Relative links and resources (the image next to a Markdown file) resolve only in a document the browser loads from its capability URL. | `"same-origin"` keeps them; `"request"` mode does not follow them, and no URL stays live in the frame. | `tests/transport-documents-browser.test.ts` › a Markdown file with a relative image and link loads in its pane<br>`tests/transport-documents-browser.test.ts` › mutation XSS: the frame has no live URL, and a Ctrl, Shift or middle click on a link's text opens nothing |
| The origin checks (`frame-src 'self'`, the frame history and message listeners) accept only the page's origin. | Documents are never served from another origin in version 1. Under `"unsupported"`, nothing is loaded from the page's origin either. | `tests/transport-documents-browser.test.ts` › every document entry point shows the message and loads nothing from the page's origin<br>`tests/transport-documents-browser.test.ts` › under "same-origin" the same entry points load their frames from the page's origin |
| A new tab, a Ctrl/Cmd-click on a path and a download are loaded by the browser with no script in between. | Refused with a message under `"unsupported"` and `"request"`. | `tests/transport-requests-browser.test.ts` › update notes, the Projects document panel and new tabs load nothing from the page's origin<br>`tests/transport-requests-browser.test.ts` › a Projects text link to the page's own origin stays text when documents are unsupported |
| The application's own code (the page, its scripts and style sheets, the interface catalogues, the Projects, work and flow modules) is loaded from the page's origin, not through `request`. | These URLs carry at most the client version and an attempt number, never session data; any other load from the origin fails the test. | `tests/transport-requests-browser.test.ts` › the origin allow-list names application code only<br>`tests/transport-requests-browser.test.ts` › the Projects and flow modules load from the page's origin as application code |
| A few files of `static/` reach the network outside the adapter: the interface catalogues, the push worker and the whiteboard's own document. | Each is listed with its reason; any other `fetch` or socket fails the test. | `tests/transport-ratchet.test.ts` › no request or socket outside the local adapter and the allow-list<br>`tests/transport-ratchet.test.ts` › no raw terminal socket use outside the local adapter |
| The push service worker talks to the page's origin outside the adapter. | Under `push: false`, no worker is registered and no push is offered, even when the adapter changes its capabilities later. | `tests/transport-requests-browser.test.ts` › capabilities changed by the adapter after start open nothing from the page's origin |
| A document larger than 4 MiB is not shown in `"request"` mode. | It is refused with a message; the bound is counted on the stream. | `tests/transport-documents.test.ts` › the bound is counted on the stream and on a declared length<br>`tests/transport-documents.test.ts` › refusals: scripts, binary content, an oversize body and a failed request |
| Browser storage is shared with the local mesh on the same origin. | Another adapter needs its own `storagePrefix` and keeps no session data in storage or the URL. | `tests/transport-requests-browser.test.ts` › another adapter with the storage prefix … is refused and leaves the local pins unchanged<br>`tests/transport-requests-browser.test.ts` › nothing from the listing, sessions or documents is kept in the browser or the URL; pins use the storage prefix |
| An unavailable adapter is not replaced by another path. | The page shows that the transport is unavailable, sends nothing, and stops polling. | `tests/transport-requests-browser.test.ts` › an adapter that cannot open leaves the page unavailable and sends nothing<br>`tests/transport-requests-browser.test.ts` › onUnavailable after start shows the banner, disposes the adapter and stops polling<br>`tests/transport-terminal.test.ts` › unavailable stops the retries, whether the channel or onUnavailable comes first<br>`tests/transport-terminal.test.ts` › after an unavailable close, no attachment starts even before onUnavailable |
| A terminal send whose outcome is unknown cannot be confirmed by the interface. | The input stays uncertain and is not resent after a reconnection. | `tests/transport-terminal.test.ts` › a send that throws leaves the input uncertain, and the reconnection resends nothing |

## Checking an adapter

The conformance suite drives the real interface with an in-memory adapter,
[`tests/helpers/test-transport.ts`](../tests/helpers/test-transport.ts). It is the reference for
the contract: it records every request with its body bytes, answers from routes, can refuse to
open, fail or hold a request, become unavailable, and acts as the far end of each terminal
channel. Read it next to the contract when writing an adapter.

| File | Kind | What it checks |
|---|---|---|
| `tests/transport-contract.test.ts` | Node | `checkTransport`, the error classes, destinations and response headers |
| `tests/transport-session-listing.test.ts` | Node | Complete, scoped and revoked session-listing identities |
| `tests/transport-ratchet.test.ts` | Node | No request or socket in `static/` outside the adapter and its allow-list |
| `tests/transport-terminal.test.ts` | Node (`node:vm`) | Terminal frames, acknowledgments, reconnection, close reasons, disposal, history in blocks, the local adapter |
| `tests/transport-documents.test.ts` | Node | The `"request"` mode's frame, views, bound and refusals |
| `tests/transport-requests-browser.test.ts` | Browser | Startup, requests, storage, unavailability and disposal, on desktop and phone |
| `tests/transport-terminal-browser.test.ts` | Browser | Attach, type and reconnect through an adapter; output-only terminals and history in blocks; on desktop and phone |
| `tests/transport-documents-browser.test.ts` | Browser | The three document modes, on desktop and phone |
| `tests/transport-docs.test.ts` | Node | Every test this page names exists |

Run them one file at a time, in English (the browser tests compare English interface text):

```sh
node --experimental-strip-types --test tests/transport-contract.test.ts
LANG=C.UTF-8 LANGUAGE=en node --experimental-strip-types --test tests/transport-requests-browser.test.ts
```

The browser tests need a Chromium (see [development.md](development.md#test-tools-on-a-fresh-machine))
and are skipped without one: check that the output reports them as passed, not skipped.

The browser tests serve the real `static/index.html` with their own entry script in place of
`static/local-entry.js`. That script builds the test adapter and calls
`MeshUI.start({transport, storagePrefix, unauthenticated})`; production code has no test hook. To
run the interface on another adapter, follow the same pattern: an entry script that builds the
adapter and calls `MeshUI.start`. The suite itself always runs on the test adapter; it checks the
interface's side of the contract, and the adapter's side is the contract above.

## Versioning

The values on this page are those of version 1 (`MESH_TRANSPORT_VERSION`). A later version may
add fields, document modes, history deliveries or destinations; the meaning of the version 1 values does not change,
so a version 1 adapter stays valid. `checkTransport` rejects a value the running interface does
not know, rather than ignore it.
