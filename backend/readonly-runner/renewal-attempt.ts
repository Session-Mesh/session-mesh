// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {randomBytes} from 'node:crypto';
import {readRenewalRequest} from '../../static/browser-renewal-v1.ts';
import type {LocalPairingProvider} from './local-pairing-provider.ts';

export type Selection = Readonly<{id: string; registration: string; runner: string;
  deadlineMs: number; signal: AbortSignal}>;

export type RenewalPrompt = Readonly<{
  createdMonotonicMs: number;
  expiresMonotonicMs: number;
  live(): boolean;
  confirm(ask: (cancel: AbortSignal) => Promise<boolean>): Promise<boolean>;
}>;

// Construct once per negotiated selection, from the issuer/account's local provider.
// This only correlates the exchange before consent. No challenge is a grant.
export function renewalAttempt(provider: LocalPairingProvider, selection: Selection,
  clock = () => performance.now()) {
  const {id, registration, runner, deadlineMs, signal} = selection;
  const matches = provider.matchesExpiredApproval;
  let started = false;
  let previous = clock();
  let deadline = deadlineMs;
  let pending: {created: number; digest: string; challenge: string} | undefined;
  function live() {
    const now = clock();
    if (signal.aborted || !Number.isFinite(deadline) || !Number.isFinite(previous) ||
        previous < 0 || !Number.isFinite(now) || now < previous || now >= deadline) return false;
    previous = now;
    return true;
  }
  return Object.freeze({
    async begin(bytes: Uint8Array) {
      if (started || !matches) return null;
      started = true;
      try {
        const {approval_sha256: digest} = readRenewalRequest(bytes, id);
        const binding = {id, approval_sha256: digest};
        if (!live() || !await matches(registration, runner, digest) || !live()) return null;
        deadline = Math.min(deadline, previous + 60_000);
        const challenge = randomBytes(32).toString('base64url');
        pending = {created: previous, digest, challenge};
        return Object.freeze({kind: 'browser_renewal_challenge_v1' as const, ...binding, pairing_challenge: challenge});
      } catch { return null; }
    },
    async takeForConfirmation(selectionId: string, challenge: string, fingerprint: Uint8Array): Promise<RenewalPrompt | null> {
      const row = pending;
      pending = undefined;
      if (!row || !matches || selectionId !== id || challenge !== row.challenge ||
          !(fingerprint instanceof Uint8Array) || fingerprint.length !== 32) return null;
      const observed = Uint8Array.from(fingerprint);
      try {
        if (!live() || !await matches(registration, runner, row.digest, observed) || !live()) return null;
        // Hold the cutoff through the local prompt, including a concurrent attempt close.
        let consumed = false;
        return Object.freeze({createdMonotonicMs: row.created, expiresMonotonicMs: deadline, live,
          async confirm(ask: (cancel: AbortSignal) => Promise<boolean>) {
            if (consumed) return false;
            consumed = true;
            if (!live()) return false;
            const cancelled = new AbortController();
            let stop!: () => void;
            const closed = new Promise<false>(resolve => {
              stop = () => { resolve(false); cancelled.abort(); };
            });
            signal.addEventListener('abort', stop, {once: true});
            const timer = setTimeout(stop, Math.ceil(deadline - previous));
            try {
              const accepted = await Promise.race([closed, ask(cancelled.signal)]);
              return accepted === true && !cancelled.signal.aborted && live();
            } finally {
              clearTimeout(timer);
              signal.removeEventListener('abort', stop);
            }
          },
        });
      } catch { return null; }
    },
  });
}
