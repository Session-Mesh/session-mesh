// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The sign-in group of mesh-web (ocaml/web/signin_routes.ml): GET and POST /login, POST /api/logout and
// POST /api/logout-all. Every answer (status, fields and body, byte for byte: the cookie and its attributes, the
// redirects, aiohttp's form reading, the revocation of every browser login) must equal the one recorded in
// tests/fixtures/golden/web-front-signin.json, which holds server.py's answers, with the master token and the
// cookies of each generation as placeholders. A refused token is answered after a one-second wait. The terminal
// sockets close on a successful logout-all only. MESH_WRITE_VECTORS=1 rewrites the file from the server the
// harness starts.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {isDeepStrictEqual} from 'node:util';
import {GOLDEN_DIR} from './helpers/golden.ts';
import {removeScratch, runServer, scratchHome, stopServer, type Scratch} from './mesh-server-lib.ts';
import {exchange, fakePtyHost, parseResponse, sleep, type Parsed} from './web-front-lib.ts';

const GOLDEN = path.join(GOLDEN_DIR, 'web-front-signin.json');
const WRITE = process.env.MESH_WRITE_VECTORS === '1';
const VOLATILE = new Set(['date', 'connection', 'keep-alive', 'server']);
const HOST = 'mesh.test';

type Answer = {status: number; headers: [string, string][]; body: string};

function normalise(response: Parsed): Answer {
  // a static page's validators follow the file's modification time (the checkout's): recorded as placeholders
  const headers = response.headers.filter(([name]) => !VOLATILE.has(name))
    .map(([name, value]): [string, string] => [name, name === 'etag' || name === 'last-modified' ? `<${name}>` : value])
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

/** A terminal WebSocket on mesh-web, once its 101 came; `closed` gives the close frame. */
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

/** The recorded answers: each one is checked (or, with MESH_WRITE_VECTORS=1, recorded) under its label, the token
 * and its cookies replaced by placeholders. */
class Recorded {
  private readonly answers: Record<string, unknown> = WRITE ? {} : JSON.parse(fs.readFileSync(GOLDEN, 'utf8'));
  private readonly seen = new Set<string>();
  readonly failures: string[] = [];
  private readonly token: string;
  constructor(token: string) { this.token = token; }

  private hide(answer: Answer): unknown {
    let text = JSON.stringify(answer).replaceAll(this.token, '<token>');
    for (let generation = 0; generation < 8; generation += 1)
      text = text.replaceAll(cookieOf(this.token, generation), `<cookie ${generation}>`);
    return JSON.parse(text);
  }

  check(label: string, answer: Answer): Answer {
    assert.ok(!this.seen.has(label), `two answers under ${label}`);
    this.seen.add(label);
    const hidden = this.hide(answer);
    if (WRITE) this.answers[label] = hidden;
    else if (!isDeepStrictEqual(hidden, this.answers[label]))
      this.failures.push(`${label}:\n  recorded ${JSON.stringify(this.answers[label]).slice(0, 700)}\n  mesh-web ${JSON.stringify(hidden).slice(0, 700)}`);
    return answer;
  }

  finish(): void {
    if (WRITE) fs.writeFileSync(GOLDEN, `${JSON.stringify(this.answers, null, 1)}\n`);
    else assert.deepEqual([...this.seen].sort(), Object.keys(this.answers).sort(), 'the requests are the recorded ones');
    assert.deepEqual(this.failures, [], this.failures.join('\n'));
  }
}

async function send(where: Scratch, request: string | Buffer, isHead = false): Promise<{response: Parsed; ms: number}> {
  const started = Date.now();
  const {data} = await exchange(where.port, request, {quiet: 800, first: 5000});
  return {response: parseResponse(data, isHead), ms: Date.now() - started};
}

async function serve(where: Scratch, token: string): Promise<{stop: () => Promise<void>}> {
  fs.mkdirSync(where.confDir, {recursive: true, mode: 0o700});
  fs.writeFileSync(path.join(where.confDir, 'token'), token + '\n', {mode: 0o600});
  fs.writeFileSync(path.join(where.confDir, 'cookie-generation'), '0\n', {mode: 0o600});
  const host = await fakePtyHost(path.join(where.env.XDG_RUNTIME_DIR!, 'session-mesh', 'ptyhost.sock'), () => []);
  const started = await runServer(where);
  assert.equal(started.result.listened, true, started.result.output);
  return {stop: async () => { await stopServer(started.child); host.close(); }};
}

test('mesh-web answers the sign-in group as recorded', {timeout: 300_000}, async t => {
  const mesh = await scratchHome('front-signin-');
  const token = crypto.randomBytes(32).toString('base64url');
  const recorded = new Recorded(token);
  let server: {stop: () => Promise<void>} | undefined;
  const generation = (): string => fs.readFileSync(path.join(mesh.confDir, 'cookie-generation'), 'utf8');
  const check = async (label: string, request: string | Buffer): Promise<Answer> =>
    recorded.check(label, normalise((await send(mesh, request)).response));
  try {
    server = await serve(mesh, token);
    const statuses = new Set<number>();
    for (const v of LOGIN) {
      let answer: {response: Parsed; ms: number};
      try { answer = await send(mesh, v.request(token), v.head); }
      catch (error) { recorded.failures.push(`${v.name}: no HTTP response (${(error as Error).message})`); continue; }
      statuses.add(recorded.check(v.name, normalise(answer.response)).status);
      if (SLOW.has(v.name) && answer.ms < 900) recorded.failures.push(`${v.name}: answered in ${answer.ms} ms, before the wait`);
    }
    assert.deepEqual(recorded.failures, [], recorded.failures.join('\n'));
    assert.deepEqual([...statuses].sort(), [200, 206, 302, 304, 401, 403, 405, 413, 500]);
    assert.equal(generation(), '0\n', 'nothing above changed the generation');

    // the socket checks come before any generation change: the watch of the generation file (once a second)
    // also closes, with 1008, a socket opened within a second after a change
    await t.test('the terminal sockets close on a logout-all, and only on a success', async () => {
      const {closed: open} = await openTerminal(mesh.port, `Cookie: mesh_auth=${cookieOf(token, 0)}`);
      const {closed: bearer} = await openTerminal(mesh.port, `Authorization: Bearer ${token}`);
      const stillOpen = async (): Promise<void> => {
        assert.equal(await Promise.race([open.then(() => 'closed'), sleep(500).then(() => 'open')]), 'open');
        assert.equal(generation(), '0\n');
      };
      if (process.getuid?.() !== 0) {
        // a generation that cannot be raised: aiohttp's 500, nothing closed (root writes anyway)
        fs.chmodSync(mesh.confDir, 0o500);
        try {
          assert.equal((await send(mesh, post('/api/logout-all', '', `Authorization: Bearer ${token}\r\n`))).response.status, 500);
        } finally {
          fs.chmodSync(mesh.confDir, 0o700);
        }
        await stillOpen();
      }
      assert.equal((await send(mesh, post('/api/logout-all', '', `Origin: http://evil.test\r\nAuthorization: Bearer ${token}\r\n`)))
        .response.status, 403);
      await stillOpen();
      const all = await check('logout-all, sockets open', post('/api/logout-all', '', `Authorization: Bearer ${token}\r\n`));
      assert.equal(all.body, '{"ok": true, "generation": 1}');
      // every socket: a cookie's, and the master token's
      assert.deepEqual(await Promise.race([open, sleep(5000).then(() => 'still open')]), {code: 1008, reason: 'logout'});
      assert.deepEqual(await Promise.race([bearer, sleep(5000).then(() => 'still open')]), {code: 1008, reason: 'logout'});
    });

    await t.test('logout-all revokes every browser login', async () => {
      assert.equal(generation(), '1\n');
      const login = await check('revocation: login', post('/login', `token=${token}`));
      assert.equal(login.status, 302);
      assert.match(login.headers.find(([n]) => n === 'set-cookie')![1],
        new RegExp(`^mesh_auth=${cookieOf(token, 1)}; HttpOnly; Max-Age=2592000; Path=/; SameSite=Strict$`));
      const byCookie = (g: number): string => `Cookie: mesh_auth=${cookieOf(token, g)}\r\n`;
      assert.equal((await check('revocation: logout, cookie 0', post('/api/logout', '', byCookie(0)))).status, 401);
      assert.equal((await check('revocation: logout, cookie 1', post('/api/logout', '', byCookie(1)))).status, 200);
      const all = await check('revocation: logout-all by cookie 1', post('/api/logout-all', '', `Origin: http://${HOST}\r\n${byCookie(1)}`));
      assert.equal(all.status, 200);
      assert.equal(all.body, '{"ok": true, "generation": 2}');
      assert.equal(generation(), '2\n');
      // the old cookie is refused at once, the master token still counts
      assert.equal((await check('revocation: logout, cookie 1 revoked', post('/api/logout', '', byCookie(1)))).status, 401);
      assert.equal((await check('revocation: logout by bearer', post('/api/logout', '', `Authorization: Bearer ${token}\r\n`))).status, 200);
      // a new login carries the new generation, and works
      const again = await check('revocation: login by query', get(`/login?token=${token}`));
      assert.match(again.headers.find(([n]) => n === 'set-cookie')![1], new RegExp(`^mesh_auth=${cookieOf(token, 2)};`));
      assert.equal((await check('revocation: logout, cookie 2', post('/api/logout', '', byCookie(2)))).status, 200);
      // a logout-all of a browser that sends the old cookie with the master token: the token counts
      const second = await check('revocation: logout-all, bearer and old cookie',
        post('/api/logout-all', '', `Authorization: Bearer ${token}\r\n${byCookie(1)}`));
      assert.equal(second.body, '{"ok": true, "generation": 3}');
      assert.equal((await check('revocation: logout, cookie 2 revoked', post('/api/logout', '', byCookie(2)))).status, 401);
    });

    await t.test('from a non-loopback peer, the forwarded fields are not believed', async t => {
      const address = Object.values(os.networkInterfaces()).flat()
        .find(i => i && i.family === 'IPv4' && !i.internal)?.address;
      if (!address) { t.skip('no non-loopback IPv4 address on this machine'); return; }
      const login = get(`/login?token=${token}`, `X-Forwarded-Host: ${HOST}\r\nX-Forwarded-Proto: https\r\n`);
      const cookie = (data: Buffer): string => parseResponse(data).headers.find(([n]) => n === 'set-cookie')?.[1] ?? '';
      assert.match(cookie((await exchange(mesh.port, login, {quiet: 800})).data), /; Secure$/, 'from loopback the fields count');
      const remote = await new Promise<Buffer>((resolve, reject) => {
        const chunks: Buffer[] = [];
        const s = net.connect({host: '127.0.0.1', port: mesh.port, localAddress: address}, () => s.write(login));
        s.on('data', c => chunks.push(c));
        setTimeout(() => { s.destroy(); resolve(Buffer.concat(chunks)); }, 800);
        s.on('error', reject);
      });
      assert.equal(parseResponse(remote).status, 302);
      assert.doesNotMatch(cookie(remote), /Secure/i, 'from another address they are not');
    });

    await t.test('a right token with an unreadable generation file is a 500', async () => {
      const file = path.join(mesh.confDir, 'cookie-generation');
      // The generation watcher recreates a missing file. Replace it atomically
      // with a link to the containing directory so reading still fails with EISDIR.
      const replacement = file + '.replacement';
      fs.symlinkSync('.', replacement, 'dir');
      fs.renameSync(replacement, file);
      for (const [label, request] of [['unreadable generation: POST /login', post('/login', `token=${token}`)],
        ['unreadable generation: GET /login', get(`/login?token=${token}`)]] as const)
        assert.equal((await check(label, request)).status, 500);
      fs.writeFileSync(replacement, '3\n', {mode: 0o600, flag: 'wx'});
      fs.renameSync(replacement, file);
    });

    await t.test('logout-all forgets the settings elevations and their failed attempts', async () => {
      const owner = (g: number): string => `Origin: http://${HOST}\r\nCookie: mesh_auth=${cookieOf(token, g)}\r\n`
        + 'Content-Type: application/json\r\n';
      const elevate = async (g: number, candidate: string): Promise<number> =>
        (await send(mesh, post('/api/config/elevate', JSON.stringify({token: candidate}), owner(g)))).response.status;
      const wrong = 'x'.repeat(40);
      assert.equal(generation(), '3\n', 'left at 3 by the subtest above');
      for (let attempt = 0; attempt < 5; attempt += 1) assert.equal(await elevate(3, wrong), 403, `wrong token ${attempt + 1}`);
      assert.equal(await elevate(3, wrong), 429, 'too many attempts');
      assert.equal(await elevate(3, token), 429, 'even with the right token');
      const all = await check('elevations: logout-all', post('/api/logout-all', '', `Authorization: Bearer ${token}\r\n`));
      assert.equal(all.body, '{"ok": true, "generation": 4}');
      // the failed attempts are forgotten: a wrong token is a 403 again, the right one elevates
      assert.equal(await elevate(4, wrong), 403, 'the failed attempts were forgotten');
      assert.equal(await elevate(4, token), 200, 'the owner elevates again');
      assert.equal(await elevate(3, token), 401, 'with the revoked cookie, no elevation');
    });

    await t.test('MESH_TRUST_PROXY=1: a forwarded host that is not Host counts, and the cookie is Secure', async () => {
      const proxied = await scratchHome('front-signin-proxy-', {MESH_TRUST_PROXY: '1'});
      let proxiedServer: {stop: () => Promise<void>} | undefined;
      try {
        proxiedServer = await serve(proxied, token);
        for (const [label, request] of [
          ['trusted proxy: GET /login', get(`/login?token=${token}`, 'X-Forwarded-Host: other.test\r\nX-Forwarded-Proto: https\r\n')],
          ['trusted proxy: POST /login', post('/login', `token=${token}`, 'X-Forwarded-Host: other.test\r\nX-Forwarded-Proto: https\r\n'
            + 'Content-Type: application/x-www-form-urlencoded\r\n')],
        ] as const) {
          const answer = recorded.check(label, normalise((await send(proxied, request)).response));
          assert.equal(answer.status, 302);
          assert.match(answer.headers.find(([n]) => n === 'set-cookie')![1], /; Secure$/);
        }
      } finally {
        await proxiedServer?.stop();
        removeScratch(proxied.scratch);
      }
    });

    await t.test('deviation from server.py: a multipart form has no token', async () => {
      const boundary = 'b0undary';
      const body = `--${boundary}\r\nContent-Disposition: form-data; name="token"\r\n\r\n${token}\r\n--${boundary}--\r\n`;
      const answer = await send(mesh, post('/login', body, `Content-Type: multipart/form-data; boundary=${boundary}\r\n`));
      if (WRITE) return;   // server.py reads the multipart token
      assert.equal(answer.response.status, 302);
      assert.equal(answer.response.headers.find(([n]) => n === 'location')?.[1], '/login?bad=1');
      assert.equal(answer.response.headers.find(([n]) => n === 'set-cookie'), undefined);
    });
    recorded.finish();
  } finally {
    await server?.stop();
    removeScratch(mesh.scratch);
  }
});
