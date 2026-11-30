// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The same raw requests to server.py listening on its port as today, and to server.py behind
// mesh-web (MESH_FRONT=1, on its Unix socket): both must answer the same status, fields and body.
// Two servers with the same token, each in its own scratch home.
import assert from 'node:assert/strict';
import {type ChildProcess} from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {removeScratch, runServer, scratchHome, stopServer, type Scratch} from './mesh-server-lib.ts';
import {MESH_WEB, exchange, parseResponse, startBackendPython, startFront, type Front, type Parsed} from './web-front-lib.ts';

// Fields that differ by construction: the date, the connection management of each hop, and the name of
// the program that answered (the front answers its refusals itself).
const VOLATILE = new Set(['date', 'connection', 'keep-alive', 'server']);

function normalise(response: Parsed, where: Scratch): {status: number; headers: [string, string][]; body: string} {
  const body = response.body.toString('latin1').replaceAll(where.scratch, '<scratch>').replaceAll(String(where.port), '<port>');
  // by name (a stable sort keeps repeated fields such as Set-Cookie in their order): the order of
  // different fields carries no meaning, and the front writes Content-Length where its loop does
  const headers = response.headers.filter(([name]) => !VOLATILE.has(name))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return {status: response.status, headers, body};
}

type Case = {name: string; request: (token: string) => string | Buffer; head?: boolean; status?: true};

const HOST = 'Host: mesh.test\r\n';
// RFC 6455's sample nonce, "the sample nonce" in base64
const WS_KEY = Buffer.from('the sample nonce').toString('base64');
const BIG = 2 * 1024 * 1024;
const cases: Case[] = [
  {name: 'login page', request: () => `GET /login HTTP/1.1\r\n${HOST}\r\n`},
  {name: 'login page, HEAD', request: () => `HEAD /login HTTP/1.1\r\n${HOST}\r\n`, head: true},
  {name: 'login page, range', request: () => `GET /login HTTP/1.1\r\n${HOST}Range: bytes=0-9\r\n\r\n`},
  {name: 'login page, HTTP/1.0', request: () => `GET /login HTTP/1.0\r\n${HOST}\r\n`},
  {name: 'static file', request: () => `GET /static/login.css HTTP/1.1\r\n${HOST}\r\n`},
  {name: 'manifest', request: () => `GET /manifest.webmanifest HTTP/1.1\r\n${HOST}\r\n`},
  {name: 'service worker', request: () => `GET /sw.js HTTP/1.1\r\n${HOST}\r\n`},
  {name: 'favicon', request: () => `GET /favicon.svg HTTP/1.1\r\n${HOST}\r\n`},
  {name: 'page without login', request: () => `GET / HTTP/1.1\r\n${HOST}\r\n`},
  {name: 'api without login', request: () => `GET /api/sessions HTTP/1.1\r\n${HOST}\r\n`},
  {name: 'ws without login', request: () => `GET /ws/a HTTP/1.1\r\n${HOST}Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${WS_KEY}\r\n\r\n`},
  {name: 'encoded dot segments', request: () => `GET /static/%2e%2e/server.py HTTP/1.1\r\n${HOST}\r\n`},
  {name: 'unknown page', request: () => `GET /no/such/page?x=1 HTTP/1.1\r\n${HOST}\r\n`},
  {name: 'wrong bearer', request: () => `GET /api/docs HTTP/1.1\r\n${HOST}Authorization: Bearer nope\r\n\r\n`},
  {name: 'bearer', request: token => `GET /api/docs HTTP/1.1\r\n${HOST}Authorization: Bearer ${token}\r\n\r\n`},
  {name: 'login by form', request: token => `POST /login HTTP/1.1\r\n${HOST}Content-Type: application/x-www-form-urlencoded\r\nContent-Length: ${6 + token.length}\r\n\r\ntoken=${token}`},
  {name: 'login by form, https behind tailscale serve', request: token => `POST /login HTTP/1.1\r\n${HOST}X-Forwarded-Host: mesh.test\r\nX-Forwarded-Proto: https\r\nOrigin: https://mesh.test\r\nContent-Type: application/x-www-form-urlencoded\r\nContent-Length: ${6 + token.length}\r\n\r\ntoken=${token}`},
  {name: 'login, wrong token', request: () => `POST /login HTTP/1.1\r\n${HOST}Content-Type: application/x-www-form-urlencoded\r\nContent-Length: 10\r\n\r\ntoken=nope`},
  {name: 'login by query', request: token => `GET /login?token=${token} HTTP/1.1\r\n${HOST}\r\n`},
  {name: 'same origin, http', request: token => `POST /api/logout HTTP/1.1\r\n${HOST}Origin: http://mesh.test\r\nAuthorization: Bearer ${token}\r\nContent-Length: 0\r\n\r\n`},
  {name: 'https origin with tailscale serve fields', request: token => `POST /api/logout HTTP/1.1\r\n${HOST}Origin: https://mesh.test\r\nX-Forwarded-Host: mesh.test\r\nX-Forwarded-Proto: https\r\nAuthorization: Bearer ${token}\r\nContent-Length: 0\r\n\r\n`},
  {name: 'https origin without forwarded fields', request: token => `POST /api/logout HTTP/1.1\r\n${HOST}Origin: https://mesh.test\r\nAuthorization: Bearer ${token}\r\nContent-Length: 0\r\n\r\n`},
  {name: 'forwarded host that is not Host', request: token => `POST /api/logout HTTP/1.1\r\n${HOST}Origin: https://other.test\r\nX-Forwarded-Host: other.test\r\nX-Forwarded-Proto: https\r\nAuthorization: Bearer ${token}\r\nContent-Length: 0\r\n\r\n`},
  {name: 'foreign origin', request: token => `POST /api/logout HTTP/1.1\r\n${HOST}Origin: http://evil.test\r\nAuthorization: Bearer ${token}\r\nContent-Length: 0\r\n\r\n`},
  {name: 'chunked body over the size limit', request: token => {
    const chunk = Buffer.alloc(64 * 1024, 0x61);
    const parts: Buffer[] = [Buffer.from(`POST /api/stat HTTP/1.1\r\n${HOST}Authorization: Bearer ${token}\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n`)];
    for (let sent = 0; sent < BIG; sent += chunk.length) parts.push(Buffer.from(`${chunk.length.toString(16)}\r\n`), chunk, Buffer.from('\r\n'));
    parts.push(Buffer.from('0\r\n\r\n'));
    return Buffer.concat(parts);
  }},
  {name: 'json body', request: token => `POST /api/stat HTTP/1.1\r\n${HOST}Authorization: Bearer ${token}\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}`},
];

test('server.py behind mesh-web answers as server.py on its port', {timeout: 300_000}, async t => {
  if (!fs.existsSync(MESH_WEB)) {
    t.skip(`${MESH_WEB} is not built (dune build ./web/mesh_web_main.exe in ocaml/)`);
    return;
  }
  const direct = await scratchHome('front-direct-');
  const behind = await scratchHome('front-behind-');
  let python: ChildProcess | undefined;
  let backend: ChildProcess | undefined;
  let front: Front | undefined;
  try {
    const started = await runServer(direct);
    python = started.child;
    assert.equal(started.result.listened, true, started.result.output);
    const token = fs.readFileSync(path.join(direct.confDir, 'token'), 'utf8').trim();
    fs.mkdirSync(behind.confDir, {recursive: true, mode: 0o700});
    fs.writeFileSync(path.join(behind.confDir, 'token'), token + '\n', {mode: 0o600});
    backend = await startBackendPython(behind);
    front = await startFront(behind.env, behind.port);

    const failures: string[] = [];
    for (const c of cases) {
      const request = c.request(token);
      const observe = async (where: Scratch): Promise<unknown> => {
        const {data} = await exchange(where.port, request, {quiet: 800});
        try { return normalise(parseResponse(data, c.head), where); }
        catch (error) { return `unparsed (${(error as Error).message}): ${JSON.stringify(data.toString('latin1').slice(0, 200))}`; }
      };
      const expected = await observe(direct);
      const actual = await observe(behind);
      try { assert.deepEqual(actual, expected); }
      catch { failures.push(`${c.name}:\n  python ${JSON.stringify(expected).slice(0, 600)}\n  front  ${JSON.stringify(actual).slice(0, 600)}`); }
    }
    assert.deepEqual(failures, [], failures.join('\n'));

    await t.test('from a non-loopback peer, the forwarded fields are not believed', async t => {
      const address = Object.values(os.networkInterfaces()).flat()
        .find(i => i && i.family === 'IPv4' && !i.internal)?.address;
      if (!address) { t.skip('no non-loopback IPv4 address on this machine'); return; }
      // the forwarded fields would make this https origin pass, from loopback
      const request = cases.find(c => c.name === 'https origin with tailscale serve fields')!.request(token);
      const local = parseResponse((await exchange(behind.port, request, {quiet: 800})).data);
      assert.equal(local.status, 200);
      // through the front, from another address: a second front on that address (MESH_ALLOW_NON_LOOPBACK=1)
      // in front of the same backend would need the same port; this one connects from that address instead
      const remote = await new Promise<Buffer>((resolve, reject) => {
        const chunks: Buffer[] = [];
        const s = net.connect({host: '127.0.0.1', port: behind.port, localAddress: address}, () => s.write(request));
        s.on('data', c => chunks.push(c));
        setTimeout(() => { s.destroy(); resolve(Buffer.concat(chunks)); }, 800);
        s.on('error', reject);
      });
      assert.equal(parseResponse(remote).status, 403);
      // a request the front admits (GET /login is public): server.py must not see the fields either,
      // or it would mark the cookie Secure for an https origin it was never shown
      const login = `GET /login?token=${token} HTTP/1.1\r\n${HOST}X-Forwarded-Host: mesh.test\r\nX-Forwarded-Proto: https\r\nConnection: close\r\n\r\n`;
      const cookieOf = (data: Buffer): string => parseResponse(data).headers.find(([n]) => n === 'set-cookie')?.[1] ?? '';
      assert.match(cookieOf((await exchange(behind.port, login, {quiet: 800})).data), /; Secure/i, 'from loopback the fields count');
      const remoteLogin = await new Promise<Buffer>((resolve, reject) => {
        const chunks: Buffer[] = [];
        const s = net.connect({host: '127.0.0.1', port: behind.port, localAddress: address}, () => s.write(login));
        s.on('data', c => chunks.push(c));
        setTimeout(() => { s.destroy(); resolve(Buffer.concat(chunks)); }, 800);
        s.on('error', reject);
      });
      assert.equal(parseResponse(remoteLogin).status, 302);
      assert.doesNotMatch(cookieOf(remoteLogin), /Secure/i, 'from another address they are removed');
    });
  } finally {
    await front?.stop();
    if (backend) await stopServer(backend);
    if (python) await stopServer(python);
    removeScratch(direct.scratch);
    removeScratch(behind.scratch);
  }
});
