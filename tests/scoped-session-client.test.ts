// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import {createServer, type Socket} from 'node:net';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {createScopedSessionClient} from '../backend/readonly-runner/scoped-session-client.ts';

const session = {name: 'alpha', created: 123.5};
const credential = {clientId: 'lx-test', secret: 'A'.repeat(43)};
const projected = {kind: 'mesh', id: 'alpha', name: 'alpha', created: 123.5,
  ready: true, label: 'Alpha'};

async function withSocket(reply: (request: Record<string, unknown>, socket: Socket) => void,
  run: (path: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'mesh-scoped-lx-'));
  const path = join(dir, 'lx.sock');
  const sockets = new Set<Socket>();
  const server = createServer(socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    let text = '';
    socket.setEncoding('utf8');
    socket.on('data', chunk => {
      text += String(chunk);
      for (;;) {
        const end = text.indexOf('\n');
        if (end < 0) break;
        const line = text.slice(0, end);
        text = text.slice(end + 1);
        reply(JSON.parse(line) as Record<string, unknown>, socket);
      }
    });
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(path, resolve);
    });
    await run(path);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(dir, {recursive: true, force: true});
  }
}

const send = (socket: Socket, frame: unknown) => socket.write(`${JSON.stringify(frame)}\n`);

test('one exact local projection follows authenticated hello', async () => {
  const seen: string[] = [];
  await withSocket((request, socket) => {
    seen.push(String(request.op));
    if (request.op === 'hello') {
      assert.deepEqual(request.credential, {client_id: credential.clientId, secret: credential.secret});
      send(socket, {v: 1, req: 1, ok: true, version: 1, paired: true});
    } else {
      assert.deepEqual(request, {v: 1, req: 2, op: 'sessions.project', session});
      send(socket, {v: 1, req: 2, ok: true, row: projected});
    }
  }, async path => {
    const client = createScopedSessionClient(path, credential);
    assert.deepEqual(await client.project(session), {kind: 'row', row: projected});
  });
  assert.deepEqual(seen, ['hello', 'sessions.project']);
});

test('unavailable and scope denial remain distinct from an empty row', async () => {
  for (const [code, kind] of [['unavailable', 'unavailable'], ['forbidden', 'out_of_scope']] as const)
    await withSocket((request, socket) => {
      if (request.op === 'hello') send(socket, {v: 1, req: 1, ok: true, version: 1, paired: true});
      else send(socket, {v: 1, req: 2, ok: false, error: {code, message: 'refused'}});
    }, async path => {
      assert.deepEqual(await createScopedSessionClient(path, credential).project(session), {kind});
    });
});

test('a different incarnation and global fields are rejected', async () => {
  for (const row of [{...projected, created: 124}, {...projected, top: {secret: true}},
    {...projected, pty_capabilities: ['acknowledged_input_v1']}])
    await withSocket((request, socket) => {
      if (request.op === 'hello') send(socket, {v: 1, req: 1, ok: true, version: 1, paired: true});
      else send(socket, {v: 1, req: 2, ok: true, row});
    }, async path => {
      await assert.rejects(createScopedSessionClient(path, credential).project(session),
        /scoped_client_frame_invalid/);
    });
});

test('one in-flight request and cancellation close the local socket', async () => {
  await withSocket((request, socket) => {
    if (request.op === 'hello') send(socket, {v: 1, req: 1, ok: true, version: 1, paired: true});
  }, async path => {
    const client = createScopedSessionClient(path, credential);
    const abort = new AbortController();
    const pending = client.project(session, abort.signal);
    await assert.rejects(client.project(session), /scoped_client_request_invalid/);
    abort.abort();
    await assert.rejects(pending, /scoped_client_aborted/);
  });
});

test('abort during a pending projection ignores a late local reply', async () => {
  const abort = new AbortController();
  await withSocket((request, socket) => {
    if (request.op === 'hello') send(socket, {v: 1, req: 1, ok: true, version: 1, paired: true});
    else {
      abort.abort();
      setTimeout(() => { if (!socket.destroyed) send(socket, {v: 1, req: 2, ok: true, row: projected}); }, 1);
    }
  }, async path => {
    await assert.rejects(createScopedSessionClient(path, credential).project(session, abort.signal),
      /scoped_client_aborted/);
  });
});
