// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The session-action routes on mesh-web (ocaml/front_lifecycle/front_session_actions.ml,
// ocaml/web/lifecycle/session_action_routes.ml): POST /api/session-actions/{id}/claim and
// GET /api/session-actions/operator/switch/{id}, on the request store session-requests.sqlite3, with a real native
// PTY host. The server writes the agents' requests (POST /api/session-actions/@self/request); rows the routes need
// and that no route writes (an operator's switch receipt, an execution cut by a restart, an expired lease) are added
// to its database. Then it gets a fixed sequence of requests, and every answer must equal the one recorded in
// tests/fixtures/golden/web-front-session-actions.json, which holds server.py's, byte for byte but for the headers
// a server writes for itself (date, server, connection, keep-alive), the lease it drew (a lease secret, claim_nonce,
// and its expiry, lease_expires_at, checked for their form, then masked), the request identifiers (numbered in the
// order the agents asked), the home directory and the dates of the last day (<t>). Content-Length is checked against
// the body, using GET's body for HEAD. The database is recorded as rows (secrets and expiries masked) and schema, with
// its file modes.
// MESH_WRITE_VECTORS=1 rewrites the file from the server the harness starts (MESH_HARNESS_BACKEND=python records
// server.py's answers while it exists).
import assert from 'node:assert/strict';
import {spawn, type ChildProcess} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {isDeepStrictEqual} from 'node:util';
import {GOLDEN_DIR} from './helpers/golden.ts';
import {nativePtyhost} from './helpers/native-ptyhost.ts';
import {removeScratch, runServer, scratchHome, stopServer, type Scratch} from './mesh-server-lib.ts';
import {request as hostRequest, waitFor} from './ptyhost-wire-lib.ts';
import {exchange, parseResponse, type Parsed} from './web-front-lib.ts';

const GOLDEN = path.join(GOLDEN_DIR, 'web-front-session-actions.json');
// Keep the scratch path short enough for the native PTY host socket.
process.env.TMPDIR = '/tmp';
const WRITE = process.env.MESH_WRITE_VECTORS === '1';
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

const normalise = (response: Parsed, side: Side, head: boolean): Normal => {
  const {body, masked} = mask(response.body.toString('utf8'), side.label);
  const length = response.headers.find(([name]) => name === 'content-length');
  if (length && !head) assert.equal(Number(length[1]), response.body.length, `${side.label}: Content-Length is the body's length`);
  return {
    status: response.status,
    // The length can vary with dates or expiries. The HEAD case checks it against GET before normalizing.
    headers: response.headers.filter(([name]) => !VOLATILE.has(name))
      .map(([name, value]): [string, string] => [name, name === 'content-length' ? '<length of the body>' : value])
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    body: side.canon(body), masked,
  };
};

type Server = {stop: () => Promise<void>};
const nearNow = (n: number): boolean => Math.abs(n - Date.now() / 1000) < 86_400;

/** The server: its home, its PTY host, its web server. */
class Side {
  readonly label: string;
  readonly where: Scratch;
  token = '';
  host: ChildProcess | null = null;
  server: Server | null = null;
  output: () => string = () => '';
  secrets = new Map<string, string>();   // request id -> the lease secret this side granted
  aliases = new Map<string, string>();   // request id -> <rN>, in the order the agents asked
  constructor(label: string, where: Scratch) { this.label = label; this.where = where; }

  /** A text without what changes from run to run: the request identifiers, the home, the dates of the last day. */
  canon(text: string): string {
    for (const [id, alias] of this.aliases) text = text.replaceAll(id, alias);
    return text.replaceAll(this.where.home, '<home>').replace(/-?\d+(\.\d+)?(e[+-]?\d+)?/g, n => (nearNow(Number(n)) ? '<t>' : n));
  }

  /** As [canon], on a value read from the database. */
  canonValue(value: unknown): unknown {
    if (typeof value === 'number') return nearNow(value) ? '<t>' : value;
    if (typeof value === 'string') return this.canon(value);
    if (value && typeof value === 'object')
      return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, this.canonValue(v)]));
    return value;
  }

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
    const started = await runServer(this.where);
    assert.equal(started.result.listened, true, started.result.output);
    const child = started.child;
    this.output = started.output;
    this.server = {stop: () => stopServer(child)};
    this.token = fs.readFileSync(path.join(this.where.confDir, 'token'), 'utf8').trim();
  }

  async stopServer(): Promise<void> { await this.server?.stop(); this.server = null; }

  async sendRaw(raw: Buffer, head = false): Promise<Parsed> {
    const {data} = await exchange(this.where.port, raw, {quiet: 8000});
    return parseResponse(data, head);
  }

  async send(raw: Buffer): Promise<Normal> {
    const head = raw.subarray(0, 5).toString('latin1') === 'HEAD ';
    return normalise(await this.sendRaw(raw, head), this, head);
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
        return this.canonValue(row) as Record<string, unknown>;
      // the requests' identifiers are random: in the order of their aliases
      }).sort((a, b) => (String(a.id) < String(b.id) ? -1 : 1));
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

test('the session-action routes answer as recorded, on a real PTY host', {timeout: 600_000}, async t => {
  const side = new Side('server', await scratchHome('front-act-'));
  const observed: Record<string, unknown> = {};
  const keep = (name: string, value: unknown): void => {
    assert.ok(!Object.hasOwn(observed, name), `one observation per name: ${name}`);
    observed[name] = value;
  };
  /** A request; its answer is recorded under [name]. */
  const one = async (name: string, raw: Buffer): Promise<Normal> => {
    const answer = await side.send(raw);
    if (process.env.ACT_DEBUG) console.log(name, JSON.stringify(answer).slice(0, 400));
    keep(name, answer);
    return answer;
  };
  const claimTarget = (id: string): string => `/api/session-actions/${id}/claim`;
  const claim = (name: string, id: string, body: () => unknown, auth = 'bearer', extra = ''): Promise<Normal> => {
    const value = body();
    return one(name, http('POST', claimTarget(id), side.token, auth,
      typeof value === 'string' || Buffer.isBuffer(value) ? value as string : JSON.stringify(value), extra));
  };
  const status = (name: string, target: string, auth = 'cookie', extra = '', method = 'GET'): Promise<Normal> =>
    one(name, http(method, target, side.token, auth, undefined, extra));
  /** A granted claim. */
  const grant = async (name: string, id: string, tab: string): Promise<void> => {
    const answer = await one(name, http('POST', claimTarget(id), side.token, 'bearer', JSON.stringify({tab_nonce: tab})));
    assert.equal(answer.status, 200, `${name}: granted`);
  };
  const database = (when: string, raced: string[] = []): void => {
    keep(`the rows ${when}`, side.rows(raced));
    keep(`the schema ${when}`, side.schema());
    keep(`the file modes ${when}`, side.modes());
  };
  try {
    await side.startHost();
    await side.newSessions();
    await side.startServer();
    // the routes are bound once the store is open: an answer says the server made it
    const probe = await side.send(http('GET', '/api/session-actions/operator/switch/nobody', side.token, 'cookie'));
    assert.equal(probe.status, 404, 'the status route answers on the new store');
    keep('the schema of a new store', side.schema());
    const {db, dir} = side.modes();
    keep('the modes of a new store', {db, dir});

    // the agents' requests
    const ask = async (who: string, body: unknown): Promise<string> => {
      const n = who === 'agent1' ? NONCE('a') : NONCE('b');
      const raw = Buffer.from(JSON.stringify(body));
      const answer = await side.sendRaw(Buffer.concat([Buffer.from(`POST /api/session-actions/@self/request HTTP/1.1\r\nHost: ${HOST}\r\n` +
        `Authorization: MeshSession ${sessionToken(side.token, who, n)}\r\nContent-Type: application/json\r\n` +
        `Content-Length: ${raw.length}\r\nConnection: close\r\n\r\n`, 'latin1'), raw]));
      assert.equal(answer.status, 202, `${who} ${JSON.stringify(body)}: ${answer.body}\n${side.output()}`);
      const id = (JSON.parse(answer.body.toString('utf8')) as {request: {id: string}}).request.id;
      side.aliases.set(id, `<r${side.aliases.size + 1}>`);
      keep(`ask ${side.aliases.get(id)}: ${who} ${JSON.stringify(body)}`, normalise(answer, side, false));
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
    await side.stopServer();
    for (const suffix of ['', '-wal', '-shm']) if (fs.existsSync(side.database + suffix)) fs.chmodSync(side.database + suffix, 0o600);
    const listed = await hostRequest(side.socket, {op: 'list'}) as {name: string; created: number; cwd: string}[];
    const agent1 = listed.find(item => item.name === 'agent1')!;
    const seeded = seedRows(side.database, agent1);
    const [opPending, opDone, opFailed, opRunning, agSwitch, legacySw, expired, running] = seeded as string[];
    await side.startServer();

    // opening: the restart barrier and the expired lease, read through the status of each
    database('after the server opened the store');

    // ---- POST /api/session-actions/{id}/claim ----
    // who may call it (the owner: a bearer or the browser's cookie)
    for (const auth of ['none', 'bearer', 'cookie', 'cookie-and-bearer', 'wrong-cookie', 'wrong-bearer', 'agent', 'shell',
      'dead-session', 'forged-session'])
      await claim(`claim auth ${auth}`, 'nobody', () => ({tab_nonce: TAB('1')}), auth);
    await claim('claim cross-site origin', 'nobody', () => ({tab_nonce: TAB('1')}), 'bearer', 'Origin: https://evil.test\r\n');
    await claim('claim same origin', 'nobody', () => ({tab_nonce: TAB('1')}), 'cookie', `Origin: http://${HOST}\r\n`);
    await one('claim GET', http('GET', claimTarget(r1), side.token, 'bearer'));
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
    await one('claim body not UTF-8', http('POST', claimTarget(r1), side.token, 'bearer', Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d])));
    await claim('claim body over 1 MiB', r1, () => JSON.stringify({tab_nonce: TAB('1'), pad: 'x'.repeat(1 << 20)}));
    // the request id
    await claim('claim unknown id', 'nobody', () => ({tab_nonce: TAB('1')}));
    await claim('claim id not a token', '%C3%A9%20x', () => ({tab_nonce: TAB('1')}));
    await claim('claim encoded id (pending: no secret yet)', r1.replace(/^(.)/, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`),
      () => ({tab_nonce: TAB('2'), claim_nonce: 'x'.repeat(32)}));
    // the lease
    await grant('claim a pending request', r1, TAB('1'));
    // read the secret back from the store
    {
      const db = new DatabaseSync(side.database, {readOnly: true});
      const row = db.prepare('SELECT claim_nonce FROM session_requests WHERE id = ?').get(r1) as {claim_nonce: string};
      db.close();
      side.secrets.set(r1, row.claim_nonce);
    }
    await claim('claim again, no secret', r1, () => ({tab_nonce: TAB('1')}));
    await claim('claim again, another tab', r1, () => ({tab_nonce: TAB('2')}));
    await claim('renew, right tab, right secret', r1, () => ({tab_nonce: TAB('1'), claim_nonce: side.secrets.get(r1)}));
    await claim('renew, other tab, right secret', r1, () => ({tab_nonce: TAB('2'), claim_nonce: side.secrets.get(r1)}));
    await claim('renew, right tab, wrong secret', r1, () => ({tab_nonce: TAB('1'), claim_nonce: 'Z'.repeat(32)}));
    await claim('renew, secret prefix', r1, () => ({tab_nonce: TAB('1'), claim_nonce: side.secrets.get(r1)!.slice(0, 31)}));
    await claim('renew, secret longer', r1, () => ({tab_nonce: TAB('1'), claim_nonce: side.secrets.get(r1)! + 'A'}));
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

    // concurrent claims of one request: exactly one wins
    const tabs = Array.from({length: 8}, (_, i) => TAB(i.toString(16)));
    const parallel = await Promise.all(tabs.map(tab =>
      side.sendRaw(http('POST', claimTarget(r3), side.token, 'bearer', JSON.stringify({tab_nonce: tab})))));
    assert.deepEqual(parallel.map(a => a.status).sort(), [200, ...Array(7).fill(409)], 'one claim wins');
    for (const answer of parallel.filter(a => a.status === 409))
      assert.equal((JSON.parse(answer.body.toString('utf8')) as {request: {state: string}}).request.state, 'claimed');

    // Two browser pages race with the same operator cookie, including when both use the same tab nonce.
    const cookieClaim = (id: string, tab: string, secret?: string): Promise<Parsed> =>
      side.sendRaw(http('POST', claimTarget(id), side.token, 'cookie', JSON.stringify({tab_nonce: tab, claim_nonce: secret})));
    for (const [name, id, firstTab, secondTab] of [
      ['different tab nonces', r7, TAB('a'), TAB('b')],
      ['the same tab nonce', r8, TAB('a'), TAB('a')],
    ] as const) {
      const label = name;
      const [first, second] = await Promise.all([cookieClaim(id, firstTab), cookieClaim(id, secondTab)]);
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
      const normalWinner = normalise(winner, side, false);
      // either tab may win: the rest of the response is compared verbatim
      if (firstTab !== secondTab) normalWinner.body = normalWinner.body.replace(/("tab_nonce": ?")[^"]*"/, '$1<first tab>"');
      const answers = [normalWinner, normalise(loser, side, false)];
      if (firstTab === secondTab) {
        const renewed = await cookieClaim(id, firstTab, secret);
        assert.equal(renewed.status, 200, `${label}: the winning page can renew`);
        assert.ok(JSON.parse(renewed.body.toString('utf8')).claim_nonce === secret,
          `${label}: renewal returns the same lease secret`);
        answers.push(normalise(renewed, side, false));
      }
      keep(`cookie claims with ${name}`, answers);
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
    // This completed receipt is stable across both requests, including its stored timestamps.
    const getReceipt = await side.sendRaw(http('GET', op(opDone), side.token, 'cookie'));
    const headReceipt = await side.sendRaw(http('HEAD', op(opDone), side.token, 'cookie'), true);
    assert.equal(getReceipt.rest.length, 0, 'status GET: no bytes beyond the framed body');
    assert.equal(headReceipt.rest.length, 0, 'status HEAD: no body on the wire');
    assert.equal(headReceipt.headers.find(([name]) => name === 'content-length')?.[1],
      String(getReceipt.body.length), 'status HEAD: Content-Length matches the GET body');
    keep('status HEAD', normalise(headReceipt, side, true));
    await status('status POST', op(opDone), 'cookie', '', 'POST');
    for (const [name, id] of [['completed', opDone], ['failed (non-ASCII result)', opFailed], ['pending', opPending],
      ['claimed', opPending], ['cut by the restart', opRunning], ['an agent\'s switch', agSwitch], ['a legacy switch', legacySw],
      ['a restart', r1], ['a create', r4], ['unknown', 'nobody'], ['not a token', 'a%20b'],
      ['encoded', opDone.replace(/^(.)/, c => `%${c.charCodeAt(0).toString(16)}`)]] as const)
      await status(`status ${name}`, op(id));
    await status('status of a trailing slash', op(opDone) + '/');

    // the web server restarted: what was written is read back
    await side.stopServer();
    await side.startServer();
    await claim('renew after a restart', r1, () => ({tab_nonce: TAB('1'), claim_nonce: side.secrets.get(r1)}));
    await claim('claim another after a restart', r5, () => ({tab_nonce: TAB('6')}));
    await status('status after a restart', op(opPending));

    // the PTY host stopped, then gone: neither route reads it
    side.host!.kill('SIGSTOP');
    await claim('claim, host not answering', r6, () => ({tab_nonce: TAB('7')}));
    await status('status, host not answering', op(opFailed));
    side.host!.kill('SIGCONT');
    await side.stopHost();
    await claim('claim, host gone', r2, () => ({tab_nonce: TAB('8')}));
    await status('status, host gone', op(opDone));

    // the database: rows, schema, modes
    await side.stopServer();
    database('after the requests', [r3, r7]);

    // the host and the server started again on the same store
    await side.startHost();
    await side.startServer();
    await status('status, started again on the store', op(opDone));
    await claim('claim, started again on the store', agSwitch, () => ({tab_nonce: TAB('9')}));
    await side.stopServer();
    keep('the rows once started again on the store', side.rows([r3, r7]));

    if (WRITE) {
      fs.writeFileSync(GOLDEN, `${JSON.stringify(observed, null, 1)}\n`);
      return;
    }
    const recorded = JSON.parse(fs.readFileSync(GOLDEN, 'utf8')) as Record<string, unknown>;
    // as JSON values (node:sqlite gives rows without a prototype)
    const seen = JSON.parse(JSON.stringify(observed)) as Record<string, unknown>;
    assert.deepEqual(Object.keys(seen), Object.keys(recorded), 'the requests are the recorded ones');
    const failures = Object.keys(recorded).filter(name => !isDeepStrictEqual(seen[name], recorded[name]))
      .map(name => `${name}:\n  recorded ${JSON.stringify(recorded[name])}\n  mesh-web ${JSON.stringify(seen[name])}`);
    t.diagnostic(`${Object.keys(recorded).length} observations checked`);
    assert.deepEqual(failures, [], failures.join('\n'));
  } finally {
    await side.stopServer().catch(() => undefined);
    side.host?.kill('SIGCONT');
    await side.stopHost().catch(() => undefined);
    removeScratch(side.where.scratch);
  }
});
