// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import {createServer, type Socket} from 'node:net';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {createScopedSessionClient} from '../backend/readonly-runner/scoped-session-client.ts';
import {ownerProjection} from '../backend/readonly-runner/managed-v1-selection.ts';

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

async function waitForEvent(event: Promise<void>, error: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([event, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(error)), 5000);
    })]);
  } finally { if (timer) clearTimeout(timer); }
}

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
  const projectSeen = Promise.withResolvers<void>();
  const serverClosed = Promise.withResolvers<void>();
  await withSocket((request, socket) => {
    if (request.op === 'hello') send(socket, {v: 1, req: 1, ok: true, version: 1, paired: true});
    else {
      socket.once('close', () => serverClosed.resolve());
      projectSeen.resolve();
    }
  }, async path => {
    const client = createScopedSessionClient(path, credential);
    const abort = new AbortController();
    const pending = client.project(session, abort.signal);
    await waitForEvent(projectSeen.promise, 'scoped_client_project_not_seen');
    await assert.rejects(client.project(session), /scoped_client_request_invalid/);
    abort.abort();
    await assert.rejects(pending, /scoped_client_aborted/);
    await waitForEvent(serverClosed.promise, 'scoped_client_socket_not_closed');
  });
});

test('abort during a pending projection ignores a late local reply', async () => {
  const abort = new AbortController();
  const serverClosed = Promise.withResolvers<void>();
  await withSocket((request, socket) => {
    if (request.op === 'hello') send(socket, {v: 1, req: 1, ok: true, version: 1, paired: true});
    else {
      socket.once('close', () => serverClosed.resolve());
      // The client may close before the deliberately late reply reaches the kernel.
      socket.once('error', error => {
        assert.match((error as NodeJS.ErrnoException).code ?? '', /^(EPIPE|ECONNRESET)$/);
      });
      abort.abort();
      // The deliberately late fixture reply races the client's abortive close.
      // EPIPE/ECONNRESET is an expected server-side outcome of that race.
      socket.on('error', error => {
        assert.ok(error instanceof Error && ['EPIPE', 'ECONNRESET'].includes(
          (error as NodeJS.ErrnoException).code ?? ''), `unexpected late-reply socket error: ${error}`);
      });
      setTimeout(() => { if (!socket.destroyed) send(socket, {v: 1, req: 2, ok: true, row: projected}); }, 1);
    }
  }, async path => {
    await assert.rejects(createScopedSessionClient(path, credential).project(session, abort.signal),
      /scoped_client_aborted/);
    await waitForEvent(serverClosed.promise, 'scoped_client_socket_not_closed');
  });
});

test('document reads discard all bytes when the revision changes between chunks', async () => {
  const offsets: number[] = [];
  await withSocket((request, socket) => {
    if (request.op === 'hello') {
      send(socket, {v: 1, req: 1, ok: true, version: 1, paired: true});
      return;
    }
    assert.equal(request.op, 'documents.read');
    assert.equal(request.approval, 'A'.repeat(43));
    assert.deepEqual(request.session, session);
    offsets.push(Number(request.offset));
    send(socket, {v: 1, req: 2, ok: true, total: 32769,
      data: Buffer.alloc(request.offset === 0 ? 32768 : 1).toString('base64'),
      revision: (request.offset === 0 ? 'a' : 'b').repeat(64)});
  }, async path => {
    const client = createScopedSessionClient(path, credential);
    const link = '/view/v2.f.2000000000.' + 'a'.repeat(32) + '/fixture.diff';
    assert.deepEqual(await client.readDocument(session, link, async () => 'A'.repeat(43)), {kind: 'unavailable'});
  });
  assert.deepEqual(offsets, [0, 32768]);
});

test('document approval is checked before, between and after chunks', async () => {
  const link = '/view/v2.f.2000000000.' + 'a'.repeat(32) + '/fixture.diff';
  const approval = 'A'.repeat(43);
  const offsets: number[] = [];
  await withSocket((request, socket) => {
    if (request.op === 'hello') return send(socket, {v: 1, req: 1, ok: true, version: 1, paired: true});
    assert.equal(request.approval, approval);
    offsets.push(Number(request.offset));
    send(socket, {v: 1, req: 2, ok: true, total: 32769, revision: 'a'.repeat(64),
      data: Buffer.alloc(request.offset === 0 ? 32768 : 1).toString('base64')});
  }, async path => {
    const client = createScopedSessionClient(path, credential);
    for (const failAt of [1, 2, 3]) {
      offsets.length = 0;
      let checks = 0;
      const result = await client.readDocument(session, link, async selected => {
        assert.deepEqual(selected, session);
        return ++checks === failAt ? null : approval;
      });
      assert.deepEqual(result, {kind: 'out_of_scope'});
      assert.deepEqual(offsets, [0, 32768].slice(0, failAt - 1));
    }
  });
});

test('aborting a document read discards buffered data and frees the client for projection', async () => {
  const link = '/view/v2.f.2000000000.' + 'a'.repeat(32) + '/fixture.diff';
  const abort = new AbortController();
  const offsets: number[] = [];
  await withSocket((request, socket) => {
    if (request.op === 'hello') return send(socket, {v: 1, req: 1, ok: true, version: 1, paired: true});
    if (request.op === 'sessions.project') return send(socket, {v: 1, req: 2, ok: true, row: projected});
    offsets.push(Number(request.offset));
    if (request.offset === 32768) return abort.abort();
    send(socket, {v: 1, req: 2, ok: true, total: 32769, revision: 'a'.repeat(64),
      data: Buffer.alloc(32768).toString('base64')});
  }, async path => {
    const client = createScopedSessionClient(path, credential);
    const current = async () => 'A'.repeat(43);
    await assert.rejects(client.readDocument(session, link, current, AbortSignal.abort()), /scoped_client_aborted/);
    const checking = new AbortController();
    await assert.rejects(client.readDocument(session, link, async () => {
      checking.abort();
      return null;
    }, checking.signal), /scoped_client_aborted/);
    await assert.rejects(client.readDocument(session, link, current, abort.signal), /scoped_client_aborted/);
    assert.deepEqual(offsets, [0, 32768]);
    assert.deepEqual(await client.project(session), {kind: 'row', row: projected});
  });
});

test('owner projections authenticate independent sockets before any of four replies arrive', async () => {
  const waiting = new Map<Socket, typeof session>();
  await withSocket((request, socket) => {
    if (request.op === 'hello') {
      assert.deepEqual(request.credential, {client_id: credential.clientId, secret: credential.secret});
      send(socket, {v: 1, req: 1, ok: true, version: 1, paired: true});
      return;
    }
    assert.equal(request.op, 'sessions.project');
    waiting.set(socket, request.session as typeof session);
    if (waiting.size === 4) {
      for (const [peer, row] of [...waiting].reverse())
        send(peer, {v: 1, req: 2, ok: true, row: {...projected, ...row, id: row.name}});
    }
  }, async socketPath => {
    const listed = ownerProjection({socketPath, ...credential});
    const rows = Array.from({length: 4}, (_, i) => ({...session, name: 'row-' + i}));
    assert.deepEqual(await Promise.all(rows.map(listed)), [true, true, true, true]);
  });
});

test('owner projections retry only a bounded hello limit between groups, never a project', async () => {
  let hellos = 0, projects = 0;
  let mode = 'busy';
  await withSocket((request, socket) => {
    if (request.op === 'hello') {
      hellos++;
      if (mode === 'busy' && (hellos <= 4 || hellos > 6))
        send(socket, {v: 1, req: 1, ok: true, version: 1, paired: true});
      else send(socket, {v: 1, req: 1, ok: false, error: {
        code: mode === 'denied' ? 'unauthorized' : 'limit', message: 'busy'}});
      return;
    }
    projects++;
    send(socket, {v: 1, req: 2, ok: true, row: projected});
  }, async socketPath => {
    const listed = ownerProjection({socketPath, ...credential});
    await Promise.all(Array.from({length: 4}, () => listed(session)));
    assert.equal(await listed(session), true);
    assert.deepEqual([hellos, projects], [7, 5]);
    mode = 'denied';
    await assert.rejects(listed(session), /scoped_client_unauthorized/);
    assert.equal(hellos, 8);
    mode = 'full';
    await assert.rejects(listed(session), /scoped_client_unavailable/);
    assert.equal(hellos, 12);
    assert.equal(projects, 5);
  });
});
