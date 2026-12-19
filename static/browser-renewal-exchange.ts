// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {sleep, withAbort} from './browser-runner-follow.ts';
import {parseRenewal} from './browser-renewal-v1.ts';
import type {HostedRunnerCertificateStore} from './hosted-browser-certificate.ts';

// The selection owner supplies a separate, authenticated channel only after
// both endpoints opt in. Never send these frames over the legacy SDP channel.
export type RenewalChannel = Readonly<{
  id: string;
  negotiated: boolean;
  signal: AbortSignal;
  submit(bytes: Uint8Array): Promise<void>;
  // Only an authenticated 204 on the separate renewal route maps to null.
  receive(): Promise<Uint8Array | null>;
}>;

const encoder = new TextEncoder();
const used = new WeakSet<RenewalChannel>();

/** One request and one reply per selection. No retry on an uncertain submit.
 * The result only supplies an answer challenge. DTLS and signed evidence remain mandatory. */
export async function exchangeRenewal(channel: RenewalChannel,
  store: Pick<HostedRunnerCertificateStore, 'renewalDigest'>): Promise<string | null> {
  const {negotiated} = channel;
  const signal = AbortSignal.any([channel.signal, AbortSignal.timeout(60_000)]);
  if (negotiated !== true || signal.aborted || used.has(channel)) return null;
  used.add(channel);
  return withAbort(Promise.resolve().then(run), signal).catch(() => null);

  async function run() {
    if (signal.aborted) return null;
    const {id} = channel;

    const digest = await store.renewalDigest();
    if (!digest || signal.aborted) return null;
    const binding = {id, approval_sha256: digest};
    const request = encoder.encode(JSON.stringify({kind: 'browser_renewal_request_v1', ...binding}));
    parseRenewal(request, 'browser_renewal_request_v1', binding);
    await channel.submit(request);
    if (signal.aborted) return null;
    // A pending reply never authorizes a connection or a second submit.
    let bytes = await channel.receive();
    while (bytes === null) {
      await sleep(100, signal);
      if (signal.aborted) return null;
      bytes = await channel.receive();
    }
    const reply = parseRenewal(bytes, 'browser_renewal_challenge_v1', binding);
    if (signal.aborted || reply.kind !== 'browser_renewal_challenge_v1') return null;
    // The certificate or approval may have changed while waiting for the peer.
    if (await store.renewalDigest() !== digest || signal.aborted) return null;
    return reply.pairing_challenge;
  }
}
