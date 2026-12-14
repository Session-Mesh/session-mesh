// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import type {RemoteRegistration, RemoteRunnerSelection} from './remote-runner-discovery.ts';
import {browserCertificateSha256, connectPinnedRunner} from './browser-runner-follow.ts';
import type {BrowserRunnerConnection} from './browser-runner-follow.ts';
import type {ExactRunnerSession, ScopedRunnerRequest} from './runner-output-source.ts';
import {createHostedRunnerSignaling, resolveHostedRunnerPin} from './hosted-runner-signaling.ts';

export type AccountRestore = 'ready' | 'unauthorized' | 'unavailable';
export type PendingSelection = Readonly<{id: string; runner: RemoteRegistration}>;
export type HostedRunnerPairing = Readonly<{
  runner: RemoteRegistration;
  protocol: 'inventory-v2' | 'legacy-exact';
  session?: ExactRunnerSession;
  /** Supplied independently from signaling and already provisioned to this runner. */
  browserCertificate: RTCCertificate;
  requestScoped: ScopedRunnerRequest;
  rtcConfig?: RTCConfiguration;
}>;
export type ResolveHostedRunnerPairing = (runner: RemoteRegistration, signal: AbortSignal) =>
  Promise<HostedRunnerPairing | null>;
export type HostedRunnerSessionSelection = (runner: RemoteRegistration, sessions: readonly ExactRunnerSession[],
  signal: AbortSignal) => Promise<ExactRunnerSession | null>;
export type HostedRunnerFollowState = 'connected' | 'failed';

const validCsrf = (value: unknown): value is string =>
  typeof value === 'string' && /^[\x21-\x7e]{1,1024}$/.test(value);
const validId = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
const validRunner = ({registrationId, runnerId}: RemoteRegistration): boolean =>
  /^[\x21-\x7e]{1,128}$/.test(registrationId) && /^[\x21-\x7e]{1,128}$/.test(runnerId);
const supportedRtcConfig = (config?: RTCConfiguration): boolean => {
  if (!config) return true;
  if (config.iceTransportPolicy === 'relay') return false;
  return !(config.iceServers ?? []).some(server => {
    const urls = typeof server.urls === 'string' ? [server.urls] : server.urls;
    return urls.some(url => /^turns?:/i.test(url));
  });
};
const aborted = () => new DOMException('Aborted', 'AbortError');

/**
 * Opt-in legacy certificate-pin connector for a hosted Account document. The host starts
 * it; the ordinary local Mesh entry never does. A selection is only a pending
 * request, not presence, association or terminal authority.
 */
export function createHostedAccountConnector(fetcher: typeof fetch = fetch,
  resolvePairing?: ResolveHostedRunnerPairing,
  onFollow?: (connection: BrowserRunnerConnection) => void,
  selectRunnerSession?: HostedRunnerSessionSelection,
  onFollowState?: (runner: RemoteRegistration, state: HostedRunnerFollowState, attemptSignal: AbortSignal) => void) {
  let csrf: string | null = null;
  let lifetime = new AbortController();
  let generation = 0;
  let selected: PendingSelection | null = null;
  let follow: BrowserRunnerConnection | null = null;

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
    follow?.close(); follow = null;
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
    if (!csrf || !validRunner(runner)) return 'unavailable';
    if (!resolvePairing) return 'unpaired';
    if (!onFollow) return 'unavailable';
    const current = generation;
    const linked = AbortSignal.any([signal, lifetime.signal]);
    live(current, linked);
    // The browser certificate and exact session come from an independently
    // provisioned host record. Signaling never supplies or derives this pin.
    const pairing = await resolvePairing(runner, linked);
    live(current, linked);
    if (!pairing || pairing.runner.registrationId !== runner.registrationId ||
        pairing.runner.runnerId !== runner.runnerId || !pairing.browserCertificate ||
        (pairing.protocol !== 'legacy-exact' && pairing.protocol !== 'inventory-v2') ||
        !supportedRtcConfig(pairing.rtcConfig) ||
        (pairing.protocol === 'legacy-exact' ? !pairing.session : !selectRunnerSession))
      return 'unpaired';
    let browserSha256: string;
    try { browserSha256 = browserCertificateSha256(pairing.browserCertificate); }
    catch { return 'unpaired'; }
    let runnerPin: string | null;
    try { runnerPin = await resolveHostedRunnerPin(fetcher, csrf, runner, linked); }
    catch { return 'unavailable'; }
    live(current, linked);
    if (!runnerPin) return 'unavailable';
    // Legacy hosted selection includes browser_sha256. Public pairing-v1 selection
    // uses a separate two-field request and never calls this path.
    // Exactly one mutation. A timeout, broken response or abort has an
    // uncertain outcome and must never be retried by this connector.
    const response = await request('/coordination/v1/select',
      {'Content-Type': 'application/json', 'X-ID-CSRF': csrf},
      JSON.stringify({registration_id: runner.registrationId, runner_id: runner.runnerId,
        browser_sha256: browserSha256}), linked);
    live(current, linked);
    if (response.status === 400 || response.status === 403 || response.status === 429) return 'refused';
    if (response.status !== 201) throw new Error('selection_unavailable');
    const value: unknown = await response.json();
    live(current, linked);
    const id = value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>).id : null;
    if (!validId(id)) throw new Error('selection_unavailable');
    selected = {id, runner};
    const signaling = createHostedRunnerSignaling(fetcher, csrf!, selected);
    // Follow runs in the background so the Account picker can report its
    // selection promptly; connection failure never replays the one-shot select.
    void connectPinnedRunner({protocol: pairing.protocol, selection: {id, ...runner},
      ...(pairing.protocol === 'legacy-exact' ? {session: pairing.session!} : {
        selectSession: (sessions, currentSignal) => selectRunnerSession!(runner, sessions, currentSignal)}),
      browserCertificate: pairing.browserCertificate, signaling: signaling.signaling,
      resolvePin: async () => runnerPin, requestScoped: pairing.requestScoped, signal: linked,
      ...(pairing.rtcConfig ? {rtcConfig: pairing.rtcConfig} : {})}).then(connection => {
      if (current !== generation || linked.aborted) { connection.close(); return; }
      follow?.close(); follow = connection;
      connection.transport.onUnavailable(() => {
        if (follow !== connection || current !== generation || linked.aborted) return;
        follow = null;
        onFollowState?.(runner, 'failed', signal);
      });
      try { onFollow(connection); onFollowState?.(runner, 'connected', signal); }
      catch { connection.close(); follow = null; onFollowState?.(runner, 'failed', signal); }
    }).catch(() => {
      // The one-shot selection is never replayed. A later selection requires
      // another explicit user action after the panel reports this failure.
      if (current === generation && !linked.aborted) onFollowState?.(runner, 'failed', signal);
    });
    return 'accepted';
  };

  return {restore, readDiscovery, selectRegistration, selection: () => selected,
    followConnection: () => follow, end};
}
