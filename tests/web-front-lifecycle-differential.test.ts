// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The lifecycle routes answered by the front (ocaml/front_lifecycle, ocaml/web/lifecycle) against server.py.
// mesh-web keeps them forwarded while server.py writes the same files behind it; the test server
// web/lifecycle/test/front_lifecycle_web.exe binds them, with no server.py behind it (a forwarded request is a 502).
// Each side has its own home, configuration directory and real native PTY host, with the same sessions; both get
// the same requests in the same order, and every answer must be equal byte for byte, but for the headers each server
// writes for itself (date, server, connection, keep-alive). The files the route writes (mesh.json) are compared
// once each side's creation times are replaced by the session names.
import assert from 'node:assert/strict';
import {spawn, type ChildProcess} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {nativePtyhost} from './helpers/native-ptyhost.ts';
import {freePort, removeScratch, REPO, runServer, scratchHome, stopServer, type Scratch} from './mesh-server-lib.ts';
import {nativeProbe} from './native-probe.ts';
import {request as hostRequest, waitFor} from './ptyhost-wire-lib.ts';
import {accepts, exchange, parseResponse, sleep, type Parsed} from './web-front-lib.ts';

const FRONT_LIFECYCLE_WEB = nativeProbe('MESH_FRONT_LIFECYCLE_WEB');
const HISTORY = process.env.MESH_MESH_HISTORY_CMD || path.join(REPO, 'ocaml/_build/default/bin/mesh_history_main.exe');
const VOLATILE = new Set(['date', 'connection', 'keep-alive', 'server']);
const HOST = 'mesh.test';
const SESSIONS = ['s1', 's2', 's3'];

type Normal = {status: number; headers: [string, string][]; body: string};
const normalise = (response: Parsed): Normal => ({
  status: response.status,
  headers: response.headers.filter(([name]) => !VOLATILE.has(name)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  body: response.body.toString('utf8'),
});

type Server = {stop: () => Promise<void>};

/** One side: its home, its PTY host, its web server (server.py or the front). */
class Side {
  readonly label: string;
  readonly where: Scratch;
  token = '';
  host: ChildProcess | null = null;
  server: Server | null = null;
  output: () => string = () => '';
  constructor(label: string, where: Scratch) { this.label = label; this.where = where; }

  get socket(): string { return path.join(this.where.env.XDG_RUNTIME_DIR!, 'session-mesh', 'ptyhost.sock'); }

  async startHost(): Promise<void> {
    fs.rmSync(this.socket, {force: true});
    const [command, ...args] = nativePtyhost();
    this.host = spawn(command!, args, {cwd: this.where.home, stdio: 'ignore',
      env: {PATH: this.where.env.PATH, HOME: this.where.home, XDG_RUNTIME_DIR: this.where.env.XDG_RUNTIME_DIR,
        LANG: 'C', SHELL: '/bin/sh'}});
    await waitFor(`${this.label}: the PTY host answering`, 10000, async () => {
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
    if (this.label === 'python') {
      const started = await runServer(this.where);
      assert.equal(started.result.listened, true, started.result.output);
      const child = started.child;
      this.output = started.output;
      this.server = {stop: () => stopServer(child)};
      this.token = fs.readFileSync(path.join(this.where.confDir, 'token'), 'utf8').trim();
      return;
    }
    let output = '';
    const child = spawn(FRONT_LIFECYCLE_WEB, [path.join(REPO, 'static')], {env: this.where.env, stdio: ['ignore', 'pipe', 'pipe']});
    child.stdout!.on('data', chunk => { output += chunk; });
    child.stderr!.on('data', chunk => { output += chunk; });
    this.output = () => output;
    const stop = async (): Promise<void> => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const closed = new Promise(resolve => child.on('close', resolve));
      child.kill('SIGTERM');
      await closed;
    };
    this.server = {stop};
    for (let attempt = 0; attempt < 400; attempt += 1) {
      if (child.exitCode !== null) break;
      if (output.includes('mesh-web on') && await accepts(this.where.port)) return;
      await sleep(25);
    }
    await stop();
    throw new Error(`front_lifecycle_web did not listen:\n${output}`);
  }

  async stopServer(): Promise<void> { await this.server?.stop(); this.server = null; }

  async send(raw: Buffer): Promise<Normal> {
    const {data} = await exchange(this.where.port, raw, {quiet: 8000});
    return normalise(parseResponse(data, raw.subarray(0, 5).toString("latin1") === "HEAD "));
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
function snapshot(cwd: string, missing: string): string {
  const now = Date.now() / 1000;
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

test('the front answers the lifecycle routes it binds as server.py does, on a real PTY host', {timeout: 600_000}, async () => {
  // server.py records a rename in the conversation names through mesh-history; without it, it answers 500
  assert.ok(fs.existsSync(HISTORY), `mesh-history is required: ${HISTORY} (set MESH_MESH_HISTORY_CMD or build bin/mesh_history_main.exe)`);
  const python = new Side('python', await scratchHome('front-life-py-', {MESH_MESH_HISTORY_CMD: HISTORY}));
  const front = new Side('front', await scratchHome('front-life-oc-', {MESH_MESH_HISTORY_CMD: HISTORY}));
  const sides = [python, front];
  let compared = 0;
  const failures: string[] = [];
  const cleanups: (() => void)[] = [];
  /** The same request to each side in turn; their answers must be equal. */
  const both = async (name: string, make: (token: string) => Buffer): Promise<Normal[]> => {
    const answers: Normal[] = [];
    for (const side of sides) answers.push(await side.send(make(side.token)));
    compared += 1;
    if (process.env.LIFE_DEBUG) console.log(name, JSON.stringify(answers[0]).slice(0, 300));
    try { assert.deepEqual(answers[1], answers[0]); } catch {
      failures.push(`${name}:\n  python ${JSON.stringify(answers[0])}\n  front  ${JSON.stringify(answers[1])}`);
    }
    return answers;
  };
  const op = (name: string, value: unknown): Promise<Normal[]> =>
    both(name, token => http('POST', '/api/organize', token, organize(value)));
  try {
    for (const side of sides) {
      await side.startHost();
      await side.newSessions();
    }
    const shared = fs.mkdtempSync(path.join(os.tmpdir(), 'front-life-cwd-'));
    const seeded = snapshot(shared, path.join(shared, 'gone'));   // one text: the same lost_at on both sides
    for (const side of sides) {
      fs.mkdirSync(side.where.confDir, {recursive: true, mode: 0o700});
      fs.writeFileSync(path.join(side.where.confDir, 'sessions-snapshot.json'), seeded, {mode: 0o600});
    }
    cleanups.push(() => fs.rmSync(shared, {recursive: true, force: true}));
    await python.startServer();
    // what server.py would have created: the token and the cookie generation 0
    fs.mkdirSync(front.where.confDir, {recursive: true, mode: 0o700});
    fs.writeFileSync(path.join(front.where.confDir, 'token'), python.token + '\n', {mode: 0o600});
    fs.writeFileSync(path.join(front.where.confDir, 'cookie-generation'), '0\n', {mode: 0o600});
    await front.startServer();
    front.token = python.token;
    const control = await front.send(http('GET', '/api/sessions', front.token));
    assert.equal(control.status, 502, 'the front has no backend: /api/sessions stays forwarded');

    // the body
    await both('empty body', token => http('POST', '/api/organize', token, ''));
    await both('not json', token => http('POST', '/api/organize', token, '{"op":'));
    await both('array', token => http('POST', '/api/organize', token, '[1]'));
    await both('string', token => http('POST', '/api/organize', token, '"x"'));
    await both('bad utf-8', token => http('POST', '/api/organize', token, Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d])));
    await both('NaN', token => http('POST', '/api/organize', token, '{"op":"folder-add","name":NaN}'));
    await both('duplicate key', token => http('POST', '/api/organize', token, '{"op":"folder-add","name":"a","name":"Dup"}'));
    await both('over 1 MiB', token => http('POST', '/api/organize', token, organize({op: 'folder-add', name: 'x'.repeat(1 << 20)})));
    await both('GET', token => http('GET', '/api/organize', token));
    await both('no credential', () => Buffer.from(`POST /api/organize HTTP/1.1\r\nHost: ${HOST}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`));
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
    // the lost sessions of the recovery snapshot follow the rename (server.py's round also rewrites its live ones)
    const lostOf = (side: Side): unknown =>
      JSON.parse(fs.readFileSync(path.join(side.where.confDir, 'sessions-snapshot.json'), 'utf8')).lost;
    assert.deepEqual(lostOf(front), lostOf(python), 'the lost entries of the snapshot after the folder rename');
    assert.equal((lostOf(front) as {name: string; org: {folder: string}}[]).find(e => e.name === 'old9')?.org.folder, 'Work');
    await op('folder-rename unknown', {op: 'folder-rename', old: 'Projects', new: 'Else'});
    await op('folder-rename to existing', {op: 'folder-rename', old: 'Work', new: 'Été 🚀'});
    await op('folder-rename same', {op: 'folder-rename', old: 'Work', new: ' Work '});
    await op('folder-rename empty', {op: 'folder-rename', old: 'Work', new: ''});
    await op('folder-move', {op: 'folder-move', name: 'Work', before: 'Bidi name'});
    await op('folder-move unknown', {op: 'folder-move', name: 'Nowhere', before: 'Work'});
    await op('folder-remove', {op: 'folder-remove', name: 'Bidi name'});
    await op('folder-remove unknown', {op: 'folder-remove', name: 'Nowhere'});
    assert.deepEqual(await front.meshJson(), await python.meshJson(), 'mesh.json');
    for (const side of sides) {
      const registry = fs.readFileSync(path.join(side.where.confDir, 'conversation-names.json'), 'utf8');
      assert.ok(registry.includes('Chosen name'), `${side.label}: the rename is recorded in the conversation names`);
    }

    // a corrupt mesh.json is set aside and the organisation starts again
    for (const side of sides) fs.writeFileSync(path.join(side.where.confDir, 'mesh.json'), '{"folders": 3}');
    await op('after a corrupt file', {op: 'folder-add', name: 'Fresh'});
    for (const side of sides) {
      const aside = fs.readdirSync(side.where.confDir).filter(name => name.startsWith('mesh.json.corrupt-'));
      assert.equal(aside.length, 1, `${side.label}: the corrupt file set aside`);
    }
    for (const side of sides) fs.writeFileSync(path.join(side.where.confDir, 'mesh.json'), Buffer.from([0xff, 0xfe]));
    await op('after a file that is not UTF-8', {op: 'folder-add', name: 'Again'});

    // concurrent requests: each side serialises them; the arrival order may differ, the outcome may not
    const names = Array.from({length: 8}, (_, i) => `Folder ${i}`);
    const parallel = await Promise.all(sides.map(side => Promise.all(names.map(name =>
      side.send(http('POST', '/api/organize', side.token, organize({op: 'folder-add', name})))))));
    compared += names.length;
    for (const answers of parallel) assert.deepEqual(answers.map(a => a.status), names.map(() => 200));
    const [pyState, ocState] = await op('read after the concurrent adds', {op: 'folder-add', name: 'Fresh'});
    const folders = (answer: Normal): string[] => (JSON.parse(answer.body).folders as string[]).slice().sort();
    assert.deepEqual(folders(ocState!), folders(pyState!));
    await op('move after the concurrent adds', {op: 'move', id: 's2', folder: 'Folder 3', before: 's1'});

    // GET /api/restore/rebind: the owner's browser only, the legacy offers of the snapshot
    await both('rebind offers', token => withCookie('GET', '/api/restore/rebind', token));
    await both('rebind offers HEAD', token => withCookie('HEAD', '/api/restore/rebind', token));
    await both('rebind offers, bearer', token => http('GET', '/api/restore/rebind', token));
    await both('rebind offers, no credential', () => Buffer.from(`GET /api/restore/rebind HTTP/1.1\r\nHost: ${HOST}\r\nConnection: close\r\n\r\n`));
    const [offered] = await both('rebind offers again', token => withCookie('GET', '/api/restore/rebind', token));
    assert.deepEqual((JSON.parse(offered!.body).offers as {expected: {name: string}}[]).map(o => o.expected.name).sort(), ['old1', 'old7']);

    // the web server restarted: what was written is read back
    for (const side of sides) await side.stopServer();
    await python.startServer();
    await front.startServer();
    await op('after a server restart', {op: 'folder-add', name: 'Fresh'});

    // the PTY host stopped (SIGSTOP: no reply within the timeout), then gone, then restarted without sessions
    for (const side of sides) side.host!.kill('SIGSTOP');
    await op('host not answering', {op: 'folder-add', name: 'Late'});
    for (const side of sides) side.host!.kill('SIGCONT');
    for (const side of sides) await side.stopHost();
    await op('host gone', {op: 'folder-add', name: 'Late'});
    for (const side of sides) await side.startHost();
    await op('host restarted, sessions gone', {op: 'folder-add', name: 'Late'});
    await op('move a session that ended', {op: 'move', id: 's1', folder: 'Work'});
    assert.deepEqual(await front.meshJson(), await python.meshJson(), 'mesh.json after the host restart');

    assert.deepEqual(failures, [], `${failures.length} of ${compared} differ:\n${failures.join('\n')}`);
    console.log(`lifecycle routes: ${compared} requests compared, 0 differ`);
  } finally {
    for (const cleanup of cleanups) cleanup();
    for (const side of sides) {
      await side.stopServer().catch(() => undefined);
      side.host?.kill('SIGCONT');
      await side.stopHost().catch(() => undefined);
      removeScratch(side.where.scratch);
    }
  }
});
