// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The session-action routes the front binds (ocaml/front_lifecycle/front_session_actions.ml,
// ocaml/web/lifecycle/session_action_routes.ml) against server.py: POST /api/session-actions/{id}/claim and
// GET /api/session-actions/operator/switch/{id}, on the request store session-requests.sqlite3. The test server
// web/lifecycle/test/front_lifecycle_web.exe binds them, with no server.py behind it (a forwarded request is a 502).
//
// Each side has its own home, configuration directory and real native PTY host. server.py writes the requests (an
// agent's POST /api/session-actions/@self/request, still forwarded by the front); its database, copied while both
// servers are stopped, seeds the front, so the front opens a store server.py wrote. Rows the routes need and that no
// route of either side writes (an operator's switch receipt, an execution cut by a restart, an expired lease) are
// added to both databases alike. Then both get the same requests in the same order, and every answer must be equal
// byte for byte, but for the headers each server writes for itself (date, server, connection, keep-alive) and for
// the lease each side drew: a lease secret (claim_nonce) and its expiry (lease_expires_at), checked for their form,
// then masked. The databases are compared as rows (secrets and expiries masked) and schema, and their file modes.
import assert from 'node:assert/strict';
import {spawn, type ChildProcess} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {nativePtyhost} from './helpers/native-ptyhost.ts';
import {removeScratch, REPO, runServer, scratchHome, stopServer, type Scratch} from './mesh-server-lib.ts';
import {nativeProbe} from './native-probe.ts';
import {request as hostRequest, waitFor} from './ptyhost-wire-lib.ts';
import {accepts, exchange, parseResponse, sleep, type Parsed} from './web-front-lib.ts';

const FRONT_LIFECYCLE_WEB = nativeProbe('MESH_FRONT_LIFECYCLE_WEB');
const VOLATILE = new Set(['date', 'connection', 'keep-alive', 'server']);
const HOST = 'mesh.test';
const NONCE = (c: string): string => c.repeat(32);
// agent1 and agent2 run an agent the mailbox knows (their token is an agent's); shell1 does not
const SESSIONS: {name: string; meta: Record<string, unknown>}[] = [
  {name: 'agent1', meta: {agent: 'claude', known_agent: 'claude', nonce: NONCE('a')}},
  {name: 'agent2', meta: {agent: 'codex', known_agent: 'codex', nonce: NONCE('b')}},
  {name: 'shell1', meta: {agent: null, known_agent: null, nonce: NONCE('c')}},
];
const SECRET = /^[A-Za-z0-9_-]{32}$/;
const TAB = (c: string): string => c.repeat(32);

type Normal = {status: number; headers: [string, string][]; body: string; masked: boolean};

/** A lease secret and its expiry differ by side: their form is checked, then they are masked. */
function mask(body: string, side: string): {body: string; masked: boolean} {
  let masked = false;
  // in the raw text, so that the rest of the body (separators, escapes, number forms) is still compared byte for byte
  const text = body
    .replace(/"claim_nonce": ?"([^"]*)"/g, (whole, secret: string) => {
      assert.match(secret, SECRET, `${side}: a lease secret of 24 random bytes`);
      masked = true;
      return whole.replace(secret, '<secret>');
    })
    .replace(/"lease_expires_at": ?(-?[0-9][0-9.eE+-]*)/g, (whole, digits: string) => {
      const value = Number(digits);
      if (SEEDED_EXPIRIES.has(value)) return whole;
      assert.ok(Number.isFinite(value) && Math.abs(value - Date.now() / 1000) < 3600, `${side}: a lease expiry near now`);
      masked = true;
      return whole.replace(digits, '"<expiry>"');
    });
  return {body: text, masked};
}

const SEEDED_EXPIRIES = new Set<number>();

const normalise = (response: Parsed, side: string, head: boolean): Normal => {
  const {body, masked} = mask(response.body.toString('utf8'), side);
  const length = response.headers.find(([name]) => name === 'content-length');
  if (length && !head) assert.equal(Number(length[1]), response.body.length, `${side}: Content-Length is the body's length`);
  return {
    status: response.status,
    // a masked body's length depends on the expiry's digits
    headers: response.headers.filter(([name]) => !VOLATILE.has(name) && !(masked && name === 'content-length'))
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    body, masked,
  };
};

type Server = {stop: () => Promise<void>};

/** One side: its home, its PTY host, its web server (server.py or the front). */
class Side {
  readonly label: string;
  readonly where: Scratch;
  token = '';
  host: ChildProcess | null = null;
  server: Server | null = null;
  output: () => string = () => '';
  secrets = new Map<string, string>();   // request id -> the lease secret this side granted
  constructor(label: string, where: Scratch) { this.label = label; this.where = where; }

  get socket(): string { return path.join(this.where.env.XDG_RUNTIME_DIR!, 'session-mesh', 'ptyhost.sock'); }
  get database(): string { return path.join(this.where.confDir, 'session-requests.sqlite3'); }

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
    for (const {name, meta} of SESSIONS) {
      const reply = await hostRequest(this.socket, {op: 'new', name, cwd: this.where.home, command: null,
        env: {MESH_SESSION: name}, meta}) as Record<string, unknown>;
      assert.equal(reply.ok, true, JSON.stringify(reply));
    }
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

  async sendRaw(raw: Buffer, head = false): Promise<Parsed> {
    const {data} = await exchange(this.where.port, raw, {quiet: 8000});
    return parseResponse(data, head);
  }

  async send(raw: Buffer): Promise<Normal> {
    const head = raw.subarray(0, 5).toString('latin1') === 'HEAD ';
    return normalise(await this.sendRaw(raw, head), this.label, head);
  }

  /** The rows, each lease secret this side drew masked once its form is checked; [raced]: a request claimed by
   * concurrent tabs, whose winner is the first to arrive. */
  rows(raced: string[] = []): unknown[] {
    const db = new DatabaseSync(this.database, {readOnly: true});
    try {
      const rows = db.prepare('SELECT * FROM session_requests ORDER BY id').all() as Record<string, unknown>[];
      return rows.map(row => {
        const id = row.id as string;
        for (const key of ['claim_nonce', 'decided_claim_nonce'] as const)
          if (typeof row[key] === 'string') { assert.match(row[key] as string, SECRET); row[key] = '<secret>'; }
        if (raced.includes(id) && typeof row.claim_tab_nonce === 'string') {
          assert.match(row.claim_tab_nonce, /^([0-9a-f])\1{31}$/);
          row.claim_tab_nonce = '<first tab>';
        }
        if (typeof row.claim_expires_at === 'number' && !SEEDED_EXPIRIES.has(row.claim_expires_at)) row.claim_expires_at = '<expiry>';
        for (const key of ['terminal_at'] as const)   // the restart barrier's time is each server's clock
          if (typeof row[key] === 'number' && row.state === 'execution_unknown') row[key] = '<restart>';
        return row;
      });
    } finally { db.close(); }
  }

  schema(): unknown[] {
    const db = new DatabaseSync(this.database, {readOnly: true});
    try { return db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY name").all(); } finally { db.close(); }
  }

  modes(): Record<string, string> {
    const modes: Record<string, string> = {};
    for (const suffix of ['', '-wal', '-shm']) {
      const file = this.database + suffix;
      if (fs.existsSync(file)) modes[suffix || 'db'] = (fs.statSync(file).mode & 0o777).toString(8);
    }
    modes.dir = (fs.statSync(this.where.confDir).mode & 0o777).toString(8);
    return modes;
  }
}

function sessionToken(master: string, name: string, n: string): string {
  const key = crypto.createHmac('sha256', master).update('session-mesh/session-token/v1').digest();
  const mac = crypto.createHmac('sha256', key).update(`ms1\0${name}\0${n}`).digest('hex');
  return `ms1.${name}.${n}.${mac}`;
}

const cookie = (token: string): string => crypto.createHmac('sha256', token).update('session-mesh').digest('hex');

/** The credential lines of a request. */
function credentials(auth: string, token: string): string {
  switch (auth) {
    case 'none': return '';
    case 'bearer': return `Authorization: Bearer ${token}\r\n`;
    case 'cookie': return `Cookie: mesh_auth=${cookie(token)}\r\n`;
    case 'cookie-and-bearer': return `Authorization: Bearer ${token}\r\nCookie: mesh_auth=${cookie(token)}\r\n`;
    case 'cookie-and-empty-authorization': return `Authorization: \r\nCookie: mesh_auth=${cookie(token)}\r\n`;
    case 'wrong-cookie': return `Cookie: mesh_auth=${'0'.repeat(64)}\r\n`;
    case 'wrong-bearer': return `Authorization: Bearer ${'x'.repeat(43)}\r\n`;
    case 'agent': return `Authorization: MeshSession ${sessionToken(token, 'agent1', NONCE('a'))}\r\n`;
    case 'shell': return `Authorization: MeshSession ${sessionToken(token, 'shell1', NONCE('c'))}\r\n`;
    case 'dead-session': return `Authorization: MeshSession ${sessionToken(token, 'gone1', NONCE('d'))}\r\n`;
    case 'forged-session': return `Authorization: MeshSession ms1.agent1.${NONCE('a')}.${'0'.repeat(64)}\r\n`;
    default: throw new Error(`unknown auth ${auth}`);
  }
}

function http(method: string, target: string, token: string, auth: string, body?: string | Buffer, extra = ''): Buffer {
  const payload = body === undefined ? Buffer.alloc(0) : Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
  const head = `${method} ${target} HTTP/1.1\r\nHost: ${HOST}\r\n${credentials(auth, token)}${extra}` +
    (body === undefined ? '' : 'Content-Type: application/json\r\n') +
    `Content-Length: ${payload.length}\r\nConnection: close\r\n\r\n`;
  return Buffer.concat([Buffer.from(head, 'latin1'), payload]);
}

const NOW = Date.now() / 1000;
const REV = (c: string): string => c.repeat(64);

/** The rows no route writes here, added to both databases alike. */
function seedRows(database: string, agent1: {created: number; cwd: string}): string[] {
  const db = new DatabaseSync(database);
  const source = (agent = 'claude') => JSON.stringify({agent, created: agent1.created, cwd: agent1.cwd, id: 'agent1'});
  const binding = (initiator: boolean) => JSON.stringify({
    agent_pid: 4242, agent_start: '123456', backend: 'claude', conversation: '11111111-2222-4333-8444-555555555555',
    ...(initiator ? {initiator: 'operator'} : {}),
    source: {context_revision: REV('a'), id: 'default'}, target: {context_revision: REV('b'), id: 'work'},
  });
  const expired = NOW - 5;
  SEEDED_EXPIRIES.add(expired);
  const rows: [string, string, string, string | null, string, number | null, string | null, string | null][] = [
    // id, action, state, switch binding, source, terminal_at, result, claim nonce (expired lease)
    ['opPending0000000000000001', 'switch_account', 'pending', binding(true), source(), null, null, null],
    ['opDone000000000000000002', 'switch_account', 'completed', binding(true), source(), NOW - 30, JSON.stringify({id: 'agent1'}), null],
    ['opFailed0000000000000003', 'switch_account', 'failed', binding(true), source(), NOW - 20,
      JSON.stringify({code: 'carry-refused', error: 'Account switch undone: café ✓', retryable: true}), null],
    ['opRunning000000000000004', 'switch_account', 'native_executing', binding(true), source(), null, null, null],
    ['agSwitch0000000000000005', 'switch_account', 'pending', binding(false), source(), null, null, null],
    ['legacySw0000000000000006', 'switch_account', 'pending', null, source(), null, null, null],
    ['expired00000000000000007', 'restart', 'claimed', null, source(), null, null, 'Q'.repeat(32)],
    ['running00000000000000008', 'restart', 'executing', null, source(), null, null, null],
  ];
  const insert = db.prepare(`INSERT INTO session_requests (id, action, source_json, preset, requested_name, model, state,
    created_at, result_json, claim_tab_nonce, claim_nonce, claim_expires_at, decision, decided_claim_nonce, terminal_at,
    account, from_account, switch_binding_json) VALUES (?, ?, ?, 'claude', NULL, NULL, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?)`);
  for (const [id, action, state, sw, src, terminal, result, nonce] of rows) {
    insert.run(id, action, src, state, NOW - 60, result, nonce ? TAB('e') : null, nonce, nonce ? expired : null, terminal,
      action === 'switch_account' ? 'work' : null, action === 'switch_account' ? 'default' : null, sw);
  }
  db.close();
  return rows.map(([id]) => id);
}

test('the front answers the session-action routes it binds as server.py does, on a real PTY host', {timeout: 600_000}, async () => {
  const python = new Side('python', await scratchHome('front-act-py-'));
  const front = new Side('front', await scratchHome('front-act-oc-'));
  const sides = [python, front];
  let compared = 0;
  const failures: string[] = [];
  /** The same request to each side in turn; their answers must be equal. */
  const both = async (name: string, make: (side: Side) => Buffer): Promise<Normal[]> => {
    const answers: Normal[] = [];
    for (const side of sides) answers.push(await side.send(make(side)));
    compared += 1;
    if (process.env.ACT_DEBUG) console.log(name, JSON.stringify(answers[0]).slice(0, 400));
    try { assert.deepEqual(answers[1], answers[0]); } catch {
      failures.push(`${name}:\n  python ${JSON.stringify(answers[0])}\n  front  ${JSON.stringify(answers[1])}`);
    }
    return answers;
  };
  const claimTarget = (id: string): string => `/api/session-actions/${id}/claim`;
  const claim = (name: string, id: string, body: (side: Side) => unknown, auth = 'bearer', extra = ''): Promise<Normal[]> =>
    both(name, side => http('POST', claimTarget(id), side.token, auth,
      typeof body(side) === 'string' || Buffer.isBuffer(body(side)) ? body(side) as string : JSON.stringify(body(side)), extra));
  const status = (name: string, target: string, auth = 'cookie', extra = '', method = 'GET'): Promise<Normal[]> =>
    both(name, side => http(method, target, side.token, auth, undefined, extra));
  /** A granted claim: each side's secret is kept for its renewals and decisions. */
  const grant = async (name: string, id: string, tab: string): Promise<void> => {
    const answers = await both(name, side => http('POST', claimTarget(id), side.token, 'bearer', JSON.stringify({tab_nonce: tab})));
    for (const answer of answers) assert.equal(answer.status, 200, `${name}: granted`);
  };
  try {
    for (const side of sides) {
      await side.startHost();
      await side.newSessions();
    }
    await python.startServer();
    // what server.py would have created: the token and the cookie generation 0
    fs.mkdirSync(front.where.confDir, {recursive: true, mode: 0o700});
    fs.writeFileSync(path.join(front.where.confDir, 'token'), python.token + '\n', {mode: 0o600});
    fs.writeFileSync(path.join(front.where.confDir, 'cookie-generation'), '0\n', {mode: 0o600});
    front.token = python.token;
    // each server makes its own store on a configuration directory that has none: the same schema and modes
    await front.startServer();
    // the routes are bound once the store is open: an answer from one says the front made it
    const probe = await front.send(http('GET', '/api/session-actions/operator/switch/nobody', front.token, 'cookie'));
    assert.equal(probe.status, 404, 'the status route answers on the new store');
    await front.stopServer();
    assert.deepEqual(front.schema(), python.schema(), 'the schema of a new store');
    const fresh = (side: Side): Record<string, string> => { const {db, dir} = side.modes(); return {db: db!, dir: dir!}; };
    assert.deepEqual(fresh(front), fresh(python), 'the modes of a new store');
    for (const suffix of ['', '-wal', '-shm']) fs.rmSync(front.database + suffix, {force: true});

    // server.py writes the agents' requests (the route stays forwarded by the front)
    const created: string[] = [];
    const ask = async (who: string, body: unknown): Promise<string> => {
      const n = who === 'agent1' ? NONCE('a') : NONCE('b');
      const raw = Buffer.from(JSON.stringify(body));
      const answer = await python.send(Buffer.concat([Buffer.from(`POST /api/session-actions/@self/request HTTP/1.1\r\nHost: ${HOST}\r\n` +
        `Authorization: MeshSession ${sessionToken(python.token, who, n)}\r\nContent-Type: application/json\r\n` +
        `Content-Length: ${raw.length}\r\nConnection: close\r\n\r\n`, 'latin1'), raw]));
      assert.equal(answer.status, 202, `${who} ${JSON.stringify(body)}: ${answer.body}\n${python.output()}`);
      const id = (JSON.parse(answer.body) as {request: {id: string}}).request.id;
      created.push(id);
      return id;
    };
    const [r1, r2, r3, r4, r5, r6, r7, r8] = [
      await ask('agent1', {action: 'restart'}),
      await ask('agent1', {action: 'restart', model: 'opus'}),
      await ask('agent2', {action: 'restart'}),
      await ask('agent1', {action: 'create', preset: 'claude', name: 'helper-1'}),
      await ask('agent2', {action: 'restart', model: 'gpt-5.1'}),
      await ask('agent1', {action: 'restart'}),
      await ask('agent1', {action: 'create', preset: 'codex'}),
      await ask('agent1', {action: 'create', preset: 'codex'}),
    ] as string[];
    await python.stopServer();
    // the front opens the database server.py wrote
    for (const suffix of ['', '-wal', '-shm'])
      if (fs.existsSync(python.database + suffix)) fs.copyFileSync(python.database + suffix, front.database + suffix);
    for (const suffix of ['', '-wal', '-shm']) if (fs.existsSync(front.database + suffix)) fs.chmodSync(front.database + suffix, 0o600);
    const listed = await hostRequest(python.socket, {op: 'list'}) as {name: string; created: number; cwd: string}[];
    const agent1 = listed.find(item => item.name === 'agent1')!;
    let seeded: string[] = [];
    for (const side of sides) seeded = seedRows(side.database, agent1);
    const [opPending, opDone, opFailed, opRunning, agSwitch, legacySw, expired, running] = seeded as string[];
    for (const side of sides) await side.startServer();
    const control = await front.send(http('GET', '/api/sessions', front.token, 'bearer'));
    assert.equal(control.status, 502, 'the front has no backend: /api/sessions stays forwarded');
    const forwarded = await front.send(http('POST', '/api/session-actions/x/decision', front.token, 'bearer', '{}'));
    assert.equal(forwarded.status, 502, 'the decision stays forwarded');
    for (const [method, target] of [['POST', '/api/session-actions/@self/request'], ['GET', '/api/session-actions/@self/accounts'],
      ['POST', '/api/session-actions/x/recover-fence'], ['POST', '/api/session-actions/operator/switch']] as const) {
      const answer = await front.send(http(method, target, front.token, target.includes('operator') ? 'cookie' : target.includes('@self') ? 'agent' : 'bearer', method === 'POST' ? '{}' : undefined));
      assert.equal(answer.status, 502, `${method} ${target} stays forwarded`);
    }

    // opening: the restart barrier and the expired lease, read through the status of each
    assert.deepEqual(front.rows(), python.rows(), 'the rows after both servers opened the store');
    assert.deepEqual(front.schema(), python.schema(), 'the schema');
    assert.deepEqual(front.modes(), python.modes(), 'the file modes');

    // ---- POST /api/session-actions/{id}/claim ----
    // who may call it (the owner: a bearer or the browser's cookie)
    for (const auth of ['none', 'bearer', 'cookie', 'cookie-and-bearer', 'wrong-cookie', 'wrong-bearer', 'agent', 'shell',
      'dead-session', 'forged-session'])
      await claim(`claim auth ${auth}`, 'nobody', () => ({tab_nonce: TAB('1')}), auth);
    await claim('claim cross-site origin', 'nobody', () => ({tab_nonce: TAB('1')}), 'bearer', 'Origin: https://evil.test\r\n');
    await claim('claim same origin', 'nobody', () => ({tab_nonce: TAB('1')}), 'cookie', `Origin: http://${HOST}\r\n`);
    await both('claim GET', side => http('GET', claimTarget(r1), side.token, 'bearer'));
    // the body
    for (const [name, body] of [['empty', ''], ['not json', '{"tab_nonce":'], ['array', '[1]'], ['string', '"x"'],
      ['NaN', '{"tab_nonce":NaN}'], ['duplicate key', `{"tab_nonce":"zz","tab_nonce":"${TAB('1')}"}`],
      ['lone surrogate', '{"tab_nonce":"\\ud800"}'], ['no tab', '{}'], ['tab number', '{"tab_nonce":5}'],
      ['extra key', `{"tab_nonce":"${TAB('1')}","x":1}`], ['nonce number', `{"tab_nonce":"${TAB('1')}","claim_nonce":5}`],
      ['nonce null', `{"tab_nonce":"${TAB('1')}","claim_nonce":null}`], ['tab short', '{"tab_nonce":"abc"}'],
      ['tab upper', `{"tab_nonce":"${TAB('A')}"}`], ['tab non-ascii', `{"tab_nonce":"${'é'.repeat(16)}"}`],
    ] as const)
      // on an unknown id: a body that passes is a 404, so the last duplicate is the one read
      await claim(`claim body ${name}`, 'nobody', () => body);
    await both('claim body not UTF-8', side => http('POST', claimTarget(r1), side.token, 'bearer', Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d])));
    await claim('claim body over 1 MiB', r1, () => JSON.stringify({tab_nonce: TAB('1'), pad: 'x'.repeat(1 << 20)}));
    // the request id
    await claim('claim unknown id', 'nobody', () => ({tab_nonce: TAB('1')}));
    await claim('claim id not a token', '%C3%A9%20x', () => ({tab_nonce: TAB('1')}));
    await claim('claim encoded id (pending: no secret yet)', r1.replace(/^(.)/, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`),
      () => ({tab_nonce: TAB('2'), claim_nonce: 'x'.repeat(32)}));
    // the lease
    await grant('claim a pending request', r1, TAB('1'));
    // read each side's secret back from its own answer
    for (const side of sides) {
      const db = new DatabaseSync(side.database, {readOnly: true});
      const row = db.prepare('SELECT claim_nonce FROM session_requests WHERE id = ?').get(r1) as {claim_nonce: string};
      db.close();
      side.secrets.set(r1, row.claim_nonce);
    }
    await claim('claim again, no secret', r1, () => ({tab_nonce: TAB('1')}));
    await claim('claim again, another tab', r1, () => ({tab_nonce: TAB('2')}));
    await claim('renew, right tab, right secret', r1, side => ({tab_nonce: TAB('1'), claim_nonce: side.secrets.get(r1)}));
    await claim('renew, other tab, right secret', r1, side => ({tab_nonce: TAB('2'), claim_nonce: side.secrets.get(r1)}));
    await claim('renew, right tab, wrong secret', r1, () => ({tab_nonce: TAB('1'), claim_nonce: 'Z'.repeat(32)}));
    await claim('renew, the other side\'s secret', r1, side => ({tab_nonce: TAB('1'), claim_nonce: sides.find(s => s !== side)!.secrets.get(r1)}));
    await claim('renew, secret prefix', r1, side => ({tab_nonce: TAB('1'), claim_nonce: side.secrets.get(r1)!.slice(0, 31)}));
    await claim('renew, secret longer', r1, side => ({tab_nonce: TAB('1'), claim_nonce: side.secrets.get(r1)! + 'A'}));
    await claim('renew, non-ASCII secret', r1, () => ({tab_nonce: TAB('1'), claim_nonce: 'é'.repeat(16)}));
    await claim('renew, empty secret', r1, () => ({tab_nonce: TAB('1'), claim_nonce: ''}));
    await claim('a secret for a pending request', r2, () => ({tab_nonce: TAB('1'), claim_nonce: 'x'.repeat(32)}));
    await claim('claim a create request', r4, () => ({tab_nonce: TAB('3')}));
    await claim('claim an expired lease (back to pending)', expired, () => ({tab_nonce: TAB('4')}));
    await claim('claim after a restart cut its execution', running, () => ({tab_nonce: TAB('4')}));
    await claim('claim a completed request', opDone, () => ({tab_nonce: TAB('4')}));
    await claim('claim a running switch', opRunning, () => ({tab_nonce: TAB('4')}));
    await claim('claim an operator switch', opPending, () => ({tab_nonce: TAB('5')}));
    await claim('claim a legacy switch', legacySw, () => ({tab_nonce: TAB('5')}));

    // concurrent claims of one request: exactly one wins on each side
    const tabs = Array.from({length: 8}, (_, i) => TAB(i.toString(16)));
    const parallel = await Promise.all(sides.map(side => Promise.all(tabs.map(tab =>
      side.send(http('POST', claimTarget(r3), side.token, 'bearer', JSON.stringify({tab_nonce: tab})))))));
    compared += tabs.length;
    for (const answers of parallel) {
      assert.deepEqual(answers.map(a => a.status).sort(), [200, ...Array(7).fill(409)], 'one claim wins');
      for (const answer of answers.filter(a => a.status === 409))
        assert.equal((JSON.parse(answer.body) as {request: {state: string}}).request.state, 'claimed');
    }

    // Two browser pages race with the same operator cookie, including when both use the same tab nonce.
    const cookieClaim = (side: Side, id: string, tab: string, secret?: string): Promise<Parsed> =>
      side.sendRaw(http('POST', claimTarget(id), side.token, 'cookie',
        JSON.stringify({tab_nonce: tab, claim_nonce: secret})));
    for (const [name, id, firstTab, secondTab] of [
      ['different tab nonces', r7, TAB('a'), TAB('b')],
      ['the same tab nonce', r8, TAB('a'), TAB('a')],
    ] as const) {
      const comparedAnswers: Normal[][] = [];
      for (const side of sides) {
        const label = `${side.label}, ${name}`;
        const [first, second] = await Promise.all([cookieClaim(side, id, firstTab), cookieClaim(side, id, secondTab)]);
        const firstWon = first.status === 200;
        const [winner, loser] = firstWon ? [first, second] : [second, first];
        assert.deepEqual([winner.status, loser.status], [200, 409], `${label}: exactly one claim wins`);
        const {claim_nonce: secret, tab_nonce: winnerTab} = JSON.parse(winner.body.toString('utf8')) as
          {claim_nonce?: string; tab_nonce?: string};
        assert.ok(secret, `${label}: the winning page receives a lease secret`);
        assert.match(secret, SECRET);
        assert.equal(winnerTab, firstWon ? firstTab : secondTab, `${label}: the winner gets its own tab nonce`);
        const conflict = JSON.parse(loser.body.toString('utf8')) as {request: {state: string}};
        assert.equal(conflict.request.state, 'claimed', `${label}: the losing page sees the claim`);
        assert.ok(!Object.hasOwn(conflict, 'claim_nonce') && !loser.body.includes(secret),
          `${label}: the losing page receives no lease secret`);
        const normalWinner = normalise(winner, side.label, false);
        // The two servers can grant different tabs. Compare the rest of the response verbatim.
        if (firstTab !== secondTab) normalWinner.body = normalWinner.body.replace(/("tab_nonce": ?")[^"]*"/, '$1<first tab>"');
        const answers = [normalWinner, normalise(loser, side.label, false)];
        if (firstTab === secondTab) {
          const renewed = await cookieClaim(side, id, firstTab, secret);
          assert.equal(renewed.status, 200, `${label}: the winning page can renew`);
          assert.ok(JSON.parse(renewed.body.toString('utf8')).claim_nonce === secret,
            `${label}: renewal returns the same lease secret`);
          answers.push(normalise(renewed, side.label, false));
        }
        comparedAnswers.push(answers);
      }
      assert.deepEqual(comparedAnswers[1], comparedAnswers[0], `cookie claims with ${name}`);
      compared += comparedAnswers[0].length;
    }

    // ---- GET /api/session-actions/operator/switch/{id} ----
    const op = (id: string): string => `/api/session-actions/operator/switch/${id}`;
    for (const auth of ['none', 'bearer', 'cookie', 'cookie-and-bearer', 'cookie-and-empty-authorization', 'wrong-cookie',
      'agent', 'shell', 'dead-session', 'forged-session'])
      await status(`status auth ${auth}`, op(opDone), auth);
    await status('status cross-site origin', op(opDone), 'cookie', 'Origin: https://evil.test\r\n');
    await status('status same origin', op(opDone), 'cookie', `Origin: http://${HOST}\r\n`);
    await status('status origin case', op(opDone), 'cookie', `Origin: HTTP://MESH.TEST\r\n`);
    await status('status empty origin', op(opDone), 'cookie', 'Origin: \r\n');
    for (const site of ['same-origin', 'none', 'cross-site', 'same-site', ''])
      await status(`status Sec-Fetch-Site ${site || 'empty'}`, op(opDone), 'cookie', `Sec-Fetch-Site: ${site}\r\n`);
    for (const query of ['?', '?x=1', '?&', '?&&', '?id', '?=', '?&=x', '?a=1&a=2', '?%zz', '?+'])
      await status(`status query ${query}`, op(opDone) + query);
    await status('status HEAD', op(opDone), 'cookie', '', 'HEAD');
    await status('status POST', op(opDone), 'cookie', '', 'POST');
    for (const [name, id] of [['completed', opDone], ['failed (non-ASCII result)', opFailed], ['pending', opPending],
      ['claimed', opPending], ['cut by the restart', opRunning], ['an agent\'s switch', agSwitch], ['a legacy switch', legacySw],
      ['a restart', r1], ['a create', r4], ['unknown', 'nobody'], ['not a token', 'a%20b'],
      ['encoded', opDone.replace(/^(.)/, c => `%${c.charCodeAt(0).toString(16)}`)]] as const)
      await status(`status ${name}`, op(id));
    await status('status of a trailing slash', op(opDone) + '/');

    // the web server restarted: what was written is read back
    for (const side of sides) await side.stopServer();
    for (const side of sides) await side.startServer();
    await claim('renew after a restart', r1, side => ({tab_nonce: TAB('1'), claim_nonce: side.secrets.get(r1)}));
    await claim('claim another after a restart', r5, () => ({tab_nonce: TAB('6')}));
    await status('status after a restart', op(opPending));

    // the PTY host stopped, then gone: neither route reads it
    for (const side of sides) side.host!.kill('SIGSTOP');
    await claim('claim, host not answering', r6, () => ({tab_nonce: TAB('7')}));
    await status('status, host not answering', op(opFailed));
    for (const side of sides) side.host!.kill('SIGCONT');
    for (const side of sides) await side.stopHost();
    await claim('claim, host gone', r2, () => ({tab_nonce: TAB('8')}));
    await status('status, host gone', op(opDone));

    // the database: rows, schema, modes
    for (const side of sides) {
      const db = new DatabaseSync(side.database, {readOnly: true});
      for (const id of [r1, r2, r3, r5, r6, opPending, expired]) {
        const row = db.prepare('SELECT claim_nonce FROM session_requests WHERE id = ?').get(id) as {claim_nonce: string | null} | undefined;
        if (row?.claim_nonce && !side.secrets.has(id)) side.secrets.set(id, row.claim_nonce);
      }
      db.close();
    }
    for (const side of sides) await side.stopServer();
    assert.deepEqual(front.rows([r3, r7]), python.rows([r3, r7]), 'the rows after the requests');
    assert.deepEqual(front.schema(), python.schema(), 'the schema after the requests');
    assert.deepEqual(front.modes(), python.modes(), 'the file modes after the requests');

    // server.py opens the store the front wrote
    for (const suffix of ['', '-wal', '-shm']) {
      fs.rmSync(python.database + suffix, {force: true});
      if (fs.existsSync(front.database + suffix)) fs.copyFileSync(front.database + suffix, python.database + suffix);
    }
    for (const side of sides) await side.startHost();
    for (const side of sides) await side.startServer();
    await status("status, server.py on the front's store", op(opDone));
    await claim("claim, server.py on the front's store", agSwitch, () => ({tab_nonce: TAB('9')}));
    for (const side of sides) await side.stopServer();
    assert.deepEqual(front.rows(), python.rows(), "the rows once server.py opened the front's store");
    assert.ok(created.length === 8);

    assert.deepEqual(failures, [], `${failures.length} of ${compared} differ:\n${failures.join('\n')}`);
    console.log(`session-action routes: ${compared} requests compared, 0 differ`);
  } finally {
    for (const side of sides) {
      await side.stopServer().catch(() => undefined);
      side.host?.kill('SIGCONT');
      await side.stopHost().catch(() => undefined);
      removeScratch(side.where.scratch);
    }
  }
});
