// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The push routes answered on mesh-web's push owner (ocaml/web/push_owner.ml, push_routes.ml). Before each
// request the server gets a given push.json; the response (status, headers but date/server/connection, body),
// the push.json it wrote (the dates of the records, `added`, replaced by <t>) and its mode must equal the ones
// recorded in tests/fixtures/golden/web-front-push.json, which holds server.py's. The VAPID key is random: its
// answer is recorded with the key replaced by <key>, and the key is checked against the key file. No request
// with `test: true` is sent: it would reach a real push service. MESH_WRITE_VECTORS=1 rewrites the file from the
// server the harness starts (MESH_HARNESS_BACKEND=python records server.py's answers while it exists).
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test, {type TestContext} from 'node:test';
import {isDeepStrictEqual} from 'node:util';
import {GOLDEN_DIR} from './helpers/golden.ts';
import {removeScratch, runServer, scratchHome, stopServer, type Scratch} from './mesh-server-lib.ts';
import {exchange, parseResponse, type Parsed} from './web-front-lib.ts';

const GOLDEN = path.join(GOLDEN_DIR, 'web-front-push.json');
const WRITE = process.env.MESH_WRITE_VECTORS === '1';
const VOLATILE = new Set(['date', 'connection', 'keep-alive', 'server']);
const HOST = 'mesh.test';

const b64u = (bytes: Buffer): string => bytes.toString('base64url');
const P256DH = b64u(Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 7)]));
const AUTH = b64u(Buffer.alloc(16, 9));
const FCM = 'https://fcm.googleapis.com/fcm/send/device-a';
const MOZ = 'https://updates.push.services.mozilla.com/wpush/v2/device-b';
const sub = (endpoint: string, keys: Record<string, unknown> = {p256dh: P256DH, auth: AUTH}): Record<string, unknown> => ({endpoint, keys});
const STORED = JSON.stringify([
  {endpoint: FCM, p256dh: P256DH, auth: AUTH, added: 1_700_000_000.25, detail: true},
  {endpoint: MOZ, p256dh: P256DH, auth: AUTH, added: 1_700_000_001},
  {endpoint: 'http://evil.example/x', p256dh: P256DH, auth: AUTH},
  'not a record',
]);

function credentials(auth: string, token: string): string {
  const cookie = crypto.createHmac('sha256', token).update('session-mesh').digest('hex');
  switch (auth) {
    case 'none': return '';
    case 'bearer': return `Authorization: Bearer ${token}\r\n`;
    case 'cookie': return `Cookie: mesh_auth=${cookie}\r\n`;
    case 'forged-cookie': return `Cookie: mesh_auth=${'0'.repeat(64)}\r\n`;
    default: throw new Error(`unknown auth ${auth}`);
  }
}

type Vector = {name: string; auth?: string; method?: string; path: string; body?: string; file?: string | null};

function requestOf(v: Vector, token: string): Buffer {
  const body = v.body === undefined ? undefined : Buffer.from(v.body, 'utf8');
  const head = `${v.method ?? 'POST'} ${v.path} HTTP/1.1\r\nHost: ${HOST}\r\n` + credentials(v.auth ?? 'bearer', token) +
    (body === undefined ? '' : `Content-Type: application/json\r\nContent-Length: ${body.length}\r\n`) + 'Connection: close\r\n\r\n';
  return Buffer.concat([Buffer.from(head, 'latin1'), body ?? Buffer.alloc(0)]);
}

type Normal = {status: number; headers: [string, string][]; body: string};
const normalise = (response: Parsed): Normal => ({
  status: response.status,
  headers: response.headers.filter(([name]) => !VOLATILE.has(name)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  body: response.body.toString('utf8'),
});
const canonFile = (text: string | null): string | null => text === null ? null :
  text.replace(/"added": (-?[\d.e+-]+)/g, (all, n: string) => (Math.abs(Number(n) - Date.now() / 1000) < 86_400 ? '"added": <t>' : all));

/** The server on a fresh configuration directory, `env` added. */
async function serve(env: NodeJS.ProcessEnv): Promise<{where: Scratch; token: string; stop: () => Promise<void>}> {
  const where = await scratchHome('front-push-', env);
  const started = await runServer(where);
  assert.equal(started.result.listened, true, started.result.output);
  const token = fs.readFileSync(path.join(where.confDir, 'token'), 'utf8').trim();
  const generation = path.join(where.confDir, 'cookie-generation');
  if (!fs.existsSync(generation)) fs.writeFileSync(generation, '0\n', {mode: 0o600});
  return {where, token, stop: async () => {
    await stopServer(started.child);
    removeScratch(where.scratch);
  }};
}

/** Each vector from its push.json: the answer, the file and its mode, under the vector's name. */
async function observeAll(where: Scratch, token: string, vectors: Vector[], key?: string): Promise<Record<string, unknown>> {
  const observed: Record<string, unknown> = {};
  for (const v of vectors) {
    const file = path.join(where.confDir, 'push.json');
    if (v.file === null) fs.rmSync(file, {force: true});
    else fs.writeFileSync(file, v.file ?? STORED, {mode: 0o600});
    const {data} = await exchange(where.port, requestOf(v, token), {quiet: 3000});
    const response = normalise(parseResponse(data));
    // the key (checked on its own) is random
    if (key) response.body = response.body.replace(key, '<key>');
    assert.ok(!Object.hasOwn(observed, v.name), `one vector per name: ${v.name}`);
    observed[v.name] = {response,
      file: canonFile(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null),
      mode: fs.existsSync(file) ? (fs.statSync(file).mode & 0o777).toString(8) : null};
  }
  return observed;
}

/** Under MESH_WRITE_VECTORS=1, [observed] is recorded under [section]; otherwise it must equal the recording. */
function checkRecorded(t: TestContext, section: string, observed: Record<string, unknown>): void {
  const all = (fs.existsSync(GOLDEN) || !WRITE ? JSON.parse(fs.readFileSync(GOLDEN, 'utf8')) : {}) as Record<string, Record<string, unknown>>;
  if (WRITE) {
    all[section] = observed;
    fs.writeFileSync(GOLDEN, `${JSON.stringify(all, null, 1)}\n`);
    return;
  }
  const recorded = all[section] ?? {};
  assert.deepEqual(Object.keys(observed), Object.keys(recorded), 'the requests are the recorded ones');
  const failures = Object.keys(recorded).filter(name => !isDeepStrictEqual(observed[name], recorded[name]))
    .map(name => `${name}:\n  recorded ${JSON.stringify(recorded[name])}\n  mesh-web ${JSON.stringify(observed[name])}`);
  t.diagnostic(`${Object.keys(recorded).length} answers checked`);
  assert.deepEqual(failures, [], failures.join('\n'));
}

test('the push owner answers the push routes as recorded', {timeout: 300_000}, async t => {
  const {where, token, stop} = await serve({});
  try {
    const observed: Record<string, unknown> = {};
    let key: string;
    // The key: created once, then the same answer; the key file holds its private half.
    {
      const first = parseResponse((await exchange(where.port, requestOf({name: 'k', method: 'GET', path: '/api/push/key'}, token))).data);
      const again = parseResponse((await exchange(where.port, requestOf({name: 'k', method: 'GET', path: '/api/push/key'}, token))).data);
      assert.equal(first.status, 200);
      assert.deepEqual(normalise(again), normalise(first), 'the key is kept');
      const reply = JSON.parse(first.body.toString('utf8'));
      assert.deepEqual(Object.keys(reply), ['available', 'key']);
      assert.equal(reply.available, true);
      const raw = Buffer.from(reply.key, 'base64url');
      assert.equal(raw.length, 65);
      assert.equal(raw[0], 4);
      assert.equal(b64u(raw), reply.key, 'base64url without padding');
      const pem = path.join(where.confDir, 'vapid.pem');
      assert.equal((fs.statSync(pem).mode & 0o777).toString(8), '600');
      assert.match(fs.readFileSync(pem, 'utf8'), /^-----BEGIN PRIVATE KEY-----\n[A-Za-z0-9+/=\n]+-----END PRIVATE KEY-----\n$/);
      const jwk = crypto.createPrivateKey(fs.readFileSync(pem)).export({format: 'jwk'});
      assert.equal(jwk.crv, 'P-256');
      assert.equal(b64u(Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, 'base64url'), Buffer.from(jwk.y!, 'base64url')])),
        reply.key, 'the announced key is the one of the key file');
      key = reply.key;
      const shape = normalise(first);
      shape.body = shape.body.replace(reply.key, '<key>');
      observed['key'] = shape;
    }

    const json = (value: unknown): string => JSON.stringify(value);
    Object.assign(observed, await observeAll(where, token, [
      // authentication, unchanged
      {name: 'key: no credential', auth: 'none', method: 'GET', path: '/api/push/key'},
      {name: 'key: forged cookie', auth: 'forged-cookie', method: 'GET', path: '/api/push/key'},
      {name: 'key: cookie', auth: 'cookie', method: 'GET', path: '/api/push/key?x=1'},
      {name: 'subscribe: no credential', auth: 'none', path: '/api/push/subscribe', body: json({subscription: sub(FCM)})},
      {name: 'act: no credential', auth: 'none', path: '/api/push/act', body: json({token: 'x'})},
      // subscribe
      {name: 'subscribe: not json', path: '/api/push/subscribe', body: '{'},
      {name: 'subscribe: a list', path: '/api/push/subscribe', body: '[]'},
      {name: 'subscribe: empty body', path: '/api/push/subscribe', body: ''},
      {name: 'subscribe: over 1 MiB', path: '/api/push/subscribe', body: json({pad: 'x'.repeat(1 << 20)})},
      {name: 'subscribe: no subscription', path: '/api/push/subscribe', body: json({})},
      {name: 'subscribe: not an object', path: '/api/push/subscribe', body: json({subscription: 'x'})},
      {name: 'subscribe: http', path: '/api/push/subscribe', body: json({subscription: sub('http://fcm.googleapis.com/x')})},
      {name: 'subscribe: other host', path: '/api/push/subscribe', body: json({subscription: sub('https://example.com/x')})},
      {name: 'subscribe: port', path: '/api/push/subscribe', body: json({subscription: sub('https://fcm.googleapis.com:443/x')})},
      {name: 'subscribe: user', path: '/api/push/subscribe', body: json({subscription: sub('https://u\u0040fcm.googleapis.com/x')})},
      {name: 'subscribe: apple', path: '/api/push/subscribe', body: json({subscription: sub('https://web.push.apple.com/x')})},
      {name: 'subscribe: long', path: '/api/push/subscribe', body: json({subscription: sub(`https://fcm.googleapis.com/${'a'.repeat(1000)}`)})},
      {name: 'subscribe: no keys', path: '/api/push/subscribe', body: json({subscription: {endpoint: FCM}})},
      {name: 'subscribe: short auth', path: '/api/push/subscribe', body: json({subscription: sub(FCM, {p256dh: P256DH, auth: 'AAAA'})})},
      {name: 'subscribe: bad point', path: '/api/push/subscribe', body: json({subscription: sub(FCM, {p256dh: b64u(Buffer.alloc(65, 5)), auth: AUTH})})},
      {name: 'subscribe: padded keys', path: '/api/push/subscribe', body: json({subscription: sub(FCM, {p256dh: `${P256DH}=`, auth: `${AUTH}==`})})},
      {name: 'subscribe: detail text', path: '/api/push/subscribe', body: json({subscription: sub(FCM), detail: 'yes'})},
      {name: 'subscribe: detail 1', path: '/api/push/subscribe', body: json({subscription: sub(FCM), detail: 1})},
      {name: 'subscribe: again, keeps detail', path: '/api/push/subscribe', body: json({subscription: sub(FCM)})},
      {name: 'subscribe: again, detail false', path: '/api/push/subscribe', body: json({subscription: sub(FCM), detail: false})},
      {name: 'subscribe: new device', path: '/api/push/subscribe', body: json({subscription: sub('https://fcm.googleapis.com/new')})},
      {name: 'subscribe: new, detail null', path: '/api/push/subscribe', body: json({subscription: sub('https://fcm.googleapis.com/n2'), detail: null})},
      {name: 'subscribe: test false', path: '/api/push/subscribe', body: json({subscription: sub(MOZ), test: false, detail: true})},
      {name: 'subscribe: extra fields', path: '/api/push/subscribe', body: json({subscription: {...sub(MOZ), expirationTime: null}, x: 1})},
      {name: 'subscribe: no file', path: '/api/push/subscribe', body: json({subscription: sub(FCM)}), file: null},
      {name: 'subscribe: unreadable file', path: '/api/push/subscribe', body: json({subscription: sub(FCM)}), file: '{oops'},
      {name: 'subscribe: twenty', path: '/api/push/subscribe', body: json({subscription: sub(FCM)}),
        file: JSON.stringify(Array.from({length: 20}, (_, i) => ({endpoint: `https://fcm.googleapis.com/d${i}`, p256dh: P256DH, auth: AUTH, added: 1_700_000_000})))},
      // detail
      {name: 'detail: missing', path: '/api/push/detail', body: json({endpoint: FCM})},
      {name: 'detail: text', path: '/api/push/detail', body: json({endpoint: FCM, detail: 'true'})},
      {name: 'detail: on', path: '/api/push/detail', body: json({endpoint: MOZ, detail: true})},
      {name: 'detail: off', path: '/api/push/detail', body: json({endpoint: FCM, detail: false})},
      {name: 'detail: unknown device', path: '/api/push/detail', body: json({endpoint: 'https://fcm.googleapis.com/zz', detail: true})},
      {name: 'detail: no endpoint', path: '/api/push/detail', body: json({detail: true})},
      {name: 'detail: endpoint number', path: '/api/push/detail', body: json({endpoint: 5, detail: true})},
      {name: 'detail: invalid record', path: '/api/push/detail', body: json({endpoint: 'http://evil.example/x', detail: true})},
      {name: 'detail: not json', path: '/api/push/detail', body: 'nope'},
      // unsubscribe
      {name: 'unsubscribe', path: '/api/push/unsubscribe', body: json({endpoint: FCM})},
      {name: 'unsubscribe: unknown', path: '/api/push/unsubscribe', body: json({endpoint: 'https://fcm.googleapis.com/zz'})},
      {name: 'unsubscribe: nothing', path: '/api/push/unsubscribe', body: json({})},
      {name: 'unsubscribe: endpoint list', path: '/api/push/unsubscribe', body: json({endpoint: [FCM]})},
      {name: 'unsubscribe: no file', path: '/api/push/unsubscribe', body: json({endpoint: FCM}), file: null},
      {name: 'unsubscribe: not json', path: '/api/push/unsubscribe', body: '1'},
      // act: answer buttons off
      {name: 'act: off', path: '/api/push/act', body: json({token: 'x', action: 0})},
      {name: 'act: off, not json', path: '/api/push/act', body: '{'},
      // GET where only POST is routed, and the reverse
      {name: 'key: POST', path: '/api/push/key', body: '{}'},
      {name: 'subscribe: GET', method: 'GET', path: '/api/push/subscribe'},
    ], key));

    // The server reads back the push.json it wrote: subscribe, then change and remove the record.
    fs.rmSync(path.join(where.confDir, 'push.json'), {force: true});
    let r = parseResponse((await exchange(where.port, requestOf({name: 's', path: '/api/push/subscribe',
      body: json({subscription: sub(FCM), detail: true})}, token))).data);
    assert.equal(r.status, 200);
    r = parseResponse((await exchange(where.port, requestOf({name: 'd', path: '/api/push/detail', body: json({endpoint: FCM, detail: false})}, token))).data);
    assert.equal(r.body.toString(), '{"ok": true, "detail": false}');
    r = parseResponse((await exchange(where.port, requestOf({name: 'u', path: '/api/push/unsubscribe', body: json({endpoint: FCM})}, token))).data);
    assert.equal(r.body.toString(), '{"ok": true, "removed": true}', 'the record it wrote is read back');
    checkRecorded(t, 'push on', observed);
  } finally {
    await stop();
  }
});

test('push off (MESH_PUSH=0) and the answer tokens, as recorded', {timeout: 300_000}, async t => {
  const {where, token, stop} = await serve({MESH_PUSH: '0', MESH_ANSWER_BUTTONS: '1'});
  try {
    const json = (value: unknown): string => JSON.stringify(value);
    const observed = await observeAll(where, token, [
      {name: 'key: off', method: 'GET', path: '/api/push/key'},
      {name: 'subscribe: off', path: '/api/push/subscribe', body: json({subscription: sub(FCM)})},
      {name: 'subscribe: off, not json', path: '/api/push/subscribe', body: '{'},
      {name: 'detail: off still writes', path: '/api/push/detail', body: json({endpoint: FCM, detail: false})},
      {name: 'unsubscribe: off still writes', path: '/api/push/unsubscribe', body: json({endpoint: MOZ})},
      {name: 'act: unknown token', path: '/api/push/act', body: json({token: 'abc', action: 0})},
      {name: 'act: no token', path: '/api/push/act', body: json({action: 0})},
      {name: 'act: token number', path: '/api/push/act', body: json({token: 5, action: '1'})},
      {name: 'act: not json', path: '/api/push/act', body: '['},
      {name: 'act: empty', path: '/api/push/act', body: ''},
    ]);
    assert.equal(fs.existsSync(path.join(where.confDir, 'vapid.pem')), false, 'no key made while off');
    checkRecorded(t, 'push off', observed);
  } finally {
    await stop();
  }
});

