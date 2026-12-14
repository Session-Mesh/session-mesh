// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import type {ExactRunnerSession, RunnerOutputChannel, ScopedRunnerRequest} from './runner-output-source.ts';

const MAX_REPLY_BYTES = 16 * 1024;
const MAX_ROW_BYTES = 8 * 1024;
const MAX_SEQ = 2147483647;
const TIMEOUT_MS = 5_000;
const fields = new Set(['kind', 'id', 'name', 'created', 'ready', 'label', 'known_agent', 'pty_capabilities']);
const bytes = (value: string) => new TextEncoder().encode(value).byteLength;
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const exact = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

function validRow(value: unknown, session: ExactRunnerSession): value is Record<string, unknown> {
  if (!object(value)) return false;
  if (Object.keys(value).some(key => !fields.has(key)) ||
      bytes(JSON.stringify(value)) > MAX_ROW_BYTES || value.kind !== 'mesh' ||
      value.id !== session.name || value.name !== session.name || value.created !== session.created) return false;
  if (value.ready !== undefined && typeof value.ready !== 'boolean') return false;
  for (const key of ['label', 'known_agent'])
    if (value[key] !== undefined && value[key] !== null && typeof value[key] !== 'string') return false;
  if (value.pty_capabilities !== undefined &&
      (!Array.isArray(value.pty_capabilities) ||
       !value.pty_capabilities.every(item => item === 'acknowledged_input_v1'))) return false;
  return true;
}

type InventoryChannel = Pick<RunnerOutputChannel, 'readyState' | 'send' | 'close'>;
type Pending = {seq: number; resolve(response: Response): void; reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>; signal?: AbortSignal; abort(): void};

/** One direct, selected-session read on the already verified DataChannel. No coordinator payload. */
export function createRunnerInventoryControl(channel: InventoryChannel, session: ExactRunnerSession,
  selectionId: string, lifetime: AbortSignal): Readonly<{
    request: ScopedRunnerRequest; receive(text: string): boolean; close(): void;
  }> {
  if (lifetime.aborted || channel.readyState !== 'open' || !/^[A-Za-z0-9_-]{43}$/.test(selectionId) ||
      !session.name || bytes(session.name) > 128 || !Number.isFinite(session.created) || session.created <= 0)
    throw new TypeError('runner_inventory_scope_invalid');
  let closed = false, nextSeq = 1, pending: Pending | null = null;
  const unavailable = () => new Error('runner_inventory_unavailable');
  const close = () => {
    if (closed) return;
    closed = true; lifetime.removeEventListener('abort', close);
    const former = pending; pending = null;
    if (former) {
      clearTimeout(former.timer); former.signal?.removeEventListener('abort', former.abort);
      former.reject(unavailable());
    }
    try { if (channel.readyState !== 'closed') channel.close(); }
    catch { /* The output source also owns the channel. */ }
  };
  lifetime.addEventListener('abort', close, {once: true});
  const request: ScopedRunnerRequest = (input, init = {}) => {
    if (input !== '/api/sessions' || (init.method ?? 'GET').toUpperCase() !== 'GET' || init.body != null)
      throw new TypeError('runner_inventory_request_unsupported');
    if (closed || pending || nextSeq > MAX_SEQ || channel.readyState !== 'open' || init.signal?.aborted)
      throw unavailable();
    const seq = nextSeq++;
    return new Promise<Response>((resolve, reject) => {
      const abort = () => close();
      const timer = setTimeout(close, TIMEOUT_MS);
      pending = {seq, resolve, reject, timer, ...(init.signal ? {signal: init.signal} : {}), abort};
      init.signal?.addEventListener('abort', abort, {once: true});
      try { channel.send(JSON.stringify({v: 3, t: 'inventory_snapshot_v1_request',
        seq, name: session.name, created: session.created})); }
      catch { close(); }
    });
  };
  const receive = (text: string): boolean => {
    if (closed) return false;
    if (typeof text !== 'string' || bytes(text) > MAX_REPLY_BYTES) {close(); throw new TypeError('runner_inventory_frame_invalid');}
    let value: unknown;
    try { value = JSON.parse(text); } catch { return false; }
    if (!object(value) || value.v !== 3 || typeof value.t !== 'string' ||
        !value.t.startsWith('inventory_snapshot_v1_')) return false;
    const current = pending;
    if (!current || value.seq !== current.seq) {close(); throw new TypeError('runner_inventory_sequence_invalid');}
    if (value.t === 'inventory_snapshot_v1_result' &&
        exact(value, ['v', 't', 'seq', 'name', 'created', 'row']) &&
        value.name === session.name && value.created === session.created && validRow(value.row, session)) {
      pending = null; clearTimeout(current.timer);
      current.signal?.removeEventListener('abort', current.abort);
      current.resolve(Response.json({mesh: [value.row], external: [],
        transport_session_listing: {version: 1, coverage: {kind: 'scoped', scope: selectionId}}},
        {headers: {'Cache-Control': 'no-store'}}));
      return true;
    }
    if (value.t === 'inventory_snapshot_v1_error' &&
        exact(value, ['v', 't', 'seq', 'reason']) &&
        (value.reason === 'unavailable' || value.reason === 'out_of_scope')) {
      pending = null; clearTimeout(current.timer);
      current.signal?.removeEventListener('abort', current.abort);
      if (value.reason === 'out_of_scope') close();
      current.resolve(Response.json({error: value.reason}, {status: value.reason === 'unavailable' ? 503 : 403,
        headers: {'Cache-Control': 'no-store'}}));
      return true;
    }
    close(); throw new TypeError('runner_inventory_frame_invalid');
  };
  return Object.freeze({request, receive, close});
}
