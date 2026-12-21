// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {setTimeout as delay} from 'node:timers/promises';
import {randomBytes} from 'node:crypto';
import {DOCUMENT_PART, documentRef} from '../../static/runner-document-v3.ts';
import {DOCUMENT_MAX_BYTES} from '../../static/transport-documents.ts';
import {createScopedSessionClient, type DocumentAuthority, type ScopedSession} from './scoped-session-client.ts';

type Channel = Readonly<{readyState: string; bufferedAmount: number; send(data: string): void}>;
export type Documents = Readonly<{
  describe?(target: string, bases: string[], signal: AbortSignal):
    Promise<{ref: string; ext: string; target: string} | null>;
  read(ref: string, signal: AbortSignal): Promise<{kind: 'file'; bytes: Buffer} |
    {kind: 'unavailable' | 'out_of_scope' | 'too_large'}>;
  current(signal: AbortSignal): Promise<boolean>;
}>;

/** Signed local URLs stay in this selection. The browser only sees an opaque handle. */
export function selectedDocuments(selected: ScopedSession,
  client: ReturnType<typeof createScopedSessionClient>, authorize: DocumentAuthority): Documents {
  const links = new Map<string, string>();
  return {
    current: async signal => !signal.aborted && !!await authorize(selected, signal),
    async describe(target, bases, signal) {
      const link = await client.describeDocument(selected, target, bases, authorize, signal);
      if (!link || signal.aborted) return null;
      const resolved = decodeURIComponent(link.url.slice(link.url.indexOf('/', '/view/'.length)));
      if (!resolved.startsWith('/') || Buffer.byteLength(resolved) > 4096 || /[\x00-\x1f\x7f]/.test(resolved)) return null;
      const ref = randomBytes(16).toString('hex');
      if (links.size >= 256) links.delete(links.keys().next().value!);
      links.set(ref, link.url);
      return {ref, ext: link.ext, target: resolved};
    },
    async read(ref, signal) {
      const url = links.get(ref);
      return url ? client.readDocument(selected, url, authorize, signal) : {kind: 'out_of_scope'};
    },
  };
}

/** Called by the paired dispatcher after interactive grant. The reference
 * resolver belongs to the current selection and is never shared across peers. */
export function createDocumentSender(channel: Channel, selected: ScopedSession,
  documents: Documents, lifetime: AbortSignal) {
  let last = 0;
  let active: {seq: number; abort: AbortController} | undefined;
  const close = () => { active?.abort.abort(); active = undefined; };
  const error = (seq: number, reason: string) => {
    if (lifetime.aborted || channel.readyState !== 'open' || channel.bufferedAmount > 128 * 1024) return;
    try { channel.send(JSON.stringify({v: 3, t: 'document_error', seq, reason})); } catch { /* closed */ }
  };
  async function handle(row: Record<string, unknown>) {
    const {seq, ref} = row;
    if (lifetime.aborted || channel.readyState !== 'open' || row.v !== 3 ||
        typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 1 || seq > 0x7fffffff) return;
    if (row.t === 'document_cancel') {
      if (active?.seq === seq) close();
      return;
    }
    const describe = row.t === 'document_describe';
    if ((!describe && row.t !== 'document_read') || seq <= last) return;
    last = seq;
    if (active || Object.keys(row).length !== (describe ? 7 : 6) || row.name !== selected.name ||
        row.created !== selected.created) {
      error(seq, 'out_of_scope'); return;
    }
    const abort = new AbortController();
    active = {seq, abort};
    const signal = AbortSignal.any([lifetime, abort.signal, AbortSignal.timeout(30000)]);
    try {
      if (!await documents.current(signal) || signal.aborted) { error(seq, 'out_of_scope'); return; }
      if (describe) {
        if (!documents.describe || typeof row.target !== 'string' || !Array.isArray(row.bases) ||
            row.bases.length > 8 || row.bases.some(base => typeof base !== 'string')) {
          error(seq, 'out_of_scope'); return;
        }
        const link = await documents.describe(row.target, row.bases, signal);
        if (signal.aborted) return;
        if (!link || !await documents.current(signal)) { error(seq, 'out_of_scope'); return; }
        if (!signal.aborted && channel.readyState === 'open')
          channel.send(JSON.stringify({v: 3, t: 'document_link', seq, ...link}));
        return;
      }
      if (typeof ref !== 'string' || !documentRef.test(ref)) { error(seq, 'out_of_scope'); return; }
      const result = await documents.read(ref, signal);
      if (signal.aborted) return;
      if (result.kind !== 'file') { error(seq, result.kind); return; }
      const total = result.bytes.length;
      if (total > DOCUMENT_MAX_BYTES) { error(seq, 'too_large'); return; }
      for (let offset = 0; offset < total || offset === 0; offset += DOCUMENT_PART) {
        while (!signal.aborted && channel.readyState === 'open' && channel.bufferedAmount > 64 * 1024)
          await delay(10, undefined, {signal});
        if (signal.aborted || channel.readyState !== 'open') return;
        if (!await documents.current(signal)) { error(seq, 'out_of_scope'); return; }
        if (signal.aborted || channel.readyState !== 'open') return;
        channel.send(JSON.stringify({v: 3, t: 'document_part', seq, total, offset,
          data: result.bytes.subarray(offset, offset + DOCUMENT_PART).toString('base64')}));
      }
    } catch { if (!signal.aborted) error(seq, 'unavailable'); }
    finally { if (active?.seq === seq) active = undefined; }
  }
  return {handle, close};
}
