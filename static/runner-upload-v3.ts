// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {TransportNetworkError, TransportUnavailableError, type TransportRequestInit} from './transport-contract.ts';

// Leave space for the JSON envelope under the 16 KiB control limit.
export const UPLOAD_PART = 8192;
export const UPLOAD_WINDOW = 8 * UPLOAD_PART;
export const UPLOAD_LIMIT = 200 * 1024 * 1024;
export const UPLOAD_PROTOCOL = 'mesh-terminal-files-v3';

type Channel = Readonly<{send(text: string): void}>;
type Session = Readonly<{name: string; created: number}>;
type Transfer = {id: number; ready(offset: number): void; cancel(): void; finish(status: number, path?: string): void};

/** A path is usable only after the runner replies to the final write. Never
 * retry an interrupted write: the file may already have been committed. */
export function createRunnerUpload(channel: Channel, session: Session, lifetime: AbortSignal) {
  let sequence = 0;
  let active: Transfer | undefined;
  let closed = lifetime.aborted;
  function close() {
    closed = true;
    active?.cancel();
    lifetime.removeEventListener('abort', close);
  }
  if (!closed) lifetime.addEventListener('abort', close, {once: true});

  async function request(input: string, init: TransportRequestInit = {}): Promise<Response> {
    const file = init.body;
    const match = /^\/api\/upload\?name=([^&#?]+)$/.exec(input);
    if (!match || init.method !== 'POST' || !(file instanceof Blob) || init.headers ||
        (init.destination !== undefined && init.destination !== 'empty')) return new Response(null, {status: 403});
    let name: string;
    try { name = decodeURIComponent(match[1]!); } catch { return new Response(null, {status: 400}); }
    if (!file.size || !name || /[\x00-\x1f\x7f/\\]/.test(name) || new TextEncoder().encode(name).length > 255)
      return new Response(null, {status: 400});
    if (file.size > UPLOAD_LIMIT) return new Response(null, {status: 413});
    if (init.signal?.aborted) return Promise.reject(new DOMException('Request aborted', 'AbortError'));
    if (closed) throw new TransportUnavailableError();
    if (active || sequence >= 0x7fffffff) return new Response(null, {status: 503});

    const id = ++sequence;
    return new Promise((resolve, reject) => {
      let sent = 0;
      let sending = false;
      const send = (frame: object) => channel.send(JSON.stringify({v: 3, seq: id, ...frame}));
      const finish = (status?: number, path?: string) => {
        if (active?.id !== id) return;
        active = undefined;
        clearTimeout(timer);
        init.signal?.removeEventListener('abort', cancel);
        if (!closed && status !== 200) {
          try { send({t: 'upload_cancel'}); } catch { /* disconnected */ }
        }
        if (init.signal?.aborted) { reject(new DOMException('Request aborted', 'AbortError')); return; }
        if (status === undefined) {
          reject(closed ? new TransportUnavailableError() : new TransportNetworkError());
          return;
        }
        resolve(status === 200 ? Response.json(path ? {path} : {committed: true}, {headers: {'Cache-Control': 'no-store'}}) : new Response(null, {status}));
      };
      const cancel = () => finish();
      let timer = setTimeout(cancel, 30000);
      const ready = async (offset: number) => {
        if (sending || offset !== sent || sent >= file.size) return cancel();
        sending = true;
        try {
          const bytes = new Uint8Array(await file.slice(sent, sent + UPLOAD_WINDOW).arrayBuffer());
          if (active?.id !== id) return;
          if (!bytes.length) return cancel();
          clearTimeout(timer);
          timer = setTimeout(cancel, 30000);
          for (let i = 0; i < bytes.length; i += UPLOAD_PART) {
            if (active?.id !== id) return;
            const part = bytes.subarray(i, i + UPLOAD_PART);
            const start = sent;
            sent += part.length;
            send({t: 'upload_part', offset: start, data: btoa(String.fromCharCode(...part))});
          }
        } catch { cancel(); } finally { sending = false; }
      };
      active = {id, ready, cancel, finish(status, path) {
        if (status === 200 && (sent !== file.size || sending)) return cancel();
        finish(status, path);
      }};
      init.signal?.addEventListener('abort', cancel, {once: true});
      try { send({t: 'upload_begin', session, name, size: file.size}); } catch { cancel(); }
    });
  }

  function receive(row: Record<string, unknown>) {
    if (row.v !== 3 || !['upload_ready', 'upload_done', 'upload_error'].includes(String(row.t))) return false;
    if (!active || row.seq !== active.id) return true;
    if (row.t === 'upload_ready' && typeof row.offset === 'number') active.ready(row.offset);
    else if (row.t === 'upload_done' && typeof row.path === 'string' && row.path.startsWith('/') &&
             row.path.length <= 4096 && !/[\x00-\x1f\x7f]/.test(row.path)) active.finish(200, row.path);
    else if (row.t === 'upload_error' && row.committed === true) active.finish(200);
    else active.finish(503);
    return true;
  }
  return {request, receive, close};
}
