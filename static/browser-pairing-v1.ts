// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {encodePairingReadyFrame, parseSignedEnvelope, verifyPairingEvidence} from './local-pairing-v1.ts';
import type {ApprovalInput, PairingExpectation} from './local-pairing-v1.ts';

type TextChannel = {
  readonly readyState: string;
  onmessage: ((event: MessageEvent) => void) | null;
  onclose: ((event: Event) => void) | null;
  onerror: ((event: RTCErrorEvent) => void) | null;
  send(data: string): void;
  close(): void;
};
const copy32 = (value: Uint8Array): Uint8Array => {
  if (!(value instanceof Uint8Array) || value.length !== 32) throw new TypeError('browser_pairing_invalid');
  return Uint8Array.from(value);
};

export type BrowserPairingInput = Readonly<{
  channel: TextChannel;
  expected: PairingExpectation;
  /** A previously verified local approval, never fetched from rendezvous discovery. */
  retainedApproval?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}>;

export type BrowserPairingHandoff = Readonly<{
  approval: ApprovalInput;
  approvalEnvelope: string;
  /** Install the next protocol handler once; no terminal frame is released before this call. */
  handoff(next: (event: {data: unknown}) => void): void;
}>;

/** Prove the paired runner before handing its data channel to inventory or PTY. */
export function awaitBrowserPairingProof(input: BrowserPairingInput): Promise<BrowserPairingHandoff> {
  const {channel, expected, signal} = input;
  const timeoutMs = input.timeoutMs ?? 60_000;
  if (channel.readyState !== 'open' || signal?.aborted || channel.onmessage || channel.onclose || channel.onerror ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) {
    channel.close();
    return Promise.reject(new Error('browser_pairing_invalid'));
  }
  let state: 'approval' | 'attestation' | 'verifying' | 'ready' | 'closed' =
    input.retainedApproval === undefined ? 'approval' : 'attestation';
  // The caller can change its byte views while WebCrypto verification is pending.
  let pinned: PairingExpectation;
  try {
    pinned = {...expected,
      runnerPublicKey: copy32(expected.runnerPublicKey),
      browserFingerprint: copy32(expected.browserFingerprint),
      runnerFingerprint: copy32(expected.runnerFingerprint),
      pairingChallenge: copy32(expected.pairingChallenge),
      attemptNonce: copy32(expected.attemptNonce)};
  } catch {
    channel.close();
    return Promise.reject(new Error('browser_pairing_invalid'));
  }
  let approvalText = input.retainedApproval ?? '';
  let handedOff = false;
  let queuedBytes = 0;
  const queued: Array<{data: unknown}> = [];
  let nextHandler: ((event: {data: unknown}) => void) | null = null;

  return new Promise<BrowserPairingHandoff>((resolve, reject) => {
    const cleanupPending = () => {
      clearTimeout(timer);
    };
    const fail = (reason: string) => {
      if (state === 'closed') return;
      state = 'closed';
      cleanupPending();
      signal?.removeEventListener('abort', onAbort);
      queued.length = 0;
      channel.close();
      reject(new Error(reason));
    };
    const onAbort = () => fail('browser_pairing_cancelled');
    const timer = setTimeout(() => fail('browser_pairing_timeout'), timeoutMs);
    const guardedNext = (event: {data: unknown}) => {
      if (state !== 'ready') return;
      if (typeof event.data !== 'string' || event.data.length > 65_536) {
        fail('browser_pairing_frame_invalid'); return;
      }
      try {
        const value: unknown = JSON.parse(event.data);
        if (value && typeof value === 'object' && !Array.isArray(value) &&
            ['pairing_approval_v1', 'pairing_attestation_v1', 'pairing_ready_v1'].includes(
              (value as Record<string, unknown>).kind as string)) {
          fail('browser_pairing_duplicate_proof'); return;
        }
      } catch { /* The next protocol validates its own frame. */ }
      if (!handedOff) {
        queuedBytes += event.data.length;
        if (queued.length >= 4 || queuedBytes > 65_536) {
          fail('browser_pairing_handoff_overflow'); return;
        }
        queued.push(event);
        return;
      }
      try { nextHandler?.(event); }
      catch { fail('browser_pairing_next_failed'); }
    };
    channel.onclose = () => fail('browser_pairing_channel_closed');
    channel.onerror = () => fail('browser_pairing_channel_failed');
    channel.onmessage = event => {
      if (state === 'ready') { guardedNext(event); return; }
      if (state === 'closed') return;
      if (state === 'verifying' || typeof event.data !== 'string' || event.data.length > 2048) {
        fail('browser_pairing_order_invalid'); return;
      }
      let envelope: ReturnType<typeof parseSignedEnvelope>;
      try { envelope = parseSignedEnvelope(event.data); }
      catch { fail('browser_pairing_proof_invalid'); return; }
      if (state === 'approval') {
        if (envelope.kind !== 'pairing_approval_v1') { fail('browser_pairing_approval_missing'); return; }
        approvalText = event.data;
        state = 'attestation';
        return;
      }
      if (envelope.kind !== 'pairing_attestation_v1') { fail('browser_pairing_attestation_missing'); return; }
      state = 'verifying';
      const current: PairingExpectation = {...pinned,
        nowSeconds: Math.max(pinned.nowSeconds, Math.floor(Date.now() / 1000))};
      void verifyPairingEvidence(approvalText, event.data, current).then(approval => {
        if (state !== 'verifying' || channel.readyState !== 'open' || signal?.aborted) return;
        state = 'ready';
        channel.onmessage = guardedNext;
        try { channel.send(encodePairingReadyFrame(pinned.attemptNonce)); }
        catch { fail('browser_pairing_ready_failed'); return; }
        cleanupPending();
        resolve(Object.freeze({approval, approvalEnvelope: approvalText,
          handoff(next: (event: {data: unknown}) => void) {
            if (state !== 'ready' || handedOff || typeof next !== 'function' || channel.readyState !== 'open') {
              fail('browser_pairing_handoff_invalid');
              throw new Error('browser_pairing_handoff_invalid');
            }
            signal?.removeEventListener('abort', onAbort);
            handedOff = true;
            nextHandler = next;
            try {
              for (const item of queued) {
                if (state !== 'ready') break;
                next(item);
              }
            } catch (error) {
              fail('browser_pairing_next_failed');
              throw error;
            } finally { queued.length = 0; queuedBytes = 0; }
          }}));
      }).catch(() => fail('browser_pairing_proof_invalid'));
    };
    signal?.addEventListener('abort', onAbort, {once: true});
    if (signal?.aborted) onAbort();
  });
}
