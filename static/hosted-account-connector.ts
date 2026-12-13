// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import type {RemoteRegistration, RemoteRunnerSelection} from './remote-runner-discovery.ts';

export type AccountRestore = 'ready' | 'unauthorized' | 'unavailable';
export type PendingSelection = Readonly<{id: string; runner: RemoteRegistration}>;

const validCsrf = (value: unknown): value is string =>
  typeof value === 'string' && /^[\x21-\x7e]{1,1024}$/.test(value);
const validId = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
const validRunner = ({registrationId, runnerId}: RemoteRegistration): boolean =>
  /^[\x21-\x7e]{1,128}$/.test(registrationId) && /^[\x21-\x7e]{1,128}$/.test(runnerId);
const aborted = () => new DOMException('Aborted', 'AbortError');

/**
 * Opt-in same-origin connector for a hosted Account document. The host starts
 * it; the ordinary local Mesh entry never does. A selection is only a pending
 * request, not presence, association or terminal authority.
 */
export function createHostedAccountConnector(fetcher: typeof fetch = fetch) {
  let csrf: string | null = null;
  let lifetime = new AbortController();
  let generation = 0;
  let selected: PendingSelection | null = null;

  const live = (current: number, signal: AbortSignal) => {
    if (signal.aborted || current !== generation || !csrf) throw aborted();
  };
  const request = (path: string, headers: HeadersInit, body: string, signal: AbortSignal) =>
    fetcher(path, {method: 'POST', credentials: 'same-origin', mode: 'same-origin',
      cache: 'no-store', redirect: 'error', headers, body, signal});

  function end() {
    generation++;
    lifetime.abort();
    lifetime = new AbortController();
    csrf = null;
    selected = null;
  }

  async function restore(signal: AbortSignal = new AbortController().signal): Promise<AccountRestore> {
    end();
    if (signal.aborted) return 'unavailable';
    const current = generation;
    const linked = AbortSignal.any([signal, lifetime.signal]);
    try {
      const response = await request('/session/context',
        {'Content-Type': 'application/json', 'X-ID-Session-Context': '1'}, '{}', linked);
      if (linked.aborted || current !== generation) return 'unavailable';
      if (response.status === 401 || response.status === 403) return 'unauthorized';
      if (response.status !== 200) return 'unavailable';
      const context: unknown = await response.json();
      if (linked.aborted || current !== generation || !context ||
          typeof context !== 'object' || Array.isArray(context)) return 'unavailable';
      const value = (context as Record<string, unknown>).csrf;
      if (!validCsrf(value)) return 'unavailable';
      csrf = value;
      return 'ready';
    } catch { return 'unavailable'; }
  }

  async function readDiscovery(signal: AbortSignal): Promise<Response> {
    if (!csrf) return new Response(null, {status: 401});
    const current = generation;
    const linked = AbortSignal.any([signal, lifetime.signal]);
    live(current, linked);
    const response = await request('/discovery', {'X-ID-CSRF': csrf}, '', linked);
    live(current, linked);
    return response;
  }

  const selectRegistration: RemoteRunnerSelection = async (runner, signal) => {
    if (!csrf || !validRunner(runner)) return 'refused';
    const current = generation;
    const linked = AbortSignal.any([signal, lifetime.signal]);
    live(current, linked);
    // Exactly one mutation. A timeout, broken response or abort has an
    // uncertain outcome and must never be retried by this connector.
    const response = await request('/coordination/v1/select',
      {'Content-Type': 'application/json', 'X-ID-CSRF': csrf},
      JSON.stringify({registration_id: runner.registrationId, runner_id: runner.runnerId}), linked);
    live(current, linked);
    if (response.status === 400 || response.status === 403 || response.status === 429) return 'refused';
    if (response.status !== 201) throw new Error('selection_unavailable');
    const value: unknown = await response.json();
    live(current, linked);
    const id = value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>).id : null;
    if (!validId(id)) throw new Error('selection_unavailable');
    selected = {id, runner};
    return 'accepted';
  };

  return {restore, readDiscovery, selectRegistration, selection: () => selected, end};
}
