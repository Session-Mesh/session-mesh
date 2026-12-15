// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The lifecycle routes (POST /api/organize, GET /api/restore/rebind) answered by mesh-web (ocaml/front_lifecycle,
// ocaml/web/lifecycle) on a real native PTY host with three sessions and a seeded recovery snapshot. Every answer
// (status, fields but those the server writes for itself, body) and the files the routes write (mesh.json with each
// creation time replaced by its session's name, the lost entries of the snapshot) must equal the ones recorded in
// tests/fixtures/golden/web-front-lifecycle.json, which holds server.py's answers to the same requests in the same
// order. The scratch folders and the snapshot's loss time are recorded as placeholders. MESH_WRITE_VECTORS=1
// rewrites the file from the server the harness starts.
import assert from 'node:assert/strict';
import {spawn, type ChildProcess} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {isDeepStrictEqual} from 'node:util';
import {GOLDEN_DIR} from './helpers/golden.ts';
import {nativePtyhost} from './helpers/native-ptyhost.ts';
import {removeScratch, REPO, runServer, scratchHome, stopServer, type Scratch} from './mesh-server-lib.ts';
import {request as hostRequest, waitFor} from './ptyhost-wire-lib.ts';
import {exchange, parseResponse, type Parsed} from './web-front-lib.ts';

const GOLDEN = path.join(GOLDEN_DIR, 'web-front-lifecycle.json');
// lengths in the answers (Content-Length, a transcript's bytes) count the scratch folder's path: it is made under
// /tmp, as when the answers were recorded
process.env.TMPDIR = '/tmp';
const WRITE = process.env.MESH_WRITE_VECTORS === '1';
const HISTORY = process.env.MESH_MESH_HISTORY_CMD || path.join(REPO, 'ocaml/_build/default/bin/mesh_history_main.exe');
const VOLATILE = new Set(['date', 'connection', 'keep-alive', 'server']);
const HOST = 'mesh.test';
const SESSIONS = ['s1', 's2', 's3'];

type Normal = {status: number; headers: [string, string][]; body: string};
// a length is recorded as the body's when it is (a body may hold a scratch folder, whose length is the run's)
const normalise = (response: Parsed): Normal => ({
  status: response.status,
  headers: response.headers.filter(([name]) => !VOLATILE.has(name)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, value]): [string, string] => [name, name === 'content-length' && Number(value) === response.body.length ? '<the body>' : value]),
  body: response.body.toString('utf8'),
});

/** The server, its home, its PTY host. */
class Side {
  readonly where: Scratch;
  token = '';
  host: ChildProcess | null = null;
  server: ChildProcess | null = null;
  output: () => string = () => '';
  constructor(where: Scratch) { this.where = where; }

  get socket(): string { return path.join(this.where.env.XDG_RUNTIME_DIR!, 'session-mesh', 'ptyhost.sock'); }

  async startHost(): Promise<void> {
    fs.rmSync(this.socket, {force: true});
    const [command, ...args] = nativePtyhost();
    this.host = spawn(command!, args, {cwd: this.where.home, stdio: 'ignore',
      env: {PATH: this.where.env.PATH, HOME: this.where.home, XDG_RUNTIME_DIR: this.where.env.XDG_RUNTIME_DIR,
        LANG: 'C', SHELL: '/bin/sh'}});
    await waitFor('the PTY host answering', 10000, async () => {
      if (!fs.existsSync(this.socket)) return false;
      try { await hostRequest(this.socket, {op: 'list'}); return true; } catch { return false; }
    });
  }

  async stopHost(): Promise<void> {
    const host = this.host;
    if (!host || host.exitCode !== null || host.signalCode !== null) return;
    const gone = new Promise(resolve => host.once('close', resolve));
    host.kill('SIGKILL');
    await gone;
  }

  async newSessions(): Promise<void> {
    for (const name of SESSIONS) {
      const reply = await hostRequest(this.socket, {op: 'new', name, cwd: this.where.home, command: null,
        env: {MESH_SESSION: name}, meta: {agent: null, known_agent: null, nonce: `n-${name}`}}) as Record<string, unknown>;
      assert.equal(reply.ok, true, JSON.stringify(reply));
    }
  }

  /** The creation time of each listed session, by name. */
  async created(): Promise<Map<number, string>> {
    const listed = await hostRequest(this.socket, {op: 'list'}) as {name: string; created: number}[];
    return new Map(listed.map(item => [item.created, item.name]));
  }

  async startServer(): Promise<void> {
    const started = await runServer(this.where);
    assert.equal(started.result.listened, true, started.result.output);
    this.server = started.child;
    this.output = started.output;
    this.token = fs.readFileSync(path.join(this.where.confDir, 'token'), 'utf8').trim();
  }

  async stopServer(): Promise<void> {
    if (this.server) await stopServer(this.server);
    this.server = null;
  }

  async send(raw: Buffer): Promise<Normal> {
    const {data} = await exchange(this.where.port, raw, {quiet: 8000});
    return normalise(parseResponse(data, raw.subarray(0, 5).toString('latin1') === 'HEAD '));
  }

  /** mesh.json with each creation time replaced by its session's name. */
  async meshJson(): Promise<unknown> {
    const file = path.join(this.where.confDir, 'mesh.json');
    if (!fs.existsSync(file)) return null;
    const names = await this.created().catch(() => new Map<number, string>());
    const data = JSON.parse(fs.readFileSync(file, 'utf8')) as {sessions?: Record<string, Record<string, unknown>>};
    for (const entry of Object.values(data.sessions ?? {})) {
      if (typeof entry.created === 'number') entry.created = names.get(entry.created) ?? 'unknown incarnation';
      delete entry.bound_at;
    }
    return data;
  }
}

function http(method: string, target: string, token: string, body?: string | Buffer, extra = ''): Buffer {
  const payload = body === undefined ? Buffer.alloc(0) : Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
  const head = `${method} ${target} HTTP/1.1\r\nHost: ${HOST}\r\nAuthorization: Bearer ${token}\r\n${extra}` +
    `Content-Type: application/json\r\nContent-Length: ${payload.length}\r\nConnection: close\r\n\r\n`;
  return Buffer.concat([Buffer.from(head, 'latin1'), payload]);
}

const organize = (op: unknown): string => JSON.stringify(op);

function ownerCookie(token: string): string {
  return `mesh_auth=${crypto.createHmac('sha256', token).update('session-mesh').digest('hex')}`;
}

function withCookie(method: string, target: string, token: string): Buffer {
  return Buffer.from(`${method} ${target} HTTP/1.1\r\nHost: ${HOST}\r\nCookie: ${ownerCookie(token)}\r\n` +
    'Connection: close\r\n\r\n', 'latin1');
}

/** Lost sessions of the recovery snapshot: one legacy offer to rebind, and the ones the projection leaves out. */
function snapshot(cwd: string, missing: string, now: number): string {
  const sid = (n: number): string => `${n}1111111-2222-4333-8444-555555555555`;
  const lost = (name: string, created: number, agent: unknown, extra: Record<string, unknown> = {}, where = cwd) =>
    ({name, cwd: where, created, agent, cmd: 'claude', lost_at: now - 60, org: {label: 'Old work', folder: null, rank: null}, ...extra});
  const claude = (n: number): unknown => ({type: 'claude', session_id: sid(n), argv: ['claude', '--resume', sid(n)]});
  return JSON.stringify({version: 1, host: null, live: [], lost: [
    lost('old1', 1_700_000_000.25, claude(1), {account: 'work'}),
    lost('old2', 1_700_000_001, {type: 'codex', session_id: sid(2), argv: ['codex']}, {account: 'work', account_context_revision: 'a'.repeat(64)}),
    lost('old3', 1_700_000_002, claude(3)),
    lost('old4', 1_700_000_003, claude(4), {account: 'work'}, missing),
    lost('old5', 1_700_000_004, {type: 'pi', session_id: sid(5), argv: ['pi']}, {account: 'work'}),
    lost('old6', 1_700_000_005, claude(6), {account: 'work', restoring: {nonce: 'b'.repeat(32)}}),
    lost('old7', 1_700_000_006, {type: 'codex', session_id: sid(7), argv: ['codex', 'resume', sid(7)]}, {account: 'other-1'}),
    lost('old8', 1_700_000_007, {type: 'claude', session_id: null, argv: ['claude']}, {account: 'work'}),
    // filed in the folder the owner renames: the rename carries it into the snapshot (respawn.rename_folder)
    lost('old9', 1_700_000_008, null, {cmd: null, org: {label: 'Filed', folder: 'Projects', rank: 2}}),
  ]}, null, 1);
}

test('mesh-web answers the lifecycle routes as recorded, on a real PTY host', {timeout: 600_000}, async () => {
  // a rename is recorded in the conversation names through mesh-history
  assert.ok(fs.existsSync(HISTORY), `mesh-history is required: ${HISTORY} (set MESH_MESH_HISTORY_CMD or build bin/mesh_history_main.exe)`);
  const side = new Side(await scratchHome('front-life-', {MESH_MESH_HISTORY_CMD: HISTORY}));
  const shared = fs.mkdtempSync(path.join(os.tmpdir(), 'front-life-cwd-'));
  const now = Math.floor(Date.now() / 1000);
  /** Run-specific values as placeholders: the scratch folders, the time the snapshot's sessions were lost. */
  /** The folders added concurrently, by their arrival: "Folder 5" is written "Folder #0" if it came first. */
  let arrival: string[] = [];
  const stable = (value: unknown): unknown => {
    if (typeof value === 'string') {
      let text = value.replaceAll(shared, '<cwd>').replaceAll(side.where.scratch, '<scratch>').replaceAll(String(now - 60), '<lost_at>');
      text = text.replace(/Folder (\d)/g, (whole, digit: string) => (arrival.includes(whole) ? `Folder #${arrival.indexOf(whole)}` : `Folder ${digit}`));
      return text;
    }
    if (value === now - 60) return '<lost_at>';
    if (Array.isArray(value)) return value.map(stable);
    if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, stable(v)]));
    return value;
  };
  const observed: Record<string, unknown> = {};
  const keep = (key: string, value: unknown): void => {
    assert.ok(!Object.hasOwn(observed, key), `two answers recorded under ${key}`);
    observed[key] = stable(value);
  };
  const ask = async (name: string, make: (token: string) => Buffer): Promise<Normal> => {
    const answer = await side.send(make(side.token));
    keep(name, answer);
    return answer;
  };
  const op = (name: string, value: unknown): Promise<Normal> => ask(name, token => http('POST', '/api/organize', token, organize(value)));
  try {
    await side.startHost();
    await side.newSessions();
    fs.mkdirSync(side.where.confDir, {recursive: true, mode: 0o700});
    fs.writeFileSync(path.join(side.where.confDir, 'sessions-snapshot.json'), snapshot(shared, path.join(shared, 'gone'), now), {mode: 0o600});
    await side.startServer();

    // the body
    await ask('empty body', token => http('POST', '/api/organize', token, ''));
    await ask('not json', token => http('POST', '/api/organize', token, '{"op":'));
    await ask('array', token => http('POST', '/api/organize', token, '[1]'));
    await ask('string', token => http('POST', '/api/organize', token, '"x"'));
    await ask('bad utf-8', token => http('POST', '/api/organize', token, Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d])));
    await ask('NaN', token => http('POST', '/api/organize', token, '{"op":"folder-add","name":NaN}'));
    await ask('duplicate key', token => http('POST', '/api/organize', token, '{"op":"folder-add","name":"a","name":"Dup"}'));
    await ask('over 1 MiB', token => http('POST', '/api/organize', token, organize({op: 'folder-add', name: 'x'.repeat(1 << 20)})));
    await ask('GET', token => http('GET', '/api/organize', token));
    await ask('no credential', () => Buffer.from(`POST /api/organize HTTP/1.1\r\nHost: ${HOST}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`));
    // key types, operations
    for (const key of ['id', 'label', 'folder', 'before', 'name', 'old', 'new'])
      await op(`${key} not a string`, {op: 'rename', [key]: 5});
    await op('no op', {});
    await op('unknown op', {op: 'explode'});
    await op('op number', {op: 3});
    await op('folder-add', {op: 'folder-add', name: 'Projects'});
    await op('folder-add again', {op: 'folder-add', name: 'Projects'});
    await op('folder-add empty', {op: 'folder-add', name: '  \t '});
    await op('folder-add controls', {op: 'folder-add', name: 'Bi‮di\u0007 \n  name'});
    await op('folder-add long', {op: 'folder-add', name: 'L'.repeat(300)});
    await op('folder-add non-ascii', {op: 'folder-add', name: 'Été 🚀'});
    await op('move to Projects', {op: 'move', id: 's1', folder: 'Projects'});
    await op('move unknown session', {op: 'move', id: 'nobody', folder: 'Projects'});
    await op('move to unknown folder', {op: 'move', id: 's2', folder: 'Nowhere'});
    await op('move id null', {op: 'move', id: null});
    await op('move with order', {op: 'move', id: 's3', folder: null, order: ['s3', 's2', 'nobody', 's3'], before: 's2'});
    await op('move with order not strings', {op: 'move', id: 's2', order: ['s1', 4], before: 'nobody'});
    await op('rename', {op: 'rename', id: 's1', label: 'Chosen name'});
    await op('rename controls', {op: 'rename', id: 's2', label: '\u0000Tab\there⁦'});
    await op('rename long', {op: 'rename', id: 's3', label: 'é'.repeat(200)});
    await op('rename unknown', {op: 'rename', id: 'nobody', label: 'x'});
    await op('rename clear', {op: 'rename', id: 's3', label: null});
    await op('folder-rename', {op: 'folder-rename', old: 'Projects', new: 'Work'});
    // the lost sessions of the recovery snapshot follow the rename
    const lost = JSON.parse(fs.readFileSync(path.join(side.where.confDir, 'sessions-snapshot.json'), 'utf8')).lost;
    keep('file: the lost entries of the snapshot after the folder rename', lost);
    assert.equal((lost as {name: string; org: {folder: string}}[]).find(e => e.name === 'old9')?.org.folder, 'Work');
    await op('folder-rename unknown', {op: 'folder-rename', old: 'Projects', new: 'Else'});
    await op('folder-rename to existing', {op: 'folder-rename', old: 'Work', new: 'Été 🚀'});
    await op('folder-rename same', {op: 'folder-rename', old: 'Work', new: ' Work '});
    await op('folder-rename empty', {op: 'folder-rename', old: 'Work', new: ''});
    await op('folder-move', {op: 'folder-move', name: 'Work', before: 'Bidi name'});
    await op('folder-move unknown', {op: 'folder-move', name: 'Nowhere', before: 'Work'});
    await op('folder-remove', {op: 'folder-remove', name: 'Bidi name'});
    await op('folder-remove unknown', {op: 'folder-remove', name: 'Nowhere'});
    keep('file: mesh.json', await side.meshJson());
    const registry = fs.readFileSync(path.join(side.where.confDir, 'conversation-names.json'), 'utf8');
    assert.ok(registry.includes('Chosen name'), 'the rename is recorded in the conversation names');

    // a corrupt mesh.json is set aside and the organisation starts again
    fs.writeFileSync(path.join(side.where.confDir, 'mesh.json'), '{"folders": 3}');
    await op('after a corrupt file', {op: 'folder-add', name: 'Fresh'});
    const aside = fs.readdirSync(side.where.confDir).filter(name => name.startsWith('mesh.json.corrupt-'));
    assert.equal(aside.length, 1, 'the corrupt file set aside');
    fs.writeFileSync(path.join(side.where.confDir, 'mesh.json'), Buffer.from([0xff, 0xfe]));
    await op('after a file that is not UTF-8', {op: 'folder-add', name: 'Again'});

    // concurrent requests: the server serialises them; the arrival order may vary, the outcome may not
    const names = Array.from({length: 8}, (_, i) => `Folder ${i}`);
    const parallel = await Promise.all(names.map(name =>
      side.send(http('POST', '/api/organize', side.token, organize({op: 'folder-add', name})))));
    assert.deepEqual(parallel.map(a => a.status), names.map(() => 200));
    const state = await side.send(http('POST', '/api/organize', side.token, organize({op: 'folder-add', name: 'Fresh'})));
    arrival = (JSON.parse(state.body).folders as string[]).filter(name => names.includes(name));
    assert.deepEqual(arrival.slice().sort(), names, 'every concurrent add kept');
    keep('read after the concurrent adds', state);
    // The oracle names these concurrent folders by arrival. Select its fourth
    // folder, not a launch-order label whose normalized identity can vary.
    const moveFolder = arrival[3];
    assert.ok(moveFolder, 'the fourth concurrently added folder exists');
    await op('move after the concurrent adds', {op: 'move', id: 's2', folder: moveFolder, before: 's1'});

    // GET /api/restore/rebind: the owner's browser only, the legacy offers of the snapshot
    await ask('rebind offers', token => withCookie('GET', '/api/restore/rebind', token));
    await ask('rebind offers HEAD', token => withCookie('HEAD', '/api/restore/rebind', token));
    await ask('rebind offers, bearer', token => http('GET', '/api/restore/rebind', token));
    await ask('rebind offers, no credential', () => Buffer.from(`GET /api/restore/rebind HTTP/1.1\r\nHost: ${HOST}\r\nConnection: close\r\n\r\n`));
    const offered = await ask('rebind offers again', token => withCookie('GET', '/api/restore/rebind', token));
    assert.deepEqual((JSON.parse(offered.body).offers as {expected: {name: string}}[]).map(o => o.expected.name).sort(), ['old1', 'old7']);

    // the web server restarted: what was written is read back
    await side.stopServer();
    await side.startServer();
    await op('after a server restart', {op: 'folder-add', name: 'Fresh'});

    // the PTY host stopped (SIGSTOP: no reply within the timeout), then gone, then restarted without sessions
    side.host!.kill('SIGSTOP');
    await op('host not answering', {op: 'folder-add', name: 'Late'});
    side.host!.kill('SIGCONT');
    await side.stopHost();
    await op('host gone', {op: 'folder-add', name: 'Late'});
    await side.startHost();
    await op('host restarted, sessions gone', {op: 'folder-add', name: 'Late'});
    await op('move a session that ended', {op: 'move', id: 's1', folder: 'Work'});
    keep('file: mesh.json after the host restart', await side.meshJson());

    if (WRITE) {
      fs.writeFileSync(GOLDEN, `${JSON.stringify(observed, null, 1)}\n`);
      return;
    }
    const recorded = JSON.parse(fs.readFileSync(GOLDEN, 'utf8')) as Record<string, unknown>;
    assert.deepEqual(Object.keys(observed), Object.keys(recorded), 'the requests are the recorded ones');
    const failures = Object.keys(recorded).filter(key => !isDeepStrictEqual(observed[key], recorded[key]))
      .map(key => `${key}:\n  recorded ${JSON.stringify(recorded[key]).slice(0, 700)}\n  mesh-web ${JSON.stringify(observed[key]).slice(0, 700)}`);
    assert.deepEqual(failures, [], `${failures.length} of ${Object.keys(recorded).length} differ:\n${failures.join('\n')}`);
    console.log(`lifecycle routes: ${Object.keys(recorded).length} answers and files as recorded`);
  } finally {
    fs.rmSync(shared, {recursive: true, force: true});
    await side.stopServer().catch(() => undefined);
    side.host?.kill('SIGCONT');
    await side.stopHost().catch(() => undefined);
    removeScratch(side.where.scratch);
  }
});
