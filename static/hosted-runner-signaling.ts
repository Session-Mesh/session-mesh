// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import type {ScopedSignaling, SignalEvent} from './browser-runner-follow.ts';
import type {SignalMessage} from './runner-signaling-v1.ts';

const PIN = /^(?:[0-9a-f]{2}:){31}[0-9a-f]{2}$/i;
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const exact = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

type Fetch = typeof fetch;
type Registration = Readonly<{registrationId: string; runnerId: string}>;
type Selected = Readonly<{id: string; runner: Registration}>;

function request(fetcher: Fetch, csrf: string, path: string, body: unknown, signal: AbortSignal) {
  return fetcher(path, {method: 'POST', credentials: 'same-origin', mode: 'same-origin', cache: 'no-store',
    redirect: 'error', headers: {'Content-Type': 'application/json', 'X-ID-CSRF': csrf},
    body: JSON.stringify(body), signal});
}

/** Server-approved runner pin and sequence-scoped signaling for one Account selection. */
export async function resolveHostedRunnerPin(fetcher: Fetch, csrf: string, runner: Registration,
  signal: AbortSignal): Promise<string | null> {
  const response = await request(fetcher, csrf, '/coordination/v1/runner-pin',
    {runner_id: runner.runnerId, registration_id: runner.registrationId}, signal);
  if (response.status === 403 || response.status === 404) return null;
  if (response.status !== 200) throw new Error('runner_pin_unavailable');
  const value: unknown = await response.json();
  if (!object(value) || !exact(value, ['sha256']) || typeof value.sha256 !== 'string' || !PIN.test(value.sha256))
    throw new TypeError('runner_pin_invalid');
  return value.sha256.toUpperCase();
}

export function createHostedRunnerSignaling(fetcher: Fetch, csrf: string, selected: Selected) {
  const {id} = selected;
  return {
    signaling: {
      async receive(after: number, signal: AbortSignal): Promise<readonly SignalEvent[]> {
        const response = await request(fetcher, csrf, '/coordination/v1/receive', {id, after}, signal);
        if (response.status !== 200) throw new Error('runner_signal_unavailable');
        const value: unknown = await response.json();
        if (!Array.isArray(value) || value.length > 34) throw new TypeError('runner_signal_batch');
        return value.map(event => {
          if (!object(event) || !exact(event, ['sequence', 'message']) ||
              !Number.isSafeInteger(event.sequence) || (event.sequence as number) < 0)
            throw new TypeError('runner_signal_event_invalid');
          return {sequence: event.sequence as number, message: event.message};
        });
      },
      async submit(sequence: number, message: SignalMessage, signal: AbortSignal): Promise<void> {
        const response = await request(fetcher, csrf, '/coordination/v1/submit', {id, sequence, message}, signal);
        if (response.status !== 200) throw new Error('runner_signal_submit_unavailable');
        const value: unknown = await response.json();
        if (!object(value) || !exact(value, ['status']) || value.status !== 'accepted')
          throw new TypeError('runner_signal_submit_rejected');
      },
    } satisfies ScopedSignaling,
  };
}
