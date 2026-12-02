// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// POST /api/kill/{name} and POST /api/restore/discard answered by the front (ocaml/front_lifecycle/lifecycle_ends.ml)
// against server.py. They need the state hub and the native listing producer, so the front is the test server with
// every native group (ocaml/web/lifecycle/test/front_all_web.exe), with no server.py behind it. Each side has its own
// home, configuration directory and real native PTY host running the same shell sessions; both get the same requests
// in the same order (a kill names each side's own creation time), and every answer must be equal byte for byte, but
// for the headers each server writes for itself. After them, each side's PTY host and recovery snapshot must show
// the same thing: the killed shell gone and never offered, the discarded offer gone, the others kept.
import assert from 'node:assert/strict';
import {spawn, type ChildProcess} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {nativePtyhost} from './helpers/native-ptyhost.ts';
import {removeScratch, REPO, runServer, scratchHome, stopServer, type Scratch} from './mesh-server-lib.ts';
import {nativeProbe} from './native-probe.ts';
import {request as hostRequest, waitFor} from './ptyhost-wire-lib.ts';
import {accepts, exchange, parseResponse, sleep, type Parsed} from './web-front-lib.ts';

const FRONT_ALL_WEB = nativeProbe('MESH_FRONT_ALL_WEB');
const HISTORY = process.env.MESH_MESH_HISTORY_CMD || path.join(REPO, 'ocaml/_build/default/bin/mesh_history_main.exe');
const VOLATILE = new Set(['date', 'connection', 'keep-alive', 'server']);
const HOST = 'mesh.test';
const SESSIONS = ['s1', 's2', 's3'];
const EMPTY_BOARD = {elements: [], appState: {}, files: {}, version: 0};

type Normal = {status: number; headers: [string, string][]; body: string};
const normalise = (response: Parsed): Normal => ({
  status: response.status,
  headers: response.headers.filter(([name]) => !VOLATILE.has(name)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  body: response.body.toString('utf8'),
});

type Snapshot = {live: {name: string}[]; lost: {name: string}[]};

/** One side: its home, its PTY host, its web server (server.py or the front). */
class Side {
  readonly label: string;
  readonly where: Scratch;
  token = '';
  host: ChildProcess | null = null;
  server: {stop: () => Promise<void>} | null = null;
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

  /** The PTY host's sessions: name to creation time. */
  async listed(): Promise<Map<string, number>> {
    const listed = await hostRequest(this.socket, {op: 'list'}) as {name: string; created: number}[];
    return new Map(listed.map(item => [item.name, item.created]));
  }

  snapshot(): Snapshot {
    return JSON.parse(fs.readFileSync(path.join(this.where.confDir, 'sessions-snapshot.json'), 'utf8')) as Snapshot;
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
    const child = spawn(FRONT_ALL_WEB, [path.join(REPO, 'static')], {env: this.where.env, stdio: ['ignore', 'pipe', 'pipe']});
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
    throw new Error(`front_all_web did not listen:\n${output}`);
  }

  async stopServer(): Promise<void> { await this.server?.stop(); this.server = null; }

  async send(raw: Buffer): Promise<Normal> {
    const {data} = await exchange(this.where.port, raw, {quiet: 8000});
    return normalise(parseResponse(data, raw.subarray(0, 5).toString('latin1') === 'HEAD '));
  }
}

function http(method: string, target: string, token: string, body?: string | Buffer): Buffer {
  const payload = body === undefined ? Buffer.alloc(0) : Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
  const head = `${method} ${target} HTTP/1.1\r\nHost: ${HOST}\r\nAuthorization: Bearer ${token}\r\n` +
    `Content-Type: application/json\r\nContent-Length: ${payload.length}\r\nConnection: close\r\n\r\n`;
  return Buffer.concat([Buffer.from(head, 'latin1'), payload]);
}

/** Lost sessions of the recovery snapshot: offers to discard, one whose folder is gone. */
function seededSnapshot(cwd: string, missing: string): string {
  const now = Date.now() / 1000;
  const lost = (name: string, created: number, where = cwd) =>
    ({name, cwd: where, created, agent: null, cmd: null, lost_at: now - 60, org: {label: null, folder: null, rank: null}});
  return JSON.stringify({version: 1, host: null, live: [], lost: [
    lost('old1', 1_700_000_000.25), lost('old2', 1_700_000_001), lost('old3', 1_700_000_002),
    lost('old4', 1_700_000_003, missing),
  ]}, null, 1);
}

test('the front kills a session and discards an offer as server.py does, on a real PTY host', {timeout: 600_000}, async () => {
  // a kill closes the session's conversation in the conversation-name registry through mesh-history
  assert.ok(fs.existsSync(HISTORY), `mesh-history is required: ${HISTORY} (set MESH_MESH_HISTORY_CMD or build bin/mesh_history_main.exe)`);
  const python = new Side('python', await scratchHome('front-ends-py-', {MESH_MESH_HISTORY_CMD: HISTORY}));
  const front = new Side('front', await scratchHome('front-ends-oc-', {MESH_MESH_HISTORY_CMD: HISTORY}));
  const sides = [python, front];
  let compared = 0;
  const statuses: [string, number][] = [];
  const failures: string[] = [];
  const shared = fs.mkdtempSync(path.join(os.tmpdir(), 'front-ends-cwd-'));
  /** The same request to each side in turn, built for that side; their answers must be equal. */
  const both = async (name: string, make: (side: Side) => Buffer | Promise<Buffer>): Promise<Normal[]> => {
    const answers: Normal[] = [];
    for (const side of sides) answers.push(await side.send(await make(side)));
    compared += 1;
    statuses.push([name, answers[0]!.status]);
    try { assert.deepEqual(answers[1], answers[0]); } catch {
      failures.push(`${name}:\n  python ${JSON.stringify(answers[0])}\n  front  ${JSON.stringify(answers[1])}`);
    }
    return answers;
  };
  const kill = (name: string, target: string, body: (created: number | undefined) => string) =>
    both(name, async side => http('POST', target, side.token, body((await side.listed()).get('s1'))));
  const discard = (name: string, body: string | Buffer) =>
    both(name, side => http('POST', '/api/restore/discard', side.token, body));
  try {
    const seeded = seededSnapshot(shared, path.join(shared, 'gone'));   // one text: the same lost_at on both sides
    for (const side of sides) {
      await side.startHost();
      await side.newSessions();
      fs.mkdirSync(side.where.confDir, {recursive: true, mode: 0o700});
      fs.writeFileSync(path.join(side.where.confDir, 'sessions-snapshot.json'), seeded, {mode: 0o600});
      // a board for a live shell, one for another of its incarnations, one for an offer: a kill and a discard
      // remove exactly the board of the incarnation they end
      const listed = await side.listed();
      fs.writeFileSync(path.join(side.where.confDir, 'board.json'), JSON.stringify({version: 1, boards: {
        s1: {created: listed.get('s1'), document: EMPTY_BOARD}, s2: {created: listed.get('s2'), document: EMPTY_BOARD},
        old3: {created: 1_700_000_002, document: EMPTY_BOARD}, old1: {created: 1_600_000_000, document: EMPTY_BOARD},
      }}), {mode: 0o600});
    }
    await python.startServer();
    // what server.py would have created: the token and the cookie generation 0
    fs.writeFileSync(path.join(front.where.confDir, 'token'), python.token + '\n', {mode: 0o600});
    fs.writeFileSync(path.join(front.where.confDir, 'cookie-generation'), '0\n', {mode: 0o600});
    await front.startServer();
    front.token = python.token;

    // POST /api/kill/{name}: the name, the body, the incarnation
    await kill('kill, invalid name', '/api/kill/a%20b', created => JSON.stringify({created}));
    await kill('kill, name too long', `/api/kill/${'n'.repeat(80)}`, created => JSON.stringify({created}));
    await kill('kill, empty body', '/api/kill/s1', () => '');
    await kill('kill, not json', '/api/kill/s1', () => '{"created":');
    await kill('kill, array', '/api/kill/s1', () => '[1]');
    await kill('kill, no created', '/api/kill/s1', () => '{}');
    for (const value of ['true', 'null', '"1"', '[1]', 'NaN', 'Infinity', '1e999'])
      await kill(`kill, created ${value}`, '/api/kill/s1', () => `{"created":${value}}`);
    await kill('kill, over 1 MiB', '/api/kill/s1', created => JSON.stringify({created, pad: 'x'.repeat(1 << 20)}));
    await kill('kill, unknown session', '/api/kill/nobody', created => JSON.stringify({created}));
    await kill('kill, another incarnation', '/api/kill/s1', created => JSON.stringify({created: (created ?? 0) + 1}));
    await both('kill, GET', side => http('GET', '/api/kill/s1', side.token));
    await both('kill, no credential', () => Buffer.from(`POST /api/kill/s1 HTTP/1.1\r\nHost: ${HOST}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`));
    const [stopped] = await kill('kill s1', '/api/kill/s1', created => JSON.stringify({created}));
    assert.equal(stopped!.status, 200, JSON.stringify(stopped));
    for (const side of sides)
      await waitFor(`${side.label}: s1 stopped`, 10000, async () => !(await side.listed()).has('s1'));
    await both('kill s1 again', side => http('POST', '/api/kill/s1', side.token, '{"created":1}'));

    // POST /api/restore/discard: the body, the names
    await discard('discard, empty body', '');
    await discard('discard, not json', '{"names":');
    await discard('discard, array', '[]');
    await discard('discard, names missing', '{}');
    await discard('discard, names not a list', '{"names":"old1"}');
    await discard('discard, a name not a string', '{"names":["old1",3]}');
    await discard('discard, an invalid name', '{"names":["a b"]}');
    await discard('discard, empty list', '{"names":[]}');
    await discard('discard, unknown', '{"names":["nobody"]}');
    await discard('discard, folder gone', '{"names":["old4"]}');
    await discard('discard old3', '{"names":["old3","old3"]}');
    await discard('discard, bad utf-8', Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d]));

    // the files: the killed shell is never offered, the discarded offers are gone, the others kept
    for (const side of sides) {
      await waitFor(`${side.label}: the snapshot without s1 live`, 15000, async () =>
        !side.snapshot().live.some(entry => entry.name === 's1'));
      const snapshot = side.snapshot();
      assert.deepEqual(snapshot.lost.map(entry => entry.name).sort(), ['old1', 'old2'], `${side.label}: the offers left`);
      assert.deepEqual([...(await side.listed()).keys()].sort(), ['s2', 's3'], `${side.label}: the sessions left`);
      const boards = JSON.parse(fs.readFileSync(path.join(side.where.confDir, 'board.json'), 'utf8')) as {boards: Record<string, unknown>};
      assert.deepEqual(Object.keys(boards.boards).sort(), ['old1', 's2'], `${side.label}: the boards left`);
    }
    for (const side of sides) {
      if (process.env.ENDS_DEBUG) console.log(side.label, side.output());
      assert.doesNotMatch(side.output(), /handler failed|not removed|Traceback/, `${side.label}: a cleanup failed`);
    }
    // the conversation-name registry: s1 closed by the kill, the others open (times are each side's own)
    const names = (side: Side): unknown =>
      (JSON.parse(fs.readFileSync(path.join(side.where.confDir, 'conversation-names.json'), 'utf8')) as Record<string, unknown>[])
        .map(({created: _c, seen: _s, closed_at: closed, ...rest}) => ({...rest, closed: closed !== null}))
        .sort((a, b) => String(a.name).localeCompare(String(b.name)));
    assert.deepEqual(names(front), names(python), 'the conversation names');
    assert.deepEqual((names(front) as {name: string; closed: boolean}[]).map(e => [e.name, e.closed]),
      [['s1', true], ['s2', false], ['s3', false]]);
    // the statuses themselves, not only their equality: the same failure on both sides must not pass
    const expected: Record<string, number> = {
      'kill, over 1 MiB': 413, 'kill, unknown session': 409, 'kill, another incarnation': 409, 'kill, GET': 405,
      'kill, no credential': 401, 'kill s1': 200, 'kill s1 again': 409, 'discard, empty list': 200,
      'discard, unknown': 200, 'discard, folder gone': 200, 'discard old3': 200,
    };
    assert.deepEqual(statuses, statuses.map(([name]) => [name, expected[name] ?? 400]), 'the statuses');
    assert.deepEqual(failures, [], `${failures.length} of ${compared} differ:\n${failures.join('\n')}`);
    console.log(`kill and discard: ${compared} requests compared, 0 differ`);
  } finally {
    fs.rmSync(shared, {recursive: true, force: true});
    for (const side of sides) {
      await side.stopServer().catch(() => undefined);
      await side.stopHost().catch(() => undefined);
      removeScratch(side.where.scratch);
    }
  }
});
