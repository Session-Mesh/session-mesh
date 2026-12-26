// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {parseSignedEnvelope} from './local-pairing-v1.ts';
import type {RemoteRegistration} from './remote-runner-discovery.ts';
import type {ExactRunnerSession} from './runner-output-source.ts';

// One tab, one recovery. This is only a navigation hint. Authentication,
// pairing proof, scope and the runner's live inventory remain authoritative.
const key = 'mesh.public-account.resume.v1';
type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
const navigationLifetime = 7 * 24 * 60 * 60_000;
type Hint = Readonly<{runner: string; scope: string; terminal: string; until: number}>;
async function fingerprint(...parts: (string | number)[]) {
  const data = new TextEncoder().encode(JSON.stringify(['mesh-resume-v1', ...parts]));
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', data)),
    byte => byte.toString(16).padStart(2, '0')).join('');
}
const registration = (runner: RemoteRegistration) => fingerprint('runner', runner.registrationId, runner.runnerId);
const target = (scope: string, session: ExactRunnerSession) => fingerprint('pty', scope, session.name, session.created);

export async function makeResumeHint(runner: RemoteRegistration, account: string, envelope: string,
  session: ExactRunnerSession): Promise<Hint> {
  // A later reload must not restart the lifetime of an older approval.
  // This only shortens navigation. The bridge still verifies the proof on return.
  const signed = parseSignedEnvelope(envelope);
  if (signed.kind !== 'pairing_approval_v1') throw new Error('invalid_resume_approval');
  const until = Math.min(Date.now() + navigationLifetime, signed.approval.expiry * 1000);
  const id = await registration(runner);
  const scope = await fingerprint('approval', id, account, envelope);
  return {runner: id, scope, terminal: await target(scope, session), until};
}
export function saveResumeHint(store: Store, hint: Hint) {
  store.setItem(key, JSON.stringify(hint));
}
export function takeResumeHint(store: Store): Hint | null {
  const raw = store.getItem(key);
  store.removeItem(key);
  if (!raw) return null;
  try {
    const row = JSON.parse(raw);
    if (!row || Object.keys(row).length !== 4 || !Number.isSafeInteger(row.until) ||
        row.until <= Date.now() || row.until > Date.now() + navigationLifetime ||
        ![row.runner, row.scope, row.terminal].every(v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v))) return null;
    return row;
  } catch { return null; }
}
export async function resumeRegistration(hint: Hint, rows: readonly RemoteRegistration[]) {
  const ids = await Promise.all(rows.map(registration));
  const matches = rows.filter((_, i) => ids[i] === hint.runner);
  return matches.length === 1 && hint.until > Date.now() ? matches[0] : undefined;
}
export async function sameResumeApproval(hint: Hint, runner: RemoteRegistration, account: string, envelope: string) {
  return hint.scope === await fingerprint('approval', await registration(runner), account, envelope) && hint.until > Date.now();
}
export async function resumeTerminal(hint: Hint, rows: readonly ExactRunnerSession[]) {
  const ids = await Promise.all(rows.map(row => target(hint.scope, row)));
  const matches = rows.filter((_, i) => ids[i] === hint.terminal);
  const row = matches.length === 1 && hint.until > Date.now() ? matches[0] : undefined;
  return row ? {name: row.name, created: row.created} : undefined;
}
