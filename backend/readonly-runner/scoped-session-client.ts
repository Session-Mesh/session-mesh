// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {connect, type Socket} from 'node:net';
import {UPLOAD_PART} from '../../static/runner-upload-v3.ts';
import {isAbsolute} from 'node:path';

export type ScopedSession = Readonly<{name: string; created: number}>;
export type ScopedProjectResult =
  | Readonly<{kind: 'row'; row: Readonly<Record<string, unknown>>}>
  | Readonly<{kind: 'unavailable' | 'out_of_scope'}>;

type DocumentPart = {kind: 'part'; bytes: Buffer; revision: string; total: number};
type DocumentLink = {kind: 'link'; url: string; ext: string};
type DocumentRequest = {approval: string; capability: string; target: string; offset: number} |
  {approval: string; target: string; bases: string[]};
type Reply = ScopedProjectResult | DocumentPart | DocumentLink | {kind: 'too_large'};
// Supplied by the local runner, never by the browser or a document link.
export type DocumentAuthority = (session: ScopedSession, signal: AbortSignal) => Promise<string | null>;
type DocumentResult = {kind: 'file'; bytes: Buffer} | {kind: 'unavailable' | 'out_of_scope' | 'too_large'};
const PART_BYTES = 32768;
const MAX_DOCUMENT_BYTES = 4 * 1024 * 1024;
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
  async function exchange(session: ScopedSession, signal?: AbortSignal, doc?: DocumentRequest) {
    if (active || !validSession(session)) throw new Error('scoped_client_request_invalid');
    if (signal?.aborted) throw new Error('scoped_client_aborted');
    active = true;
    try {
      return await new Promise<Reply>((resolve, reject) => {
        const socket: Socket = connect(socketPath);
        let stage = 0;
        let pending = Buffer.alloc(0);
        let finished = false;
        const finish = (error?: Error, value?: Reply) => {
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
          if (pending.length > (doc && stage === 1 ? 65536 : MAX_LINE_BYTES)) {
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
              if (!doc && exact(row, ['v', 'req', 'ok', 'error']) && row.ok === false &&
                  exact(row.error, ['code', 'message']) && row.error.code === 'limit' &&
                  typeof row.error.message === 'string') {
                finish(new Error('scoped_client_hello_limit')); break;
              }
              if (!exact(row, ['v', 'req', 'ok', 'version', 'paired']) ||
                  row.ok !== true || row.version !== 1 || row.paired !== true) {
                finish(new Error('scoped_client_unauthorized')); break;
              }
              stage = 1;
              send(doc ? {v: 1, req: 2, op: 'bases' in doc ? 'documents.describe' : 'documents.read', session, ...doc} :
                {v: 1, req: 2, op: 'sessions.project', session});
            } else if (doc && 'bases' in doc && exact(row, ['v', 'req', 'ok', 'url', 'ext']) &&
                row.ok === true && typeof row.url === 'string' && row.url.length <= 12500 &&
                /^\/view\/v2\.f\.[0-9]+\.[a-f0-9]{32}\/[^?#]+$/.test(row.url) &&
                typeof row.ext === 'string' && ['.md','.markdown','.html','.htm','.diff','.patch'].includes(row.ext)) {
              finish(undefined, {kind: 'link', url: row.url, ext: row.ext});
            } else if (doc && 'offset' in doc && exact(row, ['v', 'req', 'ok', 'data', 'total', 'revision']) &&
                row.ok === true && typeof row.data === 'string' && typeof row.revision === 'string' &&
                /^[a-f0-9]{64}$/.test(row.revision) && typeof row.total === 'number' &&
                Number.isSafeInteger(row.total) && row.total >= doc.offset && row.total <= MAX_DOCUMENT_BYTES) {
              const bytes = Buffer.from(row.data, 'base64');
              if (bytes.length !== Math.min(PART_BYTES, row.total - doc.offset) ||
                  bytes.toString('base64') !== row.data) finish(new Error('scoped_client_frame_invalid'));
              else finish(undefined, {kind: 'part', total: row.total, revision: row.revision, bytes});
            } else if (!doc && exact(row, ['v', 'req', 'ok', 'row']) &&
                       row.ok === true && validScopedRow(row.row, session)) {
              finish(undefined, {kind: 'row', row: row.row});
            } else if (exact(row, ['v', 'req', 'ok', 'error']) && row.ok === false &&
                       exact(row.error, ['code', 'message'])) {
              const code = (row.error as Record<string, unknown>).code;
              if (doc && code === 'too_large') finish(undefined, {kind: 'too_large'});
              else if (code === 'unavailable') finish(undefined, {kind: 'unavailable'});
              else if (code === 'forbidden' || code === 'revoked' || code === 'not_found')
                finish(undefined, {kind: 'out_of_scope'});
              else finish(new Error('scoped_client_refused'));
            } else finish(new Error('scoped_client_frame_invalid'));
          }
        });
      });
    } finally { active = false; }
  }
  return {
    // Keep a single authenticated socket for the entire transfer. Disconnect
    // discards native staging, including a partial window. Never retry commit.
    async beginUpload(session: ScopedSession, approval: string, name: string, size: number, signal: AbortSignal) {
      if (!validSession(session) || signal.aborted) throw new Error('upload_unavailable');
      const selected = {name: session.name, created: session.created};
      const socket = connect(socketPath);
      let closed = false, req = 0, offset = 0;
      const abort = () => {
        if (closed) return;
        closed = true;
        signal.removeEventListener('abort', abort);
        socket.destroy();
      };
      signal.addEventListener('abort', abort, {once: true});
      socket.on('error', abort);
      socket.on('close', abort);
      const stream = socket[Symbol.asyncIterator]();
      async function exchangeFrame(frame: object) {
        const timer = setTimeout(abort, DEADLINE_MS);
        try {
          if (closed) throw new Error();
          const line = JSON.stringify({v: 1, req: ++req, ...frame});
          if (Buffer.byteLength(line) >= MAX_LINE_BYTES) throw new Error();
          socket.write(line + '\n');
          let pending = Buffer.alloc(0);
          for (;;) {
            const next = await stream.next();
            if (next.done || closed || !Buffer.isBuffer(next.value)) throw new Error();
            pending = Buffer.concat([pending, next.value]);
            if (pending.length > MAX_LINE_BYTES) throw new Error();
            const end = pending.indexOf(10);
            if (end < 0) continue;
            if (end !== pending.length - 1) throw new Error();
            const row = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(pending)) as Record<string, unknown>;
            if (row.v !== 1 || row.req !== req || row.ok !== true) throw new Error();
            return row;
          }
        } catch { abort(); throw new Error('upload_unavailable'); }
        finally { clearTimeout(timer); }
      }
      const refuse = (): never => { abort(); throw new Error('upload_unavailable'); };
      const hello = await exchangeFrame({op: 'hello', versions: [1], client: 'managed-runner',
        credential: {client_id: credential.clientId, secret: credential.secret}});
      if (!exact(hello, ['v', 'req', 'ok', 'version', 'paired']) || hello.version !== 1 || hello.paired !== true) return refuse();
      const start = await exchangeFrame({op: 'uploads.begin', session: selected, approval, name, size});
      if (!exact(start, ['v', 'req', 'ok', 'offset']) || start.offset !== 0) return refuse();
      return {
        abort,
        async append(bytes: Buffer) {
          if (bytes.length === 0 || bytes.length > size - offset) return refuse();
          for (let at = 0; at < bytes.length; at += UPLOAD_PART) {
            const part = bytes.subarray(at, at + UPLOAD_PART);
            const row = await exchangeFrame({op: 'uploads.part', session: selected, offset, data: part.toString('base64')});
            offset += part.length;
            if (!exact(row, ['v', 'req', 'ok', 'offset']) || row.offset !== offset) return refuse();
          }
        },
        async commit() {
          if (offset !== size) return refuse();
          const row = await exchangeFrame({op: 'uploads.commit', session: selected});
          abort();
          if (!exact(row, ['v', 'req', 'ok', 'path']) || typeof row.path !== 'string' || !isAbsolute(row.path) ||
              /[\x00-\x1f\x7f]/.test(row.path)) return refuse();
          return row.path;
        },
      };
    },
    async project(session: ScopedSession, signal?: AbortSignal): Promise<ScopedProjectResult> {
      const result = await exchange(session, signal);
      if (result.kind === 'link' || result.kind === 'part' || result.kind === 'too_large') throw new Error('scoped_client_frame_invalid');
      return result;
    },
    async describeDocument(session: ScopedSession, target: string, bases: readonly string[], authorize: DocumentAuthority,
                           signal = new AbortController().signal): Promise<DocumentLink | null> {
      const selected = Object.freeze({name: session.name, created: session.created});
      const paths = [target, ...bases];
      if (!validSession(selected) || signal.aborted || bases.length > 8 ||
          paths.some(p => typeof p !== 'string' || !p || /[\x00-\x1f\x7f]/.test(p) || Buffer.byteLength(p) > 4096) ||
          Buffer.byteLength(JSON.stringify(paths)) > 12000) return null;
      const approval = await authorize(selected, signal);
      if (!approval || !/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(approval) || signal.aborted) return null;
      const result = await exchange(selected, signal, {approval, target, bases: paths.slice(1)});
      if (result.kind !== 'link' || signal.aborted || await authorize(selected, signal) !== approval || signal.aborted)
        return null;
      return result;
    },
    async readDocument(session: ScopedSession, url: string, authorize: DocumentAuthority,
                       signal = new AbortController().signal): Promise<DocumentResult> {
      const checkAbort = () => { if (signal.aborted) throw new Error('scoped_client_aborted'); };
      checkAbort();
      // Only local signed file references. Never dereference a URL over HTTP.
      const link = /^\/view\/(v2\.f\.[0-9]+\.[a-f0-9]{32})(\/[^?#]+)$/.exec(url);
      if (!link || url.length > 12500) return {kind: 'out_of_scope'};
      let target: string;
      try { target = decodeURIComponent(link[2]); } catch { return {kind: 'out_of_scope'}; }
      if (Buffer.byteLength(target) > 4096 || /[\x00-\x1f\x7f]/.test(target)) return {kind: 'out_of_scope'};
      const selected = Object.freeze({name: session.name, created: session.created});
      if (!validSession(selected)) return {kind: 'out_of_scope'};
      const current = async () => {
        checkAbort();
        try { return await authorize(selected, signal); }
        catch { return null; }
        finally { checkAbort(); }
      };
      const approval = await current();
      if (!approval || !/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(approval)) return {kind: 'out_of_scope'};
      const parts: Buffer[] = [];
      let revision: string | undefined, total: number | undefined;
      for (let offset = 0; offset < MAX_DOCUMENT_BYTES; offset += PART_BYTES) {
        const part = await exchange(selected, signal, {approval, capability: link[1], target, offset});
        if (part.kind === 'row' || part.kind === 'link') throw new Error('scoped_client_frame_invalid');
        if (part.kind !== 'part') return part;
        if (revision !== undefined && (part.revision !== revision || part.total !== total))
          return {kind: 'unavailable'};
        // Check after every read, including the last, before retaining any bytes.
        if (await current() !== approval) return {kind: 'out_of_scope'};
        checkAbort();
        revision = part.revision;
        total = part.total;
        parts.push(part.bytes);
        if (offset + part.bytes.length === part.total) return {kind: 'file', bytes: Buffer.concat(parts)};
      }
      return {kind: 'too_large'};
    },
  };
}
