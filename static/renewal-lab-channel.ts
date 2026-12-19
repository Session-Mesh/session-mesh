// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Offline lab only. The harness binds the authenticated POST to one origin and
// supplies the accepted selection's lifetime. No legacy signaling fallback.
import {sleep, withAbort} from './browser-runner-follow.ts';
import {parseRenewal} from './browser-renewal-v1.ts';
import {readBounded} from './transport-documents.ts';
import {exact, parseJsonStrict} from './demo-view-contract.ts';
import type {RenewalChannel} from './browser-renewal-exchange.ts';

const prefix = '/coordination-lab/v1/browser-renewal/' as const;
type Post = (path: `${typeof prefix}${'submit' | 'receive' | 'capability'}`, body: string,
  signal: AbortSignal) => Promise<Response>;
const invalid = (): never => { throw new Error('renewal_unavailable'); };
const decode = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true});

type Admission = {id: string; side: 'browser' | 'runner'; admitted: boolean; signal: AbortSignal};

export function labChannel(selection: Admission, post: Post): RenewalChannel {
  return buildChannel(selection, post, AbortSignal.timeout(60_000));
}

function buildChannel(selection: Admission, post: Post, deadline: AbortSignal): RenewalChannel {
  const {id, side} = selection;
  if (side !== 'browser' && side !== 'runner') return invalid();
  if (!/^[A-Za-z0-9_-]{43}$/.test(id) || selection.admitted !== true || selection.signal.aborted) return invalid();
  const signal = AbortSignal.any([selection.signal, deadline]);
  let submitted = false;
  async function call(op: 'submit' | 'receive', body: string) {
    if (signal.aborted) return invalid();
    const response = await post(`${prefix}${op}`, body, signal);
    if (signal.aborted || response.redirected || response.headers.get('cache-control') !== 'no-store')
      return invalid();
    if (op === 'receive' && response.status === 204) {
      // Chromium can expose an empty stream for a network 204.
      await readBounded(response, 0);
      if (signal.aborted) return invalid();
      return null;
    }
    if (response.status !== 200) return invalid();
    const bytes = await readBounded(response, 512);
    if (signal.aborted || !bytes.length) return invalid();
    return bytes;
  }
  return Object.freeze({
    // followRenewal passes this signal through to the established terminal.
    // Only requests use the shorter HTTP deadline above.
    id, signal: selection.signal, negotiated: true,
    async submit(bytes: Uint8Array) {
      if (submitted || !bytes.length || bytes.length > 512) return invalid();
      submitted = true;
      const body = decode.decode(bytes);
      const message = parseJsonStrict(body);
      if (!message || typeof message !== 'object' || !('approval_sha256' in message) ||
          typeof message.approval_sha256 !== 'string') return invalid();
      parseRenewal(bytes, side === 'browser' ? 'browser_renewal_request_v1' : 'browser_renewal_challenge_v1',
        {id, approval_sha256: message.approval_sha256});
      const raw = await call('submit', body);
      if (!raw) return invalid();
      const receipt = parseJsonStrict(decode.decode(raw));
      if (!exact(receipt, ['status']) || receipt.status !== 'accepted') return invalid();
    },
    receive: () => call('receive', JSON.stringify({id})),
  });
}

// Separate experiment. A pending declaration never enables submit or receive.
export async function negotiateLabChannel(selection: Admission, post: Post): Promise<RenewalChannel> {
  const snapshot = {...selection};
  const deadline = AbortSignal.timeout(60_000);
  const channel = buildChannel(snapshot, post, deadline);
  const signal = AbortSignal.any([snapshot.signal, deadline]);
  const capability = 'browser_approval_renewal_v1';
  const body = JSON.stringify({id: channel.id, capability});
  while (!signal.aborted) {
    const response = await withAbort(post(`${prefix}capability`, body, signal), signal);
    if (signal.aborted || response.redirected || response.headers.get('cache-control') !== 'no-store')
      return invalid();
    if (response.status === 202) {
      await withAbort(readBounded(response, 0), signal);
      await sleep(100, signal);
      continue;
    }
    if (response.status !== 200) return invalid();
    const agreement = parseJsonStrict(decode.decode(await withAbort(readBounded(response, 512), signal)));
    if (signal.aborted || !exact(agreement, ['id', 'capability']) ||
        agreement.id !== channel.id || agreement.capability !== capability) return invalid();
    return channel;
  }
  return invalid();
}
