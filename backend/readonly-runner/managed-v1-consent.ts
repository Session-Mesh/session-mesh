// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {timingSafeEqual} from 'node:crypto';
import type {PairingConsentRequest} from './local-pairing-provider.ts';
import type {ManagedV1Console} from './managed-v1-console.ts';

export type PreConsentAttempt = Readonly<{
  account: string; registration: string; runner: string;
  selection: string; answerSdp: string; attemptNonce: Uint8Array; pairingChallenge: Uint8Array;
  browserFingerprint: Uint8Array;
}>;

/** One local human decision for one exact browser answer, consumed by the provider after DTLS. */
export class ManagedV1ConsentGate {
  private readonly console: ManagedV1Console;
  private readonly signal: AbortSignal;
  private readonly nowMs: () => number;
  private readonly nowSeconds: () => number;
  private ticket: (PreConsentAttempt & {deadlineMs: number}) | null = null;

  constructor(console: ManagedV1Console, signal: AbortSignal,
    nowMs: () => number = () => performance.now(),
    nowSeconds: () => number = () => Math.floor(Date.now() / 1000)) {
    this.console = console; this.signal = signal; this.nowMs = nowMs; this.nowSeconds = nowSeconds;
  }

  async approveBeforeTransport(attempt: PreConsentAttempt): Promise<void> {
    if (this.ticket || this.console.closed || this.signal.aborted ||
        typeof attempt.selection !== 'string' || attempt.selection.length < 1 || attempt.selection.length > 512 ||
        typeof attempt.answerSdp !== 'string' || Buffer.byteLength(attempt.answerSdp, 'utf8') > 16_384 ||
        ![attempt.attemptNonce, attempt.pairingChallenge, attempt.browserFingerprint].every(value =>
          value instanceof Uint8Array && value.length === 32)) throw new Error('pairing_consent_invalid');
    // Both the caller and console callbacks may retain mutable byte views across the human wait.
    const snapshot = {account: attempt.account, registration: attempt.registration, runner: attempt.runner,
      selection: attempt.selection, answerSdp: attempt.answerSdp,
      attemptNonce: Uint8Array.from(attempt.attemptNonce),
      pairingChallenge: Uint8Array.from(attempt.pairingChallenge),
      browserFingerprint: Uint8Array.from(attempt.browserFingerprint)};
    const deadlineMs = this.nowMs() + 60_000;
    if (!Number.isFinite(deadlineMs)) throw new Error('pairing_consent_invalid');
    const approved = await this.console.confirm({account: snapshot.account,
      registration: snapshot.registration, runner: snapshot.runner,
      browserFingerprint: Uint8Array.from(snapshot.browserFingerprint),
      pairingChallenge: Uint8Array.from(snapshot.pairingChallenge),
      attemptNonce: Uint8Array.from(snapshot.attemptNonce), expiresAtSeconds: this.nowSeconds() + 60});
    if (!approved || this.console.closed || this.signal.aborted || this.nowMs() >= deadlineMs)
      throw new Error('pairing_denied');
    this.ticket = {...snapshot, deadlineMs};
  }

  consume(request: PairingConsentRequest, selection: string, answerSdp: string,
    attemptNonce: Uint8Array): boolean {
    const ticket = this.ticket;
    this.ticket = null;
    if (!ticket || this.console.closed || this.signal.aborted || this.nowMs() >= ticket.deadlineMs ||
        ticket.selection !== selection || ticket.answerSdp !== answerSdp ||
        ticket.account !== request.account || ticket.registration !== request.registration ||
        ticket.runner !== request.runner || request.expiresAtSeconds <= this.nowSeconds() ||
        !(attemptNonce instanceof Uint8Array) || attemptNonce.length !== 32 ||
        !(request.browserFingerprint instanceof Uint8Array) || request.browserFingerprint.length !== 32 ||
        !(request.pairingChallenge instanceof Uint8Array) || request.pairingChallenge.length !== 32) return false;
    return timingSafeEqual(ticket.attemptNonce, attemptNonce) &&
      timingSafeEqual(ticket.browserFingerprint, request.browserFingerprint) &&
      timingSafeEqual(ticket.pairingChallenge, request.pairingChallenge);
  }

  clear(): void { this.ticket = null; }
}
