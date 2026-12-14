// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import type {RemoteRegistration, RemoteRunnerSelection} from './remote-runner-discovery.ts';
import type {PublicAccountFetch} from './public-account-bearer.ts';

export type LocalRunnerRecordReady = Readonly<{
  runner: RemoteRegistration;
  /** A local QR record or retained approval is ready. This is not transport pairing proof. */
  state: 'local_record_ready';
  /** Hand off the ID and linked lifetime; report the eventual follow against the original attempt signal. */
  onPending: (id: string, signal: AbortSignal, attemptSignal: AbortSignal) => void;
}>;
export type ResolvePublicRunnerPairing = (runner: RemoteRegistration, signal: AbortSignal) =>
  Promise<LocalRunnerRecordReady | null>;

const validRunner = (runner: RemoteRegistration): boolean =>
  typeof runner?.registrationId === 'string' && typeof runner?.runnerId === 'string' &&
  /^[\x21-\x7e]{1,128}$/.test(runner.registrationId) && /^[\x21-\x7e]{1,128}$/.test(runner.runnerId);
const validId = (id: unknown): id is string =>
  typeof id === 'string' && /^[A-Za-z0-9_-]{43}$/.test(id);
const aborted = () => new DOMException('Aborted', 'AbortError');

/**
 * A pending request only. The caller must inject a trusted local pairing-v1 adapter;
 * a local QR record, registration IDs, discovery and a browser certificate do not prove
 * the DTLS peer. The adapter must verify the signed transcript and pairing_ready before
 * allowing inventory or PTY access.
 * This module itself starts no signaling, connection, session access or retry.
 */
export function createPublicAccountSelection(fetcher: PublicAccountFetch,
  resolvePairing?: ResolvePublicRunnerPairing, lifetime: AbortSignal = new AbortController().signal): RemoteRunnerSelection {
  return async (runner, signal) => {
    if (!validRunner(runner) || signal.aborted || lifetime.aborted) return 'unavailable';
    if (!resolvePairing) return 'unpaired';
    const handoffAbort = new AbortController();
    const linked = AbortSignal.any([signal, lifetime, handoffAbort.signal]);
    const pairing = await resolvePairing(runner, linked);
    if (linked.aborted) throw aborted();
    if (!pairing || pairing.state !== 'local_record_ready' || typeof pairing.onPending !== 'function' ||
        !validRunner(pairing.runner) ||
        pairing.runner.registrationId !== runner.registrationId ||
        pairing.runner.runnerId !== runner.runnerId) return 'unpaired';
    const headers = {'Content-Type': 'application/json'};
    // One mutation per explicit action. An uncertain response is never replayed.
    const response = await fetcher('/coordination/v1/select', {method: 'POST', headers,
      body: JSON.stringify({registration_id: runner.registrationId, runner_id: runner.runnerId}), signal: linked});
    if (linked.aborted) throw aborted();
    if (response.status === 400 || response.status === 403 || response.status === 429) return 'refused';
    if (response.status !== 201) return 'unavailable';
    let value: unknown;
    try { value = await response.json(); } catch { return 'unavailable'; }
    if (linked.aborted) throw aborted();
    if (!value || typeof value !== 'object' || Array.isArray(value) || !validId((value as Record<string, unknown>).id))
      return 'unavailable';
    try { pairing.onPending((value as {id: string}).id, linked, signal); }
    catch { handoffAbort.abort(); return 'unavailable'; }
    if (linked.aborted) throw aborted();
    return 'pending';
  };
}
