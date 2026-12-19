// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {parseSignalMessage} from './runner-signaling-v1.ts';
import {sleep, withAbort} from './browser-runner-follow.ts';
import type {renewalTransport} from './renewal-route-transport.ts';
import {negotiateLabChannel} from './renewal-lab-channel.ts';
import type {RenewalChannel} from './browser-renewal-exchange.ts';
import type {HostedRunnerCertificateStore} from './hosted-browser-certificate.ts';
import {connectPairedRunner, type BrowserPairedFollowOptions, type RunnerSelection,
  type ScopedSignaling} from './browser-runner-follow.ts';

/** Called only after both peers have negotiated renewal on an authenticated selection. */
export async function followRenewal(selection: RunnerSelection, channel: RenewalChannel,
  store: HostedRunnerCertificateStore,
  options: Omit<BrowserPairedFollowOptions, 'selection' | 'signal' | 'protocol' | 'pairing' |
    'browserCertificate' | 'signaling'>,
  signaling: (selection: RunnerSelection) => ScopedSignaling) {
  const handshake = await store.prepareRenewal(selection, channel);
  if (!handshake || channel.signal.aborted) throw new Error('renewal_unavailable');
  const connection = await connectPairedRunner({...options, ...handshake, signal: channel.signal,
    protocol: 'inventory-v2', signaling: signaling(handshake.selection)});
  try {
    const envelope = connection.verifiedApprovalEnvelope;
    if (channel.signal.aborted || !envelope ||
        !await store.saveVerifiedApproval(handshake.pairing.runnerPublicKey, envelope) ||
        channel.signal.aborted) throw new Error('renewal_unavailable');
    return connection;
  } catch (error) {
    connection.close();
    throw error;
  }
}

/** One explicit renewal per accepted selection. Keep the existing transport
 * untouched when the operator leaves renewal disabled. */
export function createBrowserRenewal(selection: RunnerSelection & {admitted: boolean}, signal: AbortSignal,
  store: HostedRunnerCertificateStore, options: Parameters<typeof followRenewal>[3],
  signaling: Parameters<typeof followRenewal>[4], post: ReturnType<typeof renewalTransport>) {
  if (!post || selection.admitted !== true) return null;
  const target = Object.freeze({...selection});
  let started = false;
  return async function start() {
    if (started || signal.aborted) throw new Error('renewal_unavailable');
    started = true;
    if (!await store.renewalDigest() || signal.aborted) throw new Error('renewal_unavailable');
    const buffered = await awaitRenewalOffer(signaling(target), signal);
    const channel = await negotiateLabChannel({id: target.id, admitted: target.admitted, side: 'browser', signal}, post);
    return followRenewal(target, channel, store, options, () => buffered);
  };
}

// A selection receipt alone does not mean the runner accepted. Wait for its
// offer and hand the whole first batch to the normal WebRTC consumer once.
export async function awaitRenewalOffer(source: ScopedSignaling, signal: AbortSignal): Promise<ScopedSignaling> {
  const wait = AbortSignal.any([signal, AbortSignal.timeout(60_000)]);
  for (;;) {
    wait.throwIfAborted();
    const batch = await withAbort(source.receive(-1, wait), wait);
    wait.throwIfAborted();
    if (!Array.isArray(batch) || batch.length > 34) throw new Error('runner_signal_batch');
    if (!batch.length) { await sleep(100, wait); continue; }
    const first = parseSignalMessage(batch[0].message);
    if (batch[0].sequence !== 0 || first.kind !== 'description' || first.role !== 'offer')
      throw new Error('runner_offer_missing');
    let consumed = false;
    return {
      submit: (seq, message, active) => source.submit(seq, message, active),
      async receive(after, active) {
        signal.throwIfAborted();
        active.throwIfAborted();
        if (consumed && after >= 0) return source.receive(after, active);
        if (consumed || after !== -1) throw new Error('runner_signal_sequence');
        consumed = true;
        return batch;
      },
    };
  }
}
