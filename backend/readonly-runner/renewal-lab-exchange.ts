// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Offline experiment only. Construct once for the admitted selection, never for a legacy offer.
import {sleep, withAbort} from '../../static/browser-runner-follow.ts';
import {negotiateLabChannel} from '../../static/renewal-lab-channel.ts';
import type {LocalPairingProvider} from './local-pairing-provider.ts';
import type {Selection} from './renewal-attempt.ts';

export function runnerLabExchange(provider: Pick<LocalPairingProvider, 'negotiatedRenewal'>, selection: Selection & {admitted: boolean},
  post: Parameters<typeof negotiateLabChannel>[1], onAgreement?: () => void) {
  const {id, registration, runner, signal, deadlineMs, admitted} = selection;
  let started = false;
  return async function start() {
    if (started) return null;
    started = true;
    const remaining = deadlineMs - performance.now();
    if (admitted !== true || signal.aborted || !provider.negotiatedRenewal ||
        !Number.isFinite(remaining) || remaining <= 0) return null;
    const limit = AbortSignal.any([signal, AbortSignal.timeout(Math.ceil(Math.min(60_000, remaining)))]);
    const live = () => !limit.aborted && performance.now() < deadlineMs;
    try {
      const channel = await negotiateLabChannel({id, side: 'runner', admitted, signal: limit}, post);
      onAgreement?.();
      while (live()) {
        const bytes = await withAbort(channel.receive(), limit);
        if (!live()) return null;
        if (bytes === null) {
          await sleep(100, limit);
          continue;
        }
        const flow = provider.negotiatedRenewal({id, registration, runner, signal, deadlineMs});
        const reply = await withAbort(flow.begin(bytes), limit);
        if (!reply || !live()) return null;
        await withAbort(channel.submit(new TextEncoder().encode(JSON.stringify(reply))), limit);
        // Only the normal confirmation path can authorize the observed DTLS peer.
        return live() ? Object.freeze({challenge: reply.pairing_challenge, confirmAnswer: flow.confirmAnswer}) : null;
      }
    } catch { return null; }
    return null;
  };
}

// An ordinary QR or retained answer can arrive before the other endpoint
// declares support. Once both agree, never downgrade to ordinary authorization.
export function beginSelectionRenewal(provider: Pick<LocalPairingProvider, 'negotiatedRenewal'>,
  selection: Selection, post: Parameters<typeof negotiateLabChannel>[1]) {
  const stop = new AbortController();
  const signal = AbortSignal.any([selection.signal, stop.signal]);
  let agreed = false, consumed = false;
  const pending = runnerLabExchange(provider, {...selection, admitted: true, signal}, post,
    () => { agreed = true; })();
  return {
    close() { stop.abort(); },
    async answer(challenge?: Uint8Array) {
      if (consumed || signal.aborted) throw new Error('pairing_denied');
      consumed = true;
      if (!agreed) { stop.abort(); return undefined; }
      const result = await pending;
      if (!result || signal.aborted || !challenge || result.challenge !== Buffer.from(challenge).toString('base64url'))
        throw new Error('pairing_denied');
      return result.confirmAnswer;
    },
  };
}
