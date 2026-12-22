// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {approvalDigest} from '../../static/browser-renewal-v1.ts';
import type {LocalPairingDecision, LocalPairingProvider} from './local-pairing-provider.ts';
import type {SessionIdentity} from './managed-inventory.ts';
import type {DocumentAuthority} from './scoped-session-client.ts';
import {timingSafeEqual} from 'node:crypto';
import type {PairingConsentRequest} from './local-pairing-provider.ts';
import type {ManagedV1Console} from './managed-v1-console.ts';

export type PreConsentAttempt = Readonly<{
  account: string; registration: string; runner: string;
  selection: string; answerSdp: string; attemptNonce: Uint8Array; pairingChallenge: Uint8Array;
  browserFingerprint: Uint8Array;
}>;

export class UnapprovedPrompt extends Error {
  readonly diagnostic: 'consent_timeout' | 'consent_declined' | 'approval_conflict';
  constructor(reason: UnapprovedPrompt['diagnostic']) {
    super('pairing_denied');
    this.diagnostic = reason;
  }
}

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

  async approveBeforeTransport(attempt: PreConsentAttempt,
    discardInvitation?: (challenge: Uint8Array) => Promise<boolean>,
    retireConflictingInvitation?: (attempt: PreConsentAttempt) => Promise<boolean>): Promise<void> {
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
    if (retireConflictingInvitation && await retireConflictingInvitation({...snapshot,
      browserFingerprint: Uint8Array.from(snapshot.browserFingerprint),
      pairingChallenge: Uint8Array.from(snapshot.pairingChallenge),
      attemptNonce: Uint8Array.from(snapshot.attemptNonce)})) {
      this.console.approvalConflict();
      throw new UnapprovedPrompt('approval_conflict');
    }
    if (this.console.closed || this.signal.aborted) throw new Error('pairing_denied');
    const deadlineMs = this.nowMs() + 60_000;
    if (!Number.isFinite(deadlineMs)) throw new Error('pairing_consent_invalid');
    let prompted = false;
    const expiresAtSeconds = this.nowSeconds() + 60;
    const approved = await this.console.confirm({account: snapshot.account,
      registration: snapshot.registration, runner: snapshot.runner,
      browserFingerprint: Uint8Array.from(snapshot.browserFingerprint),
      pairingChallenge: Uint8Array.from(snapshot.pairingChallenge),
      attemptNonce: Uint8Array.from(snapshot.attemptNonce), expiresAtSeconds},
    () => { prompted = true; });
    if (this.console.closed || this.signal.aborted) throw new Error('pairing_denied');
    const expired = this.nowMs() >= deadlineMs || this.nowSeconds() >= expiresAtSeconds;
    if (!approved || expired) {
      // Only resume listening once this exact local invitation is retired.
      if (prompted && await discardInvitation?.(snapshot.pairingChallenge))
        throw new UnapprovedPrompt(expired ? 'consent_timeout' : 'consent_declined');
      throw new Error('pairing_denied');
    }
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

/** The shorter of the local approval and observed certificate lifetimes bounds an open terminal. */
export function ownerTerminalDeadline(approvalExpirySeconds: number, certificateExpiryMs: number): AbortSignal | null {
  const remaining = Math.min(approvalExpirySeconds * 1000, certificateExpiryMs) - Date.now();
  if (!Number.isSafeInteger(remaining) || remaining <= 0 || remaining > 2147483647) return null;
  return AbortSignal.timeout(remaining);
}

type OwnerPolicy = Readonly<{
  approval: string;
  sessions: readonly SessionIdentity[];
  current?: (session: SessionIdentity) => Promise<boolean>;
}>;

/** A local owner grant is scoped to one signed browser approval and the
 * configured PTY incarnations. Re-read the current approval before opening
 * each writer, even after a successful pairing proof on this connection. */
export async function ownerControlAllowed(
  provider: Pick<LocalPairingProvider, 'authorize'>, decision: LocalPairingDecision,
  policy: OwnerPolicy,
  request: SessionIdentity & {browserFingerprint: Uint8Array}, signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted || request.browserFingerprint.length !== 32 ||
      decision.browserFingerprint.length !== 32 ||
      !timingSafeEqual(request.browserFingerprint, decision.browserFingerprint) ||
      !policy.sessions.some(row => row.name === request.name && row.created === request.created)) return false;
  try {
    if (await approvalDigest(decision.approvalEnvelope) !== policy.approval || signal.aborted) return false;
    const current = await provider.authorize({registration: decision.registration, runner: decision.runner,
      browserFingerprint: Uint8Array.from(decision.browserFingerprint)});
    if (policy.current && (signal.aborted || !await policy.current(request))) return false;
    return !signal.aborted && current?.mode === 'existing' && current.account === decision.account &&
      current.registration === decision.registration && current.runner === decision.runner &&
      current.approvalEnvelope === decision.approvalEnvelope &&
      timingSafeEqual(current.browserFingerprint, decision.browserFingerprint);
  } catch { return false; }
}

/** Recheck the retained approval on each local read. The document grant is
 * separate from control and mesh-web also checks its own configured binding. */
export function ownerDocumentAuthority(
  provider: Pick<LocalPairingProvider, 'authorize'>, decision: LocalPairingDecision,
  policy: OwnerPolicy,
  browserFingerprint: Uint8Array, documentApproval: string | undefined,
): DocumentAuthority {
  const fingerprint = Uint8Array.from(browserFingerprint);
  return async (session, signal) => {
    if (!documentApproval || documentApproval !== policy.approval) return null;
    return await ownerControlAllowed(provider, decision, policy,
      {...session, browserFingerprint: fingerprint}, signal) ? documentApproval : null;
  };
}
