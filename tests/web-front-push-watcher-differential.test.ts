// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The push notifier with its HTTPS client, answered by the front (ocaml/web/push_watcher.ml, push_https.ml,
// push_keystroke.ml, push_routes.ml) against server.py, end to end: what reaches a push service.
//
// Both servers send to the real push hosts on port 443 (webpush's allowlist admits nothing else), so the test
// runs in a private user, network and mount namespace (`unshare -rnm`): only the loopback interface, an
// /etc/hosts that names the push hosts 127.0.0.1, `hosts: files` in nsswitch.conf, and a local HTTPS push
// service on 443 whose certificates come from a test CA that SSL_CERT_FILE names (OpenSSL's default context
// for Python, ca-certs for the front). Nothing can leave the namespace. Without user namespaces, `ip` or
// `openssl`, the test is skipped and says why.
//
// server.py runs with the native PTY host and a fake `claude` whose state (~/.claude/sessions/<pid>.json) and
// transcript (an AskUserQuestion) the test writes. The front cannot list sessions yet: its test server reads
// the listing from a file (MESH_TEST_PUSH_LISTING), into which the test copies server.py's GET /api/sessions
// several times a second; both notifiers then see the same listing. The front shares server.py's PTY host, so
// /api/push/act types into the same fake claude.
//
// The push service answers by device: 201, 410 (the subscription is dropped), 500, 301 (never followed); a
// second push host is served with a certificate of another CA, a third with a certificate for another name
// (both refused by the clients: status 0). For every request it records the method, the path, the webpush
// headers, the VAPID header (its JWT verified with the key the server announces, its claims compared) and the
// payload decrypted with the device's private key (RFC 8291). Compared, for each step: the routes' answers,
// push.json, the requests each push service device received (sorted), and the keys typed into the session.
import assert from 'node:assert/strict';
import {spawn, spawnSync, type ChildProcess} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import test from 'node:test';
import {removeScratch, REPO, runServer, scratchHome, stopServer, type Scratch} from './mesh-server-lib.ts';
import {nativeProbe} from './native-probe.ts';
import {nativePtyhost} from './helpers/native-ptyhost.ts';
import {fakeAgentPrologue} from './helpers/fake-agent.ts';
import {accepts, sleep} from './web-front-lib.ts';

const INSIDE = process.env.MESH_PUSH_WATCHER_NAMESPACE === '1';
const NAME = 'the front\'s push notifier and HTTPS client deliver what server.py delivers';
const FCM = 'fcm.googleapis.com';
const MOZ = 'updates.push.services.mozilla.com';   // served with a certificate of another CA
const APPLE = 'web.push.apple.com';                  // served with a certificate for another name

function tool(name: string, args: string[]): boolean {
  return spawnSync(name, args, {stdio: 'ignore'}).status === 0;
}

if (!INSIDE) {
  test(NAME, {timeout: 900_000}, async t => {
    const missing = !tool('unshare', ['-rnm', 'true']) ? 'user namespaces (unshare -rnm)'
      : !tool('ip', ['-V']) ? '`ip`' : !tool('openssl', ['version']) ? '`openssl`' : null;
    if (missing) { t.skip(`needs ${missing}`); return; }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'push-watcher-ns-'));
    try {
      fs.writeFileSync(path.join(dir, 'hosts'), `127.0.0.1 localhost ${FCM} ${MOZ} ${APPLE}\n::1 localhost\n`);
      fs.writeFileSync(path.join(dir, 'nsswitch.conf'), 'hosts: files\n');
      const script = 'set -e; ip link set lo up; mount --bind "$1/hosts" /etc/hosts; ' +
        'mount --bind "$1/nsswitch.conf" /etc/nsswitch.conf; shift; exec "$@"';
      const child = spawn('unshare', ['-rnm', 'sh', '-c', script, 'sh', dir, process.execPath,
        '--experimental-strip-types', import.meta.filename],
      {env: {...process.env, NODE_TEST_CONTEXT: undefined, MESH_PUSH_WATCHER_NAMESPACE: '1'}, stdio: ['ignore', 'pipe', 'pipe']});
      let output = '';
      child.stdout!.on('data', chunk => { output += chunk; });
      child.stderr!.on('data', chunk => { output += chunk; });
      const code = await new Promise<number | null>(resolve => child.on('close', resolve));
      assert.equal(code, 0, output);
      assert.match(output, /pass 1/, output);
    } finally {
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });
} else {
  test(NAME, {timeout: 900_000}, inside);
}

// ------------------------------------------------------------------------------------------------ certificates

function openssl(cwd: string, args: string[]): void {
  const run = spawnSync('openssl', args, {cwd, encoding: 'utf8'});
  assert.equal(run.status, 0, run.stderr);
}

/** A CA (with the extensions Python 3.13's strict verification needs) and a server certificate for names. */
function authority(dir: string, tag: string): void {
  openssl(dir, ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', `${tag}-ca.key`,
    '-out', `${tag}-ca.pem`, '-days', '2', '-subj', `/CN=Session Mesh test CA ${tag}`,
    '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign']);
}

function certificate(dir: string, tag: string, ca: string, names: string[]): void {
  openssl(dir, ['req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', `${tag}.key`,
    '-out', `${tag}.csr`, '-subj', `/CN=${names[0]}`]);
  fs.writeFileSync(path.join(dir, `${tag}.ext`), `subjectAltName=${names.map(n => `DNS:${n}`).join(',')}\n` +
    'basicConstraints=CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\n' +
    'authorityKeyIdentifier=keyid\nsubjectKeyIdentifier=hash\n');
  openssl(dir, ['x509', '-req', '-in', `${tag}.csr`, '-CA', `${ca}-ca.pem`, '-CAkey', `${ca}-ca.key`, '-CAcreateserial',
    '-out', `${tag}.pem`, '-days', '2', '-extfile', `${tag}.ext`]);
}

// ------------------------------------------------------------------------------------------------ RFC 8291

const UA = crypto.createECDH('prime256v1');
UA.generateKeys();
const UA_PUBLIC = UA.getPublicKey();
const AUTH = crypto.randomBytes(16);

function hkdf(salt: Buffer, ikm: Buffer, info: Buffer, length: number): Buffer {
  const prk = crypto.createHmac('sha256', salt).update(ikm).digest();
  return crypto.createHmac('sha256', prk).update(Buffer.concat([info, Buffer.from([1])])).digest().subarray(0, length);
}

/** The plaintext of an aes128gcm body for our keys, padding removed; throws when it does not decrypt. */
function decrypt(body: Buffer): string {
  const salt = body.subarray(0, 16);
  const idlen = body[20]!;
  const senderPublic = body.subarray(21, 21 + idlen);
  const record = body.subarray(21 + idlen);
  const shared = UA.computeSecret(senderPublic);
  const ikm = hkdf(AUTH, shared, Buffer.concat([Buffer.from('WebPush: info\0'), UA_PUBLIC, senderPublic]), 32);
  const cek = hkdf(salt, ikm, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
  const nonce = hkdf(salt, ikm, Buffer.from('Content-Encoding: nonce\0'), 12);
  const decipher = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
  decipher.setAuthTag(record.subarray(record.length - 16));
  const plain = Buffer.concat([decipher.update(record.subarray(0, record.length - 16)), decipher.final()]);
  let end = plain.length - 1;
  while (end >= 0 && plain[end] === 0) end -= 1;
  assert.equal(plain[end], 2, 'the last-record delimiter');
  return `${plain.length}:${plain.subarray(0, end).toString('utf8')}`;
}

/** The VAPID header: the JWT checked against the announced key; its claims, with exp relative to now. */
function vapid(header: string, key: string): unknown {
  const match = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(header);
  if (!match) return {malformed: header};
  const [, h, c, s, k] = match;
  const point = Buffer.from(k!, 'base64url');
  const publicKey = crypto.createPublicKey({key: {kty: 'EC', crv: 'P-256', x: point.subarray(1, 33).toString('base64url'),
    y: point.subarray(33).toString('base64url')}, format: 'jwk'});
  const verified = crypto.verify('sha256', Buffer.from(`${h}.${c}`), {key: publicKey, dsaEncoding: 'ieee-p1363'},
    Buffer.from(s!, 'base64url'));
  const claims = JSON.parse(Buffer.from(c!, 'base64url').toString('utf8'));
  const exp = claims.exp - Date.now() / 1000;
  return {header: JSON.parse(Buffer.from(h!, 'base64url').toString('utf8')), verified, announced: k === key,
    claims: {...claims, exp: Math.abs(exp - 12 * 3600) < 120 ? '<now + 12 h>' : exp}};
}

// ------------------------------------------------------------------------------------------------ the push service

type Received = {side: string; device: string; host: string; token: string | null; record: Record<string, unknown>};

/** device -> the status the service answers; the side is the first part of the device's path. */
const ANSWERS: Record<string, number> = {ok: 201, ok1: 201, ok2: 201, ok3: 201, gone: 410, err: 500, moved: 301};

function pushService(dir: string, keys: Map<string, string>, received: Received[]): Promise<https.Server> {
  const read = (name: string): Buffer => fs.readFileSync(path.join(dir, name));
  const good = tls.createSecureContext({key: read('push.key'), cert: read('push.pem')});
  const other = tls.createSecureContext({key: read('other.key'), cert: read('other.pem')});
  const server = https.createServer({key: read('push.key'), cert: read('push.pem'),
    SNICallback: (name, done) => done(null, name === MOZ ? other : good)}, (request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', chunk => chunks.push(chunk));
    request.on('end', () => {
      const [, , , side, device] = (request.url ?? '').split('/');
      const body = Buffer.concat(chunks);
      let plain: string;
      try { plain = decrypt(body); } catch (error) { plain = `undecryptable: ${String(error)}`; }
      const h = request.headers;
      received.push({side: side!, device: device!, host: String(h.host),
        token: /"token": "([A-Za-z0-9_-]{24})"/.exec(plain)?.[1] ?? null, record: {
        method: request.method, path: `/fcm/send/<side>/${device}`, host: h.host,
        ttl: h.ttl, urgency: h.urgency, encoding: h['content-encoding'], type: h['content-type'],
        length: Number(h['content-length']) === body.length ? '<the body>' : h['content-length'],
        vapid: vapid(String(h.authorization), keys.get(side!) ?? ''),
        plain: plain.replace(/"token": "[A-Za-z0-9_-]{24}"/, '"token": "<token>"')}});
      const status = ANSWERS[device!] ?? 404;
      response.writeHead(status, status === 301 ? {Location: `https://${FCM}/fcm/send/${side}/ok`} : {});
      response.end();
    });
  });
  return new Promise(resolve => server.listen(443, '127.0.0.1', () => resolve(server)));
}

// ------------------------------------------------------------------------------------------------ the servers

const FRONT_PUSH_WEB = INSIDE ? nativeProbe('MESH_FRONT_PUSH_WEB') : '';

async function startFront(env: NodeJS.ProcessEnv, port: number): Promise<{stop: () => Promise<void>; output: () => string}> {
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
    if (output.includes('mesh-web on') && await accepts(port)) return {stop, output: () => output};
    await sleep(25);
  }
  await stop();
  throw new Error(`front_push_web did not listen:\n${output}`);
}

async function until<T>(what: string, probe: () => T | undefined | false | Promise<T | undefined | false>, tries = 300): Promise<T> {
  for (let attempt = 0; attempt < tries; attempt += 1) {
    const value = await probe();
    if (value) return value;
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function inside(): Promise<void> {
  const certs = fs.mkdtempSync(path.join(os.tmpdir(), 'push-watcher-certs-'));
  authority(certs, 'test');
  authority(certs, 'other-ca');
  certificate(certs, 'push', 'test', [FCM]);            // web.push.apple.com gets it too: a name mismatch
  certificate(certs, 'other', 'other-ca', [MOZ]);
  const fakes = fs.mkdtempSync(path.join(os.tmpdir(), 'push-watcher-fakes-'));
  fs.mkdirSync(path.join(fakes, 'bin'));
  const log = (name: string): string => path.join(fakes, name);
  // A fake claude: says its pid, then takes the terminal raw and logs each key typed (act types "1", no Enter).
  fs.writeFileSync(path.join(fakes, 'bin', 'claude'), `${fakeAgentPrologue('claude')}[ "$1" = --version ] && { echo 'fake'; exit 0; }
printf '%s\\n' "$$" >> '${log('pid.log')}'
stty raw -echo 2>/dev/null
while :; do
  c=$(dd bs=1 count=1 2>/dev/null)
  if [ -n "$c" ]; then printf '%s' "$c" >> '${log('input.log')}'; else sleep 0.1; fi
done
`, {mode: 0o755});
  const pathEnv = `${path.join(fakes, 'bin')}:${process.env.PATH}`;
  const common = {PATH: pathEnv, SSL_CERT_FILE: path.join(certs, 'test-ca.pem'), MESH_ANSWER_BUTTONS: '1',
    MESH_MESH_HISTORY_CMD: process.env.MESH_MESH_HISTORY_CMD || path.join(REPO, 'ocaml/_build/default/bin/mesh_history_main.exe')};
  const py = await scratchHome('push-watcher-py-', common);
  const fr = await scratchHome('push-watcher-ocaml-', common);
  const listingFile = path.join(fr.scratch, 'listing.json');
  Object.assign(fr.env, {XDG_RUNTIME_DIR: py.env.XDG_RUNTIME_DIR, MESH_TEST_PUSH_LISTING: listingFile});
  let python: ChildProcess | undefined;
  let host: ChildProcess | undefined;
  let front: {stop: () => Promise<void>; output: () => string} | undefined;
  let service: https.Server | undefined;
  let copying = true;
  let copier: Promise<void> | undefined;
  try {
    const started = await runServer(py);
    python = started.child;
    assert.equal(started.result.listened, true, started.result.output);
    const argv = nativePtyhost();
    host = spawn(argv[0]!, argv.slice(1), {cwd: REPO, stdio: 'ignore',
      env: {PATH: pathEnv, HOME: py.home, XDG_RUNTIME_DIR: py.env.XDG_RUNTIME_DIR, LANG: 'C'}});
    await until('the PTY host', () => fs.existsSync(path.join(py.env.XDG_RUNTIME_DIR!, 'session-mesh', 'ptyhost.sock')));
    const token = fs.readFileSync(path.join(py.confDir, 'token'), 'utf8').trim();
    fs.mkdirSync(fr.confDir, {recursive: true, mode: 0o700});
    fs.writeFileSync(path.join(fr.confDir, 'token'), `${token}\n`, {mode: 0o600});
    for (const where of [py, fr]) {
      const generation = path.join(where.confDir, 'cookie-generation');
      if (!fs.existsSync(generation)) fs.writeFileSync(generation, '0\n', {mode: 0o600});
    }
    const call = async (where: Scratch, method: string, route: string, body?: unknown): Promise<{status: number; text: string}> => {
      const base = `http://127.0.0.1:${where.port}`;
      const response = await fetch(`${base}${route}`, {method, headers: {Authorization: `Bearer ${token}`, Origin: base,
        ...(body === undefined ? {} : {'Content-Type': 'application/json'})}, body: body === undefined ? undefined : JSON.stringify(body)});
      return {status: response.status, text: await response.text()};
    };
    // the session and its fake claude
    const created = await call(py, 'POST', '/api/new', {preset: 'claude', cwd: py.home, name: 'q1'});
    assert.equal(created.status, 200, created.text);
    await until('the fake claude', () => fs.existsSync(log('pid.log')));
    // the agent's pid as the listing names it (the session's claude, not a check of its version)
    const pid = await until('the claude row', async () => {
      const listing = JSON.parse((await call(py, 'GET', '/api/sessions')).text);
      return listing.mesh?.find((r: {id: string}) => r.id === 'q1')?.agent?.pid as number | undefined;
    });
    const sid = '6d0c8b9a-1111-4222-8333-444455556666';
    const transcript = path.join(py.home, '.claude', 'projects', 'p', `${sid}.jsonl`);
    fs.mkdirSync(path.dirname(transcript), {recursive: true});
    fs.mkdirSync(path.join(py.home, '.claude', 'sessions'), {recursive: true});
    const state = (status: string, waitingFor: string | null = null): void => {
      const file = path.join(py.home, '.claude', 'sessions', `${pid}.json`);
      fs.writeFileSync(`${file}.tmp`, JSON.stringify({sessionId: sid, status, name: 'Fake question',
        statusUpdatedAt: Date.now(), ...(waitingFor ? {waitingFor} : {})}));
      fs.renameSync(`${file}.tmp`, file);
    };
    const ask = (id: string): void => fs.appendFileSync(transcript, `${JSON.stringify({type: 'assistant', cwd: py.home,
      message: {id: `msg-${id}`, role: 'assistant', content: [{type: 'text', text: 'Which one, é?'},
        {type: 'tool_use', id, name: 'AskUserQuestion', input: {questions: [{question: 'Which one?', multiSelect: false,
          options: [{label: 'Left'}, {label: 'Right side'}, {label: 'Neither'}]}]}}]}})}\n`);
    fs.writeFileSync(transcript, `${JSON.stringify({type: 'user', cwd: py.home, message: {role: 'user', content: 'start'}})}\n`);
    state('busy');
    // the front reads server.py's listing, copied several times a second
    copier = (async () => {
      while (copying) {
        try {
          const listing = await call(py, 'GET', '/api/sessions');
          if (listing.status === 200) {
            fs.writeFileSync(`${listingFile}.tmp`, listing.text);
            fs.renameSync(`${listingFile}.tmp`, listingFile);
          }
        } catch { /* the server is stopping */ }
        await sleep(300);
      }
    })();
    let lastRow = '';
    await until('the claude row', async () => {
      const listing = JSON.parse((await call(py, 'GET', '/api/sessions')).text);
      const row = listing.mesh?.find((r: {id: string}) => r.id === 'q1');
      lastRow = JSON.stringify(row);
      return row?.agent?.status === 'busy';
    }).catch(error => { throw new Error(`${error}: ${lastRow}\n${started.output().slice(-3000)}`); });
    front = await startFront(fr.env, fr.port);
    const sides: [string, Scratch][] = [['py', py], ['fr', fr]];
    const keys = new Map<string, string>();
    for (const [side, where] of sides) keys.set(side, JSON.parse((await call(where, 'GET', '/api/push/key')).text).key);
    const received: Received[] = [];
    service = await pushService(certs, keys, received);

    const failures: string[] = [];
    const same = (what: string, expected: unknown, actual: unknown): void => {
      try { assert.deepEqual(actual, expected); }
      catch { failures.push(`${what}:\n  python ${JSON.stringify(expected)}\n  front  ${JSON.stringify(actual)}`); }
    };
    const canonFile = (side: string, where: Scratch): unknown => {
      const file = path.join(where.confDir, 'push.json');
      return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').replaceAll(`/fcm/send/${side}/`, '/fcm/send/<side>/')
        .replace(/"added": -?[\d.e+-]+/g, '"added": <t>') : null;
    };
    const deliveredSince = (side: string, mark: number): unknown =>
      received.slice(mark).filter(r => r.side === side).map(r => JSON.stringify(r.record)).sort();
    const subscription = (side: string, device: string, host = FCM): Record<string, unknown> =>
      ({endpoint: `https://${host}/fcm/send/${side}/${device}`, keys: {p256dh: UA_PUBLIC.toString('base64url'), auth: AUTH.toString('base64url')}});
    /** One route call on both sides; the answers, push.json and what the push service received compared. */
    const step = async (what: string, method: string, route: string, body: (side: string) => unknown, settle = 1500): Promise<void> => {
      const views: unknown[] = [];
      for (const [side, where] of sides) {
        const mark = received.length;
        const answer = await call(where, method, route, body(side));
        await sleep(settle);
        views.push({answer, file: canonFile(side, where), delivered: deliveredSince(side, mark)});
      }
      same(what, views[0], views[1]);
    };

    // The test notification through the real client, for each answer of the service.
    for (const device of ['ok', 'gone', 'err', 'moved'])
      await step(`subscribe ${device}, test`, 'POST', '/api/push/subscribe', side => ({subscription: subscription(side, device), test: true}));
    await step('subscribe: another CA', 'POST', '/api/push/subscribe', side => ({subscription: subscription(side, 'ok', MOZ), test: 1}));
    await step('subscribe: another name', 'POST', '/api/push/subscribe', side => ({subscription: subscription(side, 'ok', APPLE), test: true}));
    for (const device of ['ok1', 'ok2', 'ok3'])
      await step(`subscribe ${device}, details`, 'POST', '/api/push/subscribe', side => ({subscription: subscription(side, device), detail: true}));

    // The notifier: the question (minimal to the devices without details, with buttons to the others).
    const mark = received.length;
    ask('toolu_question_1');
    state('waiting', 'input needed');
    await until('the question on both sides', () => ['py', 'fr'].every(side =>
      received.slice(mark).filter(r => r.side === side).length >= 6), 300).catch(error => {
      throw new Error(`${error}\n${failures.join('\n')}\nreceived: ${JSON.stringify(received.map(r => [r.side, r.device]))}\n` +
        `listing: ${fs.existsSync(listingFile) ? fs.readFileSync(listingFile, 'utf8').slice(0, 3000) : null}\nfront:\n${front!.output()}`);
    });
    await sleep(6000);
    same('the question', deliveredSince('py', mark), deliveredSince('fr', mark));
    same('push.json after the question', canonFile('py', py), canonFile('fr', fr));

    // The answer buttons: each detailed device got one token, bound to the question.
    const tokens = (side: string): string[] => received.slice(mark)
      .filter(r => r.side === side && r.token !== null).sort((x, y) => (x.device < y.device ? -1 : 1)).map(r => r.token!);
    same('tokens issued', tokens('py').length, tokens('fr').length);
    assert.equal(tokens('py').length, 3, 'three detailed devices, one token each');
    const typed = (): string => (fs.existsSync(log('input.log')) ? fs.readFileSync(log('input.log'), 'utf8') : '');
    const act = async (what: string, body: (side: string) => unknown): Promise<void> => {
      const views: unknown[] = [];
      for (const [side, where] of sides) {
        const before = typed().length;
        const answer = await call(where, 'POST', '/api/push/act', body(side));
        await sleep(700);
        views.push({answer, typed: typed().slice(before)});
      }
      same(what, views[0], views[1]);
    };
    await act('act: not a choice (the token is spent)', side => ({token: tokens(side)[0], action: '5'}));
    await act('act: a spent token', side => ({token: tokens(side)[0], action: 0}));
    await act('act: an unknown token', () => ({token: 'x'.repeat(24), action: 0}));
    await act('act: the second choice', side => ({token: tokens(side)[1], action: '1'}));
    // the session no longer waits on that question: nothing is typed
    state('busy');
    await sleep(1500);
    await act('act: no longer waiting', side => ({token: tokens(side)[2], action: 0}));

    // The turn ends: "finished" once idle for 5 s, to every device.
    await sleep(6500);   // busy for a whole round on both sides: then idle is the end of a turn
    const finished = received.length;
    state('idle');
    await until('the end of the turn on both sides', () => ['py', 'fr'].every(side =>
      received.slice(finished).filter(r => r.side === side).length >= 6), 400);
    await sleep(6000);
    same('finished', deliveredSince('py', finished), deliveredSince('fr', finished));
    same('push.json at the end', canonFile('py', py), canonFile('fr', fr));

    // No subscription left: the notifier forgets what it saw (a new watcher). A question asked meanwhile is
    // first sight for it; server.py's watcher records the question only from the second look, so the device
    // subscribed later still gets it one round after: the front must do the same.
    for (const [, where] of sides) {
      const stored = JSON.parse(fs.readFileSync(path.join(where.confDir, 'push.json'), 'utf8')) as {endpoint: string}[];
      for (const record of stored) await call(where, 'POST', '/api/push/unsubscribe', {endpoint: record.endpoint});
    }
    same('push.json, every device removed', canonFile('py', py), canonFile('fr', fr));
    await sleep(6000);
    ask('toolu_question_2');
    state('waiting', 'input needed');
    await sleep(11_000);
    await step('subscribe again', 'POST', '/api/push/subscribe', side => ({subscription: subscription(side, 'ok')}));
    const again = received.length;
    await sleep(12_000);
    same('the device subscribed again', deliveredSince('py', again), deliveredSince('fr', again));
    assert.deepEqual(failures, [], `${failures.join('\n')}\nfront:\n${front.output()}`);
  } finally {
    copying = false;
    await copier;
    service?.close();
    await front?.stop();
    if (python) await stopServer(python);
    host?.kill('SIGKILL');
    removeScratch(py.scratch);
    removeScratch(fr.scratch);
    fs.rmSync(certs, {recursive: true, force: true});
    fs.rmSync(fakes, {recursive: true, force: true});
  }
}
