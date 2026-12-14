// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import type {RemoteRegistration, RemoteRunnerSelection} from './remote-runner-discovery.ts';
import type {ExactRunnerSession, ScopedRunnerRequest} from './runner-output-source.ts';
import type {BrowserRunnerConnection} from './browser-runner-follow.ts';
import {verifyBrowserInvitation, selectBrowserInvitation, connectBrowserSelection} from
  './browser-pairing-selection-v1.ts';
import {createPublicRunnerSignaling} from './public-runner-signaling-v1.ts';
import type {PublicAccountFetch} from './public-account-bearer.ts';

/** All fields must come from an explicitly approved local host bridge. No discovery field supplies proof. */
export type TrustedPublicPairing = Readonly<{
  account: string;
  localQr: string;
  browserCertificate: RTCCertificate;
  requestScoped: ScopedRunnerRequest;
  rtcConfig?: RTCConfiguration;
}>;
export type PublicPairedRunnerBridge = Readonly<{
  enabled: true;
  resolve(runner: RemoteRegistration, signal: AbortSignal): Promise<TrustedPublicPairing | null>;
  chooseSession(runner: RemoteRegistration, sessions: readonly ExactRunnerSession[],
    signal: AbortSignal): Promise<ExactRunnerSession | null>;
  attachTransport(connection: BrowserRunnerConnection, signal: AbortSignal): Promise<void> | void;
  followState(runner: RemoteRegistration, state: 'connected' | 'failed', attemptSignal: AbortSignal): void;
}>;

const supportedRtcConfig = (config?: RTCConfiguration): boolean => {
  if (!config) return true;
  if (config.iceTransportPolicy === 'relay') return false;
  return !(config.iceServers ?? []).some(server => {
    const urls = typeof server.urls === 'string' ? [server.urls] : server.urls;
    return urls.some(url => /^turns?:/i.test(url));
  });
};

/** One explicit click => one selection POST. Connection and UI attach follow signed proof asynchronously. */
export function createPublicPairedRunnerSelection(fetcher: PublicAccountFetch,
  bridge: PublicPairedRunnerBridge | undefined, lifetime: AbortSignal): RemoteRunnerSelection {
  let attached: BrowserRunnerConnection | null = null;
  const report = (runner: RemoteRegistration, state: 'connected' | 'failed', signal: AbortSignal) => {
    try { bridge?.followState(runner, state, signal); }
    catch { /* A host callback cannot create an unhandled pairing task or retain a failed connection. */ }
  };
  lifetime.addEventListener('abort', () => { attached?.close(); attached = null; }, {once: true});
  return async (runner, attemptSignal) => {
    if (!bridge?.enabled) return 'unpaired';
    if (lifetime.aborted || attemptSignal.aborted) return 'unavailable';
    const linked = AbortSignal.any([lifetime, attemptSignal]);
    let trusted: TrustedPublicPairing | null;
    try { trusted = await bridge.resolve(runner, linked); }
    catch { return 'unavailable'; }
    if (linked.aborted || !trusted) return linked.aborted ? 'unavailable' : 'unpaired';
    if (!trusted.browserCertificate || typeof trusted.requestScoped !== 'function' ||
        !supportedRtcConfig(trusted.rtcConfig)) return 'unpaired';
    let invitation;
    try { invitation = verifyBrowserInvitation(trusted.account, runner.registrationId, runner.runnerId, trusted.localQr); }
    catch { return 'unpaired'; }
    // The local invitation is claimed before the POST. A missing reply may have committed it.
    let pending;
    try { pending = await selectBrowserInvitation(invitation, fetcher, linked); }
    catch { return 'unavailable'; }
    if (linked.aborted) return 'unavailable';
    void connectBrowserSelection(pending, {
      selectSession: (sessions, signal) => bridge.chooseSession(runner, sessions, signal),
      browserCertificate: trusted.browserCertificate, requestScoped: trusted.requestScoped,
      signal: linked, ...(trusted.rtcConfig ? {rtcConfig: trusted.rtcConfig} : {}),
    }, selection => createPublicRunnerSignaling(fetcher, selection)).then(async paired => {
      const connection = paired.connection;
      if (linked.aborted) { connection.close(); return; }
      try {
        await bridge.attachTransport(connection, linked);
        if (linked.aborted) { connection.close(); return; }
        const previous = attached;
        attached = null;
        previous?.close();
        attached = connection;
        bridge.followState(runner, 'connected', attemptSignal);
      } catch {
        if (attached === connection) attached = null;
        connection.close();
        if (!linked.aborted) report(runner, 'failed', attemptSignal);
      }
    }).catch(() => {
      if (!linked.aborted) report(runner, 'failed', attemptSignal);
    });
    return 'pending';
  };
}
