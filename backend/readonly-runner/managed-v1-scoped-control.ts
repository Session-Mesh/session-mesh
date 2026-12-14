// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {validScopedRow, type ScopedProjectResult, type ScopedSession} from './scoped-session-client.ts';

const MAX_FRAME_BYTES = 16 * 1024;
const MAX_ROW_BYTES = 8 * 1024;
const MAX_SEQ = 0x7fffffff;

type Channel = Readonly<{readyState: string; send(data: string): void; close(): void}>;
type Projector = Readonly<{project(session: ScopedSession, signal?: AbortSignal): Promise<ScopedProjectResult>}>;
type Request = Readonly<{v: 3; t: 'inventory_snapshot_v1_request'; seq: number;
  name: string; created: number}>;

export function parseScopedSnapshotRequest(data: unknown, selected: ScopedSession): Request {
  if (typeof data !== 'string' || Buffer.byteLength(data, 'utf8') > MAX_FRAME_BYTES)
    throw new Error('scoped_snapshot_request_invalid');
  let value: unknown;
  try { value = JSON.parse(data); }
  catch { throw new Error('scoped_snapshot_request_invalid'); }
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('scoped_snapshot_request_invalid');
  const row = value as Record<string, unknown>;
  if (Object.keys(row).length !== 5 || !['v', 't', 'seq', 'name', 'created'].every(key =>
    Object.hasOwn(row, key)) || row.v !== 3 || row.t !== 'inventory_snapshot_v1_request' ||
    !Number.isSafeInteger(row.seq) || (row.seq as number) < 1 || (row.seq as number) > MAX_SEQ ||
    row.name !== selected.name || row.created !== selected.created)
    throw new Error('scoped_snapshot_request_invalid');
  return row as Request;
}

/** Called only by the verified channel's single message dispatcher after selection. */
export function createManagedV1ScopedControl(channel: Channel, selected: ScopedSession,
  projector: Projector, parentSignal: AbortSignal) {
  const lifetime = new AbortController();
  let active = false;
  let closed = false;
  let interactiveGranted = false;
  let interactiveReady: (() => boolean) | null = null;
  let nextSeq = 1;
  const abort = () => { closed = true; lifetime.abort(); };
  parentSignal.addEventListener('abort', abort, {once: true});
  if (parentSignal.aborted || channel.readyState !== 'open') abort();
  const send = (value: object) => {
    if (closed || channel.readyState !== 'open') return;
    const text = JSON.stringify(value);
    if (Buffer.byteLength(text, 'utf8') > MAX_FRAME_BYTES) throw new Error('scoped_snapshot_response_too_large');
    channel.send(text);
  };
  return {
    async handle(data: unknown): Promise<void> {
      if (closed || active || channel.readyState !== 'open')
        throw new Error('scoped_snapshot_sequence_invalid');
      const request = parseScopedSnapshotRequest(data, selected);
      if (request.seq !== nextSeq) throw new Error('scoped_snapshot_sequence_invalid');
      active = true;
      try {
        let result: ScopedProjectResult;
        try { result = await projector.project(selected, lifetime.signal); }
        catch { result = {kind: 'unavailable'}; }
        if (closed || parentSignal.aborted || channel.readyState !== 'open') return;
        if (result.kind === 'row') {
          if (!validScopedRow(result.row, selected)) {
            channel.close();
            throw new Error('scoped_snapshot_row_invalid');
          }
          const row = interactiveGranted && interactiveReady?.() === true ?
            {...result.row, pty_capabilities: ['acknowledged_input_v1']} : result.row;
          if (Buffer.byteLength(JSON.stringify(row), 'utf8') > MAX_ROW_BYTES) {
            channel.close();
            throw new Error('scoped_snapshot_row_invalid');
          }
          send({v: 3, t: 'inventory_snapshot_v1_result', seq: request.seq,
            name: selected.name, created: selected.created, row});
        } else {
          send({v: 3, t: 'inventory_snapshot_v1_error', seq: request.seq,
            reason: result.kind});
        }
        nextSeq++;
      } finally { active = false; }
    },
    setInteractiveGranted(value: boolean, ready?: () => boolean) {
      interactiveGranted = value === true && !closed;
      interactiveReady = interactiveGranted && ready ? ready : null;
    },
    close() {
      if (closed) return;
      interactiveGranted = false;
      interactiveReady = null;
      abort();
      parentSignal.removeEventListener('abort', abort);
    },
  };
}
