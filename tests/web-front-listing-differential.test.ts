// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// GET /api/sessions and POST /api/event answered on the front's state hub with the native listing producer
// (ocaml/front_listing, web/test/front_listing_web.exe) against server.py. Each server has its own home (its
// configuration folder is written by its round: recovery snapshot, identity registry, mesh.json, witnessed
// stops, conversation names) seeded alike, and its own scripted PTY host process, both driven by one control
// file, so that they list the same real processes (sleeping shells, a fake Claude, Codex, Gemini and Antigravity started by
// this test) in the same order. The front runs with no server.py behind it.
//
// Every answer is compared on its status, its headers (but those each server writes for itself) and its body:
// byte for byte once every number is masked (key order, formatting, strings), then as values, where the
// clocks of the two processes (now, observation times and windows, lifecycle durations) must agree within
// 30 s and generations are compared as offsets from each server's first answer. At the end the files of both
// configuration folders are compared as JSON with the same rule.
//
// discover.external_sessions describes every terminal of the machine: the test re-runs itself in a new PID
// namespace (unshare -Urpf --mount-proc) so that both servers see the same processes, the test's own only.
// Where namespaces are refused, it runs in place and compares the external terminals started by the test
// alone (the other rows of `external` and the generations are then not compared).
import assert from 'node:assert/strict';
import {spawn, spawnSync, type ChildProcess} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {freePort, removeScratch, REPO, runServer, scratchHome, stopServer, type Scratch} from './mesh-server-lib.ts';
import {nativeProbe} from './native-probe.ts';
import {accepts, exchange, parseResponse, sleep, type Parsed} from './web-front-lib.ts';

const FRONT_LISTING_WEB = nativeProbe('MESH_FRONT_LISTING_WEB');
const VOLATILE = new Set(['date', 'connection', 'keep-alive', 'server']);
// server.py's listing observes the conversation names through mesh-history (the CI sets the variable)
const MESH_HISTORY = process.env.MESH_MESH_HISTORY_CMD || path.join(REPO, 'ocaml/_build/default/bin/mesh_history_main.exe');
const INSIDE = process.env.MESH_LISTING_NAMESPACE === '1';

function namespaces(): boolean {
  const probe = spawnSync('unshare', ['-Urpf', '--mount-proc', 'true'], {stdio: 'ignore'});
  return probe.status === 0;
}

// ---------------------------------------------------------------- the scripted PTY host

// A host process: answers `list` from the control file (its `listing`, or a deformed reply by `mode`), the
// update notice with an error (no notice), anything else with an error. Restarted by the test to change the
// host's identity (its pid), which server.py reads by SO_PEERCRED and so does the front.
const HOST_SCRIPT = `
const fs = require('node:fs'); const net = require('node:net');
const [socketPath, control] = process.argv.slice(1);
const frame = (payload) => { const head = Buffer.alloc(5); head.write('C', 0, 'latin1'); head.writeUInt32BE(payload.length, 1); return Buffer.concat([head, payload]); };
const server = net.createServer(socket => {
  socket.on('error', () => undefined);
  let pending = Buffer.alloc(0);
  socket.on('data', data => {
    pending = Buffer.concat([pending, data]);
    if (pending.length < 5 || pending.length < 5 + pending.readUInt32BE(1)) return;
    let request = {}; try { request = JSON.parse(pending.subarray(5, 5 + pending.readUInt32BE(1)).toString('utf8')); } catch {}
    const state = JSON.parse(fs.readFileSync(control, 'utf8'));
    const reply = (value) => socket.end(frame(Buffer.from(JSON.stringify(value))));
    if (request.op === 'list') {
      if (state.mode === 'down') { socket.destroy(); return; }
      if (state.mode === 'refused') return reply({error: 'list refused'});
      if (state.mode === 'no-meta') return reply(state.listing.map((i, n) => n === 0 ? {...i, meta: undefined} : i));
      if (state.mode === 'text') return reply('ab');
      return reply(state.listing);
    }
    if (request.op === 'cancel_submit') return reply({ok: true, cancelled: false});
    return reply({error: 'unknown op'});
  });
});
try { fs.unlinkSync(socketPath); } catch {}
server.listen(socketPath, () => process.stdout.write('ready\\n'));
process.on('SIGTERM', () => { server.close(); process.exit(0); });
`;

type Host = {child: ChildProcess; socketPath: string};

async function startHost(socketPath: string, control: string): Promise<Host> {
  fs.mkdirSync(path.dirname(socketPath), {recursive: true, mode: 0o700});
  const child = spawn(process.execPath, ['-e', HOST_SCRIPT, socketPath, control], {stdio: ['ignore', 'pipe', 'inherit']});
  await new Promise<void>((resolve, reject) => {
    child.stdout!.on('data', chunk => { if (String(chunk).includes('ready')) resolve(); });
    child.on('exit', code => reject(new Error(`scripted host exited ${code}`)));
  });
  return {child, socketPath};
}

async function stopHost(host: Host | undefined): Promise<void> {
  if (!host || host.child.exitCode !== null) return;
  const closed = new Promise(resolve => host.child.on('close', resolve));
  host.child.kill('SIGTERM');
  await closed;
}

// ---------------------------------------------------------------- requests

function sessionToken(master: string, name: string, n: string): string {
  const key = crypto.createHmac('sha256', master).update('session-mesh/session-token/v1').digest();
  const mac = crypto.createHmac('sha256', key).update(`ms1\0${name}\0${n}`).digest('hex');
  return `ms1.${name}.${n}.${mac}`;
}

type Side = {name: string; where: Scratch; token: string; port: number; host?: Host; front?: ChildProcess;
  python?: ChildProcess; base?: number; output: () => string; last?: Record<string, any>};

type Auth = {kind: 'bearer'} | {kind: 'none'} | {kind: 'cookie'} | {kind: 'session'; name: string; nonce: string};

function credentials(auth: Auth, token: string): string {
  switch (auth.kind) {
    case 'none': return '';
    case 'bearer': return `Authorization: Bearer ${token}\r\n`;
    case 'cookie': return `Cookie: mesh_auth=${crypto.createHmac('sha256', token).update('session-mesh').digest('hex')}\r\n`;
    case 'session': return `Authorization: MeshSession ${sessionToken(token, auth.name, auth.nonce)}\r\n`;
  }
}

function request(side: Side, method: string, target: string, auth: Auth, body = '', keepAlive = false): Buffer {
  const payload = Buffer.from(body, 'utf8');
  return Buffer.from(`${method} ${target} HTTP/1.1\r\nHost: mesh.test\r\n${credentials(auth, side.token)}` +
    (method === 'POST' ? `Content-Type: application/json\r\nContent-Length: ${payload.length}\r\n` : '') +
    (keepAlive ? '' : 'Connection: close\r\n') + '\r\n' + body, 'utf8');
}

// ---------------------------------------------------------------- comparison

type Normal = {status: number; headers: [string, string][]; skeleton: string; value: unknown};
const TIME_KEYS = new Set(['now', 'observed_at', 'start', 'end', 'lost_at', 'at', 'observed_stopped_at', 'seen', 'closed_at', 'received', 'time']);
const CLOCK_SLACK = 30;

/** The revision of a side's default account root (its own home): hashed as the producers do, then masked. */
function defaultRevision(side: Side, kind: string): string {
  const root = path.join(side.where.home, kind === 'codex' ? '.codex' : '.claude');
  return crypto.createHash('sha256').update(`mesh-default-v1\0${kind}\0${root}`).digest('hex');
}
function maskRevisions(text: string, side: Side): string {
  return ['codex', 'claude'].reduce((t, kind) => t.split(defaultRevision(side, kind)).join('<DEFAULT-REVISION>'), text);
}

function mask(value: unknown, side: Side, isolated: boolean, own: Set<number>, key = '', parent?: Record<string, unknown>): unknown {
  if (typeof value === 'string') {
    // each side has its own scripted host process: its identity (pid:start ticks) differs
    if (key === 'host' && /^[0-9]+:[0-9]+$/.test(value)) return '<HOST>';
    return maskRevisions(value, side).split(side.where.home).join('<HOME>');
  }
  if (typeof value === 'number') {
    if (TIME_KEYS.has(key)) return {clock: value};
    if (key === 'value' && parent && parent.source === 'management-lifecycle') return {clock: value};
    if (key === 'generation' && parent && 'instance' in parent) return isolated ? value - (side.base ?? value) : '<G>';
    return value;
  }
  if (Array.isArray(value)) return value.map(item => mask(item, side, isolated, own, key, parent));
  if (value && typeof value === 'object') {
    const object = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(object)) {
      if (k === 'instance' && typeof v === 'string') { assert.match(v, /^[0-9a-f]{16}$/); out[k] = '<I>'; continue; }
      if (k === 'external' && !isolated && Array.isArray(v)) {
        // a delta carries `external` for the rows that changed, and the machine's other terminals change at any
        // time: only a full answer is compared, on the test's own rows
        if (object.full === true) out[k] = v.filter(row => own.has((row as {pid: number}).pid)).map(row => mask(row, side, isolated, own, '', object));
        continue;
      }
      // management.sessions lists the external terminals as rows with no pid: in place, those of the whole machine
      // (the processes of other tests, started and ended at any time) cannot be attributed to this test
      if (k === 'sessions' && !isolated && 'retention' in object && Array.isArray(v)) {
        out[k] = v.filter(row => (row as {source?: unknown}).source !== 'external').map(row => mask(row, side, isolated, own, k, object));
        continue;
      }
      out[k] = mask(v, side, isolated, own, k, object);
    }
    return out;
  }
  return value;
}

/** The skeleton of a JSON text: every number token masked, the home folder replaced. */
/** The skeleton of a JSON text: the home folder and the instance token replaced, and the numbers that are clocks
 * (or generations, or measured values) masked; every other number is compared as written. */
const MASKED = /("(?:now|observed_at|start|end|lost_at|at|observed_stopped_at|seen|closed_at|received|time|value|generation)": )-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
function skeleton(text: string, side: Side): string {
  return maskRevisions(text, side).split(side.where.home).join('<HOME>').replace(/"instance": "[0-9a-f]{16}"/g, '"instance": "<I>"')
    .replace(MASKED, '$1#');
}

function normalise(response: Parsed, side: Side, isolated: boolean, own: Set<number>): Normal {
  const text = response.body.toString('utf8');
  let value: unknown = text;
  try { value = mask(JSON.parse(text), side, isolated, own); } catch { /* not JSON: compared as text */ }
  // Without the namespace the machine's other terminals come and go between the two requests, so one side may
  // carry `external` rows the other lacks: the byte-level skeleton is never compared in place, on either side,
  // whatever the response holds (the masked values still are).
  const skel = isolated ? skeleton(text, side) : '<not compared>';
  return {status: response.status,
    headers: response.headers.filter(([name]) => !VOLATILE.has(name))
      // the length follows the digits of the clocks
      .map(([n, v]) => [n, n === 'content-length' ? '<len>' : v] as [string, string])
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    skeleton: skel, value};
}

/** Deep equality where {clock} values agree within CLOCK_SLACK seconds. */
function same(a: unknown, b: unknown, where = '$'): string | undefined {
  const clock = (v: unknown): number | undefined =>
    v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 1 && 'clock' in v ? (v as {clock: number}).clock : undefined;
  const ca = clock(a), cb = clock(b);
  if (ca !== undefined || cb !== undefined) {
    if (ca === undefined || cb === undefined) return `${where}: ${JSON.stringify(a)} vs ${JSON.stringify(b)}`;
    if (Number.isInteger(ca) !== Number.isInteger(cb) && Math.abs(ca - cb) > 1e-9) { /* kinds may differ only with the value */ }
    return Math.abs(ca - cb) <= CLOCK_SLACK ? undefined : `${where}: clocks ${ca} vs ${cb}`;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      // the whole of both sides, never a prefix: a prefix of a long row hides which row or field differs
      const size = (v: unknown) => (Array.isArray(v) ? `${v.length} items` : typeof v);
      return `${where}: ${size(a)} vs ${size(b)}\n  python ${JSON.stringify(a)}\n  front  ${JSON.stringify(b)}`;
    }
    for (let i = 0; i < a.length; i += 1) { const d = same(a[i], b[i], `${where}[${i}]`); if (d) return d; }
    return undefined;
  }
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    const ka = Object.keys(a), kb = Object.keys(b);
    if (ka.join('\0') !== kb.join('\0')) return `${where}: keys ${ka} vs ${kb}`;
    for (const k of ka) { const d = same((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], `${where}.${k}`); if (d) return d; }
    return undefined;
  }
  return Object.is(a, b) ? undefined : `${where}: ${JSON.stringify(a)} vs ${JSON.stringify(b)}`;
}

function compareResponses(name: string, python: Normal, front: Normal): string | undefined {
  if (python.status !== front.status) return `${name}: status ${python.status} vs ${front.status}`;
  const headers = same(python.headers, front.headers, 'headers');
  if (headers) return `${name}: ${headers}`;
  if (python.skeleton !== front.skeleton) {
    let i = 0;
    while (python.skeleton[i] === front.skeleton[i]) i += 1;
    return `${name}: text differs at ${i}\n  python …${python.skeleton.slice(Math.max(0, i - 200), i + 200)}\n  front  …${front.skeleton.slice(Math.max(0, i - 200), i + 200)}`;
  }
  const body = same(python.value, front.value, 'body');
  return body ? `${name}: ${body}` : undefined;
}

function responses(data: Buffer): Parsed[] {
  const out: Parsed[] = [];
  let rest = data;
  while (rest.length > 0) { const p = parseResponse(rest); out.push(p); rest = p.rest; }
  return out;
}

// ---------------------------------------------------------------- the processes the hosts list

type Session = {name: string; created: number; pid: number; cwd: string; meta: Record<string, unknown>; caps?: string[]};

function item(s: Session): Record<string, unknown> {
  return {name: s.name, pid: s.pid, cwd: s.cwd, created: s.created, activity: s.created + 1, attached: 0, meta: s.meta,
    ...(s.caps ? {pty_capabilities: s.caps} : {})};
}

function startLeader(command: string, args: string[], cwd: string, children: ChildProcess[]): number {
  const child = spawn(command, args, {cwd, detached: true, stdio: 'ignore', env: {PATH: '/usr/bin:/bin'}});
  children.push(child);
  return child.pid!;
}

const nonce = (c: string): string => c.repeat(32);
const CLAUDE_ID = '11111111-2222-4333-8444-555555555555';
const DIGEST = 'a'.repeat(64);

function seedHome(home: string, claudePid: number, cwd: string): void {
  const claude = path.join(home, '.claude');
  fs.mkdirSync(path.join(claude, 'sessions'), {recursive: true});
  fs.writeFileSync(path.join(claude, 'sessions', `${claudePid}.json`), JSON.stringify({
    pid: claudePid, sessionId: CLAUDE_ID, cwd, name: 'fixture', status: 'waiting', waitingFor: 'permission',
    statusUpdatedAt: 1_700_000_100_000}));
  const project = path.join(claude, 'projects', '-fixture');
  fs.mkdirSync(project, {recursive: true});
  const transcript = path.join(project, `${CLAUDE_ID}.jsonl`);
  fs.writeFileSync(transcript, [
    {type: 'summary', summary: 'A fixture conversation'},
    {type: 'user', cwd, message: {role: 'user', content: 'list the files'}},
    {type: 'assistant', cwd, message: {role: 'assistant', content: [{type: 'text', text: 'Here they are.'}]}},
  ].map(line => JSON.stringify(line)).join('\n') + '\n');
  fs.utimesSync(transcript, 1_700_000_200, 1_700_000_200);
}

function seedConf(confDir: string, sessions: Session[]): void {
  fs.mkdirSync(confDir, {recursive: true, mode: 0o700});
  const claude = sessions.find(s => s.name === 'claude1')!;
  fs.writeFileSync(path.join(confDir, 'mesh.json'), JSON.stringify({
    folders: ['proj', 'notes'],
    sessions: {claude1: {created: claude.created, label: 'Main work', folder: 'proj'}, dead: {created: 1}},
    order: ['claude1', 'dead']}), {mode: 0o600});
}

// ---------------------------------------------------------------- the scenario

async function startFront(side: Side): Promise<void> {
  let output = '';
  const child = spawn(FRONT_LISTING_WEB, [path.join(REPO, 'static')], {env: side.where.env, stdio: ['ignore', 'pipe', 'pipe']});
  child.stdout!.on('data', chunk => { output += chunk; });
  child.stderr!.on('data', chunk => { output += chunk; });
  side.front = child;
  side.output = () => output;
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (child.exitCode !== null) break;
    if (output.includes('mesh-web on') && await accepts(side.port)) return;
    await sleep(25);
  }
  throw new Error(`front_listing_web did not listen:\n${output}`);
}

async function stopFront(side: Side): Promise<void> {
  const child = side.front;
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const closed = new Promise(resolve => child.on('close', resolve));
  child.kill('SIGTERM');
  await closed;
}

function readJson(file: string): unknown {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return '<missing>'; }
}

async function scenario(isolated: boolean): Promise<void> {
  const children: ChildProcess[] = [];
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'listing-work-'));
  const sides: Side[] = [];
  try {
    const dirA = path.join(work, 'alpha');
    fs.mkdirSync(dirA, {recursive: true});
    const dirB = path.join(work, 'beta');
    fs.mkdirSync(dirB, {recursive: true});
    const bin = path.join(work, 'bin');
    fs.mkdirSync(bin);
    for (const agent of ['claude', 'codex', 'gemini', 'agy']) {
      fs.writeFileSync(path.join(bin, agent), '#!/bin/sh\nsleep 1000\n', {mode: 0o755});
    }
    const shellPid = startLeader('sleep', ['1000'], dirA, children);
    const claudePid = startLeader(path.join(bin, 'claude'), [], dirB, children);
    const codexPid = startLeader(path.join(bin, 'codex'), [], dirA, children);
    const noticePid = startLeader('sleep', ['1001'], dirB, children);
    const accountPid = startLeader('sleep', ['1002'], dirA, children);
    const own = new Set<number>();
    if (spawnSync('sh', ['-c', 'command -v script'], {stdio: 'ignore'}).status === 0) {
      // an external terminal: a shell on a pseudo-terminal whose parent is `script`
      const terminal = spawn('script', ['-qfc', 'sh -c "sleep 1000; exit"', '/dev/null'], {cwd: dirA, stdio: 'ignore', detached: true});
      children.push(terminal);
      await sleep(300);
      for (const entry of fs.readdirSync('/proc')) {
        if (!/^[0-9]+$/.test(entry)) continue;
        try {
          const stat = fs.readFileSync(`/proc/${entry}/stat`, 'utf8');
          const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
          if (Number(fields[1]) === terminal.pid) own.add(Number(entry));
        } catch { /* gone */ }
      }
    }
    await sleep(200);   // the shells have started sleep, the scripts have exec'd

    const base = 1_700_000_000;
    let sessions: Session[] = [
      {name: 'shell1', created: base + 0.5, pid: shellPid, cwd: dirA, meta: {nonce: nonce('a'), agent: 'shell'},
        caps: ['acknowledged_input_v1', 'acknowledged_input_v2']},
      {name: 'claude1', created: base + 1, pid: claudePid, cwd: dirB, meta: {nonce: nonce('b'), agent: 'claude'}},
      {name: 'codex1', created: base + 2.25, pid: codexPid, cwd: dirA, meta: {nonce: nonce('c'), agent: 'codex', known_agent: 'codex'}},
      {name: 'gone1', created: base + 3, pid: 2_000_000, cwd: dirA, meta: {nonce: nonce('d'), agent: 'claude'}},
      {name: 'notice1', created: base + 4, pid: noticePid, cwd: dirB, meta: {nonce: nonce('e'), notice: 'opencode-unsupported', known_agent: 'opencode'}},
      {name: 'acct1', created: base + 5, pid: accountPid, cwd: dirA,
        meta: {nonce: nonce('f'), agent: 'claude', known_agent: 'claude', account: 'work', account_context_revision: DIGEST}},
    ];
    const control = path.join(work, 'control.json');
    const setHost = (mode: string, list: Session[]): void => {
      fs.writeFileSync(control, JSON.stringify({mode, listing: list.map(item)}));
    };
    setHost('normal', sessions);

    for (const name of ['python', 'front']) {
      const where = await scratchHome(`listing-${name}-`, {MESH_MESH_HISTORY_CMD: MESH_HISTORY});
      seedHome(where.home, claudePid, dirB);
      fs.mkdirSync(where.confDir, {recursive: true, mode: 0o700});
      const token = crypto.randomBytes(32).toString('hex');
      fs.writeFileSync(path.join(where.confDir, 'token'), token + '\n', {mode: 0o600});
      fs.writeFileSync(path.join(where.confDir, 'cookie-generation'), '0\n', {mode: 0o600});
      seedConf(where.confDir, sessions);
      sides.push({name, where, token, port: where.port, output: () => ''});
    }
    const [py, fr] = sides as [Side, Side];
    const socketOf = (side: Side): string => path.join(side.where.env.XDG_RUNTIME_DIR!, 'session-mesh', 'ptyhost.sock');
    for (const side of sides) side.host = await startHost(socketOf(side), control);
    const started = await runServer(py.where);
    py.python = started.child;
    py.output = started.output;
    assert.equal(started.result.listened, true, started.result.output);
    await startFront(fr);

    const failures: string[] = [];
    let compared = 0;
    // the front's answers (parsed bodies), for the checks that the scenario covers what it claims
    const one = async (name: string, make: (side: Side) => Buffer, pipelined = false): Promise<Record<string, any>[]> => {
      const answers: Normal[][] = [];
      let fronts: Record<string, any>[] = [];
      for (const side of sides) {
        const {data} = await exchange(side.port, make(side), {quiet: 90_000});
        const parsed = responses(data);
        for (const p of parsed) {
          const text = p.body.toString('utf8');
          if (side.base === undefined && /"instance"/.test(text)) side.base = (JSON.parse(text) as {generation: number}).generation;
        }
        answers.push(parsed.map(p => normalise(p, side, isolated, own)));
        for (const p of parsed) { try { const v = JSON.parse(p.body.toString('utf8')); if ('generation' in v) side.last = v; } catch { /* not JSON */ } }
        if (side === sides[1]) fronts = parsed.map(p => { try { return JSON.parse(p.body.toString('utf8')); } catch { return {}; } });
      }
      const [a, b] = answers as [Normal[], Normal[]];
      if (a.length !== b.length || a.length === 0 || (pipelined && a.length < 2)) {
        failures.push(`${name}: ${a.length} answers vs ${b.length}`);
        return fronts;
      }
      for (let i = 0; i < a.length; i += 1) {
        compared += 1;
        const d = compareResponses(`${name}${a.length > 1 ? `#${i}` : ''}`, a[i]!, b[i]!);
        if (d) failures.push(d);
      }
      return fronts;
    };
    const get = (target = '/api/sessions', auth: Auth = {kind: 'bearer'}) =>
      (side: Side): Buffer => request(side, 'GET', target, auth);
    const event = (session: string, nonceValue: string, body: Record<string, unknown>) => (side: Side): Buffer =>
      request(side, 'POST', '/api/event', {kind: 'session', name: session, nonce: nonceValue}, JSON.stringify({v: 0, ...body}));

    // authentication of the listing: refused as before
    await one('no credential', get('/api/sessions', {kind: 'none'}));
    await one('agent token', get('/api/sessions', {kind: 'session', name: 'shell1', nonce: nonce('a')}));
    await one('POST on the listing', side => request(side, 'POST', '/api/sessions', {kind: 'bearer'}, '{}'));
    // before any listing, the host refuses: the round of no session (management, names and portfolio unavailable)
    setHost('refused', sessions);
    const [unlisted] = await one('first round, host refused', get());
    assert.equal(unlisted!.management.state, 'unavailable');
    setHost('normal', sessions);
    // the first full listing: membership, then the round; the organisation is pruned of `dead`
    const [first] = await one('first listing', get());
    // what this listing covers: every session described by a round, the fake Claude with its conversation, the
    // account fields, the organisation, an external terminal (in the namespace)
    assert.equal(first!.complete, true);
    assert.deepEqual(first!.counts, {total: 6, ready: 6});
    const claudeRow = first!.mesh.find((r: {name: string}) => r.name === 'claude1');
    assert.equal(claudeRow.agent.session_id, CLAUDE_ID);
    assert.equal(claudeRow.agent.title, 'A fixture conversation');
    assert.equal(claudeRow.label, 'Main work');
    assert.equal(first!.mesh.find((r: {name: string}) => r.name === 'codex1').agent.type, 'codex');
    assert.equal(first!.mesh.find((r: {name: string}) => r.name === 'acct1').account, 'work');
    // An unbound default session must not acquire an identity from the server
    // environment; an alias keeps its recorded identity.
    const row = (name: string) => first!.mesh.find((r: {name: string}) => r.name === name);
    assert.equal(row('codex1').default_context_revision, undefined);
    assert.equal(row('acct1').default_context_revision, undefined);
    assert.equal(row('acct1').account_context_revision, DIGEST);
    assert.equal(row('shell1').default_context_revision, undefined);
    assert.equal(row('notice1').default_context_revision, undefined);
    if (isolated && own.size > 0) assert.ok(first!.external.length >= 1, 'an external terminal');
    await one('cookie', get('/api/sessions', {kind: 'cookie'}));
    await one('second listing', get());
    // a delta with nothing changed, an unknown generation, a malformed since
    {
      const gens = sides.map(side => side.last!.generation);
      await one('since current', side => request(side, 'GET', `/api/sessions?since=${gens[sides.indexOf(side)]}`, {kind: 'bearer'}));
      await one('since unknown', get('/api/sessions?since=1'));
      await one('since malformed', get('/api/sessions?since=12a'));
    }
    // hook events, then the listing that applies them
    await one('event claude working', event('claude1', nonce('b'), {type: 'working', id: 'w1', detail: {source: 'claude', session: CLAUDE_ID, hook: 'UserPromptSubmit'}}));
    await one('event shell foreign', event('shell1', nonce('a'), {type: 'working', detail: {source: 'claude'}}));
    await one('event codex done', event('codex1', nonce('c'), {type: 'done', id: 'd1', detail: {source: 'codex'}}));
    await one('listing after events', get());
    // a session ends, another starts: the delta names the removal
    {
      // the generations of the last full answers, before the change
      const gens = sides.map(side => side.last!.generation);
      const newPid = startLeader('sleep', ['1003'], dirB, children);
      await sleep(100);
      sessions = [...sessions.filter(s => s.name !== 'codex1'),
        {name: 'new1', created: base + 6, pid: newPid, cwd: dirB, meta: {nonce: nonce('9'), agent: 'shell'}}];
      setHost('normal', sessions);
      await one('listing after a change', get());
      const [delta] = await one('since before the change', side => request(side, 'GET', `/api/sessions?since=${gens[sides.indexOf(side)]}`, {kind: 'bearer'}));
      assert.equal(delta!.full, false);
      assert.deepEqual(delta!.removed, ['codex1']);
      assert.ok(delta!.mesh.some((r: {name: string}) => r.name === 'new1'));
    }
    // the host restarts without two sessions: they become offers to restore
    {
      // the hosts stop before the list changes: no round reads the new list from the old host
      for (const side of sides) await stopHost(side.host);
      sessions = sessions.filter(s => s.name !== 'shell1' && s.name !== 'acct1');
      setHost('normal', sessions);
      for (const side of sides) side.host = await startHost(socketOf(side), control);
      const [restarted] = await one('listing after a host restart', get());
      assert.deepEqual(restarted!.restorable.map((r: {name: string}) => r.name).sort(), ['acct1', 'shell1']);
      await one('listing after a host restart, again', get());
    }
    // deformed host replies: not a listing; the state stays, the host is silent
    for (const mode of ['no-meta', 'text', 'refused', 'down']) {
      setHost(mode, sessions);
      const [deformed] = await one(`host ${mode}`, get());
      assert.equal(deformed!.host, 'silent', mode);
    }
    setHost('normal', sessions);
    await one('host back', get());
    // readers and writers on one keep-alive connection
    await one('pipelined', side => Buffer.concat([
      request(side, 'GET', '/api/sessions', {kind: 'bearer'}, '', true),
      request(side, 'POST', '/api/event', {kind: 'session', name: 'claude1', nonce: nonce('b')},
        JSON.stringify({v: 0, type: 'done', id: 'p1', detail: {source: 'claude'}}), true),
      request(side, 'GET', '/api/sessions?since=0', {kind: 'bearer'}, '', true),
      request(side, 'GET', '/api/sessions', {kind: 'bearer'}),
    ]), true);

    // agents described by their own readers: a Gemini (its start time) and an Antigravity named by --conversation
    {
      const geminiPid = startLeader(path.join(bin, 'gemini'), [], dirA, children);
      const agyPid = startLeader(path.join(bin, 'agy'), ['--conversation', 'agyconversation01'], dirB, children);
      await sleep(200);
      sessions = [...sessions,
        {name: 'gem1', created: base + 7, pid: geminiPid, cwd: dirA, meta: {nonce: nonce('8'), agent: 'gemini'}},
        {name: 'agy1', created: base + 8, pid: agyPid, cwd: dirB, meta: {nonce: nonce('7'), agent: 'agy'}}];
      setHost('normal', sessions);
      const [withAgents] = await one('listing with Gemini and Antigravity', get());
      assert.equal(withAgents!.mesh.find((r: {name: string}) => r.name === 'gem1').agent.type, 'gemini');
      assert.equal(withAgents!.mesh.find((r: {name: string}) => r.name === 'agy1').agent.session_id, 'agyconversation01');
      assert.equal(withAgents!.mesh.every((r: {ready: boolean}) => r.ready), true);
      await one('listing with Gemini and Antigravity, again', get());
    }

    // the files each round wrote
    const files = ['sessions-snapshot.json', 'session-identities.json', 'mesh.json', 'management-sessions.json', 'conversation-names.json'];
    for (const file of files) {
      const values = sides.map(side => mask(readJson(path.join(side.where.confDir, file)), side, true, own));
      const d = same(values[0], values[1], file);
      compared += 1;
      if (d) failures.push(`file ${d}`);
    }
    // the layout of the files both write with json.dumps(indent=1): their text, clocks and generations masked
    for (const file of ['sessions-snapshot.json', 'session-identities.json']) {
      const texts = sides.map(side => skeleton(fs.readFileSync(path.join(side.where.confDir, file), 'utf8'), side)
        .replace(/("(?:host)": )"[0-9]+:[0-9]+"/g, '$1"<HOST>"'));
      compared += 1;
      if (texts[0] !== texts[1]) {
        let i = 0;
        while (texts[0]![i] === texts[1]![i]) i += 1;
        failures.push(`file text ${file} differs at ${i}:\n  python …${texts[0]!.slice(Math.max(0, i - 300), i + 300)}\n  front  …${texts[1]!.slice(Math.max(0, i - 300), i + 300)}`);
      }
    }
    assert.deepEqual(failures, [], `${failures.length} of ${compared} differ:\n${failures.join('\n')}\n--- python output\n${py.output().slice(-3000)}\n--- front output\n${fr.output().slice(-3000)}`);

    console.log(`listing differential: ${compared} compared, 0 differ (${isolated ? 'own PID namespace' : 'in place'})`);
  } finally {
    for (const side of sides) {
      await stopFront(side);
      if (side.python) await stopServer(side.python);
      await stopHost(side.host);
      removeScratch(side.where.scratch);
    }
    for (const child of children) {
      try { process.kill(-child.pid!, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* gone */ } }
    }
    fs.rmSync(work, {recursive: true, force: true});
  }
}

if (INSIDE) {
  test('the native listing answers as server.py does (in a PID namespace)', {timeout: 900_000}, async () => {
    await scenario(true);
  });
} else {
  test('the native listing answers as server.py does', {timeout: 900_000}, async () => {
    if (!namespaces()) { await scenario(false); return; }
    // a test file run by node --test from inside a test is skipped unless it is told it is not one
    const inner: NodeJS.ProcessEnv = {...process.env, MESH_LISTING_NAMESPACE: '1'};
    delete inner.NODE_TEST_CONTEXT;
    const child = spawn('unshare', ['-Urpf', '--mount-proc', process.execPath, '--experimental-strip-types', '--test',
      '--test-reporter=spec', import.meta.filename], {env: inner, stdio: ['ignore', 'pipe', 'pipe']});
    let output = '';
    child.stdout!.on('data', chunk => { output += chunk; process.stdout.write(chunk); });
    child.stderr!.on('data', chunk => { output += chunk; process.stderr.write(chunk); });
    const code = await new Promise<number | null>(resolve => child.on('close', resolve));
    assert.equal(code, 0, 'the scenario in its own PID namespace');
    assert.match(output, /listing differential: [0-9]+ compared, 0 differ/, 'the scenario ran');
  });
}
