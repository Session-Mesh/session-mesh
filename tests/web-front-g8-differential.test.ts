// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Group G8's static part answered by mesh-web itself (ocaml/web/g8_routes.ml) against server.py: the
// interface page (GET /, with the client version and the ?v= stamps), /sw.js, /manifest.webmanifest and
// /favicon.svg, sent to server.py on its port and to mesh-web, must get the same status, fields and body,
// byte for byte. Both read the same static/ directory. mesh-web runs here WITHOUT server.py behind it: a
// request it forwarded would be answered 502, so an equal answer proves the front answered it, refusals
// included. The dictation routes stay forwarded: the front answers them 502 here.
import assert from 'node:assert/strict';
import {type ChildProcess} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import type net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import {removeScratch, runServer, scratchHome, stopServer, type Scratch} from './mesh-server-lib.ts';
import {exchange, fakePtyHost, parseResponse, startFront, type Front, type Parsed} from './web-front-lib.ts';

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

function normalise(response: Parsed): {status: number; headers: [string, string][]; body: string} {
  const headers = response.headers.filter(([name]) => !VOLATILE.has(name))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return {status: response.status, headers, body: response.body.toString('latin1')};
}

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

test('mesh-web answers the G8 page and app files as server.py does', {timeout: 300_000}, async () => {
  const direct = await scratchHome('front-g8-direct-');
  const front = await scratchHome('front-g8-native-');
  let python: ChildProcess | undefined;
  let mesh: Front | undefined;
  const hosts: net.Server[] = [];
  try {
    for (const where of [direct, front])
      hosts.push(await fakePtyHost(path.join(where.env.XDG_RUNTIME_DIR!, 'session-mesh', 'ptyhost.sock'), () => LISTING));
    const started = await runServer(direct);
    python = started.child;
    assert.equal(started.result.listened, true, started.result.output);
    const token = fs.readFileSync(path.join(direct.confDir, 'token'), 'utf8').trim();
    // what server.py would have created: the token and the cookie generation 0
    fs.mkdirSync(front.confDir, {recursive: true, mode: 0o700});
    fs.writeFileSync(path.join(front.confDir, 'token'), token + '\n', {mode: 0o600});
    fs.writeFileSync(path.join(front.confDir, 'cookie-generation'), '0\n', {mode: 0o600});
    mesh = await startFront(front.env, front.port);

    const send = async (where: Scratch, request: string): Promise<Parsed> =>
      parseResponse((await exchange(where.port, request, {quiet: 3000})).data, request.startsWith('HEAD '));

    // nothing listens behind this front: a forwarded request is a 502, the dictation routes among them
    for (const route of ['GET /api/transcribe/config', 'POST /api/transcribe', 'GET /api/transcribe/request/r1',
      'GET /api/transcribe/j1', 'POST /api/transcribe/j1/cancel', 'POST /api/transcribe/j1/settle']) {
      const [method, target] = route.split(' ');
      const control = await send(front, `${method} ${target} HTTP/1.1\r\nHost: ${HOST}\r\nAuthorization: Bearer ${token}\r\n` +
        (method === 'POST' ? 'Content-Length: 0\r\n' : '') + 'Connection: close\r\n\r\n');
      assert.equal(control.status, 502, `${route} is forwarded`);
    }

    const vectors: Vector[] = [...PAGE];
    for (const [route, auth] of [['/sw.js', 'none'], ['/manifest.webmanifest', 'none'], ['/favicon.svg', 'none'],
      ['/sw.js', 'cookie'], ['/favicon.svg', 'wrong-bearer']] as const) {
      const first = await send(direct, requestOf({name: route, method: 'GET', path: route, auth}, token));
      assert.equal(first.status, 200, route);
      vectors.push(...fileVectors(route, auth, header(first, 'etag')!, header(first, 'last-modified')!));
    }

    const failures: string[] = [];
    let compared = 0;
    for (const v of vectors) {
      const request = requestOf(v, token);
      const observe = async (where: Scratch, side: string): Promise<unknown> => {
        try { return normalise(await send(where, request)); }
        catch (error) { failures.push(`${v.name}: no HTTP response from ${side} (${(error as Error).message})`); return undefined; }
      };
      const expected = await observe(direct, 'server.py');
      const actual = await observe(front, 'the front');
      compared += 1;
      if (expected === undefined || actual === undefined) continue;
      try { assert.deepEqual(actual, expected); }
      catch { failures.push(`${v.name}:\n  python ${JSON.stringify(expected).slice(0, 700)}\n  front  ${JSON.stringify(actual).slice(0, 700)}`); }
    }
    assert.deepEqual(failures, [], failures.join('\n'));
    assert.equal(compared, vectors.length);

    // the page carries the version server.py computes on the same files, and its stamps
    const page = (await send(front, requestOf(PAGE[0]!, token))).body.toString('utf8');
    const version = /<meta name="client-version" content="([0-9a-f]{12})">/.exec(page)?.[1];
    assert.ok(version, 'the page carries a client version');
    assert.ok(!page.includes('__CLIENT_VERSION__'));
    assert.match(page, /<script src="\/static\/app\.js\?v=\d+"><\/script>/);
    console.log(`G8 differential: ${compared} vectors, 0 differ; client version ${version}`);
  } finally {
    await mesh?.stop();
    if (python) await stopServer(python);
    for (const h of hosts) h.close();
    removeScratch(direct.scratch);
    removeScratch(front.scratch);
  }
});
