// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {parseLocalRunnerPairing} from './browser-local-pairing.ts';
import type {RemoteRegistration} from './remote-runner-discovery.ts';

const prefix = '#mesh-pair-v1=';
const lifetime = 300_000;

export type ScannedInvitation = Readonly<{fragment: string; scanned: number}>;

export function prefill(scan: ScannedInvitation | undefined, runner?: RemoteRegistration): string {
  if (!scan || typeof scan.fragment !== 'string' || scan.fragment.length > 380 ||
      !Number.isSafeInteger(scan.scanned) || scan.scanned > Date.now() ||
      Date.now() - scan.scanned >= lifetime || !scan.fragment.startsWith(prefix)) return '';
  const parts = scan.fragment.slice(prefix.length).split('.');
  if (parts.length !== 4 || !parts.slice(0, 2).every(id => /^[A-Za-z0-9_-]{1,128}$/.test(id))) return '';
  const [registration, name, key, challenge] = parts;
  if (runner && (registration !== runner.registrationId || name !== runner.runnerId)) return '';
  const text = JSON.stringify({version: 1, runner_public_key: key, pairing_challenge: challenge});
  try { parseLocalRunnerPairing(text); return text; } catch { return ''; }
}

export function takeScan(): ScannedInvitation | undefined {
  const fragment = window.location.hash;
  if (!fragment.startsWith(prefix)) return;
  window.history.replaceState(null, '', window.location.pathname);
  const scan = {fragment, scanned: Date.now()};
  if (location.protocol === 'https:' && location.pathname.endsWith('/app/') && prefill(scan)) return scan;
}
