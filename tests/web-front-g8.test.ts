// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Group G8's static part answered by mesh-web (ocaml/web/g8_routes.ml): the interface page (GET /, with the
// client version and the ?v= stamps), /sw.js, /manifest.webmanifest and /favicon.svg. Each answer (status,
// fields, body, and what follows it on the connection) must equal the one recorded in
// tests/fixtures/golden/web-front-g8.json, which holds server.py's answers to the same requests. What depends on
// the checkout rather than on the server is recorded as a placeholder and checked here: a body that is a file of
// static/ (or a range of it), the page as static/index.html with the client version and the ?v= stamps (each
// the file's modification time, in seconds), the file's ETag and Last-Modified (checked against its modification
// time and size), a length that is the body's or the file's. MESH_WRITE_VECTORS=1 rewrites the file from the server
// the harness starts.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import {isDeepStrictEqual} from 'node:util';
import {GOLDEN_DIR} from './helpers/golden.ts';
import {REPO, removeScratch, runServer, scratchHome, stopServer, type Scratch} from './mesh-server-lib.ts';
import {exchange, fakePtyHost, parseResponse, type Parsed} from './web-front-lib.ts';

const GOLDEN = path.join(GOLDEN_DIR, 'web-front-g8.json');
const WRITE = process.env.MESH_WRITE_VECTORS === '1';
const STATIC = path.join(REPO, 'static');
const VOLATILE = new Set(['date', 'connection', 'keep-alive', 'server']);
const HOST = 'mesh.test';
const NONCE = 'ab'.repeat(16);
// agent1 is alive: its session token is a valid credential, of the wrong class for the page
const LISTING = [{name: 'agent1', created: 1_700_000_000.5, meta: {nonce: NONCE}}];

type Vector = {name: string; method: string; path: string; auth: string; headers?: string[]};

function sessionToken(master: string): string {
  const key = crypto.createHmac('sha256', master).update('session-mesh/session-token/v1').digest();
  const mac = crypto.createHmac('sha256', key).update(`ms1\0agent1\0${NONCE}`).digest('hex');
  return `ms1.agent1.${NONCE}.${mac}`;
}

function credentials(auth: string, token: string): string {
  const cookie = crypto.createHmac('sha256', token).update('session-mesh').digest('hex');
  switch (auth) {
    case 'bearer': return `Authorization: Bearer ${token}\r\n`;
    case 'cookie': return `Cookie: mesh_auth=${cookie}\r\n`;
    case 'none': return '';
    case 'wrong-bearer': return 'Authorization: Bearer nope\r\n';
    case 'forged-cookie': return `Cookie: mesh_auth=${'0'.repeat(64)}\r\n`;
    case 'session-token': return `Authorization: MeshSession ${sessionToken(token)}\r\n`;
    default: throw new Error(`unknown auth ${auth}`);
  }
}

function requestOf(v: Vector, token: string): string {
  return `${v.method} ${v.path} HTTP/1.1\r\nHost: ${HOST}\r\n${credentials(v.auth, token)}` +
    (v.headers ?? []).map(h => `${h}\r\n`).join('') + 'Connection: close\r\n\r\n';
}

/** The status, fields and body; `rest`: what followed the response on the connection (nothing, after a HEAD or a 304 too). */
function normalise(response: Parsed): {status: number; headers: [string, string][]; body: string; rest: string} {
  const headers = response.headers.filter(([name]) => !VOLATILE.has(name))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return {status: response.status, headers, body: response.body.toString('latin1'), rest: response.rest.toString('latin1')};
}

/** Every response in `data`, one after the other; HEAD answers where `heads` says so. */
function responses(data: Buffer, heads: boolean[]): Parsed[] {
  const out: Parsed[] = [];
  let rest = data;
  while (rest.length > 0) {
    const parsed = parseResponse(rest, heads[out.length] ?? false);
    out.push({...parsed, rest: Buffer.alloc(0)});
    rest = parsed.rest;
  }
  return out;
}

/** Each request in turn on one connection, the next written once the previous response is complete. */
function conversation(port: number, requests: string[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let data = Buffer.alloc(0);
    let at = 0;
    let next = 0;
    const socket = net.connect({host: '127.0.0.1', port}, () => { socket.write(requests[next++]!); });
    const timer = setTimeout(() => { socket.destroy(); resolve(data); }, 10_000);
    socket.on('data', chunk => {
      data = Buffer.concat([data, chunk]);
      let parsed: Parsed | undefined;
      try { parsed = parseResponse(data.subarray(at), requests[next - 1]!.startsWith('HEAD ')); } catch { return; }
      at = data.length - parsed.rest.length;
      if (next < requests.length) socket.write(requests[next++]!);
    });
    socket.on('end', () => { clearTimeout(timer); resolve(data); });
    socket.on('error', error => {
      if ((error as NodeJS.ErrnoException).code === 'ECONNRESET') { clearTimeout(timer); resolve(data); } else reject(error);
    });
  });
}

const keepAlive = (request: string): string => request.replace('Connection: close\r\n', '');

const header = (r: Parsed, name: string): string | undefined => r.headers.find(([n]) => n === name)?.[1];

/** The vectors of one file route, with its validators as server.py announces them. */
function fileVectors(route: string, auth: string, etag: string, lastModified: string): Vector[] {
  const v = (name: string, method: string, headers: string[] = []): Vector =>
    ({name: `${route} ${name}`, method, path: route, auth, headers});
  return [
    v('GET', 'GET'),
    v('HEAD', 'HEAD'),
    v('with a query', 'GET'),
    v('If-None-Match: its ETag', 'GET', [`If-None-Match: ${etag}`]),
    v('If-None-Match: weak', 'GET', [`If-None-Match: W/${etag}`]),
    v('If-None-Match: another', 'GET', ['If-None-Match: "nope"']),
    v('If-None-Match: *', 'GET', ['If-None-Match: *']),
    v('If-Modified-Since: its date', 'GET', [`If-Modified-Since: ${lastModified}`]),
    v('If-Modified-Since: 1990', 'GET', ['If-Modified-Since: Mon, 01 Jan 1990 00:00:00 GMT']),
    v('If-Match: another', 'GET', ['If-Match: "nope"']),
    v('If-Match: its ETag', 'GET', [`If-Match: ${etag}`]),
    v('If-Unmodified-Since: 1990', 'GET', ['If-Unmodified-Since: Mon, 01 Jan 1990 00:00:00 GMT']),
    v('Range: the first 10 bytes', 'GET', ['Range: bytes=0-9']),
    v('Range: the last 5 bytes', 'GET', ['Range: bytes=-5']),
    v('Range: past the end', 'GET', ['Range: bytes=99999999-']),
    v('Range: malformed', 'GET', ['Range: bytes=x']),
    v('If-Range: an old date', 'GET', ['Range: bytes=0-9', 'If-Range: Mon, 01 Jan 1990 00:00:00 GMT']),
    v('Accept-Encoding: gzip, br', 'GET', ['Accept-Encoding: gzip, br']),
    v('POST', 'POST', ['Content-Length: 0']),
    v('a foreign Origin', 'GET', ['Origin: http://elsewhere.test']),
  ].map(vector => vector.name.endsWith('with a query') ? {...vector, path: `${route}?x=1`} : vector);
}

const PAGE: Vector[] = [
  {name: '/ by cookie', method: 'GET', path: '/', auth: 'cookie'},
  {name: '/ by bearer', method: 'GET', path: '/', auth: 'bearer'},
  {name: '/ HEAD', method: 'HEAD', path: '/', auth: 'cookie'},
  {name: '/ with a query', method: 'GET', path: '/?x=1&v=2', auth: 'cookie'},
  {name: '/ for a browser', method: 'GET', path: '/', auth: 'cookie',
    headers: ['Accept: text/html', 'Accept-Encoding: gzip, br', 'If-None-Match: *', 'Range: bytes=0-9']},
  {name: '/ same origin', method: 'GET', path: '/', auth: 'cookie', headers: [`Origin: http://${HOST}`]},
  {name: '/ foreign origin', method: 'GET', path: '/', auth: 'cookie', headers: ['Origin: http://elsewhere.test']},
  {name: '/ no credential', method: 'GET', path: '/', auth: 'none'},
  {name: '/ no credential, HEAD', method: 'HEAD', path: '/', auth: 'none'},
  {name: '/ wrong bearer', method: 'GET', path: '/', auth: 'wrong-bearer'},
  {name: '/ forged cookie', method: 'GET', path: '/', auth: 'forged-cookie'},
  {name: '/ session token', method: 'GET', path: '/', auth: 'session-token'},
  {name: '/ POST', method: 'POST', path: '/', auth: 'cookie', headers: ['Content-Length: 0']},
];

type Answer = {status: number; headers: [string, string][]; body: string; rest: string};

/** What the answers are checked against: the validators of each file route, the version and the page. */
type Context = {validators: Map<string, {etag: string; lastModified: string}>; version?: string; pageLength?: number};

const FILES: Record<string, string> = {'/sw.js': 'sw.js', '/manifest.webmanifest': 'manifest.webmanifest', '/favicon.svg': 'favicon.svg'};
const INDEX = fs.readFileSync(path.join(STATIC, 'index.html'), 'utf8');

/** The page as static/index.html makes it: the version in place, each stamped name with its modification time. */
function pageOf(version: string, stamped: string[]): string {
  let html = INDEX.replaceAll('__CLIENT_VERSION__', version);
  for (const name of stamped)
    html = html.replaceAll(`/static/${name}`, `/static/${name}?v=${Math.floor(fs.statSync(path.join(STATIC, name)).mtimeMs / 1000)}`);
  return html;
}

/** An answer with what depends on the checkout replaced by placeholders; `route`: the path asked, query left out. */
function stable(answer: Answer, route: string, ctx: Context): Answer {
  const file = FILES[route];
  const bytes = file === undefined ? undefined : fs.readFileSync(path.join(STATIC, file)).toString('latin1');
  let body = answer.body;
  let size: number | undefined = route === '/' ? ctx.pageLength : bytes?.length;
  if (route === '/' && body.length > 0) {
    const version = /<meta name="client-version" content="([0-9a-f]{12})">/.exec(body)?.[1];
    // A client hash can be all digits. Only unversioned template URLs receive an mtime.
    const stamped = [...body.matchAll(/\/static\/([A-Za-z0-9./-]+)\?v=\d+"/g)]
      .map(m => m[1]!).filter(name => INDEX.includes(`/static/${name}"`));
    const page = version === undefined ? undefined : Buffer.from(pageOf(version, stamped), 'utf8').toString('latin1');
    if (page !== undefined && body === page && version === ctx.version)
      body = `<static/index.html, the client version, stamped: ${[...new Set(stamped)].sort().join(' ')}>`;
  } else if (bytes !== undefined && body.length > 0) {
    const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(answer.headers.find(([name]) => name === 'content-range')?.[1] ?? '');
    if (body === bytes) body = `<static/${file}>`;
    else if (range && Number(range[3]) === bytes.length && bytes.slice(Number(range[1]), Number(range[2]) + 1) === body)
      body = `<static/${file} bytes ${at(Number(range[1]), bytes.length)}-${at(Number(range[2]), bytes.length)}>`;
  }
  const validators = ctx.validators.get(route);
  const headers = answer.headers.map(([name, value]): [string, string] => {
    if (name === 'etag' && value === validators?.etag) return [name, '<etag>'];
    if (name === 'last-modified' && value === validators?.lastModified) return [name, '<last-modified>'];
    if (name === 'content-length' && Number(value) === answer.body.length && answer.body.length > 0) return [name, '<the body>'];
    if (name === 'content-length' && Number(value) === size) return [name, '<the file>'];
    if (name === 'content-range' && size !== undefined)
      return [name, value.replace(/^bytes (\d+)-(\d+)\/(\d+)$/, (whole, first, last, total) =>
        Number(total) === size ? `bytes ${at(Number(first), size)}-${at(Number(last), size)}/<the file>` : whole).replace(new RegExp(`^bytes \\*/${size}$`), 'bytes */<the file>')];
    return [name, value];
  });
  return {...answer, headers, body};
}

/** A position in a file: from its start near the start, from its end near the end (the file's size is the checkout's). */
const at = (position: number, size: number): string => (position < size / 2 ? String(position) : `<end-${size - position}>`);

test('numeric client hashes are not modification timestamps', () => {
  const version = '103978842613';
  const body = Buffer.from(pageOf(version, ['app.js']), 'utf8').toString('latin1');
  const check = (html: string) => stable({status: 200, headers: [], body: html, rest: ''}, '/',
    {validators: new Map(), version}).body;
  assert.equal(check(body), '<static/index.html, the client version, stamped: app.js>');
  const changed = body.replace(`/static/i18n.js?v=${version}`, '/static/i18n.js?v=000000000000');
  assert.notEqual(changed, body);
  assert.equal(check(changed), changed);
});

const routeOf = (target: string): string => target.split('?', 1)[0]!;

test('mesh-web answers the G8 page and app files as recorded', {timeout: 300_000}, async () => {
  const where = await scratchHome('front-g8-');
  const host = await fakePtyHost(path.join(where.env.XDG_RUNTIME_DIR!, 'session-mesh', 'ptyhost.sock'), () => LISTING);
  const started = await runServer(where);
  try {
    assert.equal(started.result.listened, true, started.result.output);
    const token = fs.readFileSync(path.join(where.confDir, 'token'), 'utf8').trim();
    const send = async (request: string): Promise<Parsed> =>
      parseResponse((await exchange(where.port, request, {quiet: 3000})).data, request.startsWith('HEAD '));

    const ctx: Context = {validators: new Map()};
    const vectors: Vector[] = [...PAGE];
    for (const [route, auth] of [['/sw.js', 'none'], ['/manifest.webmanifest', 'none'], ['/favicon.svg', 'none'],
      ['/sw.js', 'cookie'], ['/favicon.svg', 'wrong-bearer']] as const) {
      const first = await send(requestOf({name: route, method: 'GET', path: route, auth}, token));
      assert.equal(first.status, 200, route);
      const etag = header(first, 'etag');
      const lastModified = header(first, 'last-modified');
      // the validators are the file's: its modification time in nanoseconds and its size, in hexadecimal, and the
      // modification time, rounded up to the second, as an HTTP date (as aiohttp writes them)
      const stat = fs.statSync(path.join(STATIC, FILES[route]!), {bigint: true});
      assert.equal(etag, `"${stat.mtimeNs.toString(16)}-${stat.size.toString(16)}"`, `${route}: the ETag`);
      assert.equal(lastModified, new Date(Number((stat.mtimeNs + 999_999_999n) / 1_000_000_000n) * 1000).toUTCString(), `${route}: Last-Modified`);
      assert.ok(etag && lastModified);
      ctx.validators.set(route, {etag, lastModified});
      vectors.push(...fileVectors(route, auth, etag, lastModified));
    }
    // the page carries the version /api/sessions announces
    const sessions = await send(`GET /api/sessions HTTP/1.1\r\nHost: ${HOST}\r\nAuthorization: Bearer ${token}\r\nConnection: close\r\n\r\n`);
    assert.equal(sessions.status, 200, sessions.body.toString('utf8'));
    ctx.version = JSON.parse(sessions.body.toString('utf8')).client_version;
    assert.match(ctx.version!, /^[0-9a-f]{12}$/);
    ctx.pageLength = (await send(requestOf(PAGE[0]!, token))).body.length;

    const observed: Record<string, unknown> = {};
    const statuses = new Set<number>();
    for (const v of vectors) {
      // a file route is asked twice, with two credentials
      const key = `${v.name} [${v.auth}]`;
      assert.ok(!Object.hasOwn(observed, key), `two vectors named ${key}`);
      try {
        const answer = normalise(await send(requestOf(v, token)));
        statuses.add(answer.status);
        observed[key] = stable(answer, routeOf(v.path), ctx);
      } catch (error) { observed[key] = `no HTTP response (${(error as Error).message})`; }
    }
    // the vectors reach every answer: not only 200s
    assert.deepEqual([...statuses].sort(), [200, 206, 302, 304, 401, 405, 412, 416], 'the statuses given');

    // several requests on one connection: in turn and pipelined, a HEAD, a 304 and a 206 among them
    const byName = (name: string): Vector => vectors.find(v => v.name === name)!;
    const sequence = ['/ by cookie', '/sw.js HEAD', '/sw.js If-None-Match: its ETag', '/ HEAD',
      '/manifest.webmanifest Range: the first 10 bytes', '/favicon.svg GET', '/ no credential'];
    const requests = sequence.map((name, i) => (i < sequence.length - 1 ? keepAlive(requestOf(byName(name), token)) : requestOf(byName(name), token)));
    const heads = requests.map(r => r.startsWith('HEAD '));
    for (const pipelined of [false, true]) {
      const data = pipelined ? (await exchange(where.port, requests.join(''), {quiet: 3000})).data
        : await conversation(where.port, requests);
      const key = `one connection (pipelined: ${pipelined})`;
      try {
        const answers = responses(data, heads).map(normalise);
        assert.equal(answers.length, requests.length, `every request answered (pipelined: ${pipelined})`);
        observed[key] = answers.map((answer, i) => stable(answer, routeOf(byName(sequence[i]!).path), ctx));
      } catch (error) { observed[key] = `unparsed (${(error as Error).message})`; }
    }

    // the page itself: the version, no placeholder left, the stamps
    const page = (await send(requestOf(PAGE[0]!, token))).body.toString('utf8');
    assert.ok(page.includes(`<meta name="client-version" content="${ctx.version}">`), 'the page carries the client version');
    assert.ok(!page.includes('__CLIENT_VERSION__'));
    assert.match(page, /<script src="\/static\/app\.js\?v=\d+"><\/script>/);
    assert.ok(page.includes('rel="manifest" href="/manifest.webmanifest"'));

    if (WRITE) {
      fs.writeFileSync(GOLDEN, `${JSON.stringify(observed, null, 1)}\n`);
      return;
    }
    const recorded = JSON.parse(fs.readFileSync(GOLDEN, 'utf8')) as Record<string, unknown>;
    assert.deepEqual(Object.keys(observed), Object.keys(recorded), 'the requests are the recorded ones');
    const failures = Object.keys(recorded).filter(key => !isDeepStrictEqual(observed[key], recorded[key]))
      .map(key => `${key}:\n  recorded ${JSON.stringify(recorded[key]).slice(0, 700)}\n  mesh-web ${JSON.stringify(observed[key]).slice(0, 700)}`);
    assert.deepEqual(failures, [], failures.join('\n'));
    console.log(`G8: ${vectors.length} vectors and 2 connections of ${requests.length} requests as recorded; client version ${ctx.version}`);
  } finally {
    await stopServer(started.child);
    host.close();
    removeScratch(where.scratch);
  }
});
