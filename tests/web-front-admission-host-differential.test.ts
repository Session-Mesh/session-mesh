// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The session-token check when the PTY host's list reply is not a list: server.py (auth_mw, server.host,
// sessionauth) and mesh-web's admission (ocaml/web/front_auth.ml) share one scripted PTY host and must
// answer the same status, fields and body. The front has no server.py behind it: every request here is
// refused, or would be forwarded (502), before it reaches a backend.
import assert from 'node:assert/strict';
import {type ChildProcess} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import {freePort, removeScratch, runServer, scratchHome, stopServer, type Scratch} from './mesh-server-lib.ts';
import {exchange, parseResponse, startFront, type Front, type Parsed, MESH_FORWARD_WEB} from './web-front-lib.ts';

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

test('the session-token check answers a refused or odd PTY host list as server.py does', {timeout: 300_000}, async () => {
  const where = await scratchHome('front-admission-host-');
  const mode = {value: 'an empty list'};
  let python: ChildProcess | undefined;
  let mesh: Front | undefined;
  let host: net.Server | undefined;
  try {
    host = await scriptedHost(path.join(where.env.XDG_RUNTIME_DIR!, 'session-mesh', 'ptyhost.sock'), mode);
    const started = await runServer(where);
    python = started.child;
    assert.equal(started.result.listened, true, started.result.output);
    const token = fs.readFileSync(path.join(where.confDir, 'token'), 'utf8').trim();
    const generation = path.join(where.confDir, 'cookie-generation');
    if (!fs.existsSync(generation)) fs.writeFileSync(generation, '0\n', {mode: 0o600});
    const frontPort = await freePort();
    mesh = await startFront({...where.env, MESH_PORT: String(frontPort)}, frontPort, '127.0.0.1', [], undefined, MESH_FORWARD_WEB);

    const failures: string[] = [];
    let compared = 0;
    for (const name of Object.keys(REPLIES)) {
      for (const [route, accept] of [['GET /api/agent-mail/@self/peers', ''], ['POST /api/event', ''],
        ['GET /api/agent-mail/@self/inbox', 'text/html,*/*']] as const) {
        const [method, target] = route.split(' ');
        const body = method === 'POST' ? '{}' : '';
        const request = `${method} ${target} HTTP/1.1\r\nHost: mesh.test\r\nAuthorization: MeshSession ${sessionToken(token)}\r\n` +
          (accept ? `Accept: ${accept}\r\n` : '') + (body ? `Content-Type: application/json\r\nContent-Length: ${body.length}\r\n` : '') +
          `Connection: close\r\n\r\n${body}`;
        const observe = async (port: number): Promise<unknown> => {
          mode.value = name;
          const {data} = await exchange(port, request, {quiet: 3000});
          try { return normalise(parseResponse(data), where); }
          catch (error) { return `unparsed (${(error as Error).message})`; }
        };
        const expected = await observe(where.port);
        const actual = await observe(frontPort);
        compared += 1;
        try { assert.deepEqual(actual, expected); }
        catch { failures.push(`${name}, ${route}:\n  python ${JSON.stringify(expected)}\n  front  ${JSON.stringify(actual)}`); }
      }
    }
    assert.deepEqual(failures, [], failures.join('\n'));
    assert.equal(compared, Object.keys(REPLIES).length * 3);
  } finally {
    await mesh?.stop();
    if (python) await stopServer(python);
    host?.close();
    removeScratch(where.scratch);
  }
});
