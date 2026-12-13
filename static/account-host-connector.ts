// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {createHostedAccountConnector} from './hosted-account-connector.ts';
import type {ResolveHostedRunnerPairing, HostedRunnerSessionSelection} from './hosted-account-connector.ts';
import type {BrowserRunnerConnection} from './browser-runner-follow.ts';

export {createHostedBrowserCertificateStore} from './hosted-browser-certificate.ts';
export {createHostedRunnerCertificateStore} from './hosted-browser-certificate.ts';

/** Entry point loaded only by an explicitly marked, account-hosted Mesh page. */
export async function start(host: {
  MeshUI: {
    start: (options: unknown) => Promise<unknown>;
    selectRunnerSession?: HostedRunnerSessionSelection;
  };
  dispatchReady: () => void;
  /** Lab/admin handoff only; absent in the product until browser pairing is approved. */
  resolveRunnerPairing?: ResolveHostedRunnerPairing;
  onRunnerFollow?: (connection: BrowserRunnerConnection) => void;
}) {
  if (typeof host?.MeshUI?.start !== 'function' || typeof host.dispatchReady !== 'function')
    throw new TypeError('invalid_account_host');
  const connector = createHostedAccountConnector(fetch, host.resolveRunnerPairing,
    host.onRunnerFollow, host.MeshUI.selectRunnerSession,
    (runner, state, attemptSignal) => window.dispatchEvent(new CustomEvent('mesh-runner-follow-state',
      {detail: {runner, state, attemptSignal}})));
  const listeners = new AbortController();
  let hidden = false;
  const end = () => connector.end();
  window.addEventListener('mesh-login-ended', end, {once: true, signal: listeners.signal});
  window.addEventListener('pagehide', () => {
    hidden = true;
    end();
    window.dispatchEvent(new Event('mesh-login-ended'));
  }, {once: true, signal: listeners.signal});
  // A back/forward cache restore retains the old document and its completed loader
  // promise, while pagehide has already invalidated the account context. Reload to
  // obtain a fresh context instead of exposing a stale Account panel.
  window.addEventListener('pageshow', event => {
    if (event.persisted) location.reload();
  }, {signal: listeners.signal});
  const state = await connector.restore(AbortSignal.timeout(10_000));
  if (state === 'unauthorized') {
    listeners.abort();
    location.assign('/login');
    return connector;
  }
  if (state !== 'ready') {
    // A cached document still needs pageshow to reload its invalidated context.
    if (!hidden) listeners.abort();
    throw new Error('account_host_unavailable');
  }
  window.dispatchEvent(new CustomEvent('mesh-login-ready', {detail: {
    readDiscovery: connector.readDiscovery,
    selectRegistration: connector.selectRegistration,
  }}));
  // dispatchReady marks the terminal transport connected. Context restore and
  // a pending runner selection are not a connected terminal.
  return connector;
}
