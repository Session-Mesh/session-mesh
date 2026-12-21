// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {TransportNetworkError, TransportUnavailableError, type TransportRequestInit} from './transport-contract.ts';
import {DOCUMENT_MAX_BYTES} from './transport-documents.ts';

export const DOCUMENT_PART = 8192;
// Announced on the existing terminal DataChannel. Peers without the protocol
// continue exchanging the original strict inventory and grant frames.
export const DOCUMENT_PROTOCOL = 'mesh-terminal-documents-v3';
export const documentRef = /^[a-f0-9]{32}$/;
const extensions = new Set(['.md', '.markdown', '.html', '.htm', '.diff', '.patch']);
type Terminal = Readonly<{name: string; created: number}>;
type Channel = Readonly<{send(text: string): void}>;
type Pending = {seq: number; description: boolean; total?: number; offset: number; chunks: Uint8Array<ArrayBuffer>[];
  finish(status: number, reply?: Response): void; cancel(): void};

function descriptionRequest(init: TransportRequestInit) {
  if (init.method !== 'POST' || typeof init.body !== 'string' || init.body.length > 12000) return null;
  try {
    const body = JSON.parse(init.body);
    if (typeof body?.target !== 'string' || !body.target || !Array.isArray(body.bases) ||
        body.bases.length > 8 || body.bases.some((base: unknown) => typeof base !== 'string')) return null;
    return {target: body.target as string, bases: body.bases as string[]};
  } catch { return null; }
}

/** One selected terminal, one read at a time. References are opaque and live only
 * in that selection. Never fall back to fetching a URL from the app origin. */
export function createDocumentReader(channel: Channel, selected: Terminal, lifetime: AbortSignal) {
  let seq = 0, pending: Pending | null = null;
  let closed = lifetime.aborted;
  const close = () => {
    closed = true;
    lifetime.removeEventListener('abort', close);
    pending?.cancel();
  };
  if (!closed) lifetime.addEventListener('abort', close, {once: true});
  function request(input: string, init: TransportRequestInit = {}): Promise<Response> {
    const link = /^\/view\/runner-document\/([a-f0-9]{32})\?(?:raw|static)=1$/.exec(input);
    const describe = input === '/api/view' ? descriptionRequest(init) : null;
    if ((!describe && (!link || (init.method ?? 'GET') !== 'GET' || init.body != null || init.headers)) ||
        (init.destination !== undefined && init.destination !== 'empty')) return Promise.resolve(new Response(null, {status: 403}));
    if (init.signal?.aborted) return Promise.reject(new DOMException('Request aborted', 'AbortError'));
    if (closed) return Promise.reject(new TransportUnavailableError());
    if (pending || seq >= 0x7fffffff)
      return Promise.resolve(new Response(null, {status: 503}));
    const id = ++seq;
    return new Promise((resolve, reject) => {
      const finish = (status?: number, reply?: Response) => {
        if (pending?.seq !== id) return;
        const read = pending;
        pending = null;
        clearTimeout(timer);
        init.signal?.removeEventListener('abort', cancel);
        if (init.signal?.aborted) { reject(new DOMException('Request aborted', 'AbortError')); return; }
        if (status === undefined) {
          reject(closed ? new TransportUnavailableError() : new TransportNetworkError());
          return;
        }
        resolve(reply ?? new Response(status === 200 ? new Blob(read.chunks) : null,
          {status, headers: {'Cache-Control': 'no-store'}}));
      };
      const cancel = () => {
        if (pending?.seq !== id) return;
        finish();
        try { channel.send(JSON.stringify({v: 3, t: 'document_cancel', seq: id})); } catch { /* closed */ }
      };
      const timer = setTimeout(cancel, 30000);
      pending = {seq: id, description: !!describe, chunks: [], offset: 0, finish, cancel};
      init.signal?.addEventListener('abort', cancel, {once: true});
      try {
        const frame = JSON.stringify({v: 3, seq: id, name: selected.name, created: selected.created,
          ...(describe ? {t: 'document_describe', ...describe} : {t: 'document_read', ref: link![1]})});
        if (new TextEncoder().encode(frame).length > 16384) { finish(413); return; }
        channel.send(frame);
      }
      catch { cancel(); }
    });
  }
  function receive(row: Record<string, unknown>) {
    if (row.v !== 3 || (row.t !== 'document_part' && row.t !== 'document_error' && row.t !== 'document_link')) return false;
    const read = pending;
    if (!read || row.seq !== read.seq) return true;
    if (row.t === 'document_error') {
      read.finish(row.reason === 'too_large' ? 413 : row.reason === 'out_of_scope' ? 403 : 503);
      return true;
    }
    if (read.description || row.t === 'document_link') {
      if (!read.description || row.t !== 'document_link' || Object.keys(row).length !== 6 ||
          typeof row.ref !== 'string' || !documentRef.test(row.ref) ||
          typeof row.ext !== 'string' || !extensions.has(row.ext) ||
          typeof row.target !== 'string' || !row.target.startsWith('/') || row.target.length > 4096 ||
          /[\x00-\x1f\x7f]/.test(row.target)) { read.cancel(); return true; }
      read.finish(200, Response.json({kind: 'file', target: row.target, ext: row.ext,
        url: '/view/runner-document/' + row.ref, sandbox: '', inert: false},
        {headers: {'Cache-Control': 'no-store'}}));
      return true;
    }
    const {total, data} = row;
    if (typeof total !== 'number' || !Number.isSafeInteger(total) || total < 0 || total > DOCUMENT_MAX_BYTES ||
        (read.total !== undefined && read.total !== total) || row.offset !== read.offset ||
        typeof data !== 'string' || data.length > 4 * Math.ceil(DOCUMENT_PART / 3)) {
      read.cancel(); return true;
    }
    try {
      const bytes = atob(data);
      if (bytes.length !== Math.min(DOCUMENT_PART, total - read.offset) || btoa(bytes) !== data) {
        read.cancel(); return true;
      }
      read.total = total;
      read.chunks.push(Uint8Array.from(bytes, c => c.charCodeAt(0)));
      read.offset += bytes.length;
      if (read.offset === total) read.finish(200);
    } catch { read.cancel(); }
    return true;
  }
  return {request, receive, close};
}
