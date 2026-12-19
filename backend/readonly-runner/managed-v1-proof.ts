// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {parsePairingReadyFrame, parseSignedEnvelope, sha256Bytes} from '../../static/local-pairing-v1.ts';
import type {LocalPairingDecision} from './local-pairing-provider.ts';

type TextChannel = {
  readonly readyState: string;
  onmessage?: ((event: {data: string | Buffer}) => void) | null | undefined;
  onclose?: (() => void) | null | undefined;
  onerror?: ((event: never) => void) | null | undefined;
  send(data: string): void;
  close(): void;
};

export type PairingProofInput = Readonly<{
  decision: LocalPairingDecision;
  attemptNonce: Uint8Array;
  runnerFingerprint: Uint8Array;
  offerSdp: string;
  answerSdp: string;
  channel: TextChannel;
  signal?: AbortSignal;
  timeoutMs?: number;
}>;

export type PairingReadyHandoff = Readonly<{
  readonly guardFailed?: boolean;
  /** Install the next protocol handler atomically. Duplicate ready frames remain forbidden. */
  handoff: (next: (event: {data: unknown}) => void) => void;
}>;

/**
 * No caller may open inventory or PTY until this promise resolves and hands off the channel.
 * The caller must first verify that the actual DTLS remote certificate fingerprint
 * equals decision.browserFingerprint. The signed SDP and this helper do not prove that.
 */
export async function sendProofAndAwaitReady(input: PairingProofInput): Promise<PairingReadyHandoff> {
  const {decision, channel, signal} = input;
  const timeoutMs = input.timeoutMs ?? 60_000;
  if (channel.readyState !== 'open' || signal?.aborted ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000 ||
      !(input.attemptNonce instanceof Uint8Array) || input.attemptNonce.length !== 32 ||
      !(input.runnerFingerprint instanceof Uint8Array) || input.runnerFingerprint.length !== 32 ||
      !(decision.browserFingerprint instanceof Uint8Array) || decision.browserFingerprint.length !== 32)
    { channel.close(); throw new Error('pairing_proof_invalid'); }

  // The caller can still mutate its views while an attestation awaits disk I/O.
  const nonce = Uint8Array.from(input.attemptNonce);
  const runnerFingerprint = Uint8Array.from(input.runnerFingerprint);
  const browserFingerprint = Uint8Array.from(decision.browserFingerprint);
  const lifetime = new AbortController();
  const timer = setTimeout(() => lifetime.abort(new Error('pairing_proof_timeout')), timeoutMs);
  const onExternalAbort = () => lifetime.abort(new Error('pairing_proof_cancelled'));
  const onPostReadyAbort = () => channel.close();
  const onEarlyMessage = () => lifetime.abort(new Error('pairing_ready_invalid'));
  const onClose = () => lifetime.abort(new Error('pairing_channel_closed'));
  const onError = () => lifetime.abort(new Error('pairing_channel_failed'));
  const abort = new Promise<never>((_resolve, reject) => {
    lifetime.signal.addEventListener('abort', () => reject(lifetime.signal.reason), {once: true});
  });
  signal?.addEventListener('abort', onExternalAbort, {once: true});
  channel.onmessage = onEarlyMessage;
  channel.onclose = onClose;
  channel.onerror = onError;
  try {
    if (signal?.aborted || channel.readyState !== 'open') onExternalAbort();
    const encoder = new TextEncoder();
    const prepare = async () => decision.attest({account: decision.account,
      registration: decision.registration, runner: decision.runner,
      browserFingerprint, approvalEnvelope: decision.approvalEnvelope,
      attemptNonce: nonce, runnerFingerprint,
      offerSha256: await sha256Bytes(encoder.encode(input.offerSdp)),
      answerSha256: await sha256Bytes(encoder.encode(input.answerSdp))});
    const attestationText = await Promise.race([prepare(), abort]);
    if (parseSignedEnvelope(decision.approvalEnvelope).kind !== 'pairing_approval_v1' ||
        parseSignedEnvelope(attestationText).kind !== 'pairing_attestation_v1' ||
        channel.readyState !== 'open' || lifetime.signal.aborted) throw new Error('pairing_proof_invalid');
    await Promise.race([new Promise<void>((resolve, reject) => {
      let proofSent = false;
      let premature = false;
      let readySeen = false;
      channel.onmessage = event => {
        if (readySeen) { channel.close(); return; }
        if (!proofSent || typeof event.data !== 'string') {
          premature = true; reject(new Error('pairing_ready_invalid')); return;
        }
        try { parsePairingReadyFrame(event.data, nonce); readySeen = true; resolve(); }
        catch { reject(new Error('pairing_ready_invalid')); }
      };
      if (decision.mode === 'new') channel.send(decision.approvalEnvelope);
      if (premature || channel.readyState !== 'open' || lifetime.signal.aborted)
        throw new Error('pairing_proof_send_failed');
      channel.send(attestationText);
      if (premature || channel.readyState !== 'open' || lifetime.signal.aborted)
        throw new Error('pairing_proof_send_failed');
      proofSent = true;
    }), abort]);
    if (channel.readyState !== 'open' || lifetime.signal.aborted) throw new Error('pairing_ready_invalid');
    const queued: Array<{data: unknown}> = [];
    let queuedBytes = 0;
    let guardFailed = false;
    const rejectFrame = () => { guardFailed = true; channel.close(); };
    const guard = (event: {data: unknown}) => {
      if (typeof event.data !== 'string') { rejectFrame(); return; }
      if (event.data.length > 65_536) { rejectFrame(); return; }
      try {
        const value: unknown = JSON.parse(event.data);
        if (value && typeof value === 'object' && !Array.isArray(value) &&
            (value as Record<string, unknown>).kind === 'pairing_ready_v1') {
          rejectFrame(); return;
        }
      } catch { /* The next protocol validates its own frame. */ }
      if (!handedOff) {
        queuedBytes += event.data.length;
        if (queued.length === 4 || queuedBytes > 65_536) { rejectFrame(); return; }
        queued.push(event); return;
      }
      try { nextHandler?.(event); }
      catch { rejectFrame(); }
    };
    let handedOff = false;
    let nextHandler: ((event: {data: unknown}) => void) | null = null;
    channel.onmessage = guard;
    signal?.addEventListener('abort', onPostReadyAbort, {once: true});
    if (signal?.aborted) { channel.close(); throw new Error('pairing_proof_cancelled'); }
    return Object.freeze({get guardFailed() { return guardFailed; }, handoff(next: (event: {data: unknown}) => void) {
      if (handedOff || typeof next !== 'function' || channel.readyState !== 'open' || signal?.aborted) {
        channel.close(); throw new Error('pairing_handoff_invalid');
      }
      handedOff = true;
      nextHandler = next;
      try {
        for (const event of queued) {
          if (channel.readyState !== 'open') break;
          next(event);
        }
      } catch (error) {
        channel.close();
        throw error;
      } finally {
        queued.length = 0;
      }
    }});
  } catch (error) {
    channel.close();
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onExternalAbort);
    if (channel.readyState === 'open')
      channel.onclose = () => signal?.removeEventListener('abort', onPostReadyAbort);
    else {
      signal?.removeEventListener('abort', onPostReadyAbort);
      channel.onclose = null;
    }
    channel.onerror = null;
  }
}
