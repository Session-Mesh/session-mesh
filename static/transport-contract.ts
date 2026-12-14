// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Transport contract, version 1: the interface through which the UI (static/app.js and the bundles
// it injects a `request` into) reaches the mesh. The local adapter in static/app.js
// (localRequest, localOpenTerminal) is the default; a different adapter lets a test or another
// client integration drive the same UI. tests/transport-ratchet.test.ts keeps every request and
// terminal socket of static/ behind that adapter.
//
// MeshUI.start({transport}) (static/app.js) takes an adapter, runs checkTransport on it once and keeps
// the frozen copy it returns for the page's life; without one the local adapter is used. An adapter needs a
// storagePrefix other than the local mesh's "mesh": start() rejects it with TransportUnavailableError, so that
// it never rewrites the local mesh's pins. The rejection comes after checkTransport has read the adapter's
// properties (a getter among them runs), and before any call to the adapter's methods and any effect. checkTransport
// reads each property, `capabilities` and its fields included, once: every later decision reads what was
// checked, and a value the adapter changes afterwards (or a getter that answers differently) has no
// effect. Under another adapter than the local one, nothing the listing, the sessions or the documents
// give is kept in this browser's storage or history (static/page-persistence.ts).
// The UI calls open() before any effect, shows that the transport is unavailable when open() rejects or
// onUnavailable fires, and calls dispose() last when the page is disposed, even when an
// earlier step of the disposal throws (it calls onUnavailable's return value first, when that is a
// function). The handles of its terminals are disposed before that dispose() call.
//
// Terminals: the UI opens one channel per attachment with openTerminal and keeps binding checks, replay
// handling and input acknowledgment itself; the channel carries frames. After a close, the UI decides
// whether to open another channel, through the same adapter: it retries "closed" and "restarting" with a
// backoff, and stops on "unavailable" and "disposed". A send that throws leaves acknowledged input
// uncertain, and the UI never resends it by itself. An adapter calls no event during openTerminal itself;
// one that does is not lost: the UI delivers it, in order, once openTerminal has returned.
// An adapter may declare capabilities.terminalMode = "output-only". This applies to every terminal in
// that transport: the UI still opens channels, renders replay/history and live output, and reconnects,
// but sends no input, paste, input-acknowledgment, lease, or resize frames. TerminalOpen carries
// mode: "output-only" and rows/cols are display hints only; the adapter must not resize its PTY from them.
// In that mode the UI issues no command when a channel opens: no size, no mode or size query, no focus
// report; it only renders what the channel gives. A "bound" frame is not needed.
//
// History: by default (capabilities.terminalHistory absent or "first-frame", the local adapter's) the first
// binary frame of a channel is the whole replay of the session's recent output, and later binary frames are
// live output. An adapter may declare terminalHistory = "blocks": it then sends the history as
// zero or more binary frames, in order, followed by the text frame {"t":"history_end"} (exactly that one
// key), sent also when the history is empty or the terminal silent, and only then live output. The UI shows
// the pane as loading history until the marker and as idle after it. It fabricates no frame of its own and
// waits at most HISTORY_END_TIMEOUT_MS (15 s, static/app.js) from the channel's opening: past that, it ends
// the history itself, says that the history may be incomplete (static/i18n: conn.historyIncomplete), and
// shows every later frame as live output; a marker arriving after that is ignored. Under "first-frame" a
// {"t":"history_end"} frame has no meaning. For an interactive adapter the UI holds human input
// throughout the replay and releases it only after the history marker (or timeout).
//
// What the browser loads from the page's origin under any adapter: the application's own code, which
// does not change while the page lives and carries no session content. That is the page, the scripts,
// style sheets and icons static/index.html names, the interface catalogues (/static/i18n/*.json), and
// the modules the page imports after start: /static/projects.js, /static/work-view.js and
// /static/flow-view.js. Their URLs carry at most the client version (`?v=`) and, for an import, an
// attempt number; never a session name, path or other session data. Everything else goes through
// `request`, or is refused when the adapter does not carry it: data, documents, API calls, and any
// page that carries session content, such as /static/board.html. tests/transport-requests-browser.test.ts
// holds the list of these modules and fails on any other load from the page's origin.
//
// Limits of v1: documents in frames (web, board and demo panes, /view), new tabs and downloads are
// loaded by the browser itself, not through `request`. They go to the page's origin under
// `documents: "same-origin"`; an adapter that cannot serve them declares `documents: "unsupported"`.
// What the browser does for such a load and an adapter cannot provide through `request`: a document
// rebuilt from a response (a blob: URL or srcdoc) does not get it, and a later mode that rebuilds
// documents would have to supply each point itself:
// - the response headers that confine the document: its Content-Security-Policy with its `sandbox`
//   directive, and `X-Content-Type-Options: nosniff`;
// - the Sec-Fetch-Dest the browser sets for each load, from which /view chooses between the viewer
//   page and the file's bytes (see RequestDestination);
// - relative links and resources (the image or style sheet next to a Markdown or HTML file), which
//   the browser resolves under the document's capability prefix and loads itself;
// - the origin checks: the page's `frame-src 'self'` and the frame history and message listeners of
//   static/app.js, which accept only the page's origin;
// - a new tab ("open in new tab", Ctrl/Cmd-click on a path) and a download from a document, which the
//   browser loads from the URL with no script of the page in between.
// Under "unsupported" the UI shows the message transport.documentsUnsupported (static/i18n) in place of
// each of these: the web, board and demo panes and the Projects document panel show it and set no frame
// source, and a new tab, Ctrl/Cmd-click or a reload is refused with it. Requests that describe a
// document (POST /api/view) still go through `request`. /view itself is unchanged by the mode.
//
// Under "request" (off unless an adapter declares it; the local adapter keeps "same-origin") the UI reads a
// document's bytes through `request` and shows them in an isolated frame (static/transport-documents.ts): a
// srcdoc frame with an empty sandbox attribute (no script, no same-origin access to the page), its own
// Content-Security-Policy that allows inline style only, no src, and no capability URL in its document. It
// supplies the points above itself, or refuses them:
// - confinement: the sandbox attribute and the frame's policy; the page's policy applies to the frame too;
// - the view: the UI asks for the view it shows with a query flag, never through Sec-Fetch-Dest: a Markdown
//   file's source (`?raw`, rendered and sanitized in the page by the viewer's parser and sanitizer, loaded
//   from /viewlib/marked.min.js and /viewlib/purify.min.js on the page's origin: application code that
//   carries no session data), an HTML file with `?static` (no script), any other UTF-8 text file, SVG
//   included, with `?raw` (shown as text); an image, a PDF, binary content or a folder is refused with a
//   message;
// - relative links and resources: not followed. A srcdoc frame resolves them against the page's address, so
//   the document is written out again from an allowlist of plain HTML elements and attributes, with no URL
//   attribute, no loading element and no live link (a link becomes text), and the frame says so; images
//   are not shown (the page's policy refuses data: images, and a sandboxed frame cannot read the page's blob: URLs);
// - the origin checks: the frame posts nothing (it runs no script), so the page's frame history and message
//   listeners, which accept only the page's origin, ignore it;
// - a new tab and a download: refused with the message transport.documentsInPane, as are the Projects
//   document panel (transport.documentsUnsupported) and the whiteboard and interactive demo scenes, which
//   run scripts (transport.documentNeedsScripts). A static demo scene is shown.
// What an adapter declaring "request" must carry through `request`, besides the API calls: GET of the
// /view/<capability>/<path> URLs /api/view returns, with the flags `raw`, `static` and the destination
// "empty", and GET of /demo-scene/... with the destination "iframe"; each body streamed, every status and
// header unchanged. The UI reads at most 4 MiB of a document (DOCUMENT_MAX_BYTES, counted on the stream)
// and refuses a larger one with a message; a reload or a watched file's change reads it again.
//
// The UI handles each mode it knows and reads any other as "unsupported" (static/app.js, documentMode). The
// push service worker (static/sw.js) is local only (`push`). In v1 the transport carries
// bytes only: it adds no size limit, no cache and no fallback of its own; a later version may add an
// encrypted client cache.
//
// Versioning: the values below are those of v1. A later version may add fields, document modes or
// destinations; the meaning of the v1 values does not change, so a v1 adapter stays valid.

export const MESH_TRANSPORT_VERSION = 1 as const;

/** A stable session identity used by the optional `/api/sessions` transport metadata. */
export interface SessionIncarnation {
  readonly name: string;
  readonly created: number;
}

/** Whether a transport listing covers its whole catalogue or one named subset. */
export type SessionListingCoverage =
  | { readonly kind: "complete" }
  | { readonly kind: "scoped"; readonly scope: string };

/**
 * Optional `transport_session_listing` field in a `/api/sessions` JSON response. A scoped response
 * contains the full current set for that scope; omissions from it are scope exits, not session ends.
 * Explicit revocations identify incarnations whose access ended, even if a stale row is also present.
 * The UI treats responses without this field as legacy complete listings.
 */
export interface TransportSessionListingMetadata {
  readonly version: 1;
  readonly coverage: SessionListingCoverage;
  readonly revoked?: readonly SessionIncarnation[];
}

export {parseTransportSessionListing, reconcileSessionListing} from "./transport-session-listing.ts";
export {parseSourceSnapshot, reconcileSourceSnapshots} from "./source-bound-session.ts";
export type {SourceSession, SourceSnapshot, SourceObservation, SourceReconciliation} from "./source-bound-session.ts";

/**
 * How frame documents, new tabs and downloads are served. v1 values: "same-origin" (the browser loads
 * them from the page's origin), "unsupported" (the adapter cannot serve them) and "request" (the UI reads
 * them through `request` into an isolated frame; new tabs and downloads are refused). The set may grow in
 * a later version; checkTransport accepts the modes the running UI knows and rejects any other.
 */
export type DocumentMode = "same-origin" | "unsupported" | "request";

export interface TransportCapabilities {
  /** How document frames, new tabs and downloads are served (see the limits above). */
  readonly documents: DocumentMode;
  /** Whether the service worker and Web Push are offered. */
  readonly push: boolean;
  /** Terminal input policy for every terminal opened through this transport. */
  readonly terminalMode?: TerminalMode;
  /** How each terminal channel delivers the session's history (see History above); "first-frame" when absent. */
  readonly terminalHistory?: TerminalHistory;
  /** False when this transport cannot take PTY size ownership from another client. Defaults to true. */
  readonly terminalSizeTakeover?: boolean;
}

/** Whether terminal channels accept UI input or expose output only. */
export type TerminalMode = "interactive" | "output-only";

/** "first-frame": the first binary frame is the whole history. "blocks": binary history frames, then
 * HISTORY_END_FRAME, then live output. */
export type TerminalHistory = "first-frame" | "blocks";

/** The end-of-history marker of a "blocks" channel: a text frame, sent once, after the last history block. */
export const HISTORY_END_FRAME = '{"t":"history_end"}';

/** v1 input acknowledgment binds a client id; v2 binds a slot and generation (static/pane-actions.ts). */
export type TerminalInputAck =
  | { readonly version: 1; readonly created: number; readonly id: string }
  | {
      readonly version: 2; readonly mode: "new" | "resume"; readonly created: number;
      readonly slot?: number; readonly generation?: number; readonly actorNonce?: string;
    };

export interface TerminalOpen {
  readonly name: string;
  readonly rows: number;
  readonly cols: number;
  /** The session incarnation the socket must bind to, or null for an unconditional attach. */
  readonly created: number | null;
  readonly inputAck: TerminalInputAck | null;
  /** Present for an output-only transport; dimensions are hints and must not resize its PTY. */
  readonly mode?: "output-only";
}

/**
 * Why a channel closed. "closed": either end closed it, and the UI may open another; "restarting": the
 * server is restarting (the local socket's close code 1012), and the UI may open another; "unavailable":
 * the transport is gone, and the UI opens none; "disposed": dispose() closed it before returning.
 */
export type TerminalCloseReason = "closed" | "restarting" | "unavailable" | "disposed";

export interface TerminalCloseInfo {
  /** False when the channel never opened: the UI reads this as a refused attachment. */
  readonly opened: boolean;
  /** The close code, when the channel has one (a WebSocket's); informational. */
  readonly code: number;
  readonly reason: TerminalCloseReason;
}

export interface TerminalEvents {
  opened(): void;
  /** Every server frame, once, in arrival order, never coalesced or split. */
  frame(data: string | ArrayBuffer): void;
  /** Fires exactly once, and never after the adapter's dispose() returned. */
  closed(info: TerminalCloseInfo): void;
}

export type TerminalState = "connecting" | "open" | "closing" | "closed";

export interface TerminalChannel {
  readonly state: TerminalState;
  /** Throws unless open. Returning means queued locally, not delivered to the terminal. */
  send(frame: string | Uint8Array): void;
  close(): void;
}

/**
 * What a request is for, as the Sec-Fetch-Dest request header names it: each value is the header value
 * a browser sends for that kind of load, and an adapter that is not the page's own fetch sends it to
 * the server as Sec-Fetch-Dest, unchanged. The /view routes (view.py and ocaml/view/view_render.ml)
 * choose part of their response from it:
 * - "empty" (the default when the field is absent): a request read by script; a /view URL returns the
 *   file's bytes, except as stated below for every destination.
 * - "document": a top-level page load (a new tab); a /view URL returns the viewer page of a source file
 *   or a diff (or of a rendered type's source, with `?source`), and a local HTML file its bytes unchanged.
 * - "iframe", "frame": a load into a frame (the document pane); as "document", and a GET of a local HTML
 *   file without a Range header also gets the history bridge that drives the pane's Previous button.
 * - "style", "script", "image", "font", "audio", "video", "track", "manifest", "object", "embed",
 *   "worker", "sharedworker", "serviceworker", "json": subresources; a /view URL returns the file's bytes
 *   (the style sheet or script of an HTML report, for example).
 * For every destination: Markdown up to 4 MiB returns the rendered page unless the URL has `?raw`
 * (with `?raw`, or larger, its bytes as plain text); an HTML or SVG file up to 8 MiB with `?static`
 * returns its bytes under a policy that runs no script, never with the history bridge.
 * An adapter always sends the header, "empty" included: the server reads a missing Sec-Fetch-Dest as
 * "document". The local adapter ignores the field, because the browser sets Sec-Fetch-Dest itself.
 * v1 values; a later version may add other Sec-Fetch-Dest values.
 */
export type RequestDestination = (typeof REQUEST_DESTINATIONS)[number];

/** The v1 values of RequestDestination, in the order documented above. */
export const REQUEST_DESTINATIONS = Object.freeze([
  "empty", "document", "iframe", "frame", "style", "script", "image", "font", "audio", "video", "track",
  "manifest", "object", "embed", "worker", "sharedworker", "serviceworker", "json",
] as const);

/**
 * The request options. Binding: method, headers, body, signal, redirect: "error" (a 3xx rejects),
 * destination. Advisory: cache, credentials, mode, referrerPolicy (authentication is the adapter's).
 *
 * Bodies: a string, a Blob or File, a Uint8Array, or a ReadableStream<Uint8Array> read as the adapter
 * sends it, so a large body is never held whole. The contract sets no size limit: limits belong to the
 * caller (the bounded readers of the Projects view, for example) and to the server.
 */
export interface TransportRequestInit extends RequestInit {
  destination?: RequestDestination;
}

/**
 * Response headers an adapter returns unchanged when the server sent them (others pass through as well).
 * The UI reads Content-Type and X-Mesh-Frame-Sandbox; the policy and cache validators keep their meaning
 * for documents and conditional requests.
 */
export const RESPONSE_HEADERS = Object.freeze([
  "content-type", "content-length", "content-disposition", "content-security-policy", "x-mesh-frame-sandbox",
  "x-content-type-options", "cache-control", "etag", "last-modified", "vary",
] as const);

export interface MeshTransport {
  readonly version: typeof MESH_TRANSPORT_VERSION;
  readonly capabilities: TransportCapabilities;
  /** Resolves when usable; a rejection leaves the UI unavailable. */
  open(): Promise<void>;
  /**
   * fetch-shaped. `input` is a path or an absolute URL on the page's origin.
   * - The response is a standard Response: every status and header unchanged, and the body as a
   *   ReadableStream that the adapter fills as the reader pulls (backpressure), never buffered whole.
   * - `signal` aborts the request, before the response or while its body is read: the promise or the
   *   read rejects with a DOMException named "AbortError", and the adapter stops the transfer.
   * - Failures reject and are never turned into an HTTP status, because the UI reads a 4xx as a refusal
   *   and a 5xx as uncertain: AbortError, TransportNetworkError (a TypeError, as fetch rejects) and
   *   TransportUnavailableError. transportErrorKind classifies them.
   * - Fail closed: once unavailable or disposed, every request rejects. An adapter never falls back to
   *   another path (such as the page's own fetch), and the UI never retries through another adapter.
   * - No cache in v1: an adapter keeps no response beyond the request that asked for it. A later
   *   version may add an encrypted client cache.
   */
  request(input: string, init?: TransportRequestInit): Promise<Response>;
  /** Carries frames only; it never reconnects, resends, or creates or drops acknowledgments. */
  openTerminal(spec: TerminalOpen, events: TerminalEvents): TerminalChannel;
  /** Fires once; afterwards request rejects and channels close with reason "unavailable". */
  onUnavailable(listener: (reason: string) => void): () => void;
  dispose(): void;
}

/** The rejection of a request made after dispose() or once the transport is unavailable. */
export class TransportUnavailableError extends Error {
  constructor(message = "transport unavailable", options?: {cause?: unknown}) {
    super(message, options);
    this.name = "TransportUnavailableError";
  }
}

/** A network failure: the request may or may not have reached the server. A TypeError, as fetch rejects. */
export class TransportNetworkError extends TypeError {
  constructor(message = "transport network failure") {
    super(message);
    this.name = "TransportNetworkError";
  }
}

export type TransportErrorKind = "aborted" | "network" | "unavailable" | "other";

/** Classifies a request rejection. A plain TypeError (the local adapter's fetch) is a network failure. */
export function transportErrorKind(error: unknown): TransportErrorKind {
  if (error instanceof TransportUnavailableError) return "unavailable";
  if (typeof error === "object" && error !== null && (error as {name?: unknown}).name === "AbortError") return "aborted";
  if (error instanceof TypeError) return "network";
  return "other";
}

const METHODS = ["open", "request", "openTerminal", "onUnavailable", "dispose"] as const;
const DOCUMENT_MODES: readonly string[] = ["same-origin", "unsupported", "request"];
const TERMINAL_MODES: readonly string[] = ["interactive", "output-only"];
const TERMINAL_HISTORIES: readonly string[] = ["first-frame", "blocks"];

/**
 * Checks a v1 transport: the version, the capabilities with the values listed above, and the methods.
 * Later versions may accept more values; a value unknown to this UI is rejected, never ignored.
 * Each property of `value` (and of its capabilities) is read once: the result is a frozen copy of what was
 * checked, whose capabilities a getter or a later change of `value` cannot alter, and whose methods call
 * the ones read with `value` as `this`. Throws a TypeError whose message names the first mismatch as a
 * code (transport-invalid:<field>): a programming error, never displayed.
 */
export function checkTransport(value: unknown): MeshTransport {
  if (typeof value !== "object" || value === null) throw new TypeError("transport-invalid:object");
  const candidate = value as Record<string, unknown>;
  const version = candidate.version;
  if (version !== MESH_TRANSPORT_VERSION) throw new TypeError(`transport-invalid:version=${String(version)}`);
  const capabilities = candidate.capabilities as Record<string, unknown> | null | undefined;
  if (typeof capabilities !== "object" || capabilities === null) throw new TypeError("transport-invalid:capabilities");
  const documents = capabilities.documents, push = capabilities.push, terminalMode = capabilities.terminalMode,
    terminalHistory = capabilities.terminalHistory, terminalSizeTakeover = capabilities.terminalSizeTakeover;
  if (typeof documents !== "string" || !DOCUMENT_MODES.includes(documents)) {
    throw new TypeError("transport-invalid:capabilities.documents");
  }
  if (typeof push !== "boolean") throw new TypeError("transport-invalid:capabilities.push");
  if (terminalMode !== undefined && (typeof terminalMode !== "string" || !TERMINAL_MODES.includes(terminalMode)))
    throw new TypeError("transport-invalid:capabilities.terminalMode");
  if (terminalHistory !== undefined && (typeof terminalHistory !== "string" || !TERMINAL_HISTORIES.includes(terminalHistory)))
    throw new TypeError("transport-invalid:capabilities.terminalHistory");
  if (terminalSizeTakeover !== undefined && typeof terminalSizeTakeover !== "boolean")
    throw new TypeError("transport-invalid:capabilities.terminalSizeTakeover");
  const methods = new Map<string, (...args: unknown[]) => unknown>();
  for (const method of METHODS) {
    const read = candidate[method];
    if (typeof read !== "function") throw new TypeError(`transport-invalid:${method}`);
    methods.set(method, read as (...args: unknown[]) => unknown);
  }
  const call = (method: string) => (...args: unknown[]) => methods.get(method)!.apply(value, args);
  return Object.freeze({
    version, capabilities: Object.freeze({documents: documents as TransportCapabilities["documents"], push,
      ...(terminalMode === undefined ? {} : {terminalMode: terminalMode as TerminalMode}),
      ...(terminalHistory === undefined ? {} : {terminalHistory: terminalHistory as TerminalHistory}),
      ...(terminalSizeTakeover === undefined ? {} : {terminalSizeTakeover: terminalSizeTakeover as boolean})}),
    open: call("open"), request: call("request"), openTerminal: call("openTerminal"),
    onUnavailable: call("onUnavailable"), dispose: call("dispose"),
  }) as MeshTransport;
}
