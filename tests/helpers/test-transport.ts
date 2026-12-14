// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// An in-memory transport adapter (static/transport-contract.ts) for tests: it records every request with
// its body bytes, answers from routes the test gives, and can refuse to open, fail a request, hold one
// until it is aborted, or become unavailable. Each terminal channel it opens is a TestTerminal the test
// drives as the far end: it opens it, sends it frames, closes it, and reads what the UI sent. It never
// reaches the network.
//
// It runs in the page: the browser tests bundle this file with esbuild and serve it as a script that
// defines globalThis.MeshTestTransport. Error classes come from the page's own contract
// (MeshPaneActions.transport), so the UI's instanceof checks see the same classes. Node tests import it
// (tests/transport-terminal.test.ts) for its terminals.
import type {MeshTransport, TerminalChannel, TerminalCloseReason, TerminalEvents, TerminalOpen, TerminalState,
  TransportRequestInit} from '../../static/transport-contract.ts';

export interface RecordedRequest {
  input: string;
  path: string;
  method: string;
  headers: Record<string, string>;
  bodyKind: 'none' | 'string' | 'blob' | 'bytes' | 'stream' | 'other';
  /** The body's bytes, as numbers so that the record crosses page.evaluate unchanged. */
  body: number[] | null;
  redirect: string | null;
  destination: string | null;
  outcome: 'pending' | 'response' | 'aborted' | 'network' | 'unavailable' | 'redirect';
  status: number | null;
}

/** One terminal channel the UI opened, driven by the test as the far end. */
export interface TestTerminal {
  readonly spec: TerminalOpen;
  readonly channel: TerminalChannel;
  /** What the UI sent, in order: text frames as strings, binary frames as byte arrays. */
  readonly sent: (string | number[])[];
  /** Every event the channel gave the UI, in order ("opened", "frame", "closed <reason>"). */
  readonly given: string[];
  readonly state: TerminalState;
  /** A frame for which this returns true makes send throw and is not recorded: a send whose outcome the
   * UI cannot know. */
  failSend: ((frame: string | Uint8Array) => boolean) | null;
  /** The far end accepts the channel. */
  open(): void;
  /** One server frame: a string is a text frame, bytes are a binary frame (an ArrayBuffer for the UI). */
  frame(data: string | number[] | Uint8Array): void;
  /** The end-of-history marker of a "blocks" channel (HISTORY_END_FRAME). */
  historyEnd(): void;
  /** The far end closes the channel. */
  close(reason?: TerminalCloseReason, code?: number): void;
}

/** What a route answers: a Response, a network failure, or a promise (a held request never settles). */
export type RouteAnswer = Response | {network: true} | Promise<Response | {network: true}>;
export type Route = (request: RecordedRequest) => RouteAnswer;

export interface TestTransportOptions {
  documents?: 'same-origin' | 'unsupported' | 'request';
  push?: boolean;
  terminalMode?: 'interactive' | 'output-only';
  /** "blocks": the test sends history frames, then historyEnd() (static/transport-contract.ts, History). */
  terminalHistory?: 'first-frame' | 'blocks';
  terminalSizeTakeover?: boolean;
  /** open() rejects: the UI must stay unavailable and send nothing. */
  openFails?: boolean;
  /** open() stays pending until the test calls releaseOpen(): nothing may happen before. */
  openHeld?: boolean;
  /** onUnavailable calls the listener before it returns (the far end was already gone). */
  unavailableOnSubscribe?: boolean;
  /** A request for this path reports the adapter unavailable before request() returns, then is refused. */
  unavailableOnRequest?: string;
  /** onUnavailable throws (an adapter that breaks the contract): the UI must fail closed. */
  subscribeThrows?: boolean;
  /** capabilities is a plain object the test may change after start (the UI must not read it again). */
  mutableCapabilities?: boolean;
  /** capabilities and its fields are getters: the first read of each gives the declared values, every later read
   * same-origin and push (an adapter that answers differently each time; the UI must read each once). */
  capabilityGetters?: boolean;
  /** onUnavailable returns this instead of its unsubscribe function (an adapter that breaks the contract). */
  subscriptionHandle?: unknown;
  /** By path name; a missing route answers 404. */
  routes?: Record<string, Route>;
  /** Called with each terminal the UI opens, after openTerminal has returned. */
  onTerminal?: (terminal: TestTerminal) => void;
}

interface PageContract {
  TransportUnavailableError: new (message?: string) => Error;
  TransportNetworkError: new (message?: string) => TypeError;
}
const contract = (): PageContract =>
  (globalThis as unknown as {MeshPaneActions: {transport: PageContract}}).MeshPaneActions.transport;
const abortError = () => new DOMException('The operation was aborted.', 'AbortError');

/** A response whose body arrives in the given chunks, one per read (a stream, never one buffer). */
export function chunked(chunks: Uint8Array[], init: ResponseInit = {}): Response {
  let index = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks[index++];
      if (chunk) controller.enqueue(chunk); else controller.close();
    },
  });
  return new Response(body, init);
}

async function bodyBytes(body: unknown): Promise<[RecordedRequest['bodyKind'], number[] | null]> {
  if (body === undefined || body === null) return ['none', null];
  if (typeof body === 'string') return ['string', [...new TextEncoder().encode(body)]];
  if (body instanceof Blob) return ['blob', [...new Uint8Array(await body.arrayBuffer())]];
  if (body instanceof Uint8Array) return ['bytes', [...body]];
  if (body instanceof ReadableStream) return ['stream', [...new Uint8Array(await new Response(body).arrayBuffer())]];
  return ['other', null];
}

// The response's body is read through this stream, so that an abort while it is read errors the read.
function abortable(response: Response, signal: AbortSignal | null | undefined): Response {
  if (!signal || !response.body) return response;
  const reader = response.body.getReader();
  let failed = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      signal.addEventListener('abort', () => {
        failed = true;
        controller.error(abortError());
        void reader.cancel().catch(() => {});
      }, {once: true});
    },
    async pull(controller) {
      const part = await reader.read();
      if (failed) return;
      if (part.done) controller.close(); else controller.enqueue(part.value);
    },
    cancel(reason) { return reader.cancel(reason); },
  });
  return new Response(body, {status: response.status, statusText: response.statusText, headers: response.headers});
}

export function createTestTransport(options: TestTransportOptions = {}) {
  const requests: RecordedRequest[] = [];
  const events: string[] = [];
  const listeners = new Set<(reason: string) => void>();
  const pending = new Set<(error: Error) => void>();
  let state: 'new' | 'open' | 'unavailable' | 'disposed' = 'new';
  const routes = options.routes ?? {};
  let releaseOpen = () => {};
  const openGate = options.openHeld ? new Promise<void>(resolve => { releaseOpen = resolve; }) : null;
  const capabilities = {documents: options.documents ?? 'unsupported', push: options.push ?? false,
    ...(options.terminalMode ? {terminalMode: options.terminalMode} : {}),
    ...(options.terminalHistory ? {terminalHistory: options.terminalHistory} : {})};
  if (options.terminalSizeTakeover !== undefined)
    Object.assign(capabilities, {terminalSizeTakeover: options.terminalSizeTakeover});
  const terminals: TestTerminal[] = [];
  const silencers: (() => void)[] = [];   // close a channel with its "disposed" event (dispose)

  // A channel: one event at a time, never during openTerminal; closed fires once, and never after dispose().
  function openTerminal(spec: TerminalOpen, events: TerminalEvents): TerminalChannel {
    let phase: TerminalState = 'connecting', opened = false;
    const sent: TestTerminal['sent'] = [], given: string[] = [];
    const finish = (reason: TerminalCloseReason, code: number) => {
      if (phase === 'closed') return;
      phase = 'closed';
      given.push(`closed ${reason}`);
      events.closed({opened, code, reason});
    };
    const channel: TerminalChannel = {
      get state() { return phase; },
      send(frame) {
        if (phase !== 'open') throw new Error('test terminal: not open');
        if (terminal.failSend?.(frame)) throw new Error('test terminal: send failed');
        sent.push(typeof frame === 'string' ? frame : [...frame]);
      },
      close() {
        if (phase === 'closing' || phase === 'closed') return;
        phase = 'closing';
        queueMicrotask(() => finish('closed', 1000));
      },
    };
    const terminal: TestTerminal = {
      spec, channel, sent, given, failSend: null,
      get state() { return phase; },
      open() {
        if (phase !== 'connecting') throw new Error(`test terminal: open while ${phase}`);
        phase = 'open'; opened = true;
        given.push('opened');
        events.opened();
      },
      frame(data) {
        if (phase !== 'open') throw new Error(`test terminal: frame while ${phase}`);
        given.push('frame');
        events.frame(typeof data === 'string' ? data : new Uint8Array(data).slice().buffer);
      },
      historyEnd() { terminal.frame('{"t":"history_end"}'); },
      close(reason = 'closed', code = reason === 'restarting' ? 1012 : 1006) { finish(reason, code); },
    };
    terminals.push(terminal);
    silencers.push(() => finish('disposed', 1000));
    // A transport that is not open gives a channel that closes without opening.
    if (state !== 'open') queueMicrotask(() => finish('unavailable', 1006));
    // Skipped when the transport or the channel closed before the microtask ran (dispose() in the same turn).
    else if (options.onTerminal) queueMicrotask(() => {
      if (state === 'open' && phase === 'connecting') options.onTerminal!(terminal);
    });
    return channel;
  }

  function becomeUnavailable(reason = 'test', {terminalsFirst = false} = {}) {
    if (state !== 'open' && !(state === 'new' && options.openHeld)) return;
    state = 'unavailable';
    events.push('unavailable');
    const closeTerminals = () => { for (const terminal of terminals) if (terminal.state !== 'closed') terminal.close('unavailable'); };
    if (terminalsFirst) closeTerminals();
    for (const cancel of [...pending]) cancel(new (contract().TransportUnavailableError)());
    for (const listener of [...listeners]) listener(reason);
    if (!terminalsFirst) closeTerminals();
  }

  const transport: MeshTransport = {
    version: 1,
    capabilities: options.mutableCapabilities ? capabilities : Object.freeze(capabilities),
    async open() {
      events.push('open');
      if (openGate) await openGate;
      if (options.openFails) { state = 'unavailable'; throw new Error('open refused by the test'); }
      if (state === 'new') state = 'open';
      events.push('opened');
    },
    async request(input: string, init: TransportRequestInit = {}) {
      if (options.unavailableOnRequest !== undefined && new URL(input, location.href).pathname === options.unavailableOnRequest) {
        becomeUnavailable('gone on request');
      }
      if (state !== 'open') {
        events.push(`refused ${input}`);
        throw new (contract().TransportUnavailableError)();
      }
      const url = new URL(input, location.href);
      if (url.origin !== location.origin) throw new TypeError('not this page\'s origin');
      const [bodyKind, body] = await bodyBytes(init.body);
      const record: RecordedRequest = {
        input, path: url.pathname + url.search, method: (init.method ?? 'GET').toUpperCase(),
        headers: Object.fromEntries(new Headers(init.headers).entries()), bodyKind, body,
        redirect: init.redirect ?? null, destination: init.destination ?? null, outcome: 'pending', status: null,
      };
      requests.push(record);
      const signal = init.signal;
      return new Promise<Response>((resolve, reject) => {
        const fail = (outcome: RecordedRequest['outcome'], error: Error) => {
          if (record.outcome !== 'pending') return;
          record.outcome = outcome;
          pending.delete(cancel);
          reject(error);
        };
        const cancel = (error: Error) => fail('unavailable', error);
        pending.add(cancel);
        if (signal?.aborted) return fail('aborted', abortError());
        signal?.addEventListener('abort', () => fail('aborted', abortError()), {once: true});
        const route = routes[url.pathname] ?? (() => new Response('{}', {status: 404, headers: {'Content-Type': 'application/json'}}));
        Promise.resolve(route(record)).then(answer => {
          if (record.outcome !== 'pending') return;
          if (!(answer instanceof Response)) return fail('network', new (contract().TransportNetworkError)());
          if (init.redirect === 'error' && answer.status >= 300 && answer.status < 400) {
            return fail('redirect', new (contract().TransportNetworkError)('redirect refused'));
          }
          record.outcome = 'response';
          record.status = answer.status;
          pending.delete(cancel);
          resolve(abortable(answer, signal));
        }, error => fail('network', error instanceof Error ? error : new Error(String(error))));
      });
    },
    openTerminal(spec, terminalEvents) {
      events.push('openTerminal');
      return openTerminal(spec, terminalEvents);
    },
    onUnavailable(listener) {
      events.push('subscribe');
      if (options.subscribeThrows) throw new Error('subscribe refused by the test');
      listeners.add(listener);
      if (options.unavailableOnSubscribe) {
        state = 'unavailable';
        events.push('unavailable');
        listener('gone before subscribe returned');
      }
      if ('subscriptionHandle' in options) return options.subscriptionHandle as () => void;
      return () => { events.push('unsubscribe'); listeners.delete(listener); };
    },
    dispose() {
      events.push('dispose');
      state = 'disposed';
      for (const cancel of [...pending]) cancel(new (contract().TransportUnavailableError)());
      // Each open channel closes with its one "disposed" event before dispose() returns; none fires after.
      for (const silence of silencers) try { silence(); } catch (error) { console.error('test transport: closed', error); }
    },
  };

  // Reads of capabilities and its fields, by name (capabilityGetters).
  const reads: Record<string, number> = {};
  if (options.capabilityGetters) {
    const getter = <T>(name: string, first: T, later: T) => () => { reads[name] = (reads[name] ?? 0) + 1; return reads[name] === 1 ? first : later; };
    const fields = (first: typeof capabilities) => {
      const value = {};
      Object.defineProperty(value, 'documents', {get: getter('documents', first.documents, 'same-origin'), enumerable: true});
      Object.defineProperty(value, 'push', {get: getter('push', first.push, true), enumerable: true});
      if (first.terminalMode) Object.defineProperty(value, 'terminalMode', {get: getter('terminalMode', first.terminalMode, 'interactive'), enumerable: true});
      return value;
    };
    Object.defineProperty(transport, 'capabilities', {get: getter('capabilities', fields(capabilities), {documents: 'same-origin', push: true}), enumerable: true});
  }

  return {
    transport,
    requests,
    events,
    reads,
    terminals,
    /** Lets a held open() (openHeld) resolve. */
    releaseOpen: () => releaseOpen(),
    /** The far end is gone: every listener hears it once, later requests reject, and open terminals close
     * with "unavailable" (before the listeners hear it with terminalsFirst). */
    becomeUnavailable,
  };
}

(globalThis as unknown as {MeshTestTransport: unknown}).MeshTestTransport = {createTestTransport, chunked};
