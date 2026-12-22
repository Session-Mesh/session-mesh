// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {UPLOAD_LIMIT, UPLOAD_PART, UPLOAD_WINDOW} from '../../static/runner-upload-v3.ts';

type Session = Readonly<{name: string; created: number}>;
export type UploadSink = {
  append(bytes: Buffer): Promise<void>;
  commit(): Promise<string>;
  abort(): void;
};
export type UploadStore = {
  current(signal: AbortSignal): Promise<boolean>;
  begin(name: string, size: number, signal: AbortSignal): Promise<UploadSink>;
};
type Transfer = {
  id: number; size: number; offset: number; pending: Buffer[]; lifetime: AbortController;
  busy: boolean; committed?: boolean; sink?: UploadSink; timer?: ReturnType<typeof setTimeout>;
};

/** One selection owns at most one upload. Grant another window only after
 * storage accepted the previous one and the writer is still authorized. */
export function createUploadReceiver(channel: {send(text: string): void}, selected: Session, store: UploadStore) {
  let active: Transfer | undefined;
  let last = 0;
  let closed = false;
  function stop(item: Transfer) {
    if (active !== item) return;
    active = undefined;
    clearTimeout(item.timer);
    item.lifetime.abort();
    if (!item.committed) item.sink?.abort();
  }
  function fail(item: Transfer) {
    if (active !== item) return;
    stop(item);
    try { channel.send(JSON.stringify({v: 3, t: 'upload_error', seq: item.id, committed: item.committed})); } catch { /* closed */ }
  }
  async function flush(item: Transfer, name?: string) {
    item.busy = true;
    clearTimeout(item.timer);
    item.timer = setTimeout(() => fail(item), 30000);
    const signal = item.lifetime.signal;
    try {
      if (!await store.current(signal) || signal.aborted) return fail(item);
      if (name !== undefined) {
        const sink = await store.begin(name, item.size, signal);
        if (signal.aborted) { sink.abort(); return; }
        item.sink = sink;
        if (!await store.current(signal) || signal.aborted) return fail(item);
      } else {
        await item.sink!.append(Buffer.concat(item.pending));
        item.pending = [];
        if (signal.aborted || !await store.current(signal) || signal.aborted) return fail(item);
      }
      if (item.offset === item.size) {
        const path = await item.sink!.commit();
        // Keep the post-commit permission check even though storage is final.
        item.committed = true;
        if (signal.aborted || !await store.current(signal) || signal.aborted) return fail(item);
        clearTimeout(item.timer);
        active = undefined;
        channel.send(JSON.stringify({v: 3, t: 'upload_done', seq: item.id, path}));
        return;
      }
      item.busy = false;
      clearTimeout(item.timer);
      item.timer = setTimeout(() => fail(item), 30000);
      channel.send(JSON.stringify({v: 3, t: 'upload_ready', seq: item.id, offset: item.offset}));
    } catch { fail(item); }
  }
  function receive(row: Record<string, unknown>) {
    if (closed || row.v !== 3 || typeof row.seq !== 'number' || !Number.isSafeInteger(row.seq)) return false;
    const id = row.seq;
    if (row.t === 'upload_begin') {
      if (active || id <= last || id > 0x7fffffff) return false;
      const session = row.session as Partial<Session> | null;
      if (session?.name !== selected.name || session.created !== selected.created ||
          typeof row.size !== 'number' || !Number.isSafeInteger(row.size) || row.size <= 0 || row.size > UPLOAD_LIMIT ||
          typeof row.name !== 'string' || !row.name || /[\x00-\x1f\x7f/\\]/.test(row.name) ||
          Buffer.byteLength(row.name) > 255) return false;
      last = id;
      active = {id, size: row.size, offset: 0, pending: [], busy: true, lifetime: new AbortController()};
      void flush(active, row.name);
      return true;
    }
    const item = active;
    if (row.t === 'upload_cancel') {
      if (item?.id === id) stop(item);
      return true;
    }
    if (row.t !== 'upload_part') return false;
    if (!item || item.id !== id) return true;
    if (item.busy || row.offset !== item.offset || typeof row.data !== 'string' || row.data.length > 10924) {
      fail(item); return true;
    }
    const part = Buffer.from(row.data, 'base64');
    if (part.length !== Math.min(item.size - item.offset, UPLOAD_PART) || part.toString('base64') !== row.data) {
      fail(item); return true;
    }
    item.pending.push(part);
    item.offset += part.length;
    if (item.offset === item.size || item.offset % UPLOAD_WINDOW === 0) void flush(item);
    return true;
  }
  return {receive, close() { closed = true; if (active) stop(active); }};
}
