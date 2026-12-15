// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// An approved OpenCode account switch run by the front (ocaml/web/lifecycle/session_opencode_effects.ml, with
// session_relaunch.ml and session_action_effects.ml) against mesh-web itself (MESH_WEB_CMD), and the owner's recovery of a fence that
// holds an OpenCode checkpoint. The front is the test server with every native group
// (ocaml/web/lifecycle/test/front_all_web.exe), with no backend behind it.
//
// Each side has its own home, configuration directory, request store and real native PTY host, two OpenCode 2
// profiles (oc-a, oc-b) and the same sessions, launched by POST /api/new under oc-a. The `opencode` program is a fake
// (a node script named opencode, whose process takes that name): it records its conversation in its profile's store
// (XDG_DATA_HOME/opencode/opencode.db, the session_v2 table), answers the live route socket the launch line names
// (MESH_OPENCODE_ROUTE_SOCKET) with that conversation, idle, and, started by a switch, sends the composer's report to
// the socket the switch names (MESH_OPENCODE_RESUME_SOCKET). The helper is the real mesh-platform behind a wrapper
// that answers `accounts carry-opencode` itself (the real transfer drives `opencode serve`): it checks the private
// storage the server made for it, records the carried conversation in the target profile's store and answers the
// lineage receipt; with a stall file present it holds the last lineage checkpoint (`_save_opencode_epoch`), the step
// after the target's verified start.
//
// Every answer must be equal byte for byte on both sides, but for the headers each server writes for itself and for
// what differs by side (request ids, claim nonces, times, the home folder). Then: the carry's requests, the agents'
// launches (the target resumed in its profile, the source gone first), the profiles' stores, the server's ambient
// credentials absent from the switched agent, the fence evidence and the scratch runtime removed. Last, a server killed
// while the target is verified and its checkpoint written: execution_unknown, the checkpoint refusing an abandon
// while its process lives, and the owner's release repairing it.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {isolatedPtyCase} from './helpers/isolated-pty-case.ts';
import {removeScratch, REPO, scratchHome} from './mesh-server-lib.ts';
import {request as hostRequest, waitFor} from './ptyhost-wire-lib.ts';
import {HOST, normalise, Side, type Normal} from './web-front-sides-lib.ts';
import {exchange, parseResponse, sleep} from './web-front-lib.ts';

const PLATFORM = process.env.MESH_MESH_PLATFORM_CMD
  || path.join(REPO, 'ocaml', '_build', 'default', 'platform', 'cli', 'mesh_platform_main.exe');
const REQUEST = '/api/session-actions/@self/request';
const actions = (id: string, what: string): string => `/api/session-actions/${id}/${what}`;
const PROFILES = ['oc-a', 'oc-b'];
const ROLES = ['config', 'data', 'state', 'cache'];

/** The fake opencode: launches in ``log`` (opencode|XDG_DATA_HOME|session|arguments|token|overlap|ambient), its pid
 * in ``log.<session>``, the composer's reports in ``log.reports``. */
const fakeOpencode = (log: string): string => `#!${process.execPath}
const fs = require('node:fs'), net = require('node:net'), path = require('node:path'), crypto = require('node:crypto');
const args = process.argv.slice(2);
if (args.length === 1 && args[0] === '--version') { console.log('2.4.2'); process.exit(0); }
if (args[0] === 'api') { console.log(JSON.stringify([{info: {mcp: {servers: {}}}}])); process.exit(0); }
process.title = 'opencode';
const name = process.env.MESH_SESSION || '';
const at = args.findIndex(a => a === '--session' || a === '-s');
const sid = at >= 0 ? args[at + 1]
  : 'ses_' + crypto.createHash('sha256').update('fresh:' + name).digest('hex').slice(0, 20);
const pids = ${JSON.stringify(log)} + '.' + name;
let overlap = 'no';
try { process.kill(Number(fs.readFileSync(pids, 'utf8')), 0); overlap = 'yes'; } catch {}
fs.writeFileSync(pids, String(process.pid));
const data = process.env.XDG_DATA_HOME;
const {DatabaseSync} = require('node:sqlite');
fs.mkdirSync(path.join(data, 'opencode'), {recursive: true, mode: 0o700});
const db = new DatabaseSync(path.join(data, 'opencode', 'opencode.db'));
// two sessions of one profile start together on its store: wait for the other's write instead of failing on it
db.exec('PRAGMA busy_timeout = 10000');
db.exec('CREATE TABLE IF NOT EXISTS session_v2 (id TEXT PRIMARY KEY, directory TEXT, parent_id TEXT, ' +
  'time_archived INTEGER, time_updated INTEGER, time_busy INTEGER, time_idle INTEGER)');
db.prepare('INSERT OR IGNORE INTO session_v2 (id, directory, time_updated) VALUES (?, ?, ?)').run(sid, process.cwd(), Date.now());
db.close();
const ambient = ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'OPENCODE_DB', 'OPENCODE_CONFIG'].filter(k => process.env[k] !== undefined);
fs.appendFileSync(${JSON.stringify(log)}, ['opencode', data, name, args.join(' '), process.env.MESH_SESSION_TOKEN ? 't' : '',
  overlap, ambient.join(',')].join('|') + '\\n');
const route = process.env.MESH_OPENCODE_ROUTE_SOCKET;
if (route) {
  fs.rmSync(route, {force: true});
  net.createServer(c => c.end(JSON.stringify({session: sid, activity: 'idle'}) + '\\n')).listen(route);
}
const resume = process.env.MESH_OPENCODE_RESUME_SOCKET;
if (resume) {
  const c = net.createConnection(resume, () => c.write(JSON.stringify({
    operation: process.env.MESH_OPENCODE_RESUME_OPERATION, session: process.env.MESH_OPENCODE_RESUME_SESSION}) + '\\n'));
  let got = '';
  c.on('data', d => { got += d; });
  c.on('error', () => {});
  c.on('close', () => fs.appendFileSync(${JSON.stringify(log)} + '.reports', name + '|' + sid + '|' + JSON.stringify(got) + '\\n'));
}
setInterval(() => {}, 60000);
`;

/** The helper's wrapper: carry-opencode answered here, opencode-checkpoint held while ``stall`` exists, the rest real. */
const fakeCarry = (record: string, stall: string): string => `
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const {spawnSync} = require('node:child_process');
const args = process.argv.slice(3);
const input = fs.readFileSync(0, 'utf8');
if (args[1] === 'opencode-checkpoint') {
  const request = JSON.parse(input);
  const parent = process.ppid;
  if ('from_profile' in request) while (fs.existsSync(${JSON.stringify(stall)})) {
    if (process.ppid !== parent) process.exit(1);   // the server killed: never save after it
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  }
  const real = spawnSync(process.argv[2], args, {input, encoding: 'utf8'});
  process.stdout.write(real.stdout); process.stderr.write(real.stderr); process.exit(real.status ?? 1);
}
const request = JSON.parse(input);
const mode = p => { try { const s = fs.lstatSync(p); return (s.isDirectory() ? 'dir ' : s.isSymbolicLink() ? 'link ' : 'other ') + (s.mode & 0o777).toString(8); } catch { return 'missing'; } };
const runtime = path.dirname(request.source_runtime);
const registry = JSON.parse(fs.readFileSync(path.join(path.dirname(args[2]), 'backend-profiles.json'), 'utf8'));
const target = registry.profiles.find(p => p.backend === 'opencode-v2' && p.id === request.to_account);
const nativeId = 'ses_' + crypto.createHash('sha256').update(request.conversation + '>' + request.to_account).digest('hex').slice(0, 24);
const {DatabaseSync} = require('node:sqlite');
fs.mkdirSync(path.join(target.roots.data, 'opencode'), {recursive: true, mode: 0o700});
const db = new DatabaseSync(path.join(target.roots.data, 'opencode', 'opencode.db'));
db.exec('PRAGMA busy_timeout = 10000');
db.exec('CREATE TABLE IF NOT EXISTS session_v2 (id TEXT PRIMARY KEY, directory TEXT, parent_id TEXT, ' +
  'time_archived INTEGER, time_updated INTEGER, time_busy INTEGER, time_idle INTEGER)');
db.prepare('INSERT OR IGNORE INTO session_v2 (id, directory, time_updated) VALUES (?, ?, ?)').run(nativeId, request.workspace, Date.now());
db.close();
fs.appendFileSync(${JSON.stringify(record)}, JSON.stringify({args, request, storage: {
  runtime: mode(runtime), source: mode(request.source_runtime), target: mode(request.target_runtime),
  receipts: mode(request.receipt_directory), runtimeName: path.basename(runtime).replace(/[^-]*$/, '')}}) + '\\n');
console.log(JSON.stringify({lineage: {logical_id: request.logical_id, epoch: request.epoch,
  source_profile: request.from_account, target_profile: request.to_account, parent_native_id: request.conversation,
  native_id: nativeId}}));
`;

function sessionToken(master: string, name: string, n: string): string {
  const key = crypto.createHmac('sha256', master).update('session-mesh/session-token/v1').digest();
  const mac = crypto.createHmac('sha256', key).update(`ms1\0${name}\0${n}`).digest('hex');
  return `ms1.${name}.${n}.${mac}`;
}

type Fixture = {side: Side; bin: string; log: string; carries: string; stall: string; nonces: Map<string, string>;
  ids: string[]};

function credentials(f: Fixture, auth: string): string {
  const token = f.side.token;
  const nonce = f.nonces.get(auth);
  if (nonce) return `Authorization: MeshSession ${sessionToken(token, auth, nonce)}\r\n`;
  const cookie = crypto.createHmac('sha256', token).update('session-mesh').digest('hex');
  switch (auth) {
    case 'bearer': return `Authorization: Bearer ${token}\r\n`;
    case 'cookie-origin': return `Cookie: mesh_auth=${cookie}\r\nOrigin: http://${HOST}\r\n`;
    default: throw new Error(`unknown auth ${auth}`);
  }
}

function http(f: Fixture, method: string, target: string, auth: string, body?: string): Buffer {
  const payload = Buffer.from(body ?? '', 'utf8');
  return Buffer.concat([Buffer.from(`${method} ${target} HTTP/1.1\r\nHost: ${HOST}\r\n${credentials(f, auth)}` +
    (body === undefined ? '' : 'Content-Type: application/json\r\n') +
    `Content-Length: ${payload.length}\r\nConnection: close\r\n\r\n`, 'latin1'), payload]);
}

/** One exchange; a decision answers once its execution ended, which can take long on a loaded machine. */
async function send(f: Fixture, raw: Buffer): Promise<Normal> {
  const {data} = await exchange(f.side.where.port, raw, {quiet: 8000, first: 180_000});
  return normalise(parseResponse(data, false));
}

/** What differs by side, replaced by a name in the raw text: the rest is compared byte for byte. */
function mask(f: Fixture, answer: Normal): Normal {
  let body = answer.body.split(f.side.where.home).join('<home>');
  body = body.replace(/"id": "([A-Za-z0-9_-]{16,64})"/g, (whole, id: string) => {
    if (id.startsWith('ses_')) return whole;
    if (!f.ids.includes(id)) f.ids.push(id);
    return '"id": "<request>"';
  });
  body = body.replace(/"claim_nonce": "[^"]*"/g, '"claim_nonce": "<claim>"');
  body = body.replace(/"(created_at|lease_expires_at|created)": (-?[0-9][0-9.eE+-]*)/g, (_whole, key: string) =>
    `"${key}": "<time>"`);
  const headers = answer.headers.filter(([name]) => name !== 'content-length');
  return {...answer, headers, body};
}

const launchesIn = (log: string): string[][] => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '').split('\n')
  .filter(Boolean).map(line => line.split('|'));
const linesOf = (file: string): string[] => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '').split('\n').filter(Boolean);
const fencePath = (f: Fixture, id: string): string =>
  path.join(f.side.where.confDir, 'switch-fences', `${crypto.createHash('sha256').update(id).digest('hex')}.json`);
const profileRoot = (f: Fixture, profile: string, role: string): string =>
  path.join(fs.realpathSync(f.side.where.home), 'profiles', profile, role);

/** The conversations of a profile's store. */
function storeOf(f: Fixture, profile: string): string[] {
  const file = path.join(profileRoot(f, profile, 'data'), 'opencode', 'opencode.db');
  if (!fs.existsSync(file)) return [];
  const db = new DatabaseSync(file, {readOnly: true});
  try { return (db.prepare('SELECT id FROM session_v2 ORDER BY id').all() as {id: string}[]).map(r => r.id); } finally { db.close(); }
}

/** The live processes named opencode of session ``session`` whose XDG_DATA_HOME is ``data``. */
function agentsIn(session: string, data: string): number[] {
  const found: number[] = [];
  for (const entry of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      if (fs.readFileSync(`/proc/${entry}/comm`, 'utf8').trim() !== 'opencode') continue;
      const stat = fs.readFileSync(`/proc/${entry}/stat`, 'utf8');
      if (stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) === 'Z') continue;
      const environ = fs.readFileSync(`/proc/${entry}/environ`, 'utf8').split('\0');
      if (environ.includes(`XDG_DATA_HOME=${data}`) && environ.includes(`MESH_SESSION=${session}`)) found.push(Number(entry));
    } catch { /* gone meanwhile, or not ours */ }
  }
  return found;
}

test('the front runs an approved OpenCode account switch and repairs its checkpoint as mesh-web does', {
  timeout: 600_000, skip: process.platform === 'linux' ? false : 'OpenCode switching is Linux only'},
  async t => isolatedPtyCase(import.meta.filename, t.name, 600_000, async () => {
  assert.ok(fs.existsSync(PLATFORM), `mesh-platform is required: ${PLATFORM}`);
  const fixtures: Fixture[] = [];
  for (const label of ['mesh-web', 'front']) {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), `front-oc-bin-${label}-`));
    const log = path.join(bin, 'launches.log');
    const carries = path.join(bin, 'carries.jsonl');
    const stall = path.join(bin, 'stall');
    fs.writeFileSync(path.join(bin, 'opencode'), fakeOpencode(log), {mode: 0o700});
    fs.writeFileSync(path.join(bin, 'carry.cjs'), fakeCarry(carries, stall), {mode: 0o600});
    const helper = path.join(bin, 'mesh-platform');
    fs.writeFileSync(helper, ['#!/bin/sh', 'case "$1 $2" in',
      `"accounts carry-opencode"|"accounts opencode-checkpoint") exec '${process.execPath}' '${path.join(bin, 'carry.cjs')}' '${PLATFORM}' "$@";;`,
      'esac', `exec '${PLATFORM}' "$@"`, ''].join('\n'), {mode: 0o700});
    const PATH = `${bin}:${process.env.PATH}`;
    const where = await scratchHome(`front-oc-${label}-`, {MESH_MESH_PLATFORM_CMD: helper, PATH, SHELL: '/bin/sh',
      // the server's ambient credentials and store, which neither the preflight nor a switched agent may use
      OPENAI_API_KEY: 'sk-ambient', OPENCODE_DB: '/nonexistent/ambient.db'});
    fixtures.push({side: new Side(label, where, label === 'mesh-web' ? 'MESH_WEB_CMD' : undefined), bin, log, carries, stall, nonces: new Map(), ids: []});
  }
  const [web, front] = fixtures.map(f => f.side) as [Side, Side];
  let compared = 0;
  const statuses: [string, number][] = [];
  const states: [string, string][] = [];
  const failures: string[] = [];
  const both = async (name: string, method: string, target: string | ((f: Fixture) => string), auth: string,
    body?: string | ((f: Fixture) => string)): Promise<{raw: Normal[]; masked: Normal[]}> => {
    const raw: Normal[] = [], masked: Normal[] = [];
    for (const f of fixtures) {
      const answer = await send(f, http(f, method, typeof target === 'string' ? target : target(f), auth,
        typeof body === 'function' ? body(f) : body));
      raw.push(answer);
      masked.push(mask(f, answer));
    }
    compared += 1;
    statuses.push([name, masked[0]!.status]);
    const state = /^\{"request": \{.*"state": "([a-z_]+)"/.exec(masked[0]!.body)?.[1];
    if (state && /^(decide|the killed)/.test(name)) states.push([name, state]);
    if (process.env.REQ_DEBUG) console.log(name, JSON.stringify(masked[0]).slice(0, 1500), '\n  front:', JSON.stringify(masked[1]).slice(0, 1500));
    try { assert.deepEqual(masked[1], masked[0]); } catch {
      failures.push(`${name}:\n  mesh-web ${JSON.stringify(masked[0])}\n  front  ${JSON.stringify(masked[1])}`);
    }
    return {raw, masked};
  };
  const asked = new Map<string, string[]>();
  const ask = async (name: string, session: string, body: object): Promise<boolean> => {
    const {raw} = await both(`ask ${name}`, 'POST', REQUEST, session, JSON.stringify(body));
    asked.set(name, raw.map(r => r.status === 202 ? (JSON.parse(r.body) as {request: {id: string}}).request.id : ''));
    return raw[0]!.status === 202;
  };
  const idOf = (name: string) => (f: Fixture): string => asked.get(name)![fixtures.indexOf(f)]!;
  const claims = new Map<string, string[]>();
  const claim = async (name: string): Promise<void> => {
    const {raw} = await both(`claim ${name}`, 'POST', f => actions(idOf(name)(f), 'claim'), 'cookie-origin',
      JSON.stringify({tab_nonce: 'e'.repeat(32)}));
    claims.set(name, raw.map(r => r.status === 200 ? (JSON.parse(r.body) as {claim_nonce: string}).claim_nonce : ''));
  };
  const decide = (step: string, name: string) => both(step, 'POST', f => actions(idOf(name)(f), 'decision'),
    'cookie-origin', f => JSON.stringify({approve: true, claim_nonce: claims.get(name)![fixtures.indexOf(f)]}));
  const launches = (f: Fixture, session: string): string[][] => launchesIn(f.log).filter(l => l[2] === session);
  /** The fakes' launches of ``session`` from the ``from``-th on, as compared between the sides. */
  const launchShape = (f: Fixture, session: string, from: number): string[][] =>
    launches(f, session).slice(from).map(([agent, data, name, args, token, overlap, ambient]) => [agent!,
      data!.split(fs.realpathSync(f.side.where.home)).join('<home>'), name!, args!, token!, overlap!, ambient!]);
  const pidOf = (f: Fixture, session: string): number => Number(fs.readFileSync(`${f.log}.${session}`, 'utf8').trim());
  /** On each side, ``session``'s fake started ``count`` times, alone on its profile's store, listed with its
   * conversation (read on its route). */
  const settled = async (session: string, profile: string, count: (f: Fixture) => number): Promise<void> => {
    for (const f of fixtures) {
      await waitFor(`${f.side.label}: ${session} started ${count(f)} times under ${profile} and listed`, 30000, async () => {
        if (launches(f, session).length !== count(f)) return false;
        if (agentsIn(session, profileRoot(f, profile, 'data')).join() !== String(pidOf(f, session))) return false;
        const control = await f.side.send(http(f, 'GET', `${REQUEST}?view=control`, session));
        return control.status === 200 && JSON.parse(control.body).control.state !== null;
      });
    }
  };

  try {
    for (const f of fixtures) {
      const side = f.side;
      fs.chmodSync(side.where.home, 0o700);
      fs.mkdirSync(side.where.confDir, {recursive: true, mode: 0o700});
      fs.mkdirSync(path.join(side.where.home, 'work'), {mode: 0o700});
      const profiles = PROFILES.map(id => {
        const roots = Object.fromEntries(ROLES.map(role => {
          fs.mkdirSync(profileRoot(f, id, role), {recursive: true, mode: 0o700});
          return [role, profileRoot(f, id, role)];
        }));
        return {backend: 'opencode-v2', id, label: id.toUpperCase(), enabled: true, roots};
      });
      fs.chmodSync(path.join(side.where.home, 'profiles'), 0o700);
      fs.writeFileSync(path.join(side.where.confDir, 'backend-profiles.json'), JSON.stringify({version: 1, profiles}),
        {mode: 0o600});
      // the shells' ambient credentials and store: the launch line removes them
      await side.startHost({OPENAI_API_KEY: 'sk-shell', OPENCODE_DB: '/nonexistent/shell.db'});
    }
    // one token for both servers: the requests built for one side are the other's too
    web.writeToken();
    fs.writeFileSync(path.join(front.where.confDir, 'token'), web.token + '\n', {mode: 0o600});
    fs.writeFileSync(path.join(front.where.confDir, 'cookie-generation'), '0\n', {mode: 0o600});
    await web.startServerOnAvailablePort();
    await front.startServerOnAvailablePort();
    front.token = web.token;

    // the sessions, launched by the owner: oc1 and oc3 under oc-a, oc2 under oc-b
    for (const [name, account] of [['oc1', 'oc-a'], ['oc2', 'oc-b'], ['oc3', 'oc-a']] as const) {
      await both(`new ${name}`, 'POST', '/api/new', 'cookie-origin', f => JSON.stringify({preset: 'opencode', name,
        cwd: path.join(f.side.where.home, 'work'), account}));
    }
    const created = new Map<Fixture, Map<string, number>>();
    for (const f of fixtures) {
      const listed = await hostRequest(f.side.socket, {op: 'list'}) as {name: string; created: number; meta: {nonce: string}}[];
      for (const item of listed) f.nonces.set(item.name, item.meta.nonce);
      created.set(f, new Map(listed.map(item => [item.name, item.created])));
    }
    await settled('oc1', 'oc-a', () => 1);
    await settled('oc2', 'oc-b', () => 1);
    await settled('oc3', 'oc-a', () => 1);
    await both('control oc1', 'GET', `${REQUEST}?view=control`, 'oc1');
    /** Stopped, and its agent gone: a switch's check sees every live OpenCode of the user, and the host answers the
     * kill before its agent has exited. */
    const kill = async (name: string, profile: string) => {
      await both(`kill ${name}`, 'POST', `/api/kill/${name}`, 'cookie-origin',
        f => JSON.stringify({created: created.get(f)!.get(name)}));
      for (const f of fixtures)
        await waitFor(`${f.side.label}: the agent of ${name} gone`, 30000, () => agentsIn(name, profileRoot(f, profile, 'data')).length === 0);
    };
    /** Asked, claimed and decided: each side's request after the decision. */
    const run = async (name: string, session: string, account: string) => {
      assert.ok(await ask(name, session, {action: 'switch_account', account}), `${name} asked`);
      await claim(name);
      const {raw} = await decide(`decide ${name}`, name);
      return raw.map(r => (JSON.parse(r.body) as {request: {state: string; result: Record<string, unknown>}}).request);
    };
    const pids = (session: string): number[] => fixtures.map(f => pidOf(f, session));

    // the target profile in use by another OpenCode (oc2): refused before anything is stopped
    const before = pids('oc1');
    for (const o of await run('switch oc1 to oc-b, target in use', 'oc1', 'oc-b'))
      assert.deepEqual([o.state, o.result], ['failed', {error: 'The target OpenCode profile is in use; nothing was stopped'}]);
    assert.deepEqual(pids('oc1'), before, 'oc1 not stopped');
    await kill('oc2', 'oc-b');

    // the source profile still written by another OpenCode (oc3) once oc1 stopped: the carry refuses, nothing is
    // carried, and the conversation resumes under oc-a in the same terminal
    for (const o of await run('switch oc1 to oc-b, source in use', 'oc1', 'oc-b')) {
      assert.equal(o.state, 'failed');
      assert.deepEqual([o.result.code, o.result.rolled_back, o.result.target_copy_remains],
        ['opencode-profile-busy', true, false], JSON.stringify(o));
    }
    await settled('oc1', 'oc-a', () => 2);
    await kill('oc3', 'oc-a');

    // the transfer's receipts folder planted as a link: refused after the stop (nothing carried, nothing written
    // through the link), and the conversation resumes under oc-a
    for (const f of fixtures) {
      fs.mkdirSync(path.join(f.side.where.home, 'elsewhere'), {mode: 0o700});
      fs.symlinkSync(path.join(f.side.where.home, 'elsewhere'), path.join(f.side.where.confDir, 'opencode-transfer-receipts'));
    }
    for (const o of await run('switch oc1 to oc-b, receipts linked', 'oc1', 'oc-b')) {
      assert.equal(o.state, 'failed');
      assert.deepEqual([o.result.code, o.result.rolled_back], ['opencode-transfer-preflight', true], JSON.stringify(o));
    }
    await settled('oc1', 'oc-a', () => 3);
    for (const f of fixtures) {
      assert.deepEqual(linesOf(f.carries), [], `${f.side.label}: nothing carried yet`);
      assert.deepEqual(fs.readdirSync(path.join(f.side.where.home, 'elsewhere')), [], `${f.side.label}: nothing written through the link`);
      fs.unlinkSync(path.join(f.side.where.confDir, 'opencode-transfer-receipts'));
    }

    // an approved switch: the route checked at the bound stop, the conversation carried into oc-b's store through a
    // private runtime, the agent resumed there and verified by its report, the lineage recorded, the fence forgotten
    const conversation = `ses_${crypto.createHash('sha256').update('fresh:oc1').digest('hex').slice(0, 20)}`;
    for (const o of await run('switch oc1 to oc-b', 'oc1', 'oc-b')) assert.equal(o.state, 'completed', JSON.stringify(o));
    await settled('oc1', 'oc-b', () => 4);
    const carried = fixtures.map(f => linesOf(f.carries).map(line => JSON.parse(line) as {args: string[];
      request: Record<string, unknown>; storage: Record<string, string>}));
    for (const [i, f] of fixtures.entries()) {
      assert.equal(carried[i]!.length, 1, `${f.side.label}: one carry`);
      const {args, request, storage} = carried[i]![0]!;
      assert.deepEqual(args, ['accounts', 'carry-opencode', path.join(f.side.where.confDir, 'accounts.json')]);
      assert.deepEqual(storage, {runtime: 'dir 700', source: 'dir 700', target: 'dir 700', receipts: 'dir 700',
        runtimeName: 'mesh-opencode-transfer-'}, `${f.side.label}: the transfer's private storage`);
      assert.ok(!fs.existsSync(path.dirname(request.source_runtime as string)), `${f.side.label}: the runtime removed`);
      assert.equal(request.receipt_directory, path.join(f.side.where.confDir, 'opencode-transfer-receipts'));
      assert.equal(request.operation_id, crypto.createHash('sha256').update(idOf('switch oc1 to oc-b')(f)).digest('hex'));
      for (const key of ['logical_id', 'source_revision', 'target_revision']) assert.match(String(request[key]), /^[0-9a-f]{64}$/);
    }
    const shape = (f: Fixture, request: Record<string, unknown>) => Object.fromEntries(Object.entries(request)
      // by side: the scratch paths, and the digests of the request id, of the terminal's receipt and of the roots
      .filter(([key]) => !['source_runtime', 'target_runtime', 'operation_id', 'logical_id', 'source_revision',
        'target_revision'].includes(key))
      .map(([key, value]) => [key, typeof value === 'string' ? value.split(fs.realpathSync(f.side.where.home)).join('<home>')
        .split(f.side.where.home).join('<home>').split(f.bin).join('<bin>') : value]));
    assert.deepEqual(shape(fixtures[1]!, carried[1]![0]!.request), shape(fixtures[0]!, carried[0]![0]!.request), 'the carry requests');
    const carriedId = `ses_${crypto.createHash('sha256').update(`${conversation}>oc-b`).digest('hex').slice(0, 24)}`;
    for (const f of fixtures) {
      assert.ok(storeOf(f, 'oc-b').includes(carriedId), `${f.side.label}: the conversation carried into oc-b's store`);
      assert.ok(!fs.existsSync(fencePath(f, idOf('switch oc1 to oc-b')(f))), `${f.side.label}: the fence evidence forgotten`);
      assert.ok(!fs.existsSync(fencePath(f, idOf('switch oc1 to oc-b')(f)).replace(/\.json$/, '.checkpoint')),
        `${f.side.label}: the checkpoint forgotten`);
      const lineage = fs.lstatSync(path.join(f.side.where.confDir, 'opencode-lineage'));
      assert.ok(lineage.isDirectory() && (lineage.mode & 0o077) === 0, `${f.side.label}: the lineage, private`);
      assert.deepEqual(linesOf(`${f.log}.reports`), [`oc1|${carriedId}|"ok\\n"`], `${f.side.label}: the report acknowledged`);
    }
    assert.deepEqual(launchShape(fixtures[1]!, 'oc1', 0), launchShape(fixtures[0]!, 'oc1', 0), 'the launches of oc1');
    for (const [agent, data, , args, token, overlap, ambient] of launchShape(fixtures[1]!, 'oc1', 0)) {
      assert.deepEqual([agent, token, overlap, ambient], ['opencode', 't', 'no', ''], 'one agent at a time, no ambient credential');
      assert.ok(data === '<home>/profiles/oc-a/data' || (data === '<home>/profiles/oc-b/data' && args === `--standalone --session ${carriedId}`));
    }

    // a server killed while it saves the lineage of the verified target, its checkpoint written: execution_unknown;
    // abandoning the checkpoint is refused while its process lives, the release repairs it and releases the fence
    await ask('switch oc1 to oc-a', 'oc1', {action: 'switch_account', account: 'oc-a'});
    await claim('switch oc1 to oc-a');
    for (const f of fixtures) fs.writeFileSync(f.stall, '');
    const switching = fixtures.map(f => send(f, http(f, 'POST', actions(idOf('switch oc1 to oc-a')(f), 'decision'),
      'cookie-origin', JSON.stringify({approve: true, claim_nonce: claims.get('switch oc1 to oc-a')![fixtures.indexOf(f)]})))
      .catch(() => null));
    const checkpoint = (f: Fixture): string => fencePath(f, idOf('switch oc1 to oc-a')(f)).replace(/\.json$/, '.checkpoint');
    // each server killed as soon as its own checkpoint exists, well within the 10 s its stalled helper call may last
    await Promise.all(fixtures.map(async f => {
      await waitFor(`${f.side.label}: the checkpoint written`, 60000, () => fs.existsSync(checkpoint(f)));
      await sleep(500);
      await f.side.killServer();
    }));
    await Promise.all(switching);
    for (const f of fixtures) fs.rmSync(f.stall);
    await web.startServerOnAvailablePort();
    await front.startServerOnAvailablePort();
    front.token = web.token;
    // the switch changed oc1's incarnation: the owner's decision reads the request again
    await decide('the killed switch, decided again', 'switch oc1 to oc-a');
    const recover = (step: string, body: string) =>
      both(step, 'POST', f => actions(idOf('switch oc1 to oc-a')(f), 'recover-fence'), 'bearer', body);
    await recover('abandon the live checkpoint', '{"action":"abandon_opencode_checkpoint"}');
    for (const f of fixtures) assert.ok(fs.existsSync(checkpoint(f)), `${f.side.label}: the checkpoint kept`);
    await recover('repair the checkpoint', '{"action":"release_fence"}');
    await recover('repair the checkpoint again', '{"action":"release_fence"}');
    for (const f of fixtures) {
      assert.ok(!fs.existsSync(checkpoint(f)), `${f.side.label}: the checkpoint removed`);
      assert.ok(!fs.existsSync(fencePath(f, idOf('switch oc1 to oc-a')(f))), `${f.side.label}: the fence evidence removed`);
    }
    await settled('oc1', 'oc-a', () => 5);
    assert.deepEqual(launchShape(fixtures[1]!, 'oc1', 4), launchShape(fixtures[0]!, 'oc1', 4), 'the killed switch\'s launch');
    const back = `ses_${crypto.createHash('sha256').update(`${carriedId}>oc-a`).digest('hex').slice(0, 24)}`;
    assert.deepEqual(launchShape(fixtures[1]!, 'oc1', 4)[0]!.slice(1, 4), ['<home>/profiles/oc-a/data', 'oc1',
      `--standalone --session ${back}`], 'the carried conversation resumed under oc-a');
    for (const f of fixtures) assert.equal(linesOf(`${f.log}.reports`)[1], `oc1|${back}|"ok\\n"`, `${f.side.label}: acknowledged`);

    for (const f of fixtures) {
      if (process.env.REQ_DEBUG) console.log(f.side.label, launchesIn(f.log), linesOf(`${f.log}.reports`));
      assert.doesNotMatch(f.side.output(), /handler failed|Traceback/, `${f.side.label}: a handler failed`);
    }
    if (process.env.REQ_STATUSES) console.log(JSON.stringify(Object.fromEntries(statuses)), JSON.stringify(Object.fromEntries(states)));
    assert.deepEqual(failures, [], `${failures.length} of ${compared} answers differ:\n${failures.join('\n')}`);
    const steps = (name: string, ...codes: number[]) => ['ask', 'claim', 'decide'].map((step, i) => [`${step} ${name}`, codes[i]]);
    assert.deepEqual(Object.fromEntries(statuses), Object.fromEntries([
      ['new oc1', 200], ['new oc2', 200], ['new oc3', 200], ['control oc1', 200],
      ...steps('switch oc1 to oc-b, target in use', 202, 200, 200), ['kill oc2', 200],
      ...steps('switch oc1 to oc-b, source in use', 202, 200, 200), ['kill oc3', 200],
      ...steps('switch oc1 to oc-b, receipts linked', 202, 200, 200),
      ...steps('switch oc1 to oc-b', 202, 200, 200), ...steps('switch oc1 to oc-a', 202, 200).slice(0, 2),
      ['the killed switch, decided again', 200], ['abandon the live checkpoint', 409], ['repair the checkpoint', 200],
      ['repair the checkpoint again', 404]]), 'the statuses');
    assert.deepEqual(Object.fromEntries(states), {
      'decide switch oc1 to oc-b, target in use': 'failed', 'decide switch oc1 to oc-b, source in use': 'failed',
      'decide switch oc1 to oc-b, receipts linked': 'failed', 'decide switch oc1 to oc-b': 'completed',
      'the killed switch, decided again': 'execution_unknown'}, 'the requests\' states');
  } finally {
    for (const f of fixtures) {
      if (process.env.REQ_DEBUG) console.log(`--- ${f.side.label} output\n${f.side.output()}`);
      await f.side.stopServer();
      await f.side.stopHost();
      await f.side.endSessions();
      fs.rmSync(f.bin, {recursive: true, force: true});
      removeScratch(f.side.where.scratch);
    }
  }
}, {platform: PLATFORM}));
