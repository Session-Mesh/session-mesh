// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import type {RemoteDiscoveryResult, RemoteRegistration} from './remote-runner-discovery.ts';

type Observation =
  | {kind: 'pending_local_confirmation' | 'checking' | 'expired' | 'refused'}
  | {kind: 'unavailable' | 'unauthorized' | 'inventory_pending' | 'stale'}
  | {kind: 'registered'; registration: RemoteRegistration};

// The account host invalidates this signal on logout, account or request change.
// A read never creates, confirms, submits or connects a runner.
export async function observeAttachment(
  requestId: string,
  signal: AbortSignal,
  status: (id: string, signal: AbortSignal) => Promise<unknown>,
  discover: (signal: AbortSignal) => Promise<RemoteDiscoveryResult>,
): Promise<Observation> {
  if (signal.aborted) return {kind: 'stale'};
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(requestId)) return {kind: 'unavailable'};
  try {
    const value = await status(requestId, signal);
    if (signal.aborted) return {kind: 'stale'};
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {kind: 'unavailable'};
    const row = value as Record<string, unknown>;
    if (row.request_id !== requestId || !Number.isSafeInteger(row.expires_at) ||
        (row.expires_at as number) <= 0 ||
        Object.keys(row).sort().join(',') !== (row.status === 'attached'
          ? 'expires_at,request_id,runner_id,status' : 'expires_at,request_id,status'))
      return {kind: 'unavailable'};
    switch (row.status) {
      case 'pending_local_confirmation':
      case 'checking':
      case 'expired':
      case 'refused':
        return {kind: row.status};
      case 'attached': {
        if (typeof row.runner_id !== 'string' || !/^[\x21-\x7e]{1,128}$/.test(row.runner_id))
          return {kind: 'unavailable'};
        const runnerId = row.runner_id;
        const inventory = await discover(signal);
        if (signal.aborted) return {kind: 'stale'};
        if (inventory.kind !== 'ready') return {kind: inventory.kind};
        const matches = inventory.registrations.filter(entry => entry.runnerId === runnerId);
        if (!matches.length) return {kind: 'inventory_pending'};
        if (matches.length !== 1) return {kind: 'unavailable'};
        if (matches[0]!.registrationId !== requestId) return {kind: 'inventory_pending'};
        return {kind: 'registered', registration: matches[0]!};
      }
      default: return {kind: 'unavailable'};
    }
  } catch {
    return {kind: signal.aborted ? 'stale' : 'unavailable'};
  }
}
