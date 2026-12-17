// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// POST /api/logout-all on mesh-web alone, with a PTY host double (SECURITY.md, "Sign-in"):
// - every open terminal socket, cookie or Bearer, is closed with 1008 "logout";
// - a logout-all that lands while a cookie socket waits for its attachment closes it before any frame;
// - a refused logout-all (foreign origin) and a GET close nothing and keep the cookie valid.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {after, before, test} from 'node:test';
import {type Mesh, startMesh} from './mesh-server-lib.ts';
import {type HostOptions, exchange, fakePtyHost, parseResponse, sleep} from './web-front-lib.ts';

type Socket = {closed: Promise<{code: number; reason: string} | null>; frames: () => number};

let mesh: Mesh;
let host: net.Server;
const hostOptions: HostOptions = {};

before(async () => {
  let socketPath = '';
  mesh = await startMesh('logout-all-sockets-', {}, where => {
    socketPath = path.join(where.env.XDG_RUNTIME_DIR!, 'session-mesh', 'ptyhost.sock');
  });
  host = await fakePtyHost(socketPath, () => [{name: 'alpha', created: 1_700_000_000.5, meta: {}}], hostOptions);
});
after(async () => {
  await mesh?.stop();
  host?.close();
});

const generationFile = (): string => path.join(mesh.confDir, 'cookie-generation');
const generation = (): number => fs.existsSync(generationFile()) ? Number(fs.readFileSync(generationFile(), 'utf8').trim()) : 0;
/** The sign-in cookie of the current generation (generation 0 keeps the value from before generations). */
const cookieHeader = (): string => {
  const now = generation();
  const value = crypto.createHmac('sha256', mesh.token()).update(now === 0 ? 'session-mesh' : `session-mesh\0gen=${now}`).digest('hex');
  return `Cookie: mesh_auth=${value}`;
};

/** A terminal WebSocket on /ws/alpha, once its 101 came. */
async function openTerminal(credential: string): Promise<Socket> {
  const socket = net.connect(mesh.port, '127.0.0.1');
  socket.on('error', () => undefined);
  await new Promise(resolve => socket.once('connect', resolve));
  socket.write([`GET /ws/alpha HTTP/1.1`, `Host: 127.0.0.1:${mesh.port}`, credential,
    'Upgrade: websocket', 'Connection: Upgrade', 'Sec-WebSocket-Version: 13',
    `Sec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}`, '', ''].join('\r\n'));
  let frames = 0;
  let buffer = Buffer.alloc(0);
  let upgraded: () => void = () => {};
  const head = new Promise<void>(resolve => { upgraded = resolve; });
  const closed = new Promise<{code: number; reason: string} | null>(resolve => {
    socket.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      const end = buffer.indexOf('\r\n\r\n');
      if (end >= 0 && buffer.subarray(0, 12).toString() === 'HTTP/1.1 101') { buffer = buffer.subarray(end + 4); upgraded(); }
      // server frames are not masked; a close frame is opcode 8
      while (buffer.length >= 2 && buffer.subarray(0, 4).toString() !== 'HTTP') {
        const n = buffer[1]! & 0x7f;
        if (n > 125 || buffer.length < 2 + n) return;
        if ((buffer[0]! & 0x0f) !== 8) frames += 1;
        if ((buffer[0]! & 0x0f) === 8) resolve({code: buffer.readUInt16BE(2), reason: buffer.subarray(4, 2 + n).toString()});
        buffer = buffer.subarray(2 + n);
      }
    });
    socket.on('close', () => resolve(null));
  });
  await Promise.race([head, sleep(5000).then(() => { throw new Error('no 101'); })]);
  return {closed, frames: () => frames};
}

async function request(method: string, route: string, extra = ''): Promise<number> {
  const {data} = await exchange(mesh.port, `${method} ${route} HTTP/1.1\r\nHost: 127.0.0.1:${mesh.port}\r\n${extra}`
    + `Content-Length: 0\r\nConnection: close\r\n\r\n`, {quiet: 3000});
  return parseResponse(data).status;
}
const logoutAll = (extra = ''): Promise<number> => request('POST', '/api/logout-all', `Authorization: Bearer ${mesh.token()}\r\n${extra}`);
const LOGOUT = {code: 1008, reason: 'logout'};
const outcome = (socket: Socket, ms = 5000): Promise<unknown> => Promise.race([socket.closed, sleep(ms).then(() => 'open')]);

test('logout-all closes the open terminal sockets, cookie and Bearer alike', async () => {
  const byCookie = await openTerminal(cookieHeader());
  const byBearer = await openTerminal(`Authorization: Bearer ${mesh.token()}`);
  assert.equal(await logoutAll(), 200);
  assert.deepEqual(await outcome(byCookie), LOGOUT);
  assert.deepEqual(await outcome(byBearer), LOGOUT);
});

test('a logout-all during a cookie attachment closes the socket before any frame of the session', async () => {
  const now = generation();
  let during = 0;
  hostOptions.beforeAttach = async () => { during = await logoutAll(); };
  hostOptions.down = [['D', 'secret']];
  try {
    const revoked = await openTerminal(cookieHeader());
    assert.deepEqual(await outcome(revoked), LOGOUT);
    assert.equal(during, 200, 'the logout-all ran while the attachment was awaited');
    assert.equal(revoked.frames(), 0, 'no frame of the session before the close');
    assert.ok(generation() > now);
  } finally {
    hostOptions.beforeAttach = undefined;
    hostOptions.down = undefined;
  }
});

test('a refused logout-all and a GET close nothing and keep the cookie valid', async () => {
  const socket = await openTerminal(cookieHeader());
  const now = generation();
  const cookie = cookieHeader();
  assert.equal(await logoutAll('Origin: http://evil.test\r\n'), 403);
  assert.ok([404, 405].includes(await request('GET', '/api/logout-all', `${cookie}\r\n`)));
  assert.equal(await outcome(socket, 500), 'open');
  assert.equal(generation(), now);
  // Check cookie validity without waiting for a complete native inventory.
  assert.equal(await request('GET', '/api/sessions?since=0', `${cookie}\r\n`), 200);
  assert.equal(await request('GET', '/api/sessions?since=0', 'Cookie: mesh_auth=invalid\r\n'), 401);
});
