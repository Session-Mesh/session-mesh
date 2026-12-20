// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import type {ReadOnlyRemoteSource} from './readonly-remote-transport.ts';
import {HISTORY_END_FRAME} from './transport-contract.ts';
import type {TerminalEvents, TerminalOpen, TransportRequestInit} from './transport-contract.ts';

type Display = Readonly<{label: string; folder: string; project: string; directory: string;
  pinned: boolean; agent: string; rank: number}>;
export type ExactRunnerSession = Readonly<{name: string; created: number; display?: Display}>;
export type RunnerSessionChooser = (sessions: readonly ExactRunnerSession[], signal: AbortSignal) =>
  Promise<ExactRunnerSession | null>;
export type RunnerOutputProtocol = Readonly<{
  protocol: 'inventory-v2'; chooseSession: RunnerSessionChooser; signal: AbortSignal;
}> | Readonly<{
  protocol: 'legacy-exact'; session: ExactRunnerSession;
}>;
export type ScopedRunnerRequest = (input: string, init?: TransportRequestInit) => Promise<Response>;

/** Only the data-channel operations consumed by the output protocol. */
export type RunnerOutputChannel = {
  readonly ordered: boolean;
  readonly maxRetransmits: number | null;
  readonly maxPacketLifeTime: number | null;
  readonly label: string;
  readonly readyState: RTCDataChannelState;
  binaryType: BinaryType;
  send(data: string): void;
  close(): void;
  addEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
  addEventListener(type: 'close' | 'error', listener: (event: Event) => void): void;
  removeEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
};

const MAX_QUEUED_BYTES = 8 * 1024 * 1024 + 64 * 1024;
const MAX_FRAME_BYTES = 64 * 1024;
const HISTORY_END_V2 = '{"v":2,"t":"history_end"}';
const MAX_INVENTORY_SESSIONS = 256;
const utf8Bytes = (value: string) => new TextEncoder().encode(value).byteLength;
export const isExactRunnerSession = (value: unknown): value is ExactRunnerSession => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return Object.keys(row).length === 2 && Object.hasOwn(row, 'name') && Object.hasOwn(row, 'created') &&
    typeof row.name === 'string' && utf8Bytes(row.name) > 0 && utf8Bytes(row.name) <= 128 &&
    !row.name.includes('\u0000') && Number.isFinite(row.created) &&
    (row.created as number) > 0;
};
const parseInventory = (value: string): readonly ExactRunnerSession[] => {
  if (utf8Bytes(value) > MAX_FRAME_BYTES) throw new TypeError('runner_inventory_too_large');
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { throw new TypeError('runner_inventory_invalid'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new TypeError('runner_inventory_invalid');
  const envelope = parsed as Record<string, unknown>;
  const rich = envelope.v === 3 && envelope.t === 'workspace';
  const display = envelope.display;
  if ((rich ? Object.keys(envelope).length !== 4 || !Array.isArray(display) ||
        !Array.isArray(envelope.sessions) || display.length !== envelope.sessions.length
      : Object.keys(envelope).length !== 3 || envelope.v !== 2 || envelope.t !== 'inventory') ||
      !Array.isArray(envelope.sessions) || envelope.sessions.length > MAX_INVENTORY_SESSIONS)
    throw new TypeError('runner_inventory_invalid');
  const sessions: ExactRunnerSession[] = [], seen = new Set<string>();
  for (const candidate of envelope.sessions) {
    if (!isExactRunnerSession(candidate)) throw new TypeError('runner_inventory_invalid');
    const key = JSON.stringify([candidate.name, candidate.created]);
    if (seen.has(key)) throw new TypeError('runner_inventory_duplicate');
    const d = rich && Array.isArray(display) ? display[sessions.length] : null;
    if (d !== null && (!d || typeof d !== 'object' || Object.keys(d).length !== 7 ||
        typeof d.pinned !== 'boolean' || !Number.isSafeInteger(d.rank) ||
        !['label','folder','directory','project','agent'].every(k => typeof d[k] === 'string' &&
          utf8Bytes(d[k]) <= 256 && !/[\x00-\x1f\x7f]/.test(d[k])))) throw new TypeError('runner_inventory_invalid');
    seen.add(key);
    sessions.push({name: candidate.name, created: candidate.created, ...(d ? {display: d} : {})});
  }
  return sessions;
};

/** One pinned, ordered channel whose inventory and exact session choice stay peer-to-peer. */
export function createRunnerOutputSource(channel: RunnerOutputChannel, options: RunnerOutputProtocol,
  requestScoped: ScopedRunnerRequest): ReadOnlyRemoteSource & {
    ready: Promise<ExactRunnerSession>; reportUnavailable(reason: string): void;
    attachControl(next: {receive(text: string): boolean; close(): void}): void;
  } {
  if (options.protocol !== 'legacy-exact' && options.protocol !== 'inventory-v2')
    throw new TypeError('runner_protocol_invalid');
  if (!channel.ordered ||
      channel.maxRetransmits !== null || channel.maxPacketLifeTime !== null ||
      channel.label !== 'terminal-output') throw new TypeError('runner_channel_invalid');
  channel.binaryType = 'arraybuffer';
  let closed = false, disposed = false, attached = false, opened = false;
  let inventoryReceived = false;
  let session: ExactRunnerSession | null = options.protocol === 'legacy-exact' ? options.session : null;
  let resolveReady!: (value: ExactRunnerSession) => void, rejectReady!: (reason: unknown) => void;
  const ready = new Promise<ExactRunnerSession>((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
  void ready.catch(() => {});
  if (options.protocol === 'legacy-exact') {
    if (!isExactRunnerSession(options.session)) throw new TypeError('runner_session_invalid');
  }
  let events: TerminalEvents | null = null;
  const unavailable = new Set<(reason: string) => void>();
  const notifyUnavailable = (reason: string) => {
    let firstError: unknown;
    let failed = false;
    for (const listener of [...unavailable]) {
      try { listener(reason); } catch (error) { if (!failed) firstError = error; failed = true; }
    }
    if (failed) throw firstError;
  };
  let control: {receive(text: string): boolean; close(): void} | null = null;
  let queuedBytes = 0;
  const queued: (string | ArrayBuffer)[] = [];
  const finish = (reason: 'closed' | 'unavailable' | 'disposed') => {
    if (closed) return;
    closed = true; queued.length = 0; queuedBytes = 0;
    rejectReady(new Error('runner_channel_closed'));
    control?.close();
    if (channel.readyState !== 'closed') channel.close();
    try { if (!disposed) events?.closed({opened, code: reason === 'closed' ? 1000 : 1006, reason}); }
    finally {
      channel.removeEventListener('message', incoming);
      if (!disposed && reason !== 'disposed') notifyUnavailable('runner_channel_closed');
    }
  };
  const incoming = (event: MessageEvent) => {
    if (closed) return;
    const data: unknown = event.data;
    if (options.protocol === 'inventory-v2' && !inventoryReceived) {
      inventoryReceived = true;
      if (typeof data !== 'string') { finish('unavailable'); return; }
      let sessions: readonly ExactRunnerSession[];
      try { sessions = parseInventory(data); } catch { finish('unavailable'); return; }
      void options.chooseSession(sessions, options.signal).then(selected => {
        if (closed || options.signal.aborted) throw options.signal.reason ?? new Error('runner_session_selection_cancelled');
        if (!selected || !isExactRunnerSession(selected) || !sessions.some(row =>
          row.name === selected.name && row.created === selected.created))
          throw new TypeError('runner_session_selection_invalid');
        channel.send(JSON.stringify({v: 2, t: 'select', name: selected.name, created: selected.created}));
        session = {name: selected.name, created: selected.created};
      }).catch(() => finish('unavailable'));
      return;
    }
    const historyEnd = options.protocol === 'inventory-v2' ? HISTORY_END_V2 : HISTORY_END_FRAME;
    if (typeof data === 'string' && data !== historyEnd && control) {
      try { if (control.receive(data)) return; }
      catch { finish('unavailable'); return; }
    }
    if (!session || (!(data instanceof ArrayBuffer) && data !== historyEnd)) { finish('unavailable'); return; }
    const frame = data === HISTORY_END_V2 ? HISTORY_END_FRAME : data as ArrayBuffer | string;
    const size = typeof frame === 'string' ? utf8Bytes(frame) : frame.byteLength;
    if (size > MAX_FRAME_BYTES || (!attached && queuedBytes + size > MAX_QUEUED_BYTES)) {
      finish('unavailable'); return;
    }
    // The runner confirms the exact incarnation, including empty history, only
    // when it sends the protocol's end-of-history marker.
    if (data === historyEnd) resolveReady(session);
    if (events && opened) events.frame(frame);
    else { queued.push(frame); queuedBytes += size; }
  };
  channel.addEventListener('message', incoming);
  channel.addEventListener('close', () => finish('unavailable'));
  channel.addEventListener('error', () => finish('unavailable'));
  return {
    ready,
    attachControl(next: {receive(text: string): boolean; close(): void}) {
      if (closed || control || !session || !inventoryReceived || channel.readyState !== 'open')
        throw new TypeError('runner_control_unavailable');
      control = next;
    },
    reportUnavailable(reason: string) {
      if (closed) return;
      closed = true; queued.length = 0; queuedBytes = 0;
      rejectReady(new Error('runner_channel_closed'));
      control?.close();
      if (channel.readyState !== 'closed') channel.close();
      try { events?.closed({opened, code: 1006, reason: 'unavailable'}); }
      finally { channel.removeEventListener('message', incoming); notifyUnavailable(reason); }
    },
    async open() {
      await ready;
      if (closed || channel.readyState !== 'open') throw new Error('runner_channel_unavailable');
    },
    async request(input: string, init?: TransportRequestInit) {
      if (closed) throw new Error('runner_channel_unavailable');
      return requestScoped(input, init);
    },
    openTerminal(spec: TerminalOpen, terminalEvents: TerminalEvents) {
      if (closed || attached || !session || spec.name !== session.name || spec.created !== session.created ||
          spec.mode !== 'output-only' || spec.inputAck !== null) throw new TypeError('runner_session_scope_invalid');
      attached = true; events = terminalEvents;
      queueMicrotask(() => {
        if (closed || disposed) return;
        opened = true; terminalEvents.opened();
        for (const data of queued) terminalEvents.frame(data);
        queued.length = 0; queuedBytes = 0;
      });
      return {get state() { return closed ? 'closed' as const : 'open' as const; }, close() { finish('closed'); }};
    },
    onUnavailable(listener: (reason: string) => void) {
      unavailable.add(listener);
      if (closed) queueMicrotask(() => { if (!disposed && unavailable.has(listener)) listener('runner_channel_closed'); });
      return () => { unavailable.delete(listener); };
    },
    dispose() {
      if (disposed) return;
      try { finish('disposed'); }
      finally {
        disposed = true; events = null; unavailable.clear();
        channel.removeEventListener('message', incoming);
      }
    },
  };
}
