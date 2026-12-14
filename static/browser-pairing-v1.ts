// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {encodePairingReadyFrame, parseSignedEnvelope, verifyPairingEvidence} from './local-pairing-v1.ts';
import type {ApprovalInput, PairingExpectation} from './local-pairing-v1.ts';
import {createRunnerOutputSource} from './runner-output-source.ts';
import type {RunnerOutputChannel, RunnerOutputProtocol, ScopedRunnerRequest} from './runner-output-source.ts';

const encoder = new TextEncoder();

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
  /** Attach one output source through a single listener after the signed proof. */
  attachOutput(options: RunnerOutputProtocol, requestScoped: ScopedRunnerRequest):
    ReturnType<typeof createRunnerOutputSource>;
}>;

/** Forward only proof-gated frames. The output source never listens to the raw channel. */
function outputBridge(channel: TextChannel): RunnerOutputChannel & {deliver(data: unknown): void} {
  const raw = channel as unknown as RunnerOutputChannel;
  if (typeof raw.addEventListener !== 'function' || typeof raw.removeEventListener !== 'function' ||
      raw.label !== 'terminal-output' || !raw.ordered ||
      raw.maxRetransmits !== null || raw.maxPacketLifeTime !== null) {
    channel.close(); throw new Error('browser_pairing_channel_invalid');
  }
  const messages = new EventTarget();
  function addEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
  function addEventListener(type: 'close' | 'error', listener: (event: Event) => void): void;
  function addEventListener(type: 'message' | 'close' | 'error',
    listener: ((event: Event) => void) | ((event: MessageEvent) => void)) {
    if (type === 'message') messages.addEventListener(type, listener as EventListener);
    else raw.addEventListener(type, listener as (event: Event) => void);
  }
  return {
    get ordered() { return raw.ordered; },
    get maxRetransmits() { return raw.maxRetransmits; },
    get maxPacketLifeTime() { return raw.maxPacketLifeTime; },
    get label() { return raw.label; },
    get readyState() { return raw.readyState; },
    get binaryType() { return raw.binaryType; },
    set binaryType(value) { raw.binaryType = value; },
    send(data) { raw.send(data); },
    close() { raw.close(); },
    addEventListener,
    removeEventListener(type: 'message', listener: (event: MessageEvent) => void) {
      messages.removeEventListener(type, listener as EventListener);
    },
    deliver(data) { messages.dispatchEvent(new MessageEvent('message', {data})); },
  };
}

/** Prove the paired runner before handing its data channel to inventory or PTY. */
export function awaitBrowserPairingProof(input: BrowserPairingInput): Promise<BrowserPairingHandoff> {
  const {channel, expected, signal} = input;
  const timeoutMs = input.timeoutMs ?? 60_000;
  if (channel.readyState !== 'open' || signal?.aborted || channel.onmessage || channel.onclose || channel.onerror ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) {
    channel.close();
    return Promise.reject(new Error('browser_pairing_invalid'));
  }
  if (input.retainedApproval !== undefined &&
      (typeof input.retainedApproval !== 'string' ||
        input.retainedApproval.length > 2048 || encoder.encode(input.retainedApproval).length > 2048)) {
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
      if (event.data instanceof ArrayBuffer) {
        // Terminal output is binary. It belongs only to the attached output
        // source, after the proof and ready exchange, never to the pre-handoff queue.
        if (!handedOff || event.data.byteLength > 65_536) {
          fail('browser_pairing_frame_invalid'); return;
        }
        try { nextHandler?.(event); }
        catch { fail('browser_pairing_next_failed'); }
        return;
      }
      if (typeof event.data !== 'string' || event.data.length > 65_536) {
        fail('browser_pairing_frame_invalid'); return;
      }
      const frameBytes = encoder.encode(event.data).length;
      if (frameBytes > 65_536) { fail('browser_pairing_frame_invalid'); return; }
      try {
        const value: unknown = JSON.parse(event.data);
        if (value && typeof value === 'object' && !Array.isArray(value) &&
            ['pairing_approval_v1', 'pairing_attestation_v1', 'pairing_ready_v1'].includes(
              (value as Record<string, unknown>).kind as string)) {
          fail('browser_pairing_duplicate_proof'); return;
        }
      } catch { /* The next protocol validates its own frame. */ }
      if (!handedOff) {
        queuedBytes += frameBytes;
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
        const handoff = (next: (event: {data: unknown}) => void) => {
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
          };
        resolve(Object.freeze({approval, approvalEnvelope: approvalText,
          attachOutput(options: RunnerOutputProtocol, requestScoped: ScopedRunnerRequest) {
            let source: ReturnType<typeof createRunnerOutputSource> | null = null;
            try {
              if (options.protocol !== 'inventory-v2') throw new Error('browser_pairing_protocol_invalid');
              const bridge = outputBridge(channel);
              source = createRunnerOutputSource(bridge, options, requestScoped);
              handoff(event => bridge.deliver(event.data));
              if (channel.readyState !== 'open') throw new Error('browser_pairing_handoff_invalid');
              return source;
            } catch (error) {
              source?.dispose();
              channel.close();
              throw error;
            }
          }}));
      }).catch(() => fail('browser_pairing_proof_invalid'));
    };
    signal?.addEventListener('abort', onAbort, {once: true});
    if (signal?.aborted) onAbort();
  });
}
