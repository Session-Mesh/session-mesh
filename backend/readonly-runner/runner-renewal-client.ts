// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {createRunnerCoordination, type FetchLike} from '../../static/runner-coordination-client.ts';
import {renewalTransport} from '../../static/renewal-route-transport.ts';
import {coordinationFromLease, idleLease, type Pause} from './runner-credential.ts';

// Both protocols share one machine credential. Never issue on construction,
// and never repeat an operation with a new credential after an uncertain result.
export function runnerEndpoints(issuer: string, issue: () => Promise<string>,
  options: {enabled?: boolean; pause?: Pause; fetcher?: FetchLike; now?: () => number} = {}) {
  const fetcher = options.fetcher ?? fetch;
  const now = options.now ?? (() => performance.now());
  const credential = idleLease(async () => {
    const accessToken = await issue();
    return {accessToken, expiresAt: Date.now() + 300_000};
  }, now);
  const coordination = coordinationFromLease(client, options.pause);
  async function client() {
    return createRunnerCoordination(issuer, (await credential()).accessToken, fetcher);
  }
  const renewal = renewalTransport(issuer, credential, {enabled: options.enabled, fetcher});
  return {coordination, renewal};
}
