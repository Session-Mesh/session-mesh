// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The deployed pair: mesh-web itself (MESH_WEB_CMD) on the real port, server.py behind it (MESH_FRONT=1, on its Unix
// socket), one configuration directory, a real native PTY host with fake Codex agents (tests/web-front-production-lib.ts).
//
// - mesh-web is the only owner of the session-request store: it holds the database and its lock file open, server.py
//   neither (/proc), and a server.py started on its own (no front) on the same directory refuses to start.
// - The eight /api/session-actions routes are mesh-web's: none is forwarded (no 502); an approved restart runs once;
//   GET /api/sessions lists the pending requests from the same store.
// - They do not depend on server.py: with server.py stopped, a forwarded route answers 502 while the eight routes
//   answer as before, the listing, event, organisation, configuration, push, mail and History routes are not forwarded
//   either, and a restart still runs; a server.py started again behind the running mesh-web (a store it does
//   not own) starts, and the forwarded route answers again.
import assert from 'node:assert/strict';
import {type ChildProcess} from 'node:child_process';
import fs from 'node:fs';
import test from 'node:test';
import {runServer, stopServer} from './mesh-server-lib.ts';
import {waitFor} from './ptyhost-wire-lib.ts';
import {actions, production, REQUEST} from './web-front-production-lib.ts';
import {startBackendPython} from './web-front-lib.ts';

/** The targets of the open file descriptors of process ``pid``. */
function openFiles(pid: number): string[] {
  const fds = `/proc/${pid}/fd`;
  return fs.readdirSync(fds).map(fd => { try { return fs.readlinkSync(`${fds}/${fd}`); } catch { return ''; } });
}

test('mesh-web owns the session-request store and its routes, server.py behind it opens none of it', {
  timeout: 600_000, skip: process.platform === 'linux' ? false : 'reads /proc'}, async () => {
  let backend: ChildProcess | null = null;
  const {where, side, database, settled, row, askAndClaim, approve, send, cleanup} = await production('front-pair-', {
    probe: 'MESH_WEB_CMD',
    beforeServer: async at => { backend = await startBackendPython(at); },
  });
  /** The status of each of the eight routes on a restart request already completed (the read-only and refused
   * calls: each may be sent again with the same answer). */
  const eight = async (id: string): Promise<number[]> => [
    (await send('GET', `${REQUEST}?view=control`, 'cx1')).status,
    (await send('GET', `${REQUEST}?id=${id}`, 'cx1')).status,
    (await send('POST', REQUEST, 'cx1', '{}')).status,
    (await send('GET', '/api/session-actions/@self/accounts', 'cx1')).status,
    (await send('POST', '/api/session-actions/operator/switch', 'cookie-origin', '{}')).status,
    (await send('GET', `/api/session-actions/operator/switch/${id}`, 'cookie-origin')).status,
    (await send('POST', actions(id, 'claim'), 'cookie-origin', '{}')).status,
    (await send('POST', actions(id, 'decision'), 'cookie-origin', '{}')).status,
    (await send('POST', actions(id, 'recover-fence'), 'cookie-origin', '{}')).status,
  ];
  try {
    assert.ok(backend, 'server.py started behind the front');
    const python = backend as ChildProcess;
    // one owner of the store
    const front = openFiles(side.child!.pid!);
    assert.ok(front.includes(database), `mesh-web holds the store open: ${front.join(' ')}`);
    assert.ok(front.includes(`${database}.lock`), `mesh-web holds the owner lock: ${front.join(' ')}`);
    const behind = openFiles(python.pid!);
    assert.deepEqual(behind.filter(f => f.includes('session-requests')), [], 'server.py opens nothing of the store');
    const alone = await runServer(where);
    if (alone.result.listened) await stopServer(alone.child);
    assert.equal(alone.result.listened, false, 'a server.py on its own does not start beside mesh-web');
    assert.match(alone.output(), /session-mesh: refusing to start: .*session-request store/, alone.output());

    // the eight routes, natively: a restart asked, claimed, listed, approved and run once
    const asked = await askAndClaim('cx1', {action: 'restart'});
    await waitFor('GET /api/sessions listing the claimed request', 30000, async () => {
      const listing = await send('GET', '/api/sessions', 'cookie-origin');
      assert.equal(listing.status, 200, listing.body);
      return ((JSON.parse(listing.body) as {sessionRequests?: {id: string}[]}).sessionRequests ?? []).some(r => r.id === asked.id);
    });
    const decided = await approve(asked.id, asked.claim);
    assert.ok(!(decided instanceof Error), String(decided));
    assert.equal((decided as {status: number}).status, 200, (decided as {body: string}).body);
    await waitFor('the restart completed', 60000, () => row(asked.id).state === 'completed');
    await settled('cx1', 2);
    const withBackend = await eight(asked.id);
    assert.ok(!withBackend.includes(502), `no route forwarded: ${withBackend.join()}`);

    // independent of server.py
    const forwarded = '/api/transcribe/config';
    const before = await send('GET', forwarded, 'bearer');
    assert.notEqual(before.status, 502, `server.py answers the forwarded route: ${before.body}`);
    await stopServer(python);
    assert.equal((await send('GET', forwarded, 'bearer')).status, 502, 'with server.py stopped, the forwarded route is a 502');
    assert.deepEqual(await eight(asked.id), withBackend, 'the eight routes answer the same with server.py stopped');
    // the other state mesh-web owns with the store: none of these is forwarded either
    for (const [method, target, auth, body] of [
      ['GET', '/api/sessions', 'cookie-origin', undefined], ['POST', '/api/event', 'cx1', '{}'],
      ['POST', '/api/organize', 'bearer', '{}'], ['POST', '/api/config/launch-options', 'cookie-origin', '{}'],
      ['GET', '/api/push/key', 'cookie-origin', undefined], ['GET', '/api/agent-mail/@self/inbox', 'cx1', undefined],
      ['GET', '/api/history', 'cookie-origin', undefined],
      ['POST', '/api/history/resume', 'cookie-origin', JSON.stringify({agent: 'codex', id: '00000000-0000-4000-8000-000000000000'})],
    ] as const) {
      const answer = await send(method, target, auth, body);
      assert.notEqual(answer.status, 502, `${method} ${target} is mesh-web's: ${answer.body}`);
    }
    const offline = await askAndClaim('cx2', {action: 'restart'});
    const run = await approve(offline.id, offline.claim);
    assert.ok(!(run instanceof Error), String(run));
    await waitFor('a restart run with server.py stopped', 60000, () => row(offline.id).state === 'completed');
    await settled('cx2', 2);
    backend = await startBackendPython(where);
    assert.deepEqual(openFiles((backend as ChildProcess).pid!).filter(f => f.includes('session-requests')), [],
      'server.py started behind a running mesh-web opens nothing of the store');
    assert.equal((await send('GET', forwarded, 'bearer')).status, before.status, 'the forwarded route answers again');
  } catch (error) {
    throw new Error(`${(error as Error).message}\n--- mesh-web output ---\n${side.output()}`, {cause: error});
  } finally {
    if (backend) await stopServer(backend as ChildProcess).catch(() => undefined);
    await cleanup();
  }
});
