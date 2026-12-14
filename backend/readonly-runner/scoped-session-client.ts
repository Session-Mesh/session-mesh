// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {connect, type Socket} from 'node:net';
import {isAbsolute} from 'node:path';

export type ScopedSession = Readonly<{name: string; created: number}>;
export type ScopedProjectResult =
  | Readonly<{kind: 'row'; row: Readonly<Record<string, unknown>>}>
  | Readonly<{kind: 'unavailable' | 'out_of_scope'}>;

type Credential = Readonly<{clientId: string; secret: string}>;
const MAX_LINE_BYTES = 16 * 1024;
const MAX_ROW_BYTES = 8 * 1024;
const DEADLINE_MS = 5_000;
const allowedFields = new Set(['kind', 'id', 'name', 'created', 'ready', 'label',
  'known_agent']);

function exact(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function validSession(session: ScopedSession): boolean {
  return typeof session.name === 'string' && Buffer.byteLength(session.name, 'utf8') >= 1 &&
    Buffer.byteLength(session.name, 'utf8') <= 256 && !/[\u0000-\u001f\u007f-\u009f]/u.test(session.name) &&
    Number.isFinite(session.created) && session.created > 0;
}

export function validScopedRow(value: unknown, session: ScopedSession): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  let bytes: number;
  try { bytes = Buffer.byteLength(JSON.stringify(row), 'utf8'); }
  catch { return false; }
  if (Object.keys(row).some(key => !allowedFields.has(key)) ||
      bytes > MAX_ROW_BYTES ||
      row.kind !== 'mesh' || row.id !== session.name || row.name !== session.name ||
      row.created !== session.created) return false;
  if (row.ready !== undefined && typeof row.ready !== 'boolean') return false;
  for (const key of ['label', 'known_agent'])
    if (row[key] !== undefined && row[key] !== null && typeof row[key] !== 'string') return false;
  return true;
}

/** One local reader identity, one in-flight request, no generic HTTP forwarding. */
export function createScopedSessionClient(socketPath: string, credential: Credential) {
  if (!isAbsolute(socketPath) || Buffer.byteLength(socketPath, 'utf8') > 1024 ||
      !/^lx-[A-Za-z0-9_-]{1,61}$/.test(credential.clientId) ||
      !/^[A-Za-z0-9_-]{43}$/.test(credential.secret)) throw new Error('scoped_client_config_invalid');
  let active = false;
  return {
    async project(session: ScopedSession, signal?: AbortSignal): Promise<ScopedProjectResult> {
      if (active || !validSession(session)) throw new Error('scoped_client_request_invalid');
      if (signal?.aborted) throw new Error('scoped_client_aborted');
      active = true;
      try {
        return await new Promise<ScopedProjectResult>((resolve, reject) => {
          const socket: Socket = connect(socketPath);
          let stage = 0;
          let pending = Buffer.alloc(0);
          let finished = false;
          const finish = (error?: Error, value?: ScopedProjectResult) => {
            if (finished) return;
            finished = true;
            clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
            socket.destroy();
            if (error) reject(error); else resolve(value!);
          };
          const onAbort = () => finish(new Error('scoped_client_aborted'));
          const timer = setTimeout(() => finish(new Error('scoped_client_timeout')), DEADLINE_MS);
          signal?.addEventListener('abort', onAbort, {once: true});
          socket.on('error', () => finish(new Error('scoped_client_unavailable')));
          socket.on('close', () => finish(new Error('scoped_client_unavailable')));
          const send = (frame: unknown) => {
            if (finished) return;
            try { socket.write(`${JSON.stringify(frame)}\n`); }
            catch { finish(new Error('scoped_client_unavailable')); }
          };
          socket.on('connect', () => {
            if (finished) return;
            send({v: 1, req: 1, op: 'hello', versions: [1],
            client: 'managed-runner', credential: {client_id: credential.clientId,
              secret: credential.secret}});
          });
          socket.on('data', chunk => {
            if (finished) return;
            if (!Buffer.isBuffer(chunk)) {
              finish(new Error('scoped_client_frame_invalid')); return;
            }
            pending = Buffer.concat([pending, chunk]);
            if (pending.length > MAX_LINE_BYTES) {
              finish(new Error('scoped_client_frame_invalid')); return;
            }
            for (;;) {
              const end = pending.indexOf(10);
              if (end < 0 || finished) break;
              const bytes = pending.subarray(0, end);
              pending = pending.subarray(end + 1);
              let frame: unknown;
              try { frame = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes)); }
              catch { finish(new Error('scoped_client_frame_invalid')); break; }
              if (!frame || typeof frame !== 'object' || Array.isArray(frame)) {
                finish(new Error('scoped_client_frame_invalid')); break;
              }
              const row = frame as Record<string, unknown>;
              if (row.v !== 1 || row.req !== stage + 1) {
                finish(new Error('scoped_client_frame_invalid')); break;
              }
              if (stage === 0) {
                if (!exact(row, ['v', 'req', 'ok', 'version', 'paired']) ||
                    row.ok !== true || row.version !== 1 || row.paired !== true) {
                  finish(new Error('scoped_client_unauthorized')); break;
                }
                stage = 1;
                send({v: 1, req: 2, op: 'sessions.project', session});
              } else if (exact(row, ['v', 'req', 'ok', 'row']) &&
                         row.ok === true && validScopedRow(row.row, session)) {
                finish(undefined, {kind: 'row', row: row.row});
              } else if (exact(row, ['v', 'req', 'ok', 'error']) && row.ok === false &&
                         exact(row.error, ['code', 'message'])) {
                const code = (row.error as Record<string, unknown>).code;
                if (code === 'unavailable') finish(undefined, {kind: 'unavailable'});
                else if (code === 'forbidden' || code === 'revoked' || code === 'not_found')
                  finish(undefined, {kind: 'out_of_scope'});
                else finish(new Error('scoped_client_refused'));
              } else finish(new Error('scoped_client_frame_invalid'));
            }
          });
        });
      } finally { active = false; }
    },
  };
}
