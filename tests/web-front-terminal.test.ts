// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The terminal sockets mesh-web serves itself end as server.py's did: with 1008 "logout" once a
// logout-all succeeds, and with 1012 "restart" when the front stops. Twice: on mesh-web, which answers
// the logout-all itself (Signin_routes), and on a front without the production composition
// (MESH_FRONT_FORWARD_WEB), which forwards it to server.py and closes its sockets on a 2xx.
// The scenarios of ws_term itself are in ws-terminal-differential.
import assert from 'node:assert/strict';
import {type ChildProcess} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import {removeScratch, scratchHome, stopServer} from './mesh-server-lib.ts';
import {MESH_FORWARD_WEB, MESH_WEB, type HostOptions, exchange, fakePtyHost, parseResponse, sleep, startBackendPython, startFront, type Front} from './web-front-lib.ts';

type Socket = {socket: net.Socket; closed: Promise<{code: number; reason: string} | null>; frames: () => number};

/** A terminal WebSocket through the front, once its 101 came. */
async function openTerminal(port: number, token: string, credential = `Authorization: Bearer ${token}`): Promise<Socket> {
  const socket = net.connect(port, '127.0.0.1');
  socket.on('error', () => undefined);
  await new Promise(resolve => socket.once('connect', resolve));
  socket.write([`GET /ws/x HTTP/1.1`, `Host: 127.0.0.1:${port}`, credential,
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
  return {socket, closed, frames: () => frames};
}

for (const [label, program, frontOwnsState] of [['mesh-web, native logout-all', MESH_WEB, true],
  ['a forwarding front, logout-all on server.py', MESH_FORWARD_WEB, false]] as const)
test(`the front closes its terminal sockets on logout-all and on stop: ${label}`, {timeout: 120_000}, async () => {
  const where = await scratchHome('front-terminal-');
  const hostOptions: HostOptions = {};
  const host = await fakePtyHost(path.join(where.env.XDG_RUNTIME_DIR!, 'session-mesh', 'ptyhost.sock'), () => [], hostOptions);
  let backend: ChildProcess | undefined;
  let front: Front | undefined;
  try {
    backend = await startBackendPython(where, {frontOwnsState});
    front = await startFront(where.env, where.port, '127.0.0.1', [], undefined, program);
    const token = fs.readFileSync(path.join(where.confDir, 'token'), 'utf8').trim();

    const first = await openTerminal(where.port, token);
    const logout = await exchange(where.port, `POST /api/logout-all HTTP/1.1\r\nHost: 127.0.0.1:${where.port}\r\n`
      + `Authorization: Bearer ${token}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`, {quiet: 3000});
    assert.equal(parseResponse(logout.data).status, 200);
    assert.deepEqual(await Promise.race([first.closed, sleep(5000).then(() => 'still open')]), {code: 1008, reason: 'logout'});

    // a generation raised by another process (a logout-all whose answer the front never saw, or
    // mesh-logout-all with no mesh answering): the front notices it on disk
    const third = await openTerminal(where.port, token);
    const generationFile = path.join(where.confDir, 'cookie-generation');
    const before = Number(fs.readFileSync(generationFile, 'utf8').trim());
    fs.writeFileSync(path.join(where.confDir, 'cookie-generation.tmp'), `${before + 1}\n`, {mode: 0o600});
    fs.renameSync(path.join(where.confDir, 'cookie-generation.tmp'), generationFile);
    assert.deepEqual(await Promise.race([third.closed, sleep(5000).then(() => 'still open')]), {code: 1008, reason: 'logout'});

    // a logout-all while the attachment is awaited: the owner check after the 101 refuses the
    // cookie, and nothing of the session reaches the browser
    const generationNow = Number(fs.readFileSync(generationFile, 'utf8').trim());
    const cookie = crypto.createHmac('sha256', token).update(`session-mesh\0gen=${generationNow}`).digest('hex');
    hostOptions.beforeAttach = async () => {
      fs.writeFileSync(path.join(where.confDir, 'cookie-generation.tmp'), `${generationNow + 1}\n`, {mode: 0o600});
      fs.renameSync(path.join(where.confDir, 'cookie-generation.tmp'), generationFile);
    };
    hostOptions.down = [['D', 'secret']];
    const revoked = await openTerminal(where.port, token, `Cookie: mesh_auth=${cookie}`);
    assert.deepEqual(await Promise.race([revoked.closed, sleep(5000).then(() => 'still open')]), {code: 1008, reason: 'logout'});
    assert.equal(revoked.frames(), 0, 'no frame of the session before the close');
    hostOptions.beforeAttach = undefined;
    hostOptions.down = undefined;

    // a refused logout-all (foreign origin) closes nothing
    const second = await openTerminal(where.port, token);
    const refused = await exchange(where.port, `POST /api/logout-all HTTP/1.1\r\nHost: 127.0.0.1:${where.port}\r\n`
      + `Origin: http://evil.test\r\nAuthorization: Bearer ${token}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`, {quiet: 3000});
    assert.equal(parseResponse(refused.data).status, 403);
    const early = await Promise.race([second.closed, sleep(500).then(() => 'open')]);
    assert.equal(early, 'open');

    front.child.kill('SIGTERM');
    assert.deepEqual(await Promise.race([second.closed, sleep(5000).then(() => 'still open')]), {code: 1012, reason: 'restart'});
  } finally {
    await front?.stop();
    if (backend) await stopServer(backend);
    host.close();
    removeScratch(where.scratch);
  }
});
