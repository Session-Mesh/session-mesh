// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Malformed inputs get a 4xx from mesh-web, never a 500 and never an action, with a PTY host double
// that lists two sessions and counts attachments:
// - a malformed JSON body on /api/adopt, /api/new and /api/organize is 400;
// - a NUL byte in a /viewlib/monaco path is refused (400);
// - a plain GET (no WebSocket upgrade) on /ws/<name> is 400 and attaches nothing; a bad size is no 500;
// - an identifier with a trailing newline is not a valid name or id (history, kill, ws).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import type net from 'node:net';
import path from 'node:path';
import {after, before, describe, test} from 'node:test';
import {type ChildProcess} from 'node:child_process';
import {removeScratch, runServer, scratchHome, stopServer, type Scratch} from './mesh-server-lib.ts';
import {exchange, fakePtyHost, parseResponse} from './web-front-lib.ts';

let where: Scratch;
let host: net.Server;
let child: ChildProcess;
let token: string;
let attachments = 0;

before(async () => {
  where = await scratchHome('input-validation-');
  host = await fakePtyHost(path.join(where.env.XDG_RUNTIME_DIR!, 'session-mesh', 'ptyhost.sock'), () => [
    {name: 'w1', created: 1_700_000_000.5, attached: 0, meta: {}},
    {name: 'w2', created: 1_700_000_001.5, attached: 0, meta: {}},
  ], {beforeAttach: async () => { attachments += 1; }});
  const started = await runServer(where);
  assert.equal(started.result.listened, true, started.result.output);
  child = started.child;
  token = fs.readFileSync(path.join(where.confDir, 'token'), 'utf8').trim();
});
after(async () => {
  if (child) await stopServer(child);
  host?.close();
  if (where) removeScratch(where.scratch);
});

/** `method target` sent verbatim with the master token (no client-side normalisation). */
async function call(method: string, target: string, body?: string): Promise<{status: number; body: string}> {
  const head = [`${method} ${target} HTTP/1.1`, `Host: 127.0.0.1:${where.port}`, `Authorization: Bearer ${token}`,
    'Connection: close'];
  if (body !== undefined) head.push('Content-Type: application/json', `Content-Length: ${Buffer.byteLength(body)}`);
  const {data} = await exchange(where.port, `${head.join('\r\n')}\r\n\r\n${body ?? ''}`, {quiet: 2000, first: 30000});
  const parsed = parseResponse(data);
  return {status: parsed.status, body: parsed.body.toString('utf8')};
}

describe('malformed JSON bodies', () => {
  for (const [route, body] of [
    ['/api/adopt', {pid: 'x', mode: 'resume'}],
    ['/api/adopt', {pid: null, mode: 'resume'}],
    ['/api/adopt', [1]],
    ['/api/new', 'x'],
    ['/api/organize', [1]],
    ['/api/organize', {op: 'folder-add', name: {a: 1}}],
    ['/api/organize', {op: 'rename', id: 's', label: ['x']}],
  ] as const) {
    test(`${route} ${JSON.stringify(body)} is 400`, async () => {
      const answer = await call('POST', route, JSON.stringify(body));
      assert.equal(answer.status, 400, answer.body);
    });
  }
});

describe('paths and the terminal route', () => {
  // server.py answered 404; mesh-web refuses the request target as malformed (400), before any file is read.
  test('a NUL byte in a Monaco path is refused (400)', async () => {
    assert.equal((await call('GET', '/viewlib/monaco/vs/loader.js%00')).status, 400);
  });

  test('a bad terminal size is not a 500', async () => {
    assert.notEqual((await call('GET', '/ws/w1?rows=abc&cols=1e999')).status, 500);
  });

  test('a plain GET on /ws/<name> is 400 and attaches nothing', async () => {
    const before = attachments;
    for (let i = 0; i < 3; i += 1) assert.equal((await call('GET', '/ws/w2')).status, 400);
    assert.equal(attachments, before);
  });
});

describe('a trailing newline is not part of a valid name or id', () => {
  test('POST /api/history/resume with an id ending in a newline is 400', async () => {
    assert.equal((await call('POST', '/api/history/resume', JSON.stringify({agent: 'claude', id: 'abcdefgh\n'}))).status, 400);
  });

  for (const [method, route, expected] of [
    ['GET', '/api/history/claude/abcdefgh%0A', 400],
    ['DELETE', '/api/history/claude/abcdefgh%0A', 400],
    ['POST', '/api/kill/name%0A', 400],
    // server.py answered 403; mesh-web refuses the malformed name itself (400), before any attachment.
    ['GET', '/ws/name%0A', 400],
  ] as const) {
    test(`${method} ${route} is ${expected}`, async () => {
      const before = attachments;
      const answer = await call(method, route, method === 'POST' ? '' : undefined);
      assert.equal(answer.status, expected, answer.body);
      assert.equal(attachments, before);
    });
  }
});
