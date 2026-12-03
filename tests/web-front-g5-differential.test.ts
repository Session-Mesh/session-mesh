// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Group G5's account routes answered by mesh-web itself (ocaml/web/g5_accounts_front.ml) against server.py:
// every request goes to server.py on its port and to mesh-web, and must get the same status, fields and body,
// byte for byte, and the profile helper must be run with the same arguments, environment and input. mesh-web
// runs here WITHOUT server.py behind it: a request it forwarded would be answered 502, so an equal answer
// proves the front answered it, refusals included. Each side has the same fake helper (its answer chosen by a
// mode file) and its own fake PTY host listing the same sessions.
import assert from 'node:assert/strict';
import {type ChildProcess} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import {removeScratch, runServer, scratchHome, stopServer, type Scratch} from './mesh-server-lib.ts';
import {exchange, fakePtyHost, parseResponse, startFront, type Front, MESH_FORWARD_WEB} from './web-front-lib.ts';

const VOLATILE = new Set(['date', 'connection', 'keep-alive', 'server']);
const HOST = 'mesh.test';
const NONCE = 'ab'.repeat(16);
const DIGEST = 'c'.repeat(64);

type Auth = 'none' | 'bearer' | 'cookie' | 'cookie-and-empty-authorization' | 'forged-cookie' | 'session-token';
type Vector = {name: string; method: string; path: string; auth: Auth; mode: string; body?: string;
  contentType?: string; headers?: string[]};

function sessionToken(master: string): string {
  const key = crypto.createHmac('sha256', master).update('session-mesh/session-token/v1').digest();
  const mac = crypto.createHmac('sha256', key).update(`ms1\0agent1\0${NONCE}`).digest('hex');
  return `ms1.agent1.${NONCE}.${mac}`;
}

function credentials(auth: Auth, token: string): string {
  const cookie = crypto.createHmac('sha256', token).update('session-mesh').digest('hex');
  switch (auth) {
    case 'bearer': return `Authorization: Bearer ${token}\r\n`;
    case 'cookie': return `Cookie: mesh_auth=${cookie}\r\n`;
    case 'cookie-and-empty-authorization': return `Cookie: mesh_auth=${cookie}\r\nAuthorization:\r\n`;
    case 'none': return '';
    case 'forged-cookie': return `Cookie: mesh_auth=${'0'.repeat(64)}\r\n`;
    case 'session-token': return `Authorization: MeshSession ${sessionToken(token)}\r\n`;
  }
}

function requestOf(v: Vector, token: string): Buffer {
  const body = v.body === undefined ? undefined : Buffer.from(v.body, 'utf8');
  const head = `${v.method} ${v.path} HTTP/1.1\r\nHost: ${HOST}\r\n${credentials(v.auth, token)}` +
    (v.contentType ? `Content-Type: ${v.contentType}\r\n` : '') + (v.headers ?? []).map(h => `${h}\r\n`).join('') +
    (body ? `Content-Length: ${body.length}\r\n` : '') + 'Connection: close\r\n\r\n';
  return Buffer.concat([Buffer.from(head, 'latin1'), body ?? Buffer.alloc(0)]);
}

const profile = (id: string, backend: string, extra: Record<string, unknown> = {}): Record<string, unknown> =>
  ({id, label: id.toUpperCase(), backend, enabled: true, context_revision: DIGEST, switch_qualified: false, ...extra});
const envelope = (value: unknown, exit = 0): string => `printf '%s\\n' '${JSON.stringify(value)}'; exit ${exit}`;
const ok = (data: unknown): string => envelope({http_status: 200, version: 1, ok: true, data});
const policy = {version: 1, revision: 3, global: 'ask', pairs: [
  {a: {backend: 'claude', id: 'alpha', context_revision: DIGEST}, b: {backend: 'claude', id: 'beta', context_revision: DIGEST},
    confirmation: 'skip'}]};

const ANSWERS: Record<string, string> = {
  list: ok({configured: true, registry_revision: DIGEST, profiles: [profile('alpha', 'claude'), profile('beta', 'codex'),
    profile('gamma', 'claude', {enabled: false}), profile('delta', 'codex', {managed: true}), profile('eps', 'opencode-v2'),
    profile('zeta', 'pi')]}),
  empty: ok({configured: false, registry_revision: null, profiles: []}),
  policy: ok(policy),
  created: ok({registry_revision: DIGEST, profile: profile('alpha', 'claude')}),
  receipts: ok({receipts: []}),
  forgotten: ok({forgotten: true}),
  inspect: ok({proof: `1:2:3:4:${DIGEST}`, outcome: 'published', operation: 'a'.repeat(32)}),
  acknowledged: ok({outcome: 'unpublished'}),
  conflict: envelope({http_status: 409, version: 1, ok: false, code: 'consent-revision-conflict'}, 1),
  unknown: envelope({http_status: 404, version: 1, ok: false, code: 'unknown-profile'}, 1),
  busy: envelope({http_status: 503, version: 1, ok: false, code: 'backend-store-busy'}, 1),
  exitcode: envelope({http_status: 409, version: 1, ok: false, code: 'consent-revision-conflict'}, 0),
  teapot: envelope({http_status: 418, version: 1, ok: false, code: 'teapot'}, 1),
  extra: envelope({http_status: 409, version: 1, ok: false, code: 'consent-revision-conflict', detail: '/x'}, 1),
  secret: ok({path: '/some/secret'}),
  garbage: `echo 'not json'; exit 0`,
  nonewline: `printf '%s' '${JSON.stringify({http_status: 200, version: 1, ok: true, data: policy})}'; exit 0`,
  dupdata: `echo '{"http_status":200,"version":1,"ok":true,"data":{"path":"/x"},"data":${JSON.stringify(policy)}}'; exit 0`,
  twolines: `${ok(policy)}`.replace('; exit 0', "; echo '{\"more\": 1}'; exit 0"),
  stderr: `echo noise >&2; ${ok(policy)}`,
  killed: 'kill -9 $$',
  // over ACCOUNTS_TIMEOUT (8 s); its child holds standard output: the whole group must go
  slow: `sleep 30 & sleep 9; ${ok(policy)}`,
  huge: `head -c 1048577 /dev/zero | tr '\\0' a; echo; exit 0`,
  exact: `printf '{"http_status":200,"version":1,"ok":true,"data":${JSON.stringify(policy).replaceAll('"', '\\"')}}'; head -c 1000 /dev/zero | tr '\\0' ' '; echo; exit 0`,
};

function fakeHelper(directory: string): string {
  fs.mkdirSync(directory, {recursive: true, mode: 0o700});
  const script = path.join(directory, 'mesh-profile');
  const cases = Object.entries(ANSWERS).map(([mode, action]) => `  ${mode}) ${action};;`).join('\n');
  fs.writeFileSync(script, `#!/bin/sh\nd='${directory}'\nprintf '%s\\n' "$@" > "$d/argv"\nenv | LC_ALL=C sort > "$d/env"\n`
    + `cat > "$d/stdin"\ncase "$(cat "$d/mode")" in\n${cases}\nesac\nexit 3\n`, {mode: 0o700});
  return script;
}

// sessions the PTY host lists: one claude and one opencode session a native switch may move
const LISTING = [
  {name: 'agent1', pid: 4242, cwd: '/', created: 1_700_000_000.5, activity: 1_700_000_001, attached: 0,
    meta: {nonce: NONCE, known_agent: 'claude', account: 'alpha', account_context_revision: DIGEST},
    pty_capabilities: ['agent_relaunch_v1', 'agent_relaunch_bound_v1']},
  {name: 'agent2', pid: 4243, cwd: '/', created: 1_700_000_002.5, activity: 1_700_000_003, attached: 1,
    meta: {known_agent: 'opencode', account: 'beta'}, pty_capabilities: ['agent_relaunch_v1', 'agent_relaunch_bound_v1']},
  {name: 'agent3', pid: 4244, cwd: '/', created: 1_700_000_004.5, activity: 1_700_000_005, attached: 0,
    meta: {known_agent: 'codex', account: 'nope'}, pty_capabilities: ['agent_relaunch_v1']},
];

function vectors(): Vector[] {
  const json = 'application/json';
  const get = (name: string, route: string, mode: string, auth: Auth = 'cookie', headers: string[] = []): Vector =>
    ({name, method: 'GET', path: route, auth, mode, headers});
  const post = (name: string, route: string, mode: string, body = '{"version": 1}', extra: Partial<Vector> = {}): Vector =>
    ({name, method: 'POST', path: route, auth: 'cookie', mode, body, contentType: json, ...extra});
  return [
    get('list, qualified', '/api/accounts/profiles', 'list'),
    get('list, empty', '/api/accounts/profiles', 'empty'),
    get('list, HEAD', '/api/accounts/profiles', 'list', 'cookie', []),
    {...get('list, HEAD', '/api/accounts/profiles', 'list'), method: 'HEAD'},
    get('list, helper conflict', '/api/accounts/profiles', 'conflict'),
    get('list, wrong shape', '/api/accounts/profiles', 'policy'),
    get('list, query', '/api/accounts/profiles?x=1', 'list'),
    get('list, empty query', '/api/accounts/profiles?', 'list'),
    get('list, query of separators', '/api/accounts/profiles?&&', 'list'),
    get('list, query with an empty key', '/api/accounts/profiles?=', 'list'),
    get('list, bearer', '/api/accounts/profiles', 'list', 'bearer'),
    get('list, no credential', '/api/accounts/profiles', 'list', 'none'),
    get('list, forged cookie', '/api/accounts/profiles', 'list', 'forged-cookie'),
    get('list, session token', '/api/accounts/profiles', 'list', 'session-token'),
    get('list, cookie and empty Authorization', '/api/accounts/profiles', 'list', 'cookie-and-empty-authorization'),
    get('list, foreign origin', '/api/accounts/profiles', 'list', 'cookie', ['Origin: https://evil.test']),
    get('list, same origin', '/api/accounts/profiles', 'list', 'cookie', [`Origin: http://${HOST}`]),
    get('list, cross-site fetch', '/api/accounts/profiles', 'list', 'cookie', ['Sec-Fetch-Site: cross-site']),
    get('list, same-site fetch', '/api/accounts/profiles', 'list', 'cookie', ['Sec-Fetch-Site: same-site']),
    get('list, typed address', '/api/accounts/profiles', 'list', 'cookie', ['Sec-Fetch-Site: none']),
    get('consent', '/api/accounts/consent', 'policy'),
    get('consent, garbage', '/api/accounts/consent', 'garbage'),
    get('consent, no newline', '/api/accounts/consent', 'nonewline'),
    get('consent, duplicate data', '/api/accounts/consent', 'dupdata'),
    get('consent, a second line', '/api/accounts/consent', 'twolines'),
    get('consent, standard error', '/api/accounts/consent', 'stderr'),
    get('consent, killed', '/api/accounts/consent', 'killed'),
    get('consent, a line over 1 MiB', '/api/accounts/consent', 'huge'),
    get('consent, padded line', '/api/accounts/consent', 'exact'),
    get('consent, exit code disagrees', '/api/accounts/consent', 'exitcode'),
    get('consent, unknown status', '/api/accounts/consent', 'teapot'),
    get('consent, extra key', '/api/accounts/consent', 'extra'),
    get('consent, a folder', '/api/accounts/consent', 'secret'),
    get('consent, store busy', '/api/accounts/consent', 'busy'),
    get('consent, slower than the deadline', '/api/accounts/consent', 'slow'),
    get('receipts', '/api/accounts/profiles/provision-receipts', 'receipts'),
    get('inspect', '/api/accounts/profiles/provision-inspect', 'inspect'),
    get('inspect, wrong shape', '/api/accounts/profiles/provision-inspect', 'acknowledged'),
    post('create', '/api/accounts/profiles/create', 'created', '{"version":1,"op":"profiles.create","backend":"claude","label":"A"}'),
    post('create, unknown', '/api/accounts/profiles/create', 'unknown'),
    post('provision', '/api/accounts/profiles/provision', 'created'),
    post('acknowledge', '/api/accounts/profiles/provision-acknowledge', 'acknowledged'),
    post('forget receipt', '/api/accounts/profiles/provision-forget-receipt', 'forgotten'),
    post('set global', '/api/accounts/consent/set-global', 'policy', '{"version":1,"global":"skip","revision":2}'),
    post('set pair', '/api/accounts/consent/set-pair', 'policy'),
    post('remove pair', '/api/accounts/consent/remove-pair', 'conflict'),
    post('reset', '/api/accounts/consent/reset', 'policy'),
    post('reset, leading white space', '/api/accounts/consent/reset', 'policy', ' \t\n{"version":1}'),
    post('reset, not an object', '/api/accounts/consent/reset', 'policy', '[1]'),
    post('reset, empty body', '/api/accounts/consent/reset', 'policy', ''),
    post('reset, 16384 bytes', '/api/accounts/consent/reset', 'policy', '{' + ' '.repeat(16382) + '}'),
    post('reset, 16385 bytes', '/api/accounts/consent/reset', 'policy', '{' + ' '.repeat(16383) + '}'),
    post('reset, not UTF-8 text', '/api/accounts/consent/reset', 'policy', '{"a": "é"}'),
    post('reset, no content type', '/api/accounts/consent/reset', 'policy', '{}', {contentType: undefined}),
    post('reset, text content type', '/api/accounts/consent/reset', 'policy', '{}', {contentType: 'text/plain'}),
    post('reset, JSON with charset', '/api/accounts/consent/reset', 'policy', '{}', {contentType: 'Application/JSON; charset=utf-8'}),
    post('reset, query', '/api/accounts/consent/reset?a', 'policy'),
    post('reset, query and no content type', '/api/accounts/consent/reset?a', 'policy', '{}', {contentType: undefined}),
    post('reset, foreign origin', '/api/accounts/consent/reset', 'policy', '{}', {headers: ['Origin: https://evil.test']}),
    post('reset, same origin', '/api/accounts/consent/reset', 'policy', '{}', {headers: [`Origin: http://${HOST}`]}),
    post('reset, bearer', '/api/accounts/consent/reset', 'policy', '{}', {auth: 'bearer'}),
    post('reset, session token', '/api/accounts/consent/reset', 'policy', '{}', {auth: 'session-token'}),
    post('reset, no credential', '/api/accounts/consent/reset', 'policy', '{}', {auth: 'none'}),
    post('reset, cross-site fetch', '/api/accounts/consent/reset', 'policy', '{}', {headers: ['Sec-Fetch-Site: cross-site']}),
    {...get('reset, GET', '/api/accounts/consent/reset', 'policy')},
    {...post('list, POST', '/api/accounts/profiles', 'list')},
    {...get('list, PUT', '/api/accounts/profiles', 'list'), method: 'PUT'},
  ];
}

type Observed = {response: unknown; helper: unknown};

async function observe(where: Scratch, helperDir: string, token: string, v: Vector): Promise<Observed> {
  for (const name of ['argv', 'env', 'stdin']) fs.rmSync(path.join(helperDir, name), {force: true});
  fs.writeFileSync(path.join(helperDir, 'mode'), v.mode);
  const {data} = await exchange(where.port, requestOf(v, token), {quiet: 3000});
  let response: unknown;
  try {
    const parsed = parseResponse(data, v.method === 'HEAD');
    response = {status: parsed.status,
      headers: parsed.headers.filter(([n]) => !VOLATILE.has(n)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
      body: parsed.body.toString('latin1')};
  } catch (error) { response = `unparsed (${(error as Error).message}): ${JSON.stringify(data.toString('latin1').slice(0, 200))}`; }
  const read = (name: string): string | null => {
    try { return fs.readFileSync(path.join(helperDir, name), 'latin1').replaceAll(where.scratch, '<scratch>'); }
    catch { return null; }
  };
  return {response, helper: {argv: read('argv'), env: read('env'), stdin: read('stdin')}};
}

test('mesh-web answers the G5 account routes as server.py does', {timeout: 300_000}, async () => {
  const direct = await scratchHome('front-g5-direct-');
  const front = await scratchHome('front-g5-native-');
  let python: ChildProcess | undefined;
  let mesh: Front | undefined;
  const hosts: net.Server[] = [];
  try {
    const helpers = new Map<Scratch, string>();
    for (const where of [direct, front]) {
      const dir = path.join(where.scratch, 'helper');
      where.env.MESH_MESH_PROFILE_CMD = fakeHelper(dir);
      where.env.MESH_MESH_PLATFORM_CMD = '/nonexistent/mesh-platform';
      helpers.set(where, dir);
      fs.mkdirSync(where.confDir, {recursive: true, mode: 0o700});
      // the native profile mode: a session's account can be switched natively
      fs.writeFileSync(path.join(where.confDir, 'backend-profiles.json'), '{"version": 1, "profiles": []}');
      hosts.push(await fakePtyHost(path.join(where.env.XDG_RUNTIME_DIR!, 'session-mesh', 'ptyhost.sock'), () => LISTING));
    }
    const started = await runServer(direct);
    python = started.child;
    assert.equal(started.result.listened, true, started.result.output);
    const token = fs.readFileSync(path.join(direct.confDir, 'token'), 'utf8').trim();
    fs.writeFileSync(path.join(front.confDir, 'token'), token + '\n', {mode: 0o600});
    fs.writeFileSync(path.join(front.confDir, 'cookie-generation'), '0\n', {mode: 0o600});
    mesh = await startFront(front.env, front.port, '127.0.0.1', [], undefined, MESH_FORWARD_WEB);

    const control = parseResponse((await exchange(front.port,
      `GET /api/config HTTP/1.1\r\nHost: ${HOST}\r\nCookie: mesh_auth=${crypto.createHmac('sha256', token).update('session-mesh').digest('hex')}\r\nConnection: close\r\n\r\n`)).data);
    assert.equal(control.status, 502, 'the front has no backend');

    const failures: string[] = [];
    const all = vectors();
    const statuses = new Map<number, number>();
    let ran = 0;
    for (const v of all) {
      const expected = await observe(direct, helpers.get(direct)!, token, v);
      const actual = await observe(front, helpers.get(front)!, token, v);
      const status = (actual.response as {status?: number}).status ?? 0;
      statuses.set(status, (statuses.get(status) ?? 0) + 1);
      if ((actual.helper as {argv: string | null}).argv !== null) ran += 1;
      try { assert.deepEqual(actual, expected); }
      catch { failures.push(`${v.name}:\n  python ${JSON.stringify(expected).slice(0, 1200)}\n  front  ${JSON.stringify(actual).slice(0, 1200)}`); }
    }
    assert.deepEqual(failures, [], failures.join('\n'));
    const listed = await observe(front, helpers.get(front)!, token, all[0]!);
    assert.match(JSON.stringify(listed.response), /\\"switch_qualified\\": true/, 'a profile is qualified');
    // several requests on one connection, refusals before the body is read among them
    const keepAlive = (request: Buffer): Buffer =>
      Buffer.from(request.toString('latin1').replace('Connection: close\r\n', ''), 'latin1');
    const byName = (name: string): Vector => all.find(v => v.name === name)!;
    const sequence = ['reset, foreign origin', 'consent', 'reset, text content type', 'set global', 'reset, 16385 bytes',
      'list, qualified', 'reset, query'].map(byName);
    for (const pipelined of [false, true]) {
      const run = async (where: Scratch): Promise<unknown> => {
        fs.writeFileSync(path.join(helpers.get(where)!, 'mode'), 'policy');
        const requests = sequence.map((v, i) => i === sequence.length - 1 ? requestOf(v, token) : keepAlive(requestOf(v, token)));
        const out: unknown[] = [];
        if (pipelined) {
          let rest = (await exchange(where.port, Buffer.concat(requests), {quiet: 3000})).data;
          while (rest.length > 0) {
            const parsed = parseResponse(rest);
            out.push([parsed.status, parsed.body.toString('latin1')]);
            rest = parsed.rest;
          }
        } else {
          // one socket, each request written once the previous response is complete
          const socket = net.connect({host: '127.0.0.1', port: where.port});
          const replies: unknown[] = [];
          let data = Buffer.alloc(0);
          await new Promise<void>((resolve, reject) => {
            let next = 0;
            socket.on('connect', () => socket.write(requests[next++]!));
            socket.on('data', chunk => {
              data = Buffer.concat([data, chunk]);
              for (;;) {
                let parsed;
                try { parsed = parseResponse(data); } catch { return; }
                replies.push([parsed.status, parsed.body.toString('latin1')]);
                data = parsed.rest;
                if (next < requests.length) socket.write(requests[next++]!);
                else { socket.end(); resolve(); return; }
              }
            });
            socket.on('error', reject);
            setTimeout(() => { socket.destroy(); resolve(); }, 15_000);
          });
          return replies;
        }
        return out;
      };
      const expected = await run(direct);
      const actual = await run(front);
      assert.equal((expected as unknown[]).length, sequence.length, 'every request answered by server.py');
      assert.deepEqual(actual, expected, pipelined ? 'pipelined' : 'in turn');
    }
    assert.ok(ran >= 40, `the helper ran for ${ran} vectors`);
    for (const status of [200, 400, 401, 403, 404, 405, 409, 413, 415, 503]) assert.ok(statuses.has(status), `a ${status} was compared`);
    console.log(`G5 accounts: ${all.length} vectors (${ran} ran the helper), 0 differ`);
  } finally {
    await mesh?.stop();
    if (python) await stopServer(python);
    for (const h of hosts) h.close();
    removeScratch(direct.scratch);
    removeScratch(front.scratch);
  }
});
