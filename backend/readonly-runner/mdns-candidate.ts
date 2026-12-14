// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {isIP} from 'node:net';
import multicastDns from 'multicast-dns';
import {candidateAddressAllowed} from '../../static/runner-candidate-policy.ts';

const UUID_LOCAL = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.local$/;
const MDNS_TIMEOUT_MS = 3_000;

type Answer = {name?: unknown; type?: unknown; data?: unknown};
type Response = {answers?: readonly Answer[]};
export type MdnsSocket = {
  on(event: 'response', listener: (response: Response) => void): MdnsSocket;
  on(event: 'error', listener: (error: Error) => void): MdnsSocket;
  removeListener(event: 'response', listener: (response: Response) => void): MdnsSocket;
  removeListener(event: 'error', listener: (error: Error) => void): MdnsSocket;
  query(host: string, type: 'A', callback: (error?: Error | null) => void): void;
  destroy(): void;
};

/** Resolve only Chrome's UUID.local ICE host candidate; callers must apply the IP allowlist. */
export async function resolveCandidateAddress(address: string, signal: AbortSignal,
  makeSocket: () => MdnsSocket = multicastDns as () => MdnsSocket,
  timeoutMs = MDNS_TIMEOUT_MS): Promise<string> {
  if (signal.aborted) throw new Error('candidate_address_refused');
  if (isIP(address)) return address;
  if (!UUID_LOCAL.test(address) || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 ||
      timeoutMs > MDNS_TIMEOUT_MS) throw new Error('candidate_address_refused');
  const socket = makeSocket();
  return await new Promise<string>((resolve, reject) => {
    let done = false;
    let timer: ReturnType<typeof setTimeout>;
    const finish = (error?: Error, resolved?: string) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      socket.removeListener('response', onResponse);
      // multicast-dns can emit a second bind error during destroy. Keep the
      // idempotent handler until the destroyed socket is collected.
      try { socket.destroy(); } catch { /* The candidate is already rejected or pinned. */ }
      if (error || !resolved) reject(error ?? new Error('candidate_address_refused'));
      else resolve(resolved);
    };
    const onAbort = () => finish(new Error('candidate_address_refused'));
    const onError = () => finish(new Error('candidate_address_refused'));
    const onResponse = (response: Response) => {
      if (!Array.isArray(response?.answers)) return;
      for (const answer of response.answers) {
        if (!answer || typeof answer !== 'object') continue;
        if (answer.name !== address || answer.type !== 'A') continue;
        if (typeof answer.data !== 'string' || isIP(answer.data) !== 4) {
          finish(new Error('candidate_address_refused'));
          return;
        }
        finish(undefined, answer.data);
        return;
      }
    };
    timer = setTimeout(() => finish(new Error('candidate_address_refused')), timeoutMs);
    try {
      socket.on('response', onResponse);
      socket.on('error', onError);
      signal.addEventListener('abort', onAbort, {once: true});
      if (signal.aborted) { onAbort(); return; }
      socket.query(address, 'A', error => { if (error) onError(); });
    }
    catch { onError(); }
  });
}

/** Ignore individual unusable candidates; the caller must require a viable one before pairing. */
export async function resolveAllowedCandidate(address: string, signal: AbortSignal,
  allowedPrivateCidrs: readonly string[], resolveAddress: typeof resolveCandidateAddress = resolveCandidateAddress):
  Promise<string | null> {
  let pinned: string;
  try { pinned = await resolveAddress(address, signal); }
  catch (error) {
    if (!signal.aborted && error instanceof Error && error.message === 'candidate_address_refused') return null;
    throw error;
  }
  if (signal.aborted) throw new Error('candidate_address_refused');
  return candidateAddressAllowed(pinned, allowedPrivateCidrs) ? pinned : null;
}
