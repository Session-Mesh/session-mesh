// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The sign-in group answered by mesh-web itself (ocaml/web/signin_routes.ml) against server.py: GET and
// POST /login, POST /api/logout and POST /api/logout-all, sent to server.py on its port and to mesh-web, must get
// the same status, fields and body, byte for byte: the cookie and its attributes, the redirects, the one-second wait
// after a refused token, aiohttp's form reading, the revocation of every browser login. Twice: on the test server
// front_signin_web (the group alone) and on mesh-web's production composition (front_production_web, which
// Front_composition.mesh_web runs), so the refusals the other owners of that composition could change (a foreign or
// missing Origin, a body over 1 MiB, a wrong content type, a wrong or empty token and its wait) are compared on the
// server that is deployed. Each runs WITHOUT server.py behind it: a request it forwarded would be answered 502, so an
// equal answer proves the front answered it.
import assert from 'node:assert/strict';
import {type ChildProcess, spawn} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {REPO, removeScratch, runServer, scratchHome, stopServer, type Scratch} from './mesh-server-lib.ts';
import {nativeProbe} from './native-probe.ts';
import {accepts, exchange, fakePtyHost, parseResponse, sleep, type Parsed} from './web-front-lib.ts';

/** The two fronts compared with server.py: the group alone, and mesh-web's production composition. */
const FRONTS: [string, string][] = [
  ['front_signin_web', 'MESH_FRONT_SIGNIN_WEB'],
  ['the production composition', 'MESH_FRONT_PRODUCTION_WEB'],
];
const VOLATILE = new Set(['date', 'connection', 'keep-alive', 'server']);
const HOST = 'mesh.test';

function normalise(response: Parsed): {status: number; headers: [string, string][]; body: string} {
  const headers = response.headers.filter(([name]) => !VOLATILE.has(name))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return {status: response.status, headers, body: response.body.toString('latin1')};
}

// cookiegen.cookie_value: generation 0 keeps the cookie of the versions before the generation
const cookieOf = (token: string, generation: number): string =>
  crypto.createHmac('sha256', token).update(generation === 0 ? 'session-mesh' : `session-mesh\0gen=${generation}`).digest('hex');

type Vector = {name: string; request: (token: string) => string | Buffer; head?: boolean};

const get = (target: string, extra = ''): string => `GET ${target} HTTP/1.1\r\nHost: ${HOST}\r\n${extra}Connection: close\r\n\r\n`;
const head = (target: string): string => `HEAD ${target} HTTP/1.1\r\nHost: ${HOST}\r\nConnection: close\r\n\r\n`;
const post = (target: string, body: string | Buffer, extra = 'Content-Type: application/x-www-form-urlencoded\r\n'): Buffer =>
  Buffer.concat([Buffer.from(`POST ${target} HTTP/1.1\r\nHost: ${HOST}\r\n${extra}Content-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n`),
    Buffer.isBuffer(body) ? body : Buffer.from(body)]);
const percent = (text: string): string => [...Buffer.from(text)].map(b => `%${b.toString(16).padStart(2, '0').toUpperCase()}`).join('');

const LOGIN: Vector[] = [
  {name: 'GET /login', request: () => get('/login')},
  {name: 'HEAD /login', request: () => head('/login'), head: true},
  {name: 'GET /login, range', request: () => get('/login', 'Range: bytes=0-9\r\n')},
  {name: 'GET /login, If-None-Match: *', request: () => get('/login', 'If-None-Match: *\r\n')},
  {name: 'GET /login?token=<token>', request: t => get(`/login?token=${t}`)},
  {name: 'HEAD /login?token=<token>', request: t => head(`/login?token=${t}`), head: true},
  {name: 'GET /login?token=<token>, percent-encoded', request: t => get(`/login?token=${percent(t)}`)},
  {name: 'GET /login?x=1&token=<token>', request: t => get(`/login?x=1&token=${t}`)},
  {name: 'GET /login?token=<token>&token=nope', request: t => get(`/login?token=${t}&token=nope`)},
  {name: 'GET /login?token=nope&token=<token>', request: t => get(`/login?token=nope&token=${t}`)},
  {name: 'GET /login?token=nope', request: () => get('/login?token=nope')},
  {name: 'GET /login?token=', request: () => get('/login?token=')},
  {name: 'GET /login?token', request: () => get('/login?token')},
  {name: 'GET /login?token=<token>, tailscale serve https', request: t => get(`/login?token=${t}`, `X-Forwarded-Host: ${HOST}\r\nX-Forwarded-Proto: https\r\n`)},
  {name: 'GET /login?token=<token>, forwarded host not Host', request: t => get(`/login?token=${t}`, 'X-Forwarded-Host: other.test\r\nX-Forwarded-Proto: https\r\n')},
  {name: 'GET /login?token=<token>, forwarded proto twice', request: t => get(`/login?token=${t}`, `X-Forwarded-Host: ${HOST}\r\nX-Forwarded-Proto: https\r\nX-Forwarded-Proto: http\r\n`)},
  {name: 'GET /login?token=<token>, forwarded host twice', request: t => get(`/login?token=${t}`, `X-Forwarded-Host: ${HOST}\r\nX-Forwarded-Host: other.test\r\nX-Forwarded-Proto: https\r\n`)},
  {name: 'GET /login?token=<token>, a foreign Origin', request: t => get(`/login?token=${t}`, 'Origin: http://evil.test\r\n')},
  {name: 'GET /login?token=<token>, with a wrong bearer', request: t => get(`/login?token=${t}`, 'Authorization: Bearer nope\r\n')},
  {name: 'PUT /login', request: () => post('/login', '', '').toString('latin1').replace('POST', 'PUT')},

  {name: 'POST /login', request: t => post('/login', `token=${t}`)},
  {name: 'POST /login, wrong token', request: () => post('/login', 'token=nope')},
  {name: 'POST /login, empty token', request: () => post('/login', 'token=')},
  {name: 'POST /login, bare token', request: () => post('/login', 'token')},
  {name: 'POST /login, empty body', request: () => post('/login', '')},
  {name: 'POST /login, https behind tailscale serve', request: t => post('/login', `token=${t}`,
    `X-Forwarded-Host: ${HOST}\r\nX-Forwarded-Proto: https\r\nOrigin: https://${HOST}\r\nContent-Type: application/x-www-form-urlencoded\r\n`)},
  {name: 'POST /login, a foreign Origin', request: t => post('/login', `token=${t}`,
    'Origin: http://evil.test\r\nContent-Type: application/x-www-form-urlencoded\r\n')},
  {name: 'POST /login, mixed-case type and charset', request: t => post('/login', `token=${t}`,
    'Content-Type: Application/X-WWW-Form-URLEncoded ; Charset=UTF-8\r\n')},
  {name: 'POST /login, quoted latin-1 charset', request: t => post('/login', `token=${t}`,
    'Content-Type: application/x-www-form-urlencoded; charset="latin-1"\r\n')},
  {name: 'POST /login, ascii charset', request: t => post('/login', `token=${t}`,
    'Content-Type: application/x-www-form-urlencoded; charset=us-ascii\r\n')},
  {name: 'POST /login, two charsets', request: t => post('/login', `token=${t}`,
    'Content-Type: application/x-www-form-urlencoded; charset=utf-8; charset=nope\r\n')},
  {name: 'POST /login, empty charset', request: t => post('/login', `token=${t}`,
    'Content-Type: application/x-www-form-urlencoded; charset=\r\n')},
  {name: 'POST /login, unknown charset', request: t => post('/login', `token=${t}`,
    'Content-Type: application/x-www-form-urlencoded; charset=nope\r\n')},
  {name: 'POST /login, unterminated quoted parameter', request: t => post('/login', `token=${t}`,
    'Content-Type: application/x-www-form-urlencoded; charset="utf-8\r\n')},
  {name: 'POST /login, comma in a parameter', request: t => post('/login', `token=${t}`,
    'Content-Type: application/x-www-form-urlencoded; charset=utf-8,latin-1\r\n')},
  {name: 'POST /login, comma after latin-1', request: t => post('/login', `token=${t}`,
    'Content-Type: application/x-www-form-urlencoded; charset=latin-1,nope\r\n')},
  {name: 'POST /login, quoted semicolon', request: t => post('/login', `token=${t}`,
    'Content-Type: application/x-www-form-urlencoded; x="a;charset=nope"; charset=utf-8\r\n')},
  {name: 'POST /login, blanks around =', request: t => post('/login', `token=${t}`,
    'Content-Type: application/x-www-form-urlencoded; charset = nope\r\n')},
  {name: 'POST /login, trailing semicolon', request: t => post('/login', `token=${t}`,
    'Content-Type: application/x-www-form-urlencoded;\r\n')},
  {name: 'POST /login, a comment', request: t => post('/login', `token=${t}`,
    'Content-Type: application/x-www-form-urlencoded (form); charset=utf-8\r\n')},
  {name: 'POST /login, a comment in the type', request: t => post('/login', `token=${t}`,
    'Content-Type: application/(x)x-www-form-urlencoded\r\n')},
  {name: 'POST /login, a space in the type', request: t => post('/login', `token=${t}`,
    'Content-Type: application /x-www-form-urlencoded\r\n')},
  {name: 'POST /login, a comma after the type', request: t => post('/login', `token=${t}`,
    'Content-Type: application/x-www-form-urlencoded, text/plain\r\n')},
  {name: 'POST /login, no Content-Type', request: t => post('/login', `token=${t}`, '')},
  {name: 'POST /login, text/plain', request: t => post('/login', `token=${t}`, 'Content-Type: text/plain\r\n')},
  {name: 'POST /login, JSON', request: t => post('/login', JSON.stringify({token: t}), 'Content-Type: application/json\r\n')},
  {name: 'POST /login, trailing blanks', request: t => post('/login', `token=${t}\r\n \t`)},
  {name: 'POST /login, percent-encoded', request: t => post('/login', `token=${percent(t)}`)},
  {name: 'POST /login, another field first', request: t => post('/login', `a=1&&token=${t}&b`)},
  {name: 'POST /login, the first token wins', request: t => post('/login', `token=nope&token=${t}`)},
  {name: 'POST /login, the first token wins (right)', request: t => post('/login', `token=${t}&token=nope`)},
  {name: 'POST /login, encoded name', request: t => post('/login', `%74oken=${t}`)},
  {name: 'POST /login, plus and escapes', request: () => post('/login', 'token=a+b%20c%zz%')},
  {name: 'POST /login, invalid escaped UTF-8', request: () => post('/login', 'token=%ff%c3')},
  {name: 'POST /login, invalid UTF-8 body', request: () => post('/login', Buffer.from([0x74, 0x6f, 0x6b, 0x65, 0x6e, 0x3d, 0xff]))},
  {name: 'POST /login, token in the query only', request: t => post(`/login?token=${t}`, '')},
  {name: 'POST /login, chunked', request: t => `POST /login HTTP/1.1\r\nHost: ${HOST}\r\nContent-Type: application/x-www-form-urlencoded\r\n`
    + `Transfer-Encoding: chunked\r\nConnection: close\r\n\r\n6\r\ntoken=\r\n${t.length.toString(16)}\r\n${t}\r\n0\r\n\r\n`},
  {name: 'POST /login, over 1 MiB', request: t => post('/login', `token=${t}&pad=${'a'.repeat(1024 * 1024)}`)},
  {name: 'POST /login, just 1 MiB', request: t => { const body = `token=${t}&pad=`; return post('/login', body + 'a'.repeat(1024 * 1024 - body.length)); }},

  {name: 'POST /api/logout by bearer', request: t => post('/api/logout', '', `Authorization: Bearer ${t}\r\n`)},
  {name: 'POST /api/logout by cookie', request: t => post('/api/logout', '', `Cookie: mesh_auth=${cookieOf(t, 0)}\r\n`)},
  {name: 'POST /api/logout, same origin', request: t => post('/api/logout', '', `Origin: http://${HOST}\r\nCookie: mesh_auth=${cookieOf(t, 0)}\r\n`)},
  {name: 'POST /api/logout, a body', request: t => post('/api/logout', '{"x":1}', `Authorization: Bearer ${t}\r\nContent-Type: application/json\r\n`)},
  {name: 'POST /api/logout, no credential', request: () => post('/api/logout', '', '')},
  {name: 'POST /api/logout, forged cookie', request: () => post('/api/logout', '', `Cookie: mesh_auth=${'0'.repeat(64)}\r\n`)},
  {name: 'POST /api/logout, a foreign Origin', request: t => post('/api/logout', '', `Origin: http://evil.test\r\nAuthorization: Bearer ${t}\r\n`)},
  {name: 'GET /api/logout', request: t => get('/api/logout', `Authorization: Bearer ${t}\r\n`)},
  {name: 'POST /api/logout-all, no credential', request: () => post('/api/logout-all', '', '')},
  {name: 'POST /api/logout-all, a foreign Origin', request: t => post('/api/logout-all', '', `Origin: http://evil.test\r\nAuthorization: Bearer ${t}\r\n`)},
  {name: 'GET /api/logout-all', request: t => get('/api/logout-all', `Authorization: Bearer ${t}\r\n`)},
];

// Refused tokens: both wait a second before answering.
const SLOW = new Set(['GET /login?token=nope', 'GET /login?token=', 'GET /login?token', 'GET /login?token=nope&token=<token>',
  'POST /login, wrong token', 'POST /login, empty token', 'POST /login, empty body', 'POST /login, bare token']);

async function startSigninWeb(probe: string, env: NodeJS.ProcessEnv, port: number): Promise<{child: ChildProcess; stop: () => Promise<void>; output: () => string}> {
  let output = '';
  const child = spawn(nativeProbe(probe), [path.join(REPO, 'static')], {env, stdio: ['ignore', 'pipe', 'pipe']});
  child.stdout!.on('data', chunk => { output += chunk; });
  child.stderr!.on('data', chunk => { output += chunk; });
  const stop = async (): Promise<void> => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const closed = new Promise(resolve => child.on('close', resolve));
    child.kill('SIGTERM');
    await closed;
  };
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (child.exitCode !== null) break;
    if (output.includes('mesh-web on') && await accepts(port)) return {child, stop, output: () => output};
    await sleep(25);
  }
  await stop();
  throw new Error(`${probe} did not listen:\n${output}`);
}

/** A terminal WebSocket through the front, once its 101 came; `closed` gives the close frame. */
async function openTerminal(port: number, credential: string): Promise<{closed: Promise<{code: number; reason: string} | null>}> {
  const socket = net.connect(port, '127.0.0.1');
  socket.on('error', () => undefined);
  await new Promise(resolve => socket.once('connect', resolve));
  socket.write([`GET /ws/x HTTP/1.1`, `Host: 127.0.0.1:${port}`, credential, 'Upgrade: websocket', 'Connection: Upgrade',
    'Sec-WebSocket-Version: 13', `Sec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}`, '', ''].join('\r\n'));
  let buffer = Buffer.alloc(0);
  let upgraded: () => void = () => {};
  const upgrade = new Promise<void>(resolve => { upgraded = resolve; });
  const closed = new Promise<{code: number; reason: string} | null>(resolve => {
    socket.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      const end = buffer.indexOf('\r\n\r\n');
      if (end >= 0 && buffer.subarray(0, 12).toString() === 'HTTP/1.1 101') { buffer = buffer.subarray(end + 4); upgraded(); }
      while (buffer.length >= 2 && buffer.subarray(0, 4).toString() !== 'HTTP') {
        const n = buffer[1]! & 0x7f;
        if (n > 125 || buffer.length < 2 + n) return;
        if ((buffer[0]! & 0x0f) === 8) resolve({code: buffer.readUInt16BE(2), reason: buffer.subarray(4, 2 + n).toString()});
        buffer = buffer.subarray(2 + n);
      }
    });
    socket.on('close', () => resolve(null));
  });
  await Promise.race([upgrade, sleep(5000).then(() => { throw new Error('no 101'); })]);
  return {closed};
}

for (const [label, probe] of FRONTS)
test(`mesh-web answers the sign-in group as server.py does: ${label}`, {timeout: 300_000}, async t => {
  const direct = await scratchHome('front-signin-direct-');
  const front = await scratchHome('front-signin-native-');
  let python: ChildProcess | undefined;
  let mesh: {stop: () => Promise<void>; output: () => string} | undefined;
  const hosts: net.Server[] = [];
  try {
    for (const where of [direct, front])
      hosts.push(await fakePtyHost(path.join(where.env.XDG_RUNTIME_DIR!, 'session-mesh', 'ptyhost.sock'), () => []));
    const started = await runServer(direct);
    python = started.child;
    assert.equal(started.result.listened, true, started.result.output);
    const token = fs.readFileSync(path.join(direct.confDir, 'token'), 'utf8').trim();
    fs.mkdirSync(front.confDir, {recursive: true, mode: 0o700});
    fs.writeFileSync(path.join(front.confDir, 'token'), token + '\n', {mode: 0o600});
    fs.writeFileSync(path.join(front.confDir, 'cookie-generation'), '0\n', {mode: 0o600});
    assert.equal(fs.readFileSync(path.join(direct.confDir, 'cookie-generation'), 'utf8'), '0\n');
    mesh = await startSigninWeb(probe, front.env, front.port);

    const send = async (where: Scratch, request: string | Buffer, isHead = false): Promise<{response: Parsed; ms: number}> => {
      const started = Date.now();
      const {data} = await exchange(where.port, request, {quiet: 800, first: 5000});
      return {response: parseResponse(data, isHead), ms: Date.now() - started};
    };

    // nothing listens behind this front: a route it forwards is a 502
    const forwarded = await send(front, get('/api/transcribe/config', `Authorization: Bearer ${token}\r\n`));
    assert.equal(forwarded.response.status, 502, 'the test server has no server.py behind it');

    const failures: string[] = [];
    const statuses = new Set<number>();
    for (const v of LOGIN) {
      const request = v.request(token);
      let expected: {response: Parsed; ms: number};
      let actual: {response: Parsed; ms: number};
      try {
        expected = await send(direct, request, v.head);
        actual = await send(front, request, v.head);
      } catch (error) {
        failures.push(`${v.name}: no HTTP response (${(error as Error).message})`);
        continue;
      }
      statuses.add(expected.response.status);
      try { assert.deepEqual(normalise(actual.response), normalise(expected.response)); }
      catch {
        failures.push(`${v.name}:\n  python ${JSON.stringify(normalise(expected.response)).slice(0, 700)}\n`
          + `  front  ${JSON.stringify(normalise(actual.response)).slice(0, 700)}`);
      }
      if (SLOW.has(v.name)) {
        if (expected.ms < 900) failures.push(`${v.name}: server.py answered in ${expected.ms} ms`);
        if (actual.ms < 900) failures.push(`${v.name}: the front answered in ${actual.ms} ms, before the wait`);
      }
    }
    assert.deepEqual(failures, [], failures.join('\n'));
    assert.deepEqual([...statuses].sort(), [200, 206, 302, 304, 401, 403, 405, 413, 500], 'the statuses server.py gave');
    // nothing above changed the generation
    for (const where of [direct, front])
      assert.equal(fs.readFileSync(path.join(where.confDir, 'cookie-generation'), 'utf8'), '0\n');

    // the socket checks come before any generation change: the front's watch of the generation file
    // (once a second) also closes, with 1008, a socket opened within a second after a change
    await t.test('the front closes its terminal sockets on its own logout-all, and only on a success', async () => {
      const {closed: open} = await openTerminal(front.port, `Cookie: mesh_auth=${cookieOf(token, 0)}`);
      const {closed: bearer} = await openTerminal(front.port, `Authorization: Bearer ${token}`);
      const stillOpen = async (): Promise<void> => {
        assert.equal(await Promise.race([open.then(() => 'closed'), sleep(500).then(() => 'open')]), 'open');
        assert.equal(fs.readFileSync(path.join(front.confDir, 'cookie-generation'), 'utf8'), '0\n');
      };
      if (process.getuid?.() !== 0) {
        // a generation that cannot be raised: aiohttp's 500, nothing closed (root writes anyway)
        fs.chmodSync(front.confDir, 0o500);
        try {
          const failed = await send(front, post('/api/logout-all', '', `Authorization: Bearer ${token}\r\n`));
          assert.equal(failed.response.status, 500);
        } finally {
          fs.chmodSync(front.confDir, 0o700);
        }
        await stillOpen();
      }
      const refused = await send(front, post('/api/logout-all', '', `Origin: http://evil.test\r\nAuthorization: Bearer ${token}\r\n`));
      assert.equal(refused.response.status, 403);
      await stillOpen();
      // the same logout-all on both sides: the same answer
      const request = post('/api/logout-all', '', `Authorization: Bearer ${token}\r\n`);
      const expected = normalise((await send(direct, request)).response);
      const actual = normalise((await send(front, request)).response);
      assert.deepEqual(actual, expected);
      assert.equal(expected.body, '{"ok": true, "generation": 1}');
      // every socket: a cookie's, and the master token's, as api_logout_all closes every one
      assert.deepEqual(await Promise.race([open, sleep(5000).then(() => 'still open')]), {code: 1008, reason: 'logout'});
      assert.deepEqual(await Promise.race([bearer, sleep(5000).then(() => 'still open')]), {code: 1008, reason: 'logout'});
    });

    await t.test('logout-all revokes every browser login, on both sides alike', async () => {
      const both = async (request: string | Buffer): Promise<ReturnType<typeof normalise>> => {
        const expected = normalise((await send(direct, request)).response);
        const actual = normalise((await send(front, request)).response);
        assert.deepEqual(actual, expected, typeof request === 'string' ? request.split('\r\n')[0] : 'request');
        return expected;
      };
      for (const where of [direct, front])
        assert.equal(fs.readFileSync(path.join(where.confDir, 'cookie-generation'), 'utf8'), '1\n');
      const login = await both(post('/login', `token=${token}`));
      assert.equal(login.status, 302);
      const cookie1 = login.headers.find(([n]) => n === 'set-cookie')![1];
      assert.match(cookie1, new RegExp(`^mesh_auth=${cookieOf(token, 1)}; HttpOnly; Max-Age=2592000; Path=/; SameSite=Strict$`));
      const byCookie = (generation: number): string => `Cookie: mesh_auth=${cookieOf(token, generation)}\r\n`;
      assert.equal((await both(post('/api/logout', '', byCookie(0)))).status, 401);
      assert.equal((await both(post('/api/logout', '', byCookie(1)))).status, 200);

      const all = await both(post('/api/logout-all', '', `Origin: http://${HOST}\r\n${byCookie(1)}`));
      assert.equal(all.status, 200);
      assert.equal(all.body, '{"ok": true, "generation": 2}');
      for (const where of [direct, front])
        assert.equal(fs.readFileSync(path.join(where.confDir, 'cookie-generation'), 'utf8'), '2\n');
      // the old cookie is refused at once, the master token still counts
      assert.equal((await both(post('/api/logout', '', byCookie(1)))).status, 401);
      assert.equal((await both(post('/api/logout', '', `Authorization: Bearer ${token}\r\n`))).status, 200);
      // a new login carries the new generation, and works
      const again = await both(get(`/login?token=${token}`));
      assert.match(again.headers.find(([n]) => n === 'set-cookie')![1], new RegExp(`^mesh_auth=${cookieOf(token, 2)};`));
      assert.equal((await both(post('/api/logout', '', byCookie(2)))).status, 200);
      // a logout-all of a browser that sends the old cookie with the master token: the token counts
      const second = await both(post('/api/logout-all', '', `Authorization: Bearer ${token}\r\n${byCookie(1)}`));
      assert.equal(second.body, '{"ok": true, "generation": 3}');
      assert.equal((await both(post('/api/logout', '', byCookie(2)))).status, 401);
    });

    await t.test('from a non-loopback peer, the forwarded fields are not believed', async t => {
      const address = Object.values(os.networkInterfaces()).flat()
        .find(i => i && i.family === 'IPv4' && !i.internal)?.address;
      if (!address) { t.skip('no non-loopback IPv4 address on this machine'); return; }
      const login = get(`/login?token=${token}`, `X-Forwarded-Host: ${HOST}\r\nX-Forwarded-Proto: https\r\n`);
      const cookie = (data: Buffer): string => parseResponse(data).headers.find(([n]) => n === 'set-cookie')?.[1] ?? '';
      assert.match(cookie((await exchange(front.port, login, {quiet: 800})).data), /; Secure$/, 'from loopback the fields count');
      const remote = await new Promise<Buffer>((resolve, reject) => {
        const chunks: Buffer[] = [];
        const s = net.connect({host: '127.0.0.1', port: front.port, localAddress: address}, () => s.write(login));
        s.on('data', c => chunks.push(c));
        setTimeout(() => { s.destroy(); resolve(Buffer.concat(chunks)); }, 800);
        s.on('error', reject);
      });
      assert.equal(parseResponse(remote).status, 302);
      assert.doesNotMatch(cookie(remote), /Secure/i, 'from another address they are not');
    });

    await t.test('a right token with an unreadable generation file: aiohttp\'s 500 on both sides', async () => {
      for (const where of [direct, front]) {
        const file = path.join(where.confDir, 'cookie-generation');
        fs.rmSync(file);
        fs.mkdirSync(file);
      }
      for (const request of [post('/login', `token=${token}`), get(`/login?token=${token}`)]) {
        const expected = normalise((await send(direct, request)).response);
        const actual = normalise((await send(front, request)).response);
        assert.equal(expected.status, 500);
        assert.deepEqual(actual, expected);
      }
      for (const where of [direct, front]) {
        const file = path.join(where.confDir, 'cookie-generation');
        fs.rmdirSync(file);
        fs.writeFileSync(file, '3\n', {mode: 0o600});
      }
    });

    await t.test('logout-all forgets the settings elevations and their failed attempts, as on server.py', async t => {
      // the production composition only: its configuration owner holds the elevations (front_signin_web has none)
      if (probe !== 'MESH_FRONT_PRODUCTION_WEB') { t.skip('no configuration owner on this front'); return; }
      const owner = (generation: number): string => `Origin: http://${HOST}\r\nCookie: mesh_auth=${cookieOf(token, generation)}\r\n`
        + 'Content-Type: application/json\r\n';
      const elevate = (generation: number, candidate: string): Buffer =>
        post('/api/config/elevate', JSON.stringify({token: candidate}), owner(generation));
      const statuses = async (request: Buffer): Promise<number[]> =>
        [(await send(direct, request)).response.status, (await send(front, request)).response.status];
      const wrong = 'x'.repeat(40);
      for (const where of [direct, front])
        assert.equal(fs.readFileSync(path.join(where.confDir, 'cookie-generation'), 'utf8'), '3\n', 'left at 3 by the subtest above');
      for (let attempt = 0; attempt < 5; attempt += 1)
        assert.deepEqual(await statuses(elevate(3, wrong)), [403, 403], `wrong token ${attempt + 1}`);
      assert.deepEqual(await statuses(elevate(3, wrong)), [429, 429], 'too many attempts on both sides');
      assert.deepEqual(await statuses(elevate(3, token)), [429, 429], 'even with the right token');
      const all = post('/api/logout-all', '', `Authorization: Bearer ${token}\r\n`);
      const expected = normalise((await send(direct, all)).response);
      assert.deepEqual(normalise((await send(front, all)).response), expected);
      assert.equal(expected.body, '{"ok": true, "generation": 4}');
      // the failed attempts are forgotten: a wrong token is a 403 again, the right one elevates
      assert.deepEqual(await statuses(elevate(4, wrong)), [403, 403], 'the failed attempts were forgotten');
      assert.deepEqual(await statuses(elevate(4, token)), [200, 200], 'the owner elevates again');
      assert.deepEqual(await statuses(elevate(3, token)), [401, 401], 'with the revoked cookie, no elevation');
    });

    await t.test('MESH_TRUST_PROXY=1: a forwarded host that is not Host counts, and the cookie is Secure', async () => {
      const trusted = {MESH_TRUST_PROXY: '1'};
      const proxied = await scratchHome('front-signin-proxy-direct-', trusted);
      const proxiedFront = await scratchHome('front-signin-proxy-native-', trusted);
      let proxiedPython: ChildProcess | undefined;
      let proxiedMesh: {stop: () => Promise<void>} | undefined;
      try {
        for (const where of [proxied, proxiedFront])
          hosts.push(await fakePtyHost(path.join(where.env.XDG_RUNTIME_DIR!, 'session-mesh', 'ptyhost.sock'), () => []));
        for (const where of [proxied, proxiedFront]) {
          fs.mkdirSync(where.confDir, {recursive: true, mode: 0o700});
          fs.writeFileSync(path.join(where.confDir, 'token'), token + '\n', {mode: 0o600});
          fs.writeFileSync(path.join(where.confDir, 'cookie-generation'), '0\n', {mode: 0o600});
        }
        const started = await runServer(proxied);
        proxiedPython = started.child;
        assert.equal(started.result.listened, true, started.result.output);
        proxiedMesh = await startSigninWeb(probe, proxiedFront.env, proxiedFront.port);
        for (const request of [
          get(`/login?token=${token}`, 'X-Forwarded-Host: other.test\r\nX-Forwarded-Proto: https\r\n'),
          post('/login', `token=${token}`, 'X-Forwarded-Host: other.test\r\nX-Forwarded-Proto: https\r\n'
            + 'Content-Type: application/x-www-form-urlencoded\r\n'),
        ]) {
          const expected = normalise((await send(proxied, request)).response);
          const actual = normalise((await send(proxiedFront, request)).response);
          assert.deepEqual(actual, expected);
          assert.equal(expected.status, 302);
          assert.match(expected.headers.find(([n]) => n === 'set-cookie')![1], /; Secure$/);
        }
      } finally {
        await proxiedMesh?.stop();
        if (proxiedPython) await stopServer(proxiedPython);
        removeScratch(proxied.scratch);
        removeScratch(proxiedFront.scratch);
      }
    });

    await t.test('deviations: a multipart form has no token', async () => {
      const boundary = 'b0undary';
      const body = `--${boundary}\r\nContent-Disposition: form-data; name="token"\r\n\r\n${token}\r\n--${boundary}--\r\n`;
      const answer = await send(front, post('/login', body, `Content-Type: multipart/form-data; boundary=${boundary}\r\n`));
      assert.equal(answer.response.status, 302);
      assert.equal(answer.response.headers.find(([n]) => n === 'location')?.[1], '/login?bad=1');
      assert.equal(answer.response.headers.find(([n]) => n === 'set-cookie'), undefined);
    });
  } finally {
    await mesh?.stop();
    if (python) await stopServer(python);
    for (const h of hosts) h.close();
    removeScratch(direct.scratch);
    removeScratch(front.scratch);
  }
});
