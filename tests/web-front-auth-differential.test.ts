// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Admission in mesh-web against server.py's auth_mw, route by route: for every route of the
// table (ocaml/server_auth/test/python-routes.txt), the same requests with no credential, a wrong
// one, a forged or dead session token, a foreign origin, a method the path does not take, sent to
// server.py on its port and to mesh-web in the deployed pair. Refusals must be the same status, the same
// Location and Allow, the same body. Requests that would run a handler with authority that can
// change something (an admitted POST, PUT or DELETE) are not sent.
import assert from 'node:assert/strict';
import {type ChildProcess} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import type net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import {REPO, removeScratch, runServer, scratchHome, stopServer, type Scratch} from './mesh-server-lib.ts';
import {MESH_WEB, exchange, fakePtyHost, parseResponse, startBackendPython, startFront, type Front} from './web-front-lib.ts';

type Route = {method: string; pattern: string; auth: string; head: boolean};

const routes: Route[] = fs.readFileSync(path.join(REPO, 'ocaml/server_auth/test/python-routes.txt'), 'utf8')
  .split('\n').filter(line => line.trim()).map(line => {
    const [method, pattern, auth, head] = line.split(' ');
    return {method: method === 'STATIC' ? 'GET' : method!, pattern: method === 'STATIC' ? '/static/app.js' : pattern!,
      auth: auth!, head: head === 'head'};
  });

/** A path the pattern matches: each variable a plain word, a tail one segment. */
const sample = (pattern: string): string => pattern.replace(/\{[a-z_]+:\.[*+]\}/g, 'a').replace(/\{[a-z_]+\}/g, 'x');

const NAME = 'agent1';
const NONCE = 'ab'.repeat(16);

function sessionToken(master: string, name: string, nonce: string): string {
  const key = crypto.createHmac('sha256', master).update('session-mesh/session-token/v1').digest();
  const mac = crypto.createHmac('sha256', key).update(`ms1\0${name}\0${nonce}`).digest('hex');
  return `ms1.${name}.${nonce}.${mac}`;
}

type Variant = {name: string; headers: string; method?: string; when: (r: Route) => boolean};

const writes = (r: Route): boolean => r.method !== 'GET';

function variants(token: string): Variant[] {
  const live = sessionToken(token, NAME, NONCE);
  const dead = sessionToken(token, NAME, 'cd'.repeat(16));
  const cookie = crypto.createHmac('sha256', token).update('session-mesh').digest('hex');
  return [
    {name: 'no credential', headers: '', when: r => !(writes(r) && r.auth === 'public')},
    {name: 'HEAD, no credential', headers: '', method: 'HEAD', when: r => r.head},
    {name: 'wrong bearer', headers: 'Authorization: Bearer nope\r\n', when: () => true},
    {name: 'bearer with a lower-case scheme', headers: `Authorization: bearer ${token}\r\n`, when: r => r.auth !== 'public' && r.auth !== 'signed_link'},
    // the token is compared exactly as authed() reads it: the value after "Bearer ", as the parser hands it
    {name: 'bearer with a trailing space', headers: `Authorization: Bearer ${token} \r\n`, when: r => !writes(r) && r.auth !== 'public'},
    {name: 'bearer with a trailing tab', headers: `Authorization: Bearer ${token}\t\r\n`, when: r => !writes(r) && r.auth !== 'public'},
    {name: 'bearer with two spaces after the scheme', headers: `Authorization: Bearer  ${token}\r\n`, when: r => !writes(r) && r.auth !== 'public'},
    {name: 'bearer with a space inside the token', headers: `Authorization: Bearer ${token.slice(0, 10)} ${token.slice(10)}\r\n`, when: r => !writes(r) && r.auth !== 'public'},
    {name: 'owner cookie with a trailing space', headers: `Cookie: mesh_auth=${cookie} \r\n`, when: r => !writes(r) && r.auth !== 'public'},
    {name: 'owner cookie, then a space and another cookie', headers: `Cookie: mesh_auth=${cookie} ; other=1\r\n`, when: r => !writes(r) && r.auth !== 'public'},
    {name: 'live session token with a trailing space', headers: `Authorization: MeshSession ${live} \r\n`,
      when: r => !writes(r) && r.auth !== 'public' && r.auth !== 'signed_link' && !r.pattern.includes('pi-wakes')},
    {name: 'bearer, own origin with a trailing space', headers: `Authorization: Bearer ${token}\r\nOrigin: http://mesh.test \r\n`, when: r => writes(r) && r.auth !== 'public'},
    {name: 'bearer, https origin, forwarded proto with a trailing space', headers: `Authorization: Bearer ${token}\r\nOrigin: https://mesh.test\r\nX-Forwarded-Host: mesh.test\r\nX-Forwarded-Proto: https \r\n`, when: r => writes(r) && r.auth !== 'public'},
    {name: 'bearer, https origin, forwarded host with a trailing space', headers: `Authorization: Bearer ${token}\r\nOrigin: https://mesh.test\r\nX-Forwarded-Host: mesh.test \r\nX-Forwarded-Proto: https\r\n`, when: r => writes(r) && r.auth !== 'public'},
    {name: 'bearer, https origin on /ws, forwarded proto with a trailing space', headers: `Authorization: Bearer ${token}\r\nOrigin: https://mesh.test\r\nX-Forwarded-Host: mesh.test\r\nX-Forwarded-Proto: https \r\n`, when: r => r.pattern.startsWith('/ws/')},
    {name: 'bearer, https origin on /ws, forwarded fields', headers: `Authorization: Bearer ${token}\r\nOrigin: https://mesh.test\r\nX-Forwarded-Host: mesh.test\r\nX-Forwarded-Proto: https\r\n`, when: r => r.pattern.startsWith('/ws/')},
    {name: 'stale cookie', headers: `Cookie: mesh_auth=${'0'.repeat(64)}\r\n`, when: r => r.auth !== 'public' && r.auth !== 'signed_link'},
    {name: 'forged session token', headers: `Authorization: MeshSession ms1.${NAME}.${NONCE}.${'0'.repeat(64)}\r\n`, when: () => true},
    {name: 'dead session token', headers: `Authorization: MeshSession ${dead}\r\n`, when: r => r.auth !== 'public' && r.auth !== 'signed_link'},
    {name: 'live session token, read', headers: `Authorization: MeshSession ${live}\r\n`,
      when: r => !writes(r) && r.auth !== 'public' && r.auth !== 'signed_link' && !r.pattern.includes('pi-wakes')},
    {name: 'live session token on a write the token may not call', headers: `Authorization: MeshSession ${live}\r\n`,
      when: r => writes(r) && (r.auth === 'owner' || r.auth === 'owner_browser')},
    {name: 'bearer, foreign origin', headers: `Authorization: Bearer ${token}\r\nOrigin: http://evil.test\r\n`, when: r => writes(r) && r.auth !== 'public'},
    {name: 'bearer, foreign origin named in Connection', headers: `Authorization: Bearer ${token}\r\nOrigin: http://evil.test\r\nConnection: origin\r\n`, when: r => writes(r) && r.auth !== 'public'},
    {name: 'bearer, https origin without the proxy fields', headers: `Authorization: Bearer ${token}\r\nOrigin: https://mesh.test\r\n`, when: r => writes(r) && r.auth !== 'public'},
    {name: 'bearer on a browser-only read', headers: `Authorization: Bearer ${token}\r\n`, when: r => !writes(r) && r.auth === 'owner_browser'},
    {name: 'bearer, a method the path does not take', headers: `Authorization: Bearer ${token}\r\n`, method: 'PATCH', when: () => true},
    {name: 'no credential, a method the path does not take', headers: '', method: 'PATCH', when: () => true},
  ];
}

/** Eight requests at a time, except the account and flow routes, one at a time after the others. An admitted read
 * of such a route runs a handler that takes a store lock (the profile migration lock, the flow journal lock), and a
 * second caller that finds it taken is answered "migration-busy", "profile-publication-uncertain" or "Flow journal
 * unavailable" by design: two such requests in flight together give an answer that depends on their timing, not on
 * admission. */
async function inBatches<T extends [string, string, boolean]>(jobs: T[], each: (job: T) => Promise<void>): Promise<void> {
  const locking = (job: T): boolean => / \/api\/(?:accounts|flow)\//.test(job[1].split('\r\n', 1)[0]!);
  const concurrent = jobs.filter(job => !locking(job));
  for (let i = 0; i < concurrent.length; i += 8) await Promise.all(concurrent.slice(i, i + 8).map(each));
  for (const job of jobs.filter(locking)) await each(job);
}

type Outcome = {status: number; location?: string; allow?: string; body?: string};

/** A handler that gave up waiting for its helper process or store lock (a 2 s limit on the flow helper, the profile
 * migration lock) answers 503 with one of these texts: transient, and not what admission decides. */
const TRANSIENT = /Flow journal unavailable|migration-busy|profile-publication-uncertain/;

async function observe(where: Scratch, request: string, head: boolean): Promise<Outcome | string> {
  for (let attempt = 1; ; attempt += 1) {
    const outcome = await observeOnce(where, request, head);
    if (typeof outcome === 'string' || outcome.status !== 503 || !TRANSIENT.test(outcome.body ?? '') || attempt >= 10) return outcome;
    await new Promise(resolve => setTimeout(resolve, 300));
  }
}

async function observeOnce(where: Scratch, request: string, head: boolean): Promise<Outcome | string> {
  const {data} = await exchange(where.port, request, {quiet: 3000, first: 60000});
  try {
    const r = parseResponse(data, head);
    const field = (name: string): string | undefined => r.headers.find(([n]) => n === name)?.[1];
    const outcome: Outcome = {status: r.status};
    if (field('location') !== undefined) outcome.location = field('location');
    if (field('allow') !== undefined) outcome.allow = field('allow');
    // a refusal's text; a handler's own body is not what admission decides
    if ([400, 401, 403, 404, 405, 503].includes(r.status) && r.body.length < 200) outcome.body = r.body.toString();
    return outcome;
  } catch (error) {
    return `unparsed (${(error as Error).message}): ${JSON.stringify(data.toString('latin1').slice(0, 120))}`;
  }
}

test('mesh-web admits and refuses as auth_mw on every route', {timeout: 900_000}, async t => {
  const direct = await scratchHome('front-auth-direct-');
  const behind = await scratchHome('front-auth-behind-');
  const listing = [{name: NAME, created: 1_700_000_000.5, meta: {nonce: NONCE}}];
  const hosts: net.Server[] = [];
  let python: ChildProcess | undefined;
  let backend: ChildProcess | undefined;
  let front: Front | undefined;
  try {
    for (const where of [direct, behind])
      hosts.push(await fakePtyHost(path.join(where.env.XDG_RUNTIME_DIR!, 'session-mesh', 'ptyhost.sock'), () => listing));
    const started = await runServer(direct);
    python = started.child;
    assert.equal(started.result.listened, true, started.result.output);
    const token = fs.readFileSync(path.join(direct.confDir, 'token'), 'utf8').trim();
    fs.mkdirSync(behind.confDir, {recursive: true, mode: 0o700});
    fs.writeFileSync(path.join(behind.confDir, 'token'), token + '\n', {mode: 0o600});
    backend = await startBackendPython(behind);
    front = await startFront(behind.env, behind.port);

    const failures: string[] = [];
    let compared = 0;
    const pythonSaid = new Map<string, Outcome | string>();
    const run = async (label: string, request: string, head: boolean): Promise<void> => {
      const [expected, actual] = await Promise.all([observe(direct, request, head), observe(behind, request, head)]);
      pythonSaid.set(label, expected);
      compared += 1;
      try { assert.deepEqual(actual, expected); }
      catch { failures.push(`${label}:\n  python ${JSON.stringify(expected)}\n  front  ${JSON.stringify(actual)}`); }
    };
    const jobs: [string, string, boolean][] = [];
    for (const route of routes) {
      for (const v of variants(token)) {
        if (!v.when(route)) continue;
        const method = v.method ?? route.method;
        const body = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) ? 'Content-Length: 0\r\n' : '';
        jobs.push([`${method} ${sample(route.pattern)} (${route.auth}), ${v.name}`,
          `${method} ${sample(route.pattern)} HTTP/1.1\r\nHost: mesh.test\r\n${v.headers}${body}Connection: close\r\n\r\n`,
          method === 'HEAD']);
      }
    }
    // paths no route has, and targets the two read alike
    for (const [label, target] of [['unknown api path', '/api/nothing'], ['unknown page', '/nothing'],
      ['encoded path', '/api/se%73sions'], ['encoded slash', '/api%2Fsessions'], ['query', '/api/sessions?x=%zz'],
      ['dot segment under static', '/static/../server.py']] as const) {
      for (const headers of ['', `Authorization: Bearer ${token}\r\n`])
        jobs.push([`${label} ${headers ? 'bearer' : 'none'}`, `GET ${target} HTTP/1.1\r\nHost: mesh.test\r\n${headers}Connection: close\r\n\r\n`, false]);
    // a Host with a trailing blank, as each reads it
    for (const [label, target] of [['host with a trailing space', '/api/sessions'], ['host with a trailing space, page', '/']] as const)
      jobs.push([label, `GET ${target} HTTP/1.1\r\nHost: mesh.test \r\nAuthorization: Bearer ${token}\r\nConnection: close\r\n\r\n`, false]);
    }
    await inBatches(jobs, ([l, r, h]) => run(l, r, h));
    t.diagnostic(`${compared} requests compared`);
    assert.deepEqual(failures, [], failures.join('\n'));

    await t.test('without its backend, the installed front still agrees with auth_mw on every route', async () => {
      await stopServer(backend!);
      backend = undefined;
      const wrong: string[] = [];
      const check = async ([label, request, head]: [string, string, boolean]): Promise<void> => {
        const alone = await observe(behind, request, head);
        const python = pythonSaid.get(label);
        if (typeof alone === 'string' || alone.status === 502) {
          wrong.push(`${label}: expected a local response, got ${JSON.stringify(alone)}`);
          return;
        }
        try { assert.deepEqual(alone, python); }
        catch { wrong.push(`${label}: front alone ${JSON.stringify(alone)}, python ${JSON.stringify(python)}`); }
      };
      await inBatches(jobs, check);
      assert.deepEqual(wrong, [], wrong.join('\n'));
      t.diagnostic(`without the backend: ${jobs.length} local responses compared`);

      const dictation = routes.filter(({pattern}) => /^\/api\/transcribe(?:\/|$)/.test(pattern));
      assert.equal(dictation.length, 6);
      for (const {method, pattern} of dictation) {
        const request = `${method} ${sample(pattern)} HTTP/1.1\r\nHost: mesh.test\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`;
        const answer = await observe(behind, request, false);
        assert.equal(typeof answer === 'string' ? answer : answer.status, 401, `${method} ${pattern} requires owner authentication`);
      }
    });

    await t.test('the PTY host gone: a session token gets 503 from both', async () => {
      for (const host of hosts) await new Promise<void>(resolve => host.close(() => resolve()));
      const live = sessionToken(token, NAME, NONCE);
      const request = `GET /api/board/@self HTTP/1.1\r\nHost: mesh.test\r\nAuthorization: MeshSession ${live}\r\nConnection: close\r\n\r\n`;
      // the backend is stopped: this 503 is the front's own
      const [expected, actual] = await Promise.all([observe(direct, request, false), observe(behind, request, false)]);
      assert.equal((expected as Outcome).status, 503);
      assert.deepEqual(actual, expected);
    });
  } finally {
    await front?.stop();
    if (backend) await stopServer(backend);
    if (python) await stopServer(python);
    for (const host of hosts) host.close();
    removeScratch(direct.scratch);
    removeScratch(behind.scratch);
  }
});
