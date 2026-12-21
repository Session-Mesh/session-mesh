// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import type {BrowserRunnerConnection} from './browser-runner-follow.ts';
import type {RunnerResizeResult} from './runner-interactive-v3.ts';
import {TransportUnavailableError, type MeshTransport, type TerminalChannel, type TerminalEvents, type TerminalOpen} from './transport-contract.ts';

const HISTORY_END = '{"t":"history_end"}';
const MAX_BUFFERED_BYTES = 8 * 1024 * 1024 + 64 * 1024;
const MAX_BUFFERED_FRAMES = 1024;
const MAX_QUEUED_CONTROL_BYTES = 128 * 1024;
const MAX_NATIVE_INPUT_BYTES = 8192;
const MAX_QUEUED_CONTROLS = 16;
const HISTORY_TIMEOUT_MS = 15_000;
const encoder = new TextEncoder();
const exact = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const dimension = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 2 && (value as number) <= 1000;

/**
 * Prepares one already proof-verified runner connection for the existing interactive Mesh UI.
 * The page must start only after the separate local control consent succeeds. The underlying
 * DataChannel and exact PTY observation remain the same throughout; no coordinator carries bytes.
 * Requests still require the connection's independently scoped direct provider.
 */
export async function prepareInteractiveRunnerTransport(connection: BrowserRunnerConnection,
  signal: AbortSignal, awaitingControl?: () => void): Promise<MeshTransport> {
  if (!connection.requestInteractive || signal.aborted) throw new TypeError('runner_control_unavailable');
  const session = connection.session;
  const source = connection.transport;
  const lifetime = new AbortController();
  const linked = AbortSignal.any([signal, lifetime.signal]);
  let closed = false, channelClosed = false, historyDone = false, uiAttached = false, opened = false;
  let uiEvents: TerminalEvents | null = null;
  let latestSizeReport: {rows: number; cols: number; owner: 'you' | 'other' | 'none'} | null = null;
  let resizeInFlight = false;
  let sourceChannel: Pick<TerminalChannel, 'state' | 'close'> | null = null;
  let control: Awaited<ReturnType<NonNullable<BrowserRunnerConnection['requestInteractive']>>> | null = null;
  const buffered: (string | ArrayBuffer)[] = [];
  let bufferedBytes = 0;
  let resolveHistory!: () => void, rejectHistory!: (error: Error) => void;
  const history = new Promise<void>((resolve, reject) => {resolveHistory = resolve; rejectHistory = reject;});
  void history.catch(() => {});
  const close = () => {
    if (closed) return;
    closed = true; lifetime.abort();
    try { control?.close(); } catch { /* The owning connection still closes below. */ }
    rejectHistory(new Error('runner_terminal_closed'));
    try { sourceChannel?.close(); } catch { /* The owning connection still closes below. */ }
    try { connection.close(); } catch { /* Closing remains terminal even if the delegate throws. */ }
  };
  const onAbort = () => close();
  linked.addEventListener('abort', onAbort, {once: true});
  const dispatch = (frame: string | ArrayBuffer) => {
    if (closed) return;
    if (uiAttached && uiEvents && opened) {
      try { uiEvents.frame(frame); } catch { close(); }
      return;
    }
    const bytes = typeof frame === 'string' ? encoder.encode(frame).byteLength : frame.byteLength;
    if (buffered.length >= MAX_BUFFERED_FRAMES || bufferedBytes + bytes > MAX_BUFFERED_BYTES) {
      close(); return;
    }
    buffered.push(frame); bufferedBytes += bytes;
  };
  try {
    await source.open();
    if (linked.aborted) throw new Error('runner_terminal_closed');
    sourceChannel = source.openTerminal({name: session.name, created: session.created,
      rows: 24, cols: 80, inputAck: null, mode: 'output-only'}, {
      opened() {},
      frame(frame) {
        if (closed) return;
        dispatch(frame);
        if (frame === HISTORY_END && !historyDone) {historyDone = true; resolveHistory();}
      },
      closed(info) {
        channelClosed = true;
        if (!historyDone) rejectHistory(new Error('runner_terminal_closed'));
        try { if (uiAttached && uiEvents) uiEvents.closed(info); }
        finally { close(); }
      },
    });
    let timer: ReturnType<typeof setTimeout> | null = null;
    await Promise.race([history, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('runner_history_timeout')), HISTORY_TIMEOUT_MS);
    })]).finally(() => {if (timer) clearTimeout(timer);});
    if (closed || channelClosed || linked.aborted) throw new Error('runner_terminal_closed');
    awaitingControl?.();
    control = await connection.requestInteractive(linked);
    if (closed || channelClosed || linked.aborted || control.state !== 'granted') {
      control.close();
      throw new Error('runner_control_unavailable');
    }
    control.setSizeListener?.((size, beforeResizeAck) => {
      if (closed) return;
      // Reports preceding the wire ACK belong before its correlated geometry.
      // Only a report received after that ACK waits for the async UI relay.
      if (!opened || !uiEvents || (resizeInFlight && !beforeResizeAck)) {
        latestSizeReport = size; return;
      }
      try { uiEvents.frame(JSON.stringify({t: 's', ...size})); } catch { close(); }
    });
  } catch (error) { close(); throw error; }

  const requestUpload = connection.requestUpload;
  const requestDocument = connection.requestDocument;
  let disposed = false, capabilityPublished = false, nextInputSeq = 1;
  let pendingSize: {rows: number; cols: number} | null = null;
  const jobs: {bytes: number; run: () => Promise<void>}[] = [];
  let jobBytes = 0, draining = false;
  const schedule = (bytes: number, run: () => Promise<void>) => {
    if (closed || !uiAttached || jobs.length >= MAX_QUEUED_CONTROLS ||
        jobBytes + bytes > MAX_QUEUED_CONTROL_BYTES) throw new Error('runner_control_queue_unavailable');
    jobs.push({bytes, run}); jobBytes += bytes;
    if (draining) return;
    draining = true;
    void (async () => {
      try {
        while (jobs.length && !closed) {
          const job = jobs.shift()!; jobBytes -= job.bytes;
          await job.run();
        }
      } catch { close(); }
      finally { draining = false; }
    })();
  };
  const sendResize = async (rows: number, cols: number) => {
    resizeInFlight = true;
    let actual: RunnerResizeResult;
    try { actual = await control!.resize(rows, cols); }
    catch (error) { resizeInFlight = false; latestSizeReport = null; throw error; }
    if (closed) return;
    uiEvents?.frame(JSON.stringify({t: 's', rows: actual.rows, cols: actual.cols,
      owner: actual.owner}));
    resizeInFlight = false;
    if (latestSizeReport) {
      const size = latestSizeReport; latestSizeReport = null;
      uiEvents?.frame(JSON.stringify({t: 's', ...size}));
    }
  };
  const send = (frame: string | Uint8Array, ackId: string) => {
    if (closed || !opened || !control) throw new Error('runner_terminal_closed');
    if (typeof frame === 'string') {
      if (encoder.encode(frame).byteLength > 1024) throw new TypeError('runner_control_frame_invalid');
      let parsed: unknown;
      try { parsed = JSON.parse(frame); } catch { throw new TypeError('runner_control_frame_invalid'); }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
        throw new TypeError('runner_control_frame_invalid');
      const row = parsed as Record<string, unknown>;
      if (row.t === 'h' && exact(row, ['t', 'client_id', 'dirty']) &&
          typeof row.client_id === 'string' && row.client_id.length >= 1 && row.client_id.length <= 256 &&
          !/[\u0000-\u001f\u007f-\u009f]/.test(row.client_id) &&
          typeof row.dirty === 'boolean') return; // One DTLS channel owns the sole native writer actor.
      if (row.t === 'r' && exact(row, ['t', 'rows', 'cols']) &&
          dimension(row.rows) && dimension(row.cols)) {
        const rows = row.rows, cols = row.cols;
        // The page can send an initial claim from opened() before its bound frame is delivered.
        if (!uiEvents) { pendingSize = {rows, cols}; return; }
        schedule(frame.length, () => sendResize(rows, cols));
        return;
      }
      if (row.t === 'r' && exact(row, ['t', 'rows', 'cols', 'size']) &&
          row.size === 'keep' && dimension(row.rows) && dimension(row.cols)) {
        // A remote owner cannot be redrawn through our claim-only native lease.
        // Keep must never be turned into a claim or close the verified channel.
        return;
      }
      throw new TypeError('runner_control_frame_invalid');
    }
    if (!capabilityPublished || !(frame instanceof Uint8Array) || frame.byteLength < 5 || frame.byteLength > 65_540)
      throw new TypeError('runner_input_frame_invalid');
    const data = frame.slice();
    const seq = new DataView(data.buffer, data.byteOffset, 4).getInt32(0, false);
    if (seq !== nextInputSeq || seq < 1) throw new TypeError('runner_input_sequence_invalid');
    schedule(data.byteLength, async () => {
      let accepted = true;
      for (let offset = 4; offset < data.byteLength; offset += MAX_NATIVE_INPUT_BYTES) {
        if (!await control!.input(data.subarray(offset, Math.min(offset + MAX_NATIVE_INPUT_BYTES, data.byteLength)))) {
          accepted = false; break;
        }
      }
      // Earlier chunks may have reached the native PTY. Closing leaves MeshUI's
      // retained input uncertain; a false ACK for the whole UI frame would lie.
      if (!accepted) throw new Error('runner_input_uncertain');
      uiEvents?.frame(JSON.stringify({t: 'input_ack', created: session.created, id: ackId,
        seq, input_ack: true}));
    });
    nextInputSeq++;
  };
  return {
    version: 1,
    capabilities: Object.freeze({documents: requestDocument ? 'request' as const : 'unsupported' as const, push: false,
      terminalMode: 'interactive', terminalHistory: 'blocks', terminalSizeTakeover: false}),
    async open() { if (closed || disposed) throw new Error('runner_terminal_closed'); },
    request(input, init) {
      if (closed || disposed) return Promise.reject(new TransportUnavailableError());
      if (input === '/api/upload' || input.startsWith('/api/upload?')) {
        if (!requestUpload || control.state !== 'granted' || linked.aborted)
          return Promise.resolve(new Response(null, {status: 403}));
        return requestUpload(input, init);
      }
      if (input === '/api/view' || input.startsWith('/view/')) {
        if (!requestDocument || control.state !== 'granted' || linked.aborted)
          return Promise.resolve(new Response(null, {status: 403}));
        return requestDocument(input, init);
      }
      return source.request(input, init);
    },
    openTerminal(spec, events) {
      if (closed || disposed || uiAttached || spec.mode !== undefined || spec.name !== session.name ||
          spec.created !== session.created || spec.inputAck?.version !== 1 ||
          spec.inputAck.created !== session.created || !spec.inputAck.id)
        throw new TypeError('runner_terminal_scope_invalid');
      const ackId = spec.inputAck.id;
      uiAttached = true;
      // The owning source may close before the queued opened() callback runs.
      // Keep that closure observable by MeshUI without opening a dead channel.
      uiEvents = events;
      queueMicrotask(() => {
        if (closed) return;
        try {
          opened = true;
          events.opened();
          if (closed) return;
          // History reaches the page before input becomes visible, even though consent has passed.
          events.frame(JSON.stringify({t: 'bound', name: session.name, created: session.created}));
          for (const frame of buffered) {
            if (closed) break;
            events.frame(frame);
          }
          buffered.length = 0; bufferedBytes = 0;
          if (closed) return;
          capabilityPublished = true;
          events.frame(JSON.stringify({t: 'input_capability', created: session.created,
            id: ackId, supported: true}));
          if (latestSizeReport) {
            events.frame(JSON.stringify({t: 's', ...latestSizeReport}));
            latestSizeReport = null;
          }
          if (pendingSize) {
            const {rows, cols} = pendingSize; pendingSize = null;
            schedule(64, () => sendResize(rows, cols));
          }
        } catch { close(); }
      });
      return {get state() { return closed ? 'closed' as const : opened ? 'open' as const : 'connecting' as const; },
        send(frame) {send(frame, ackId);}, close};
    },
    onUnavailable(listener) {return source.onUnavailable(listener);},
    dispose() {if (disposed) return; disposed = true; close();},
  };
}
