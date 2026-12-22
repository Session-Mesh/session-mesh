// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// GET /api/sessions and POST /api/event answered by mesh-web's state hub with the native listing producer
// (ocaml/front_listing). The server has its own home (its configuration folder is written by its round: recovery
// snapshot, identity registry, mesh.json, witnessed stops, conversation names) and a scripted PTY host process
// driven by a control file, listing real processes (sleeping shells, a fake Claude, Codex, Gemini and Antigravity
// started by this test).
//
// Every answer, and at the end the files of the configuration folder, must equal the ones recorded in
// tests/fixtures/golden/web-front-listing.json, which holds server.py's answers to the same script: the status, the
// headers (but those the server writes for itself), the body's text once every clock, generation and measured
// value is masked (key order, formatting, strings), and the body as values. A clock of the run (now, observation
// times and windows, lifecycle durations) is recorded as an offset from the scenario's start and must agree within
// 30 s; a generation as an offset from the first one; a process the test started by its role (<pid:claude>);
// HOME as <HOME>, the folders the sessions run in as <work>.
//
// discover.external_sessions describes every terminal of the machine: the test re-runs itself in a new PID
// namespace (unshare -Urpf --mount-proc) so that the server sees the test's processes only. Where namespaces are
// refused (or with MESH_LISTING_IN_PLACE=1), it runs in place and checks the external terminals started by the test
// alone (the other rows of `external`, the generations and the text are then not checked), against the answers
// recorded in place: there the restart of the host reads differently (a lost session's source is restart-recovery,
// not observed-stop), for server.py as for mesh-web. MESH_WRITE_VECTORS=1 rewrites the section of the file of the
// run from the server the harness starts.
import assert from 'node:assert/strict';
import {spawn, spawnSync, type ChildProcess} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {GOLDEN_DIR} from './helpers/golden.ts';
import {listingParityAlternative} from './helpers/listing-parity-variants.ts';
import {removeScratch, REPO, runServer, scratchHome, stopServer, type Scratch} from './mesh-server-lib.ts';
import {exchange, parseResponse, sleep, type Parsed} from './web-front-lib.ts';

const GOLDEN = path.join(GOLDEN_DIR, 'web-front-listing.json');
const WRITE = process.env.MESH_WRITE_VECTORS === '1';
const VOLATILE = new Set(['date', 'connection', 'keep-alive', 'server']);
// the listing observes the conversation names through mesh-history (the CI sets the variable)
const MESH_HISTORY = process.env.MESH_MESH_HISTORY_CMD || path.join(REPO, 'ocaml/_build/default/bin/mesh_history_main.exe');
const INSIDE = process.env.MESH_LISTING_NAMESPACE === '1';
// the run in place even where namespaces are allowed: to record (or check) the answers of that run
const IN_PLACE = process.env.MESH_LISTING_IN_PLACE === '1';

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

/** The server and what its answers are read with: the folders to mask, the processes by role, the run's start. */
type Side = {where: Scratch; token: string; port: number; host?: Host; server?: ChildProcess; base?: number;
  output: () => string; last?: Record<string, any>; work: string; pids: Map<number, string>; start: number};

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

// ---------------------------------------------------------------- recorded form and comparison

// The only additive field excluded from the frozen legacy oracle below. Check
// the entire independently specified catalogue before preserving all old bytes.
let presentationBytesReported = false;
function withoutClientCapabilities(text: string): string {
  const value = JSON.parse(text) as Record<string, unknown>;
  const fullscreen = (name: string, key: string) => ({operation: 'fullscreen-mouse', text: {
    menu: `menu.restore${name}Scroll`, mobile: `mobile.${key}Scroll`,
    replaced: `terminal.${key}Replaced`, restored: `terminal.${key}ScrollRestored`,
  }});
  const policies = [
    ['claude', 'observable', 'ordinary', null],
    ['codex', 'observable', 'line-feed', {operation: 'raw-scrollback-on', text: {
      menu: 'paneActions.action.raw', mobile: 'mobile.rawScrollback',
      replaced: 'terminal.codexRawRequested', restored: 'terminal.codexRawRequested',
    }}],
    ['opencode', 'observable', 'ordinary', fullscreen('OpenCode', 'openCode')],
    ['agy', 'unavailable', 'ordinary', fullscreen('Agy', 'agy')],
    ['copilot', 'unavailable', 'ordinary', fullscreen('Copilot', 'copilot')],
    ['gemini', 'unavailable', 'ordinary', null],
    ['pi', 'unreliable', 'ordinary', fullscreen('Pi', 'pi')],
    ['vibe', 'unavailable', 'ordinary', null],
  ];
const manual = new Map<string, Record<string, unknown>[]>([
  ['claude', [{literal: 'claude'}, {literal: '--resume'}, {conversation: true}]],
  ['codex', [{literal: 'codex'}, {literal: 'resume'}, {conversation: true}]],
  ['opencode', [{literal: 'opencode'}, {literal: '--session'}, {conversation: true}]],
  ['agy', [{literal: 'agy'}, {literal: '--conversation'}, {conversation: true}]],
  ['copilot', [{literal: 'copilot'}, {conversation_prefix: '--resume='}]],
  ['gemini', [{literal: 'gemini'}, {literal: '--resume'}, {conversation: true}]],
  ['pi', [{literal: 'pi'}, {literal: '--session'}, {conversation: true}]],
  ['vibe', [{literal: 'vibe'}, {literal: '--resume'}, {conversation: true}]],
]);
  const accounts = new Map<string, {presets: string[]; account: {profile_policy: null | {mode: string; backend: string; label: string}; managed_launch: boolean}}>([
    ['claude', {presets: ['claude'], account: {profile_policy: {mode: 'configuration', backend: 'claude', label: 'Claude'}, managed_launch: false}}],
    ['codex', {presets: ['codex', 'codex-yolo'], account: {profile_policy: {mode: 'configuration', backend: 'codex', label: 'Codex'}, managed_launch: true}}],
    ['opencode', {presets: ['opencode'], account: {profile_policy: {mode: 'receipt', backend: 'opencode-v2', label: 'OpenCode'}, managed_launch: false}}],
    ['agy', {presets: ['agy'], account: {profile_policy: null, managed_launch: false}}],
    ['copilot', {presets: ['copilot'], account: {profile_policy: null, managed_launch: false}}],
    ['gemini', {presets: ['gemini'], account: {profile_policy: null, managed_launch: false}}],
    ['pi', {presets: ['pi'], account: {profile_policy: {mode: 'prepared', backend: 'pi', label: 'Pi'}, managed_launch: false}}],
    ['vibe', {presets: ['vibe'], account: {profile_policy: null, managed_launch: false}}],
  ]);
  const expected = {version: 1, clients: policies.map(([name, idle_support, newline, scroll_recovery]) =>
    ({name, mailbox: {owner_panel: ['claude', 'codex', 'pi'].includes(name as string)}, activity: {idle_support}, terminal: {newline, scroll_recovery},
      history: {support: 'supported', manual_resume: manual.get(name as string)},
      ...accounts.get(name as string)!,
      observation: {notices: name === 'opencode' ? [
        {code: 'opencode-unsupported', message_key: 'list.opencodeUnsupportedNotice'},
        {code: 'opencode-unreadable', message_key: 'list.opencodeUnreadableNotice'},
      ] : []}}))};
  assert.deepEqual(value.client_capabilities, expected, 'complete declared client presentation catalogue');
  // All descriptor strings are plain keys/operation names; assert the exact
  // serialized field rather than reformatting the historical response body.
  const field = '"client_capabilities": ' + JSON.stringify(expected).replace(/[:,]/g, '$& ') + ', ';
  assert.equal(text.split(field).length, 2, 'exactly one canonical additive field');
  if (!presentationBytesReported) {
    presentationBytesReported = true;
    const start = text.indexOf(field) + '"client_capabilities": '.length;
    console.log('validated client_capabilities value UTF-8 bytes:', Buffer.byteLength(text.slice(start, start + field.length - '"client_capabilities": '.length - 2)));
  }
  return text.replace(field, '');
}

type Normal = {status: number; headers: [string, string][]; skeleton: string; value: unknown};
const TIME_KEYS = new Set(['now', 'observed_at', 'start', 'end', 'lost_at', 'at', 'observed_stopped_at', 'seen', 'closed_at', 'received', 'time', 'started']);
const CLOCK_SLACK = 30;
/** A clock within this many seconds of the scenario's start is the run's: recorded as an offset from it. */
const RUN_CLOCK = 3600;

/** The revision of the default account root (the server's own home): hashed as the producers do, then masked. */
function defaultRevision(side: Side, kind: string): string {
  const root = path.join(side.where.home, kind === 'codex' ? '.codex' : '.claude');
  return crypto.createHash('sha256').update(`mesh-default-v1\0${kind}\0${root}`).digest('hex');
}
function maskText(text: string, side: Side): string {
  return ['codex', 'claude'].reduce((t, kind) => t.split(defaultRevision(side, kind)).join('<DEFAULT-REVISION>'), text)
    .split(side.where.home).join('<HOME>').split(side.work).join('<work>');
}

const isPidKey = (key: string): boolean => /pid/.test(key);

function clock(value: number, side: Side): unknown {
  return Math.abs(value - side.start) <= RUN_CLOCK ? {elapsed: value - side.start} : {clock: value};
}

function mask(value: unknown, side: Side, isolated: boolean, own: Set<number>, key = '', parent?: Record<string, unknown>): unknown {
  if (typeof value === 'string') {
    // the scripted host process's identity (pid:start ticks) is the run's
    if (key === 'host' && /^[0-9]+:[0-9]+$/.test(value)) return '<HOST>';
    // a terminal of the machine: its device, and its id by its process
    if (key === 'tty' && /^\/dev\/pts\/[0-9]+$/.test(value)) return '<pty>';
    if (key === 'id' && /^t[0-9]+$/.test(value) && side.pids.has(Number(value.slice(1)))) return `t<pid:${side.pids.get(Number(value.slice(1)))}>`;
    // the digest of the checkout's static files: it changes with every change to them (tests/client-version.test.ts)
    if (key === 'client_version' && /^[0-9a-f]{12}$/.test(value)) return '<client version>';
    return maskText(value, side);
  }
  if (typeof value === 'number') {
    if (TIME_KEYS.has(key)) return clock(value, side);
    // a duration from the start of its window (a fixed creation time) to the observation: recorded as its offset
    // from the run's start
    if (key === 'value' && parent && parent.source === 'management-lifecycle') {
      const from = (parent.window as {start?: unknown} | null | undefined)?.start;
      return typeof from === 'number' ? {elapsed: value + from - side.start} : clock(value, side);
    }
    // a size read from /proc: the run's
    if (key === 'value' && parent && typeof parent.source === 'string' && parent.source.startsWith('procfs')) return '<measured>';
    if (key === 'generation' && parent && 'instance' in parent) return isolated ? value - (side.base ?? value) : '<G>';
    if (isPidKey(key) && side.pids.has(value)) return `<pid:${side.pids.get(value)}>`;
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
        // time: only a full answer is checked, on the test's own rows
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

/** The skeleton of a JSON text: the folders, the instance token and the processes replaced, and the numbers that
 * are clocks (or generations, or measured values) masked; every other number is compared as written. */
const MASKED = /("(?:now|observed_at|start|end|lost_at|at|observed_stopped_at|seen|closed_at|received|time|started|value|generation)": )-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
function skeleton(text: string, side: Side): string {
  return maskText(text, side).replace(/"instance": "[0-9a-f]{16}"/g, '"instance": "<I>"')
    .replace(/("client_version": )"[0-9a-f]{12}"/g, '$1"<client version>"')
    .replace(MASKED, '$1#')
    .replace(/("[a-z_]*pid[a-z_]*": )(\d+)/g, (whole, head: string, pid: string) => (side.pids.has(Number(pid)) ? `${head}"<pid:${side.pids.get(Number(pid))}>"` : whole))
    .replace(/("host": )"[0-9]+:[0-9]+"/g, '$1"<HOST>"')
    .replace(/("tty": )"\/dev\/pts\/[0-9]+"/g, '$1"<pty>"')
    .replace(/("id": )"t([0-9]+)"/g, (whole, head: string, pid: string) => (side.pids.has(Number(pid)) ? `${head}"t<pid:${side.pids.get(Number(pid))}>"` : whole));
}

function normalise(response: Parsed, side: Side, isolated: boolean, own: Set<number>): Normal {
let text = response.body.toString('utf8');
let json: Record<string, unknown> | undefined;
try { json = JSON.parse(text); } catch { /* non-JSON response: retain the old byte comparison */ }
if (json && Array.isArray(json.mesh)) text = withoutClientCapabilities(text);
let value: unknown = text;
  try { value = mask(JSON.parse(text), side, isolated, own); } catch { /* not JSON: compared as text */ }
  // Without the namespace the machine's other terminals come and go, so an answer may carry `external` rows the
  // recording lacks: the byte-level skeleton is not checked in place (the masked values still are).
  const skel = isolated ? skeleton(text, side) : '<not compared>';
  return {status: response.status,
    headers: response.headers.filter(([name]) => !VOLATILE.has(name))
      // the length follows the digits of the clocks
      .map(([n, v]) => [n, n === 'content-length' ? '<len>' : v] as [string, string])
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    skeleton: skel, value};
}

/** Deep equality where clocks ({clock} or {elapsed}) agree within CLOCK_SLACK seconds. */
function same(a: unknown, b: unknown, where = '$'): string | undefined {
  const time = (v: unknown): [string, number] | undefined =>
    v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 1 && ('clock' in v || 'elapsed' in v)
      ? Object.entries(v)[0] as [string, number] : undefined;
  const ta = time(a), tb = time(b);
  if (ta !== undefined || tb !== undefined) {
    if (ta === undefined || tb === undefined || ta[0] !== tb[0]) return `${where}: ${JSON.stringify(a)} vs ${JSON.stringify(b)}`;
    return Math.abs(ta[1] - tb[1]) <= CLOCK_SLACK ? undefined : `${where}: clocks ${JSON.stringify(a)} vs ${JSON.stringify(b)}`;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      // the whole of both, never a prefix: a prefix of a long row hides which row or field differs
      const size = (v: unknown) => (Array.isArray(v) ? `${v.length} items` : typeof v);
      return `${where}: ${size(a)} vs ${size(b)}\n  recorded ${JSON.stringify(a)}\n  mesh-web ${JSON.stringify(b)}`;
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

function compareResponses(name: string, recorded: Normal, actual: Normal, isolated: boolean): string | undefined {
  if (recorded.status !== actual.status) return `${name}: status ${recorded.status} vs ${actual.status}`;
  const headers = same(recorded.headers, actual.headers, 'headers');
  if (headers) return `${name}: ${headers}`;
  if (isolated && recorded.skeleton !== actual.skeleton) {
    let i = 0;
    while (recorded.skeleton[i] === actual.skeleton[i]) i += 1;
    return `${name}: text differs at ${i}\n  recorded …${recorded.skeleton.slice(Math.max(0, i - 200), i + 200)}\n  mesh-web …${actual.skeleton.slice(Math.max(0, i - 200), i + 200)}`;
  }
  const body = same(recorded.value, actual.value, 'body');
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

function readJson(file: string): unknown {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return '<missing>'; }
}

async function scenario(isolated: boolean): Promise<void> {
  const children: ChildProcess[] = [];
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'listing-work-'));
  const pids = new Map<number, string>();
  let side: Side | undefined;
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
    const leader = (role: string, command: string, args: string[], cwd: string): number => {
      const pid = startLeader(command, args, cwd, children);
      pids.set(pid, role);
      return pid;
    };
    const shellPid = leader('shell', 'sleep', ['1000'], dirA);
    const claudePid = leader('claude', path.join(bin, 'claude'), [], dirB);
    const codexPid = leader('codex', path.join(bin, 'codex'), [], dirA);
    const noticePid = leader('notice', 'sleep', ['1001'], dirB);
    const accountPid = leader('account', 'sleep', ['1002'], dirA);
    const own = new Set<number>();
    let fixtureParent: string | undefined;
    if (spawnSync('sh', ['-c', 'command -v script'], {stdio: 'ignore'}).status === 0) {
      // an external terminal: a shell on a pseudo-terminal whose parent is `script`
      const terminal = spawn('script', ['-qfc', 'sh -c "sleep 1000; exit"', '/dev/null'], {cwd: dirA, stdio: 'ignore', detached: true});
      children.push(terminal);
      fixtureParent = String(process.pid);
      pids.set(terminal.pid!, 'terminal');
      await sleep(300);
      for (const entry of fs.readdirSync('/proc')) {
        if (!/^[0-9]+$/.test(entry)) continue;
        try {
          const stat = fs.readFileSync(`/proc/${entry}/stat`, 'utf8');
          const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
          if (Number(fields[1]) === terminal.pid) own.add(Number(entry));
        } catch { /* gone */ }
      }
      [...own].sort((a, b) => a - b).forEach((pid, i) => pids.set(pid, `external-${i}`));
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

    // In either mode, admit only terminals created by this fixture.
    const where = await scratchHome('listing-', {MESH_MESH_HISTORY_CMD: MESH_HISTORY,
      MESH_TEST_TERMINAL_PARENT: fixtureParent});
    delete where.env.MESH_FORGE_WATCH_AUTO_APPROVE;
    seedHome(where.home, claudePid, dirB);
    fs.mkdirSync(where.confDir, {recursive: true, mode: 0o700});
    const token = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(path.join(where.confDir, 'token'), token + '\n', {mode: 0o600});
    fs.writeFileSync(path.join(where.confDir, 'cookie-generation'), '0\n', {mode: 0o600});
    seedConf(where.confDir, sessions);
    side = {where, token, port: where.port, output: () => '', work, pids, start: Date.now() / 1000};
    const s = side;
    const socket = path.join(where.env.XDG_RUNTIME_DIR!, 'session-mesh', 'ptyhost.sock');
    s.host = await startHost(socket, control);
    const started = await runServer(where);
    s.server = started.child;
    s.output = started.output;
    assert.equal(started.result.listened, true, started.result.output);

    const observed: Record<string, unknown> = {};
    const keep = (key: string, value: unknown): void => {
      assert.ok(!Object.hasOwn(observed, key), `two answers recorded under ${key}`);
      observed[key] = value;
    };
    // the answers (parsed bodies), for the checks that the scenario covers what it claims
    const one = async (name: string, make: (side: Side) => Buffer, pipelined = false): Promise<Record<string, any>[]> => {
      const {data} = await exchange(s.port, make(s), {quiet: 90_000});
      const parsed = responses(data);
      for (const p of parsed) {
        const text = p.body.toString('utf8');
        if (s.base === undefined && /"instance"/.test(text)) s.base = (JSON.parse(text) as {generation: number}).generation;
      }
      const answers = parsed.map(p => normalise(p, s, isolated, own));
      for (const p of parsed) { try { const v = JSON.parse(p.body.toString('utf8')); if ('generation' in v) s.last = v; } catch { /* not JSON */ } }
      assert.ok(answers.length > 0 && (!pipelined || answers.length >= 2), `${name}: ${answers.length} answers`);
      keep(name, answers);
      return parsed.map(p => { try { return JSON.parse(p.body.toString('utf8')); } catch { return {}; } });
    };
    const get = (target = '/api/sessions', auth: Auth = {kind: 'bearer'}) =>
      (side: Side): Buffer => request(side, 'GET', target, auth);
    const event = (session: string, nonceValue: string, body: Record<string, unknown>) => (side: Side): Buffer =>
      request(side, 'POST', '/api/event', {kind: 'session', name: session, nonce: nonceValue}, JSON.stringify({v: 0, ...body}));

    // authentication of the listing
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
    if (own.size > 0) assert.ok(first!.external.length >= 1, 'an external terminal');
    assert.ok(first!.external.every((row: {pid: number}) => own.has(row.pid)),
      'the raw listing must exclude terminals from other fixtures');
    await one('cookie', get('/api/sessions', {kind: 'cookie'}));
    await one('second listing', get());
    // a delta with nothing changed, an unknown generation, a malformed since
    {
      const gen = s.last!.generation;
      await one('since current', side => request(side, 'GET', `/api/sessions?since=${gen}`, {kind: 'bearer'}));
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
      // the generation of the last full answer, before the change
      const gen = s.last!.generation;
      const newPid = leader('new', 'sleep', ['1003'], dirB);
      await sleep(100);
      sessions = [...sessions.filter(x => x.name !== 'codex1'),
        {name: 'new1', created: base + 6, pid: newPid, cwd: dirB, meta: {nonce: nonce('9'), agent: 'shell'}}];
      setHost('normal', sessions);
      await one('listing after a change', get());
      const [delta] = await one('since before the change', side => request(side, 'GET', `/api/sessions?since=${gen}`, {kind: 'bearer'}));
      assert.equal(delta!.full, false);
      assert.deepEqual(delta!.removed, ['codex1']);
      assert.ok(delta!.mesh.some((r: {name: string}) => r.name === 'new1'));
    }
    // the host restarts without two sessions: they become offers to restore
    {
      // the host stops before the list changes: no round reads the new list from the old host
      await stopHost(s.host);
      sessions = sessions.filter(x => x.name !== 'shell1' && x.name !== 'acct1');
      setHost('normal', sessions);
      s.host = await startHost(socket, control);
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
      const geminiPid = leader('gemini', path.join(bin, 'gemini'), [], dirA);
      const agyPid = leader('agy', path.join(bin, 'agy'), ['--conversation', 'agyconversation01'], dirB);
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

    // the files the rounds wrote, and the layout of the two written with json.dumps(indent=1): their text, clocks
    // and generations masked
    for (const file of ['sessions-snapshot.json', 'session-identities.json', 'mesh.json', 'management-sessions.json', 'conversation-names.json'])
      keep(`file ${file}`, mask(readJson(path.join(where.confDir, file)), s, true, own));
    for (const file of ['sessions-snapshot.json', 'session-identities.json'])
      keep(`file text ${file}`, isolated ? skeleton(fs.readFileSync(path.join(where.confDir, file), 'utf8'), s) : '<not compared>');

    const section = isolated ? 'in a PID namespace' : 'in place';
    if (WRITE) {
      // each section is recorded by a run of its own (MESH_LISTING_IN_PLACE=1 for the second)
      const kept = fs.existsSync(GOLDEN) ? JSON.parse(fs.readFileSync(GOLDEN, 'utf8')) as Record<string, unknown> : {};
      fs.writeFileSync(GOLDEN, `${JSON.stringify({...kept, [section]: observed}, null, 1)}\n`);
      return;
    }
    const golden = JSON.parse(fs.readFileSync(GOLDEN, 'utf8')) as Record<string, Record<string, unknown>>;
    const recorded = golden[section]!;
    // The Forges configuration can now create the first credential on a fresh install. mesh-web
    // initializes the private empty token store, whereas the reference server disabled the feature
    // until the directory was created manually. Expect the new exact value and wire representation
    // without replacing the historical reference-server recording.
    const withEmptyForgeStore = (answer: Normal): Normal => {
      if (!answer.value || typeof answer.value !== 'object' || Array.isArray(answer.value)) return answer;
      const value = answer.value as Record<string, unknown>;
      if (JSON.stringify(value.forgeWatch) !== '{"enabled":false,"autoApprove":false,"startupNotice":"credentials-missing"}')
        return answer;
      return {
        ...answer,
        value: {...value, forgeWatch: {enabled: true, autoApprove: false}},
        skeleton: answer.skeleton.replace(
          '"forgeWatch": {"enabled": false, "autoApprove": false, "startupNotice": "credentials-missing"}',
          '"forgeWatch": {"enabled": true, "autoApprove": false}'),
      };
    };
    assert.deepEqual(Object.keys(observed), Object.keys(recorded), 'the requests are the recorded ones');
    // Both committed recordings are reference-server outputs. The two lost sessions may be recorded as stopped or
    // recovered on the first answer after restart, depending on whether the management ledger or restart round
    // records them first. Accept the exact paired rows from the other section in that answer only; all other fields,
    // the text skeleton, the next answer and the files remain under the same exact comparisons.
    const failures: string[] = [];
    for (const key of Object.keys(recorded)) {
      if (key.startsWith('file text ')) {
        if (isolated && observed[key] !== recorded[key]) {
          const [a, b] = [recorded[key] as string, observed[key] as string];
          let i = 0;
          while (a[i] === b[i]) i += 1;
          failures.push(`${key} differs at ${i}:\n  recorded …${a.slice(Math.max(0, i - 300), i + 300)}\n  mesh-web …${b.slice(Math.max(0, i - 300), i + 300)}`);
        }
      } else if (key.startsWith('file ')) {
        const d = same(recorded[key], observed[key], key);
        if (d) failures.push(d);
      } else {
        const [a, b] = [recorded[key] as Normal[], observed[key] as Normal[]];
        if (a.length !== b.length) { failures.push(`${key}: ${a.length} answers recorded, ${b.length} given`); continue; }
        for (let i = 0; i < a.length; i += 1) {
          const name = `${key}${a.length > 1 ? `#${i}` : ''}`;
          const expected = withEmptyForgeStore(a[i]!);
          const d = compareResponses(name, expected, b[i]!, isolated);
          const otherSection = isolated ? 'in place' : 'in a PID namespace';
          const alternate = key === 'listing after a host restart' && i === 0
            ? listingParityAlternative(expected, withEmptyForgeStore((golden[otherSection]![key] as Normal[])[0]!), i) : undefined;
          if (d && (!alternate || compareResponses(name, alternate, b[i]!, isolated) !== undefined)) failures.push(d);
        }
      }
    }
    assert.deepEqual(failures, [], `${failures.length} of ${Object.keys(recorded).length} differ:\n${failures.join('\n')}\n--- server output\n${s.output().slice(-3000)}`);
    console.log(`listing: ${Object.keys(recorded).length} answers and files as recorded (${isolated ? 'own PID namespace' : 'in place'})`);
  } finally {
    if (side?.server) await stopServer(side.server);
    await stopHost(side?.host);
    if (side) removeScratch(side.where.scratch);
    for (const child of children) {
      try { process.kill(-child.pid!, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* gone */ } }
    }
    fs.rmSync(work, {recursive: true, force: true});
  }
}

if (INSIDE) {
  test('the native listing answers as recorded (in a PID namespace)', {timeout: 900_000}, async () => {
    await scenario(true);
  });
} else {
  test('the native listing answers as recorded', {timeout: 900_000}, async () => {
    if (IN_PLACE || !namespaces()) { await scenario(false); return; }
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
    assert.match(output, WRITE ? /the native listing answers as recorded/ : /listing: [0-9]+ answers and files as recorded/, 'the scenario ran');
  });
}
