// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The push routes answered on the front's push owner (ocaml/web/push_owner.ml, push_routes.ml) against
// server.py. mesh-web keeps them forwarded while server.py's notifier writes push.json; the test server
// web/test/front_push_web.exe binds them, with no server.py behind it (a forwarded request is a 502).
//
// Each server has its own configuration directory (the same master token). Before each request both get
// the same push.json; the test then compares the response (status, headers but date/server/connection,
// body) and the push.json each one wrote, with the dates of the records (`added`) replaced by <t>. The
// VAPID key is random on each side: its answer is compared by shape, and server.py's own reader loads the
// key file the front wrote. No request with `test: true` is sent: it would reach a real push service.
import assert from 'node:assert/strict';
import {spawn, spawnSync, type ChildProcess} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {removeScratch, REPO, runServer, scratchHome, stopServer, type Scratch} from './mesh-server-lib.ts';
import {nativeProbe} from './native-probe.ts';
import {accepts, exchange, parseResponse, sleep, type Parsed} from './web-front-lib.ts';

const FRONT_PUSH_WEB = nativeProbe('MESH_FRONT_PUSH_WEB');
const PYTHON = process.env.MESH_PYTHON || 'python3';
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

async function startPushFront(env: NodeJS.ProcessEnv, port: number): Promise<{stop: () => Promise<void>}> {
  let output = '';
  const child: ChildProcess = spawn(FRONT_PUSH_WEB, [path.join(REPO, 'static')], {env, stdio: ['ignore', 'pipe', 'pipe']});
  child.stdout!.on('data', chunk => { output += chunk; });
  child.stderr!.on('data', chunk => { output += chunk; });
  const stop = async (): Promise<void> => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const closed = new Promise(resolve => child.on('close', resolve));
    child.kill('SIGTERM');
    await closed;
  };
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (child.exitCode !== null) break;
    if (output.includes('mesh-web on') && await accepts(port)) return {stop};
    await sleep(25);
  }
  await stop();
  throw new Error(`front_push_web did not listen:\n${output}`);
}

/** Both servers on fresh configuration directories with the same token; `env` added to both. */
async function pair(env: NodeJS.ProcessEnv): Promise<{py: Scratch; fr: Scratch; token: string; stop: () => Promise<void>}> {
  const py = await scratchHome('front-push-py-', env);
  const fr = await scratchHome('front-push-ocaml-', env);
  const started = await runServer(py);
  assert.equal(started.result.listened, true, started.result.output);
  const token = fs.readFileSync(path.join(py.confDir, 'token'), 'utf8').trim();
  fs.mkdirSync(fr.confDir, {recursive: true, mode: 0o700});
  fs.writeFileSync(path.join(fr.confDir, 'token'), `${token}\n`, {mode: 0o600});
  for (const where of [py, fr]) {
    const generation = path.join(where.confDir, 'cookie-generation');
    if (!fs.existsSync(generation)) fs.writeFileSync(generation, '0\n', {mode: 0o600});
  }
  const front = await startPushFront(fr.env, fr.port);
  return {py, fr, token, stop: async () => {
    await front.stop();
    await stopServer(started.child);
    removeScratch(py.scratch);
    removeScratch(fr.scratch);
  }};
}

/** Each vector on both sides, from the same push.json; [] when every answer and file agree. */
async function compare(py: Scratch, fr: Scratch, token: string, vectors: Vector[], own: Map<Scratch, string> = new Map()): Promise<string[]> {
  const failures: string[] = [];
  for (const v of vectors) {
    const observe = async (where: Scratch): Promise<unknown> => {
      const file = path.join(where.confDir, 'push.json');
      if (v.file === null) fs.rmSync(file, {force: true});
      else fs.writeFileSync(file, v.file ?? STORED, {mode: 0o600});
      const {data} = await exchange(where.port, requestOf(v, token), {quiet: 3000});
      const response = normalise(parseResponse(data));
      // each side's own key (checked above) stands for the key
      if (own.has(where)) response.body = response.body.replace(own.get(where)!, '<this side\'s key>');
      return {response,
        file: canonFile(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null),
        mode: fs.existsSync(file) ? (fs.statSync(file).mode & 0o777).toString(8) : null};
    };
    const expected = await observe(py);
    const actual = await observe(fr);
    try { assert.deepEqual(actual, expected); }
    catch { failures.push(`${v.name}:\n  python ${JSON.stringify(expected)}\n  front  ${JSON.stringify(actual)}`); }
  }
  return failures;
}

test('the push owner answers the push routes as server.py does', {timeout: 300_000}, async () => {
  const {py, fr, token, stop} = await pair({});
  try {
    const control = parseResponse((await exchange(fr.port, requestOf({name: 'c', method: 'GET', path: '/api/sessions'}, token))).data);
    assert.equal(control.status, 502, 'the front has no backend: /api/sessions stays forwarded');

    // The key: created once on each side, then the same answer; server.py reads the front's file.
    const keys: string[] = [];
    for (const where of [py, fr]) {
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
      keys.push(reply.key);
      // the same shape of answer on both sides
      const shape = normalise(first);
      shape.body = shape.body.replace(reply.key, '<key>');
      keys.push(JSON.stringify(shape));
    }
    assert.equal(keys[3], keys[1], 'the same answer, but the key');
    const probe = spawnSync(PYTHON, ['-I', '-c', `
import sys
sys.path.insert(0, ${JSON.stringify(REPO)})
import webpush, pathlib
webpush.KEY_FILE = pathlib.Path(sys.argv[1])
print(webpush.public_key())
`, path.join(fr.confDir, 'vapid.pem')], {cwd: fr.scratch, encoding: 'utf8', env: {...fr.env, PYTHONDONTWRITEBYTECODE: '1'}});
    assert.equal(probe.status, 0, probe.stderr);
    assert.equal(probe.stdout.trim(), keys[2], "server.py's reader finds the front's key");

    const json = (value: unknown): string => JSON.stringify(value);
    const failures = await compare(py, fr, token, [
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
    ], new Map([[py, keys[0]!], [fr, keys[2]!]]));
    assert.deepEqual(failures, [], failures.join('\n'));

    // server.py writes push.json, the front reads and changes it, and the reverse.
    fs.rmSync(path.join(py.confDir, 'push.json'), {force: true});
    let r = parseResponse((await exchange(py.port, requestOf({name: 's', path: '/api/push/subscribe',
      body: json({subscription: sub(FCM), detail: true})}, token))).data);
    assert.equal(r.status, 200);
    fs.copyFileSync(path.join(py.confDir, 'push.json'), path.join(fr.confDir, 'push.json'));
    r = parseResponse((await exchange(fr.port, requestOf({name: 'd', path: '/api/push/detail', body: json({endpoint: FCM, detail: false})}, token))).data);
    assert.equal(r.body.toString(), '{"ok": true, "detail": false}');
    fs.copyFileSync(path.join(fr.confDir, 'push.json'), path.join(py.confDir, 'push.json'));
    r = parseResponse((await exchange(py.port, requestOf({name: 'u', path: '/api/push/unsubscribe', body: json({endpoint: FCM})}, token))).data);
    assert.equal(r.body.toString(), '{"ok": true, "removed": true}', "server.py reads the front's push.json");
  } finally {
    await stop();
  }
});

test('push off (MESH_PUSH=0) and the answer tokens, as server.py', {timeout: 300_000}, async () => {
  const {py, fr, token, stop} = await pair({MESH_PUSH: '0', MESH_ANSWER_BUTTONS: '1'});
  try {
    const json = (value: unknown): string => JSON.stringify(value);
    const failures = await compare(py, fr, token, [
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
    assert.deepEqual(failures, [], failures.join('\n'));
    for (const where of [py, fr]) assert.equal(fs.existsSync(path.join(where.confDir, 'vapid.pem')), false, 'no key made while off');
  } finally {
    await stop();
  }
});

