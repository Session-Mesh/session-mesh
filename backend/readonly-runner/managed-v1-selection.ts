// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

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

// Only a local deadline or close after handoff can end a choice without attaching.
class UnfinishedChoice extends Error {}
export function isUnfinishedChoice(error: unknown): error is Error {
  return error instanceof UnfinishedChoice;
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
  const projected: SessionIdentity[] = [];
  for (const session of candidates) {
    signal?.throwIfAborted();
    if (await scope.listed(session)) projected.push(session);
  }
  const allowed = await scope.allowed();
  const visible = projected.filter(s => has(allowed, s));
  const selected = await selectManagedV1Session(channel, ready, visible, undefined, signal, workspace);
  if (!await scope.listed(selected) || !has(await scope.allowed(), selected) ||
      !has(await scope.live(), selected)) {
    channel.close();
    throw new UnfinishedChoice('session_incarnation_unavailable');
  }
  signal?.throwIfAborted();
  return selected;
}
