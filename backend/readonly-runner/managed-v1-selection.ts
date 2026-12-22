// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {setTimeout as delay} from 'node:timers/promises';
import {createScopedSessionClient, type ScopedProjectResult} from './scoped-session-client.ts';
import {readOwnerSessions} from './owner-session-file.ts';
import {ownerWorkspace} from './owner-workspace.ts';
import {createInventoryEnvelope, parseSelection, type SessionIdentity} from './managed-inventory.ts';
import type {PairingReadyHandoff} from './managed-v1-proof.ts';

type SelectionChannel = {
  readonly readyState: string;
  addEventListener(type: 'close', listener: () => void): void;
  removeEventListener(type: 'close', listener: () => void): void;
  send(data: string): void;
  close(): void;
};

// A cancelled or withdrawn choice ends this connection without reusing the invitation.
class UnfinishedChoice extends Error {}
export function isUnfinishedChoice(error: unknown): error is Error {
  return error instanceof UnfinishedChoice;
}

/** Read fresh authority at publication and attachment. If a local publication
 * is unavailable, abandon this choice without disabling the persistent runner. */
export async function ownerMenuSnapshot(file: string, approval: string, ready: PairingReadyHandoff,
  selected?: SessionIdentity): Promise<SessionIdentity[]> {
  const rows = await readOwnerSessions(file, approval).catch(() => null);
  if (ready.guardFailed) throw new Error('session_selection_invalid');
  if (!rows || (selected && !rows.some(s => s.name === selected.name && s.created === selected.created)))
    throw new UnfinishedChoice('session_incarnation_unavailable');
  return rows;
}

// Browsing an approved inventory is independent of the short pairing and control prompts.
const MENU_IDLE_MS = 15 * 60_000;

/** Publish inventory only after pairing_ready, retaining its duplicate-ready guard. */
export async function selectManagedV1Session(channel: SelectionChannel, ready: PairingReadyHandoff,
  sessions: readonly SessionIdentity[], timeoutMs = MENU_IDLE_MS, signal?: AbortSignal, workspace?: string): Promise<SessionIdentity> {
  let wire = createInventoryEnvelope(sessions);
  if (workspace) {
    const display = await ownerWorkspace(workspace, sessions);
    const rich = JSON.stringify({v: 3, t: 'workspace', sessions, display});
    if (Buffer.byteLength(rich) <= 64 * 1024) wire = rich;
  }
  if (signal?.aborted && !ready.guardFailed) {
    channel.close();
    throw new UnfinishedChoice('session_selection_cancelled');
  }
  if (channel.readyState !== 'open' || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MENU_IDLE_MS)
    { channel.close(); throw new Error('pairing_selection_invalid'); }
  return await new Promise<SessionIdentity>((resolve, reject) => {
    let active = true;
    let replayComplete = false;
    let selectedCandidate: SessionIdentity | null = null;
    const abandoned = (code: string) => ready.guardFailed ? new Error('session_selection_invalid') : new UnfinishedChoice(code);
    const timer = setTimeout(() => finish(abandoned('session_selection_timeout')), timeoutMs);
    const finish = (error?: Error, selected?: SessionIdentity) => {
      if (!active) return;
      active = false;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      channel.removeEventListener('close', onClose);
      if (error) { channel.close(); reject(error); }
      else resolve(selected!);
    };
    const onClose = () => finish(replayComplete ? abandoned('data_channel_closed')
      : new Error('data_channel_closed'));
    channel.addEventListener('close', onClose);
    const onAbort = () => finish(abandoned('session_selection_timeout'));
    if (signal?.aborted) { onAbort(); return; }
    signal?.addEventListener('abort', onAbort, {once: true});
    const onMessage = (event: {data: unknown}) => {
      if (!active) { channel.close(); return; }
      if (selectedCandidate) { finish(new Error('session_selection_invalid')); return; }
      if (typeof event.data !== 'string' || Buffer.byteLength(event.data, 'utf8') > 1024)
        { finish(new Error('session_selection_invalid')); return; }
      let selected: SessionIdentity | null;
      try { selected = parseSelection(JSON.parse(event.data), sessions); }
      catch { selected = null; }
      if (!selected) { finish(new Error('session_selection_invalid')); return; }
      selectedCandidate = selected;
      if (replayComplete) finish(undefined, selected);
    };
    try {
      channel.send(wire);
      ready.handoff(onMessage);
      replayComplete = true;
      if (active && channel.readyState !== 'open') finish(new Error('data_channel_closed'));
      if (active && selectedCandidate) finish(undefined, selectedCandidate);
    } catch { finish(new Error('session_selection_invalid')); }
  });
}

/** A scoped client permits one outstanding request. Keep each socket and its
 * single-flight guard isolated, including for the final observation checks. */
export function ownerProjection(local: Parameters<typeof createScopedSessionClient>[1] & {socketPath: string},
  signal?: AbortSignal) {
  return async (session: SessionIdentity) => {
    // Native cleanup may lag the previous group. Retry only a refused
    // hello, before any projection has been sent on this socket.
    for (let attempt = 0; ; attempt++) {
      const client = createScopedSessionClient(local.socketPath, local);
      try { return ownerListed(await client.project(session, signal)); }
      catch (error) {
        if (!(error instanceof Error) || error.message !== 'scoped_client_hello_limit') throw error;
        if (attempt >= 3) throw new Error('scoped_client_unavailable');
        try { await delay(10 << attempt, undefined, {signal}); }
        catch { throw new Error('scoped_client_aborted'); }
      }
    }
  };
}

export function ownerListed(result: ScopedProjectResult): boolean {
  if (result.kind === 'unavailable') throw new Error('scoped_client_unavailable');
  return result.kind === 'row';
}

function requireChoice(channel: SelectionChannel, ready: PairingReadyHandoff, signal?: AbortSignal) {
  if (ready.guardFailed) throw new Error('session_selection_invalid');
  if (signal?.aborted || channel.readyState !== 'open') {
    channel.close();
    throw new UnfinishedChoice('session_selection_cancelled');
  }
}

async function projectChoice(channel: SelectionChannel, ready: PairingReadyHandoff,
  list: () => Promise<boolean>, signal?: AbortSignal) {
  requireChoice(channel, ready, signal);
  try {
    const visible = await list();
    requireChoice(channel, ready, signal);
    return visible;
  } catch (error) {
    // An unavailable local service ends this choice. Never retry a protocol
    // or authentication failure, and never retry the operation itself.
    if (error instanceof Error && error.message === 'scoped_client_aborted') requireChoice(channel, ready, signal);
    if (error instanceof Error && ['scoped_client_timeout', 'scoped_client_unavailable'].includes(error.message)) {
      requireChoice(channel, ready, signal);
      channel.close();
      throw new UnfinishedChoice(error.message);
    }
    throw error;
  }
}

export async function requireOwnerObservation(channel: SelectionChannel, ready: PairingReadyHandoff,
  list: () => Promise<boolean>, file: string, approval: string, selected: SessionIdentity, signal?: AbortSignal) {
  if (!await projectChoice(channel, ready, list, signal)) {
    channel.close();
    throw new UnfinishedChoice('session_incarnation_unavailable');
  }
  await ownerMenuSnapshot(file, approval, ready, selected);
  requireChoice(channel, ready, signal);
}

/** In file mode both local grants must still hold. A withdrawal during the
 * menu ends just this choice, before any observer or writer exists. */
export async function selectOwnerSession(channel: SelectionChannel, ready: PairingReadyHandoff,
  candidates: readonly SessionIdentity[], scope: {
    listed(session: SessionIdentity): Promise<boolean>;
    allowed(): Promise<readonly SessionIdentity[]>;
    live(): Promise<readonly SessionIdentity[]>;
  }, signal?: AbortSignal, workspace?: string): Promise<SessionIdentity> {
  const has = (rows: readonly SessionIdentity[], s: SessionIdentity) =>
    rows.some(row => row.name === s.name && row.created === s.created);
  const checkChoice = () => requireChoice(channel, ready, signal);
  const listed = (session: SessionIdentity) =>
    projectChoice(channel, ready, () => scope.listed(session), signal);
  const projected: SessionIdentity[] = [];
  // Each projection uses an independent local socket. Bound fan-out and
  // drain the group before deciding whether any failure is terminal.
  const groupSize = 4;
  for (let at = 0; at < candidates.length; at += groupSize) {
    const group = candidates.slice(at, at + groupSize);
    const results = await Promise.allSettled(group.map(listed));
    for (const result of results) {
      if (result.status === 'rejected' && !isUnfinishedChoice(result.reason)) throw result.reason;
    }
    for (const [index, result] of results.entries()) {
      if (result.status === 'rejected') throw result.reason;
      if (result.value) projected.push(group[index]!);
    }
  }
  checkChoice();
  const allowed = await scope.allowed();
  checkChoice();
  const visible = projected.filter(s => has(allowed, s));
  const selected = await selectManagedV1Session(channel, ready, visible, undefined, signal, workspace);
  const stillListed = await listed(selected);
  checkChoice();
  const stillAllowed = stillListed && has(await scope.allowed(), selected);
  checkChoice();
  const present = stillAllowed && has(await scope.live(), selected);
  checkChoice();
  if (!present) {
    channel.close();
    throw new UnfinishedChoice('session_incarnation_unavailable');
  }
  return selected;
}
