// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// What a session token (`Authorization: MeshSession ...`) may do on mesh-web's open routes, over HTTP, with a
// PTY host double that lists two sessions (SECURITY.md, "Session tokens"):
// - POST /api/open: a session opens a document for itself and gets no capability URL; the view policy still
//   applies (the master token file is 403); a web page is 400; an oversized body is 413; a malformed one 400;
// - POST /api/board/@self/open: a session token only, same origin, with an actually empty body;
// - POST /api/stat: a session sees only what it opened; the browser follows the view policy.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import type net from 'node:net';
import path from 'node:path';
import {after, before, describe, test} from 'node:test';
import {type ChildProcess} from 'node:child_process';
import {removeScratch, runServer, scratchHome, stopServer, type Scratch} from './mesh-server-lib.ts';
import {exchange, fakePtyHost, parseResponse} from './web-front-lib.ts';

const ALPHA = 'ab'.repeat(16);
const BETA = 'cd'.repeat(16);

let where: Scratch;
let host: net.Server;
let child: ChildProcess;
let token: string;
let home: string;
let note: string;

function sessionToken(name: string, nonce: string, mac?: string): string {
  const key = crypto.createHmac('sha256', token).update('session-mesh/session-token/v1').digest();
  return `ms1.${name}.${nonce}.${mac ?? crypto.createHmac('sha256', key).update(`ms1\0${name}\0${nonce}`).digest('hex')}`;
}
const session = (name: string, nonce: string): Record<string, string> => ({Authorization: `MeshSession ${sessionToken(name, nonce)}`});
const bearer = (): Record<string, string> => ({Authorization: `Bearer ${token}`});
const cookie = (): Record<string, string> => ({Cookie: `mesh_auth=${crypto.createHmac('sha256', token).update('session-mesh').digest('hex')}`});

before(async () => {
  where = await scratchHome('session-open-');
  host = await fakePtyHost(path.join(where.env.XDG_RUNTIME_DIR!, 'session-mesh', 'ptyhost.sock'), () => [
    {name: 'alpha', created: 1_700_000_000.5, meta: {nonce: ALPHA}},
    {name: 'beta', created: 1_700_000_001.5, meta: {nonce: BETA}},
  ]);
  const started = await runServer(where);
  assert.equal(started.result.listened, true, started.result.output);
  child = started.child;
  token = fs.readFileSync(path.join(where.confDir, 'token'), 'utf8').trim();
  home = fs.realpathSync(where.home);
  note = path.join(home, 'note.md');
  fs.writeFileSync(note, '# note\n');
});
after(async () => {
  if (child) await stopServer(child);
  host?.close();
  if (where) removeScratch(where.scratch);
});

const post = (route: string, body: string | Buffer, headers: Record<string, string>): Promise<Response> =>
  fetch(`http://127.0.0.1:${where.port}${route}`, {method: 'POST', body, headers: {'Content-Type': 'application/json', ...headers}});
const open = (headers: Record<string, string>, target: string, extra: Record<string, unknown> = {}): Promise<Response> =>
  post('/api/open', JSON.stringify({target, ...extra}), headers);
const stat = async (headers: Record<string, string>, ...targets: string[]): Promise<unknown> => {
  const response = await post('/api/stat', JSON.stringify({targets}), headers);
  assert.equal(response.status, 200);
  return response.json();
};

describe('POST /api/open', () => {
  test('a session token opens a document and gets no capability URL; the master token gets one', async () => {
    const response = await open(session('alpha', ALPHA), note, {session: 'beta', name: 'beta'});
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {kind: 'file', target: note});
    const master = await (await open(bearer(), note)).json() as {url: string};
    assert.ok(master.url.startsWith('/view/'), master.url);
  });

  test('the session comes from the token, never from the body', async () => {
    const own = path.join(home, 'alpha-only.md');
    fs.writeFileSync(own, 'x');
    for (const field of ['session', 'name', 'mesh_session', 'id'])
      assert.equal((await open(session('alpha', ALPHA), own, {[field]: 'beta'})).status, 200);
    assert.deepEqual(await stat(session('beta', BETA), own), {mtimes: {[own]: null}});
    assert.notEqual((await stat(session('alpha', ALPHA), own) as {mtimes: Record<string, unknown>}).mtimes[own], null);
  });

  test('the view policy applies: the master token file is 403', async () => {
    assert.equal((await open(session('alpha', ALPHA), path.join(where.confDir, 'token'))).status, 403);
  });

  test('a web page is 400', async () => {
    assert.equal((await open(session('alpha', ALPHA), 'https://example.com/x', {watch: true})).status, 400);
  });

  for (const route of ['/api/open', '/api/stat']) {
    test(`${route}: an oversized body is 413`, async () => {
      const huge = `{"target": "${'a'.repeat(300 * 1024)}"}`;
      assert.equal((await post(route, huge, session('alpha', ALPHA))).status, 413);
    });
  }

  for (const body of ['not json', '[1]', 'null', '"x"']) {
    test(`a malformed body ${body} is 400`, async () => {
      assert.equal((await post('/api/open', body, bearer())).status, 400);
    });
  }
});

describe('POST /api/board/@self/open', () => {
  const board = (headers: Record<string, string>, body?: string): Promise<Response> =>
    fetch(`http://127.0.0.1:${where.port}/api/board/@self/open`, {method: 'POST', headers, body});

  test('a session token is answered ok', async () => {
    const response = await board(session('alpha', ALPHA));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {ok: true});
  });

  test('the cookie and the Bearer token are 401, a foreign Origin 403, a forged token 401', async () => {
    for (const credentials of [cookie(), bearer()]) assert.equal((await board(credentials)).status, 401);
    assert.equal((await board({...session('alpha', ALPHA), Origin: 'https://evil.example'})).status, 403);
    const forged = {Authorization: `MeshSession ${sessionToken('alpha', ALPHA, '0'.repeat(64))}`};
    assert.equal((await board(forged)).status, 401);
    assert.equal((await board(session('gamma', 'ef'.repeat(16)))).status, 401);
  });

  for (const method of ['GET', 'PUT', 'DELETE']) {
    test(`${method} is 401 for a session token`, async () => {
      const response = await fetch(`http://127.0.0.1:${where.port}/api/board/@self/open`, {method, headers: session('alpha', ALPHA)});
      assert.equal(response.status, 401);
    });
  }

  for (const body of ['{}', 'x', ' ', '\0']) {
    test(`a body ${JSON.stringify(body)} is 400`, async () => {
      assert.equal((await board(session('alpha', ALPHA), body)).status, 400);
    });
  }

  test('a chunked body that is not empty is 400', async () => {
    const {data} = await exchange(where.port, `POST /api/board/@self/open HTTP/1.1\r\nHost: 127.0.0.1\r\n`
      + `Authorization: MeshSession ${sessionToken('alpha', ALPHA)}\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n`
      + '9\r\nnot empty\r\n0\r\n\r\n', {quiet: 2000, first: 30000});
    assert.equal(parseResponse(data).status, 400);
  });
});

describe('POST /api/stat', () => {
  test('a session sees the mtime of what it opened, and nothing of what another session opened', async () => {
    const seen = path.join(home, 'seen-by-beta.md');
    fs.writeFileSync(seen, 'x');
    assert.equal((await open(session('beta', BETA), seen)).status, 200);
    assert.equal((await open(session('alpha', ALPHA), note)).status, 200);
    const unseen = path.join(home, 'unseen.md');
    fs.writeFileSync(unseen, 'x');
    const mtime = (file: string): string => String(fs.statSync(file, {bigint: true}).mtimeNs);
    assert.deepEqual(await stat(session('alpha', ALPHA), note, seen, unseen),
      {mtimes: {[note]: mtime(note), [seen]: null, [unseen]: null}});
  });

  test('for the browser, it follows the view policy', async () => {
    const secret = path.join(where.confDir, 'token');
    const missing = path.join(home, 'missing.md');
    assert.deepEqual(await stat(bearer(), note, secret, missing, '/etc/passwd', 'https://example.com/x'), {mtimes: {
      [note]: String(fs.statSync(note, {bigint: true}).mtimeNs), [secret]: null, [missing]: null, '/etc/passwd': null,
      'https://example.com/x': null}});
  });

  for (const body of [{}, {targets: 'x'}, {targets: [1]}, {targets: Array(21).fill('a')}, {target: 'x'}, [], null]) {
    test(`a bad body ${JSON.stringify(body).slice(0, 40)} is 400`, async () => {
      assert.equal((await post('/api/stat', JSON.stringify(body), bearer())).status, 400);
    });
  }

  test('no credential is 401', async () => {
    assert.equal((await post('/api/stat', JSON.stringify({targets: []}), {})).status, 401);
  });
});
