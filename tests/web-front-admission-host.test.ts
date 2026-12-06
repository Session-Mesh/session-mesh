// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The session-token check when the PTY host's list reply is not a list: mesh-web's admission
// (ocaml/web/front_auth.ml), with a scripted PTY host, must answer each request with the status, fields and body
// recorded in tests/fixtures/golden/web-front-admission-host.json, the answers of server.py (auth_mw, server.host,
// sessionauth). MESH_WRITE_VECTORS=1 rewrites the file from the server the harness starts
// (MESH_HARNESS_BACKEND=python records server.py's answers while it exists).
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import {isDeepStrictEqual} from 'node:util';
import {GOLDEN_DIR} from './helpers/golden.ts';
import {removeScratch, runServer, scratchHome, stopServer, type Scratch} from './mesh-server-lib.ts';
import {exchange, parseResponse, type Parsed} from './web-front-lib.ts';

const GOLDEN = path.join(GOLDEN_DIR, 'web-front-admission-host.json');
const WRITE = process.env.MESH_WRITE_VECTORS === '1';

const VOLATILE = new Set(['date', 'connection', 'keep-alive', 'server']);
const NONCE = '1a'.repeat(16);

// What the host answers to `list`, by mode: the raw text of its C frame, or a closed connection.
const REPLIES: Record<string, string | null> = {
  'refused with a text': '{"error":"list refused"}',
  'refused with a non-ASCII text': '{"error":"liste refusée \\u2028"}',
  'refused, the last of two errors': '{"error":3,"error":"second"}',
  'error that is not text': '{"error":3}',
  'error that is a list': '{"error":["x"]}',
  'empty error text': '{"error":"","ok":true}',
  'false error': '{"error":false}',
  'object without error': '{"ok":true}',
  'a string': '"agent1"',
  'a number': '5',
  'null': 'null',
  'true': 'true',
  'an empty list': '[]',
  'not JSON': '{"error":',
  'closed': null,
};

const frame = (kind: string, payload: Buffer): Buffer => {
  const head = Buffer.alloc(5);
  head.write(kind, 0, 'latin1');
  head.writeUInt32BE(payload.length, 1);
  return Buffer.concat([head, payload]);
};

async function scriptedHost(socketPath: string, mode: {value: string}): Promise<net.Server> {
  const server = net.createServer(socket => {
    socket.on('error', () => undefined);
    let pending = Buffer.alloc(0);
    socket.on('data', data => {
      pending = Buffer.concat([pending, data]);
      if (pending.length < 5 || pending.length < 5 + pending.readUInt32BE(1)) return;
      const reply = REPLIES[mode.value];
      if (reply === null || reply === undefined) socket.destroy();
      else socket.end(frame('C', Buffer.from(reply)));
    });
  });
  fs.mkdirSync(path.dirname(socketPath), {recursive: true, mode: 0o700});
  await new Promise<void>(resolve => server.listen(socketPath, () => resolve()));
  return server;
}

function sessionToken(master: string): string {
  const key = crypto.createHmac('sha256', master).update('session-mesh/session-token/v1').digest();
  const mac = crypto.createHmac('sha256', key).update(`ms1\0agent1\0${NONCE}`).digest('hex');
  return `ms1.agent1.${NONCE}.${mac}`;
}

function normalise(response: Parsed, where: Scratch): {status: number; headers: [string, string][]; body: string} {
  const headers = response.headers.filter(([name]) => !VOLATILE.has(name))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return {status: response.status, headers, body: response.body.toString('utf8').replaceAll(where.scratch, '<scratch>')};
}

test('the session-token check answers a refused or odd PTY host list as recorded', {timeout: 300_000}, async () => {
  const where = await scratchHome('front-admission-host-');
  const mode = {value: 'an empty list'};
  let host: net.Server | undefined;
  let started: Awaited<ReturnType<typeof runServer>> | undefined;
  try {
    host = await scriptedHost(path.join(where.env.XDG_RUNTIME_DIR!, 'session-mesh', 'ptyhost.sock'), mode);
    started = await runServer(where);
    assert.equal(started.result.listened, true, started.result.output);
    const token = fs.readFileSync(path.join(where.confDir, 'token'), 'utf8').trim();
    const observed: Record<string, unknown> = {};
    for (const name of Object.keys(REPLIES)) {
      for (const [route, accept] of [['GET /api/agent-mail/@self/peers', ''], ['POST /api/event', ''],
        ['GET /api/agent-mail/@self/inbox', 'text/html,*/*']] as const) {
        const [method, target] = route.split(' ');
        const body = method === 'POST' ? '{}' : '';
        const request = `${method} ${target} HTTP/1.1\r\nHost: mesh.test\r\nAuthorization: MeshSession ${sessionToken(token)}\r\n` +
          (accept ? `Accept: ${accept}\r\n` : '') + (body ? `Content-Type: application/json\r\nContent-Length: ${body.length}\r\n` : '') +
          `Connection: close\r\n\r\n${body}`;
        mode.value = name;
        const {data} = await exchange(where.port, request, {quiet: 3000});
        try { observed[`${name}, ${route}`] = normalise(parseResponse(data), where); }
        catch (error) { observed[`${name}, ${route}`] = `unparsed (${(error as Error).message})`; }
      }
    }
    if (WRITE) {
      fs.writeFileSync(GOLDEN, `${JSON.stringify(observed, null, 1)}\n`);
      return;
    }
    const recorded = JSON.parse(fs.readFileSync(GOLDEN, 'utf8')) as Record<string, unknown>;
    assert.deepEqual(Object.keys(observed), Object.keys(recorded), 'the requests are the recorded ones');
    const failures = Object.keys(recorded).filter(label => !isDeepStrictEqual(observed[label], recorded[label]))
      .map(label => `${label}:\n  recorded ${JSON.stringify(recorded[label])}\n  mesh-web ${JSON.stringify(observed[label])}`);
    assert.deepEqual(failures, [], failures.join('\n'));
    assert.equal(Object.keys(recorded).length, Object.keys(REPLIES).length * 3);
  } finally {
    if (started) await stopServer(started.child);
    host?.close();
    removeScratch(where.scratch);
  }
});
