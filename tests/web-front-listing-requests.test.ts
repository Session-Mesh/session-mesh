// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The pending session requests of GET /api/sessions (its "sessionRequests" field, the owner's approval queue) built
// by the front's listing producer from the request store (ocaml/web/lifecycle/session_action_routes.ml,
// Session_action_effects.listed_requests) against server.py's _read_extras (_with_account_labels, then
// _with_launch_options). The front is the test server with every native group
// (ocaml/web/lifecycle/test/front_all_web.exe), with no server.py behind it.
//
// Each side has its own home, configuration directory, request store and real native PTY host running the same
// sessions. The same rows are written in both stores (every kind of request: a create with stored launch options, a
// restart, a settings change with its conversation, a legacy and a native account switch, from and to the default
// account, a claimed one, and rows the listing leaves out: approved and rejected), then each side changes
// them through its routes (an agent's new request, the owner's claim, a stale and a current approval, a rejection;
// the approved create starts a fake Codex with the options the listing showed).
// After each step the raw text of "sessionRequests" must be equal byte for byte, but for what differs by side: the
// ids and creation times of the requests a side made, the lease times, the sessions' creation times and the home
// folder. Then who may read the listing (the owner's cookie or Bearer token only; a session's token, a forged one,
// none), and the same with a launch options file that cannot be read.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {installFakeCodex, launchesIn} from './fake-codex-lib.ts';
import {removeScratch, REPO, scratchHome} from './mesh-server-lib.ts';
import {request as hostRequest, waitFor} from './ptyhost-wire-lib.ts';
import {HOST, Side, type Normal} from './web-front-sides-lib.ts';

const PLATFORM = process.env.MESH_MESH_PLATFORM_CMD
  || path.join(REPO, 'ocaml', '_build', 'default', 'platform', 'cli', 'mesh_platform_main.exe');
const NONCE = (c: string): string => c.repeat(32);
const SESSIONS: {name: string; meta: Record<string, unknown>}[] = [
  {name: 'cl1', meta: {agent: 'claude', known_agent: 'claude', nonce: NONCE('b')}},
  {name: 'cx1', meta: {agent: 'codex', known_agent: 'codex', nonce: NONCE('a')}},
];
const TAB = 'f'.repeat(32);
const APPROVED = 200;   // the approval's answer: the create started at once
const OPTIONS = JSON.stringify({v: 1, options: {codex: ['--search', '-c', 'model_reasoning_summary="a b"', 'é']}});

function sessionToken(master: string, name: string, n: string): string {
  const key = crypto.createHmac('sha256', master).update('session-mesh/session-token/v1').digest();
  const mac = crypto.createHmac('sha256', key).update(`ms1\0${name}\0${n}`).digest('hex');
  return `ms1.${name}.${n}.${mac}`;
}

const cookie = (token: string): string => crypto.createHmac('sha256', token).update('session-mesh').digest('hex');

function credentials(auth: string, token: string): string {
  const session = SESSIONS.find(s => s.name === auth);
  if (session) return `Authorization: MeshSession ${sessionToken(token, session.name, session.meta.nonce as string)}\r\n`;
  switch (auth) {
    case 'none': return '';
    case 'bearer': return `Authorization: Bearer ${token}\r\n`;
    case 'cookie': return `Cookie: mesh_auth=${cookie(token)}\r\n`;
    case 'wrong-bearer': return `Authorization: Bearer ${'x'.repeat(43)}\r\n`;
    case 'dead-session': return `Authorization: MeshSession ${sessionToken(token, 'gone1', NONCE('9'))}\r\n`;
    case 'forged-session': return `Authorization: MeshSession ms1.cx1.${NONCE('a')}.${'0'.repeat(64)}\r\n`;
    default: throw new Error(`unknown auth ${auth}`);
  }
}

function http(method: string, target: string, token: string, auth: string, body?: string): Buffer {
  const payload = Buffer.from(body ?? '', 'utf8');
  return Buffer.concat([Buffer.from(`${method} ${target} HTTP/1.1\r\nHost: ${HOST}\r\n${credentials(auth, token)}` +
    (body === undefined ? '' : 'Content-Type: application/json\r\n') +
    `Content-Length: ${payload.length}\r\nConnection: close\r\n\r\n`, 'latin1'), payload]);
}

/** The raw JSON text of a top-level member of an answer, as the server wrote it (never parsed and written again). */
function rawMember(body: string, key: string): string {
  const head = `${JSON.stringify(key)}: `;
  const start = body.indexOf(head);
  assert.ok(start >= 0, `no ${key} in ${body.slice(0, 300)}`);
  let depth = 0, inString = false;
  for (let i = start + head.length; i < body.length; i += 1) {
    const c = body[i];
    if (inString) {
      if (c === '\\') i += 1;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === '[' || c === '{') depth += 1;
    else if (c === ']' || c === '}') {
      depth -= 1;
      if (depth === 0) return body.slice(start + head.length, i + 1);
    }
  }
  throw new Error(`unterminated ${key}`);
}

type Fixture = {side: Side; bin: string; log: string; created: Map<string, number>};

// The rows written in both stores: the same ids, times and sources. Every row is a fresh one (the store drops a
// pending request after 15 minutes).
type Seed = Record<string, string | number | null>;
function seeds(now: number, created: Map<string, number>): Seed[] {
  const source = (name: string, agent: string) => JSON.stringify({id: name, created: created.get(name), agent});
  const binding = JSON.stringify({backend: 'codex', conversation: 'conv-secret-0001', agent_pid: 4242, agent_start: '77',
    source: {id: 'default', context_revision: 'a'.repeat(64)}, target: {id: 'travel', context_revision: 'b'.repeat(64)}});
  const row = (id: string, at: number, fields: Seed): Seed => ({id, created_at: now - 120 + at, state: 'pending',
    preset: null, requested_name: null, model: null, account: null, from_account: null, effort: null, conversation: null,
    switch_binding_json: null, claim_tab_nonce: null, claim_nonce: null, claim_expires_at: null, result_json: null,
    decision: null, decided_claim_nonce: null, terminal_at: null, ...fields});
  return [
    row('seedcreate0000000000001', 0.125, {action: 'create', source_json: source('cl1', 'claude'), preset: 'codex',
      requested_name: 'made-by-agent'}),
    row('seedcreate0000000000002', 1.5, {action: 'create', source_json: source('cl1', 'claude'), preset: 'claude'}),
    row('seedrestart000000000001', 2.25, {action: 'restart', source_json: source('cx1', 'codex'), preset: 'codex',
      model: 'gpt-5.1'}),
    row('seedsettings00000000001', 3, {action: 'settings', source_json: source('cx1', 'codex'), preset: 'codex',
      effort: 'high', conversation: 'conv-secret-0002'}),
    row('seedswitch0000000000001', 4.75, {action: 'switch_account', source_json: source('cx1', 'codex'),
      preset: 'codex', account: 'work', from_account: 'default'}),
    row('seedswitch0000000000002', 5.5, {action: 'switch_account', source_json: source('cl1', 'claude'),
      preset: 'claude', account: 'default', from_account: 'work'}),
    row('seedswitch0000000000003', 6.0625, {action: 'switch_account', source_json: source('cx1', 'codex'),
      preset: 'codex', account: 'travel', from_account: 'default', switch_binding_json: binding}),
    row('seedswitch0000000000004', 7, {action: 'switch_account', source_json: source('cl1', 'claude'),
      preset: 'claude', account: 'gone', from_account: 'default'}),
    row('seedswitch0000000000005', 7.5, {action: 'switch_account', source_json: source('cl1', 'claude'),
      preset: 'claude', account: 'work', from_account: 'default'}),
    row('seedclaimed000000000001', 8, {action: 'restart', source_json: source('cl1', 'claude'), preset: 'claude',
      state: 'claimed', claim_tab_nonce: 'c'.repeat(32), claim_nonce: 'claim-secret-0001', claim_expires_at: now + 600}),
    // left out of the listing
    row('seedapproved00000000001', 9, {action: 'restart', source_json: source('cx1', 'codex'), preset: 'codex',
      state: 'approved', decision: 1, decided_claim_nonce: 'claim-secret-0002'}),
    row('seedrejected00000000001', 10, {action: 'restart', source_json: source('cx1', 'codex'), preset: 'codex',
      state: 'rejected', decision: 0, terminal_at: now, result_json: '{"error": "Rejected"}'}),
  ];
}

function seed(f: Fixture, rows: Seed[]): void {
  const db = new DatabaseSync(path.join(f.side.where.confDir, 'session-requests.sqlite3'));
  try {
    db.exec('PRAGMA busy_timeout = 10000');
    for (const row of rows) {
      const keys = Object.keys(row);
      db.prepare(`INSERT INTO session_requests (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`)
        .run(...keys.map(k => row[k]!));
    }
  } finally { db.close(); }
}

test('the front lists the pending session requests as server.py does, on real PTY hosts', {timeout: 900_000}, async () => {
  assert.ok(fs.existsSync(PLATFORM), `mesh-platform is required: ${PLATFORM}`);
  const fixtures: Fixture[] = [];
  for (const label of ['python', 'front']) {
    // an approved create starts the fake Codex (a `sleep` named codex), never an agent of the machine
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), `front-lreq-bin-${label}-`));
    const {log, PATH} = installFakeCodex(bin);
    const where = await scratchHome(`front-lreq-${label}-`, {MESH_MESH_PLATFORM_CMD: PLATFORM, PATH,
      CODEX_HOME: undefined, CLAUDE_CONFIG_DIR: undefined});
    fixtures.push({side: new Side(label, where), bin, log, created: new Map()});
  }
  const [python, front] = fixtures.map(f => f.side) as [Side, Side];
  const failures: string[] = [];
  const statuses: [string, number][] = [];
  // the request ids and creation times a side drew itself, by order of appearance
  const drawn = fixtures.map(() => ({ids: new Map<string, string>()}));
  const seeded = new Set<number>();   // the creation times of the rows written in both stores
  const mask = (i: number, text: string): string => {
    const f = fixtures[i]!;
    let out = text.split(f.side.where.home).join('<home>');
    // The whole token as listed: one session's time can be a prefix of another's (1796558100.33 and
    // 1796558100.33968), and the same value written another way (1.79655810033968e9) is a difference.
    const created = new Set([...f.created.values()].map(String));
    out = out.replace(/"created": (-?[0-9][0-9.eE+-]*)/g, (whole, digits: string) =>
      created.has(digits) ? '"created": "<created>"' : whole);
    out = out.replace(/"id": "([A-Za-z0-9_-]{16,64})"/g, (whole, id: string) => {
      if (id.startsWith('seed')) return whole;
      const ids = drawn[i]!.ids;
      if (!ids.has(id)) ids.set(id, `<request ${ids.size}>`);
      return `"id": "${ids.get(id)}"`;
    });
    out = out.replace(/"created_at": (-?[0-9][0-9.eE+-]*)/g, (whole, digits: string) =>
      seeded.has(Number(digits)) ? whole : '"created_at": "<now>"');
    out = out.replace(/"lease_expires_at": (-?[0-9][0-9.eE+-]*)/g, '"lease_expires_at": "<lease>"');
    out = out.replace(/"claim_nonce": "[A-Za-z0-9_-]+"/g, '"claim_nonce": "<claim>"');
    return out;
  };
  const listing = async (f: Fixture, auth = 'bearer'): Promise<Normal> =>
    f.side.send(http('GET', '/api/sessions', f.side.token, auth));
  const requestsOf = (answer: Normal): {id: string; state: string; options_revision?: string}[] =>
    JSON.parse(answer.body).sessionRequests;
  /** Each side's listing once it shows ``count`` requests, then the raw texts compared. */
  const compare = async (name: string, count: number, auth = 'bearer'): Promise<string[]> => {
    const texts: string[] = [];
    for (const [i, f] of fixtures.entries()) {
      let answer: Normal | null = null;
      await waitFor(`${f.side.label}: ${name}: ${count} requests listed`, 60000, async () => {
        answer = await listing(f, auth);
        return answer.status === 200 && requestsOf(answer).length === count;
      });
      texts.push(mask(i, rawMember(answer!.body, 'sessionRequests')));
      for (const secret of ['claim-secret-', 'conv-secret-', 'switch_binding', '"conversation"', 'c'.repeat(32), TAB])
        assert.ok(!answer!.body.includes(secret), `${f.side.label}: ${name}: the listing shows ${secret}`);
    }
    if (process.env.REQ_DEBUG) console.log(name, texts[0]);
    if (texts[1] !== texts[0]) failures.push(`${name}:\n  python ${texts[0]}\n  front  ${texts[1]}`);
    return texts;
  };
  /** The same request on each side (``body`` by side), the answers compared but for what differs by side. */
  const call = async (name: string, method: string, target: string, auth: string, body?: (i: number) => string):
    Promise<Normal[]> => {
    const answers: Normal[] = [];
    for (const [i, f] of fixtures.entries()) {
      const answer = await f.side.send(http(method, target, f.side.token, auth, body?.(i)));
      answers.push({...answer, headers: answer.headers.filter(([h]) => h !== 'content-length'), body: mask(i, answer.body)});
    }
    statuses.push([name, answers[0]!.status]);
    try { assert.deepEqual(answers[1], answers[0]); } catch {
      failures.push(`${name}:\n  python ${JSON.stringify(answers[0])}\n  front  ${JSON.stringify(answers[1])}`);
    }
    return answers;
  };
  /** The claim nonce a side drew for a request, read in its store (the claim answers are compared masked). */
  const claimNonce = (i: number, id: string): string => {
    const db = new DatabaseSync(path.join(fixtures[i]!.side.where.confDir, 'session-requests.sqlite3'), {readOnly: true});
    try {
      return (db.prepare('SELECT claim_nonce FROM session_requests WHERE id = ?').get(id) as {claim_nonce: string}).claim_nonce;
    } finally { db.close(); }
  };
  const startServers = async (): Promise<void> => {
    await python.startServer();
    fs.writeFileSync(path.join(front.where.confDir, 'token'), python.token + '\n', {mode: 0o600});
    fs.writeFileSync(path.join(front.where.confDir, 'cookie-generation'), '0\n', {mode: 0o600});
    await front.startServer();
    front.token = python.token;
  };
  try {
    for (const f of fixtures) {
      const side = f.side;
      fs.chmodSync(side.where.home, 0o700);
      fs.mkdirSync(side.where.confDir, {recursive: true, mode: 0o700});
      const root = path.join(side.where.home, '.agent-accounts');
      for (const folder of ['work/.codex', 'work/.claude', 'travel/.codex'])
        fs.mkdirSync(path.join(root, folder), {recursive: true, mode: 0o700});
      fs.chmodSync(root, 0o700);
      fs.writeFileSync(path.join(side.where.confDir, 'accounts.json'), JSON.stringify({v: 1, accounts: [
        {id: 'work', label: 'Trävail', codex_home: path.join(root, 'work/.codex'),
          claude_config_dir: path.join(root, 'work/.claude')},
        {id: 'travel', label: 'Travel', codex_home: path.join(root, 'travel/.codex')},
      ]}), {mode: 0o600});
      fs.writeFileSync(path.join(side.where.confDir, 'agent-launch-options.json'), OPTIONS, {mode: 0o600});
      await side.startHost();
      for (const {name, meta} of SESSIONS) {
        const reply = await hostRequest(side.socket, {op: 'new', name, cwd: side.where.home, command: null,
          env: {MESH_SESSION: name}, meta}) as Record<string, unknown>;
        assert.equal(reply.ok, true, JSON.stringify(reply));
      }
      for (const [name, created] of await side.listed()) f.created.set(name, created);
    }
    await startServers();

    // no request yet
    await compare('empty', 0);
    // the alias cache read (declared_accounts): the labels of the switches come from it
    await call('accounts', 'GET', '/api/session-actions/@self/accounts', 'cx1');
    // the seeded rows: nine pending or claimed, two left out
    const now = Date.now() / 1000;
    for (const f of fixtures) seed(f, seeds(now, f.created));
    for (const row of seeds(now, fixtures[0]!.created)) seeded.add(row.created_at as number);
    await compare('seeded', 10);
    await compare('seeded, by the cookie', 10, 'cookie');
    const labels = (text: string): string[] => [...text.matchAll(/"account_label": "([^"]*)", "from_label": "([^"]*)"/g)]
      .map(m => `${m[1]} <- ${m[2]}`);
    assert.deepEqual(labels((await compare('seeded, legacy aliases', 10))[0]!),
      ['Tr\\u00e4vail <- Default account', 'Default account <- Tr\\u00e4vail', 'Travel <- Default account', 'gone <- Default account',
        'Tr\\u00e4vail <- Default account']);

    // native profiles: a label by backend
    for (const f of fixtures) {
      const root = path.join(f.side.where.home, '.agent-accounts');
      fs.mkdirSync(path.join(root, 'work/state'), {recursive: true, mode: 0o700});
      fs.mkdirSync(path.join(root, 'work/claude-history'), {recursive: true, mode: 0o700});
      fs.mkdirSync(path.join(root, 'travel/state'), {recursive: true, mode: 0o700});
      fs.writeFileSync(path.join(f.side.where.confDir, 'backend-profiles.json'), JSON.stringify({version: 1, profiles: [
        {backend: 'codex', id: 'work', label: 'Work (Codex)', enabled: true,
          roots: {config: path.join(root, 'work/.codex'), state: path.join(root, 'work/state')}},
        // the same id for Claude, with its own label: a Claude session's switch shows that one
        {backend: 'claude', id: 'work', label: 'Work (Claude)', enabled: true,
          roots: {config: path.join(root, 'work/.claude'), history: path.join(root, 'work/claude-history')}},
        {backend: 'codex', id: 'travel', label: 'Voyage é', enabled: true,
          roots: {config: path.join(root, 'travel/.codex'), state: path.join(root, 'travel/state')}},
      ]}), {mode: 0o600});
    }
    await call('accounts, native profiles', 'GET', '/api/session-actions/@self/accounts', 'cx1');
    assert.deepEqual(labels((await compare('seeded, native profiles', 10))[0]!),
      ['Work (Codex) <- Default account', 'Default account <- Work (Claude)', 'Voyage \\u00e9 <- Default account',
        'gone <- Default account', 'Work (Claude) <- Default account']);

    // an agent's new request appears
    await call('agent create', 'POST', '/api/session-actions/@self/request', 'cl1',
      () => JSON.stringify({action: 'create', preset: 'codex', name: 'second'}));
    const created = await compare('after an agent\'s request', 11);
    assert.match(created[0]!, /"id": "<request 0>"/);

    // the owner claims a create: listed as claimed, with its lease, never its nonces
    await call('claim create', 'POST', '/api/session-actions/seedcreate0000000000001/claim', 'bearer',
      () => JSON.stringify({tab_nonce: TAB}));
    const claimed = (await compare('after a claim', 11))[0]!;
    assert.match(claimed, /"id": "seedcreate0000000000001", [^}]*}, [^}]*"state": "claimed", [^}]*"lease_expires_at": "<lease>"/,
      'the claimed create, with its lease');
    await call('claim again, another nonce', 'POST', '/api/session-actions/seedcreate0000000000001/claim', 'bearer',
      () => JSON.stringify({tab_nonce: TAB, claim_nonce: 'unknown'}));
    // the options revision the listing shows the owner, the same on both sides (the same file)
    const revisions: string[] = [];
    for (const f of fixtures)
      revisions.push(requestsOf(await listing(f)).find(r => r.id === 'seedcreate0000000000001')!.options_revision!);
    assert.equal(revisions[0], revisions[1], 'the same options revision');
    assert.match(revisions[0]!, /^[0-9a-f]{64}$/, 'the revision of the options file');

    // a claimed switch rejected: gone from the listing
    await call('claim switch', 'POST', '/api/session-actions/seedswitch0000000000001/claim', 'bearer',
      () => JSON.stringify({tab_nonce: TAB}));
    await call('reject switch', 'POST', '/api/session-actions/seedswitch0000000000001/decision', 'bearer',
      i => JSON.stringify({approve: false, claim_nonce: claimNonce(i, 'seedswitch0000000000001')}));
    await compare('after a rejection', 10);
    // a stale options revision is refused and leaves the create claimed; the revision the listing showed is accepted
    await call('approve create, stale revision', 'POST', '/api/session-actions/seedcreate0000000000001/decision',
      'bearer', i => JSON.stringify({approve: true, claim_nonce: claimNonce(i, 'seedcreate0000000000001'),
        options_revision: '0'.repeat(64)}));
    await compare('after a stale approval', 10);
    const approved = await call('approve create', 'POST', '/api/session-actions/seedcreate0000000000001/decision',
      'bearer', i => JSON.stringify({approve: true, claim_nonce: claimNonce(i, 'seedcreate0000000000001'),
        options_revision: revisions[i]}));
    assert.ok([200, 202].includes(approved[0]!.status), `the approval: ${approved[0]!.status} ${approved[0]!.body}`);
    await compare('after an approval', 9);
    // the session it started runs the options the listing showed
    for (const f of fixtures) {
      // the fake's line may be read while it is being written: wait for a whole one (its six fields, its newline)
      await waitFor(`${f.side.label}: the approved create launched`, 30000, async () =>
        fs.existsSync(f.log) && fs.readFileSync(f.log, 'utf8').endsWith('\n')
        && launchesIn(f.log).some(line => line[2] === 'made-by-agent' && line.length === 6));
      assert.deepEqual(launchesIn(f.log).filter(line => line[2] === 'made-by-agent').map(line => line[3]),
        ['--no-alt-screen -c tui.raw_output_mode=false --search -c model_reasoning_summary="a b" é'],
        `${f.side.label}: the preset's command, then the stored options`);
    }

    // a stored switch whose source names no agent: server.py's read fails (KeyError), so the field keeps its last
    // value, a valid row written with it included, until the bad row is gone
    const before = await compare('before a bad row', 9);
    const now2 = Date.now() / 1000;
    for (const f of fixtures) {
      seed(f, [{id: 'seedbadsource0000000001', action: 'switch_account', source_json: JSON.stringify({id: 'cx1'}),
        state: 'pending', created_at: now2, account: 'work', from_account: 'default'},
      {id: 'seedvalid00000000000001', action: 'restart', source_json: JSON.stringify({id: 'cx1', agent: 'codex'}),
        state: 'pending', created_at: now2 + 0.5, preset: 'codex'}]);
      seeded.add(now2).add(now2 + 0.5);
    }
    for (const [i, f] of fixtures.entries()) {
      await waitFor(`${f.side.label}: the failed read logged`, 60000, async () => {
        await listing(f);
        return f.side.output().includes('sessions: sessionRequests: ');
      });
      for (let round = 0; round < 2; round += 1) {
        const text = mask(i, rawMember((await listing(f)).body, 'sessionRequests'));
        assert.equal(text, before[i], `${f.side.label}: the last value kept`);
      }
    }
    for (const f of fixtures) {
      const db = new DatabaseSync(path.join(f.side.where.confDir, 'session-requests.sqlite3'));
      try { db.prepare('DELETE FROM session_requests WHERE id = ?').run('seedbadsource0000000001'); } finally { db.close(); }
    }
    assert.match((await compare('the bad row gone', 10))[0]!, /"id": "seedvalid00000000000001"/);

    // who may read the listing: the owner only
    for (const auth of ['none', 'wrong-bearer', 'cl1', 'cx1', 'dead-session', 'forged-session'])
      await call(`GET /api/sessions, ${auth}`, 'GET', '/api/sessions', auth);

    // an options file that cannot be read: no tokens, no revision
    for (const f of fixtures) await f.side.stopServer();
    for (const f of fixtures) fs.writeFileSync(path.join(f.side.where.confDir, 'agent-launch-options.json'), '{"v": 2}', {mode: 0o600});
    await startServers();
    const unreadable = await compare('options unreadable', 10);
    assert.match(unreadable[0]!, /"options": "", "options_revision": ""/);

    for (const f of fixtures) {
      if (process.env.REQ_DEBUG) console.log(f.side.label, f.side.output());
      assert.doesNotMatch(f.side.output(), /handler failed|Traceback/, `${f.side.label}: a failure`);
    }
    assert.deepEqual(failures, [], `${failures.length} answers differ:\n${failures.join('\n')}`);
    assert.deepEqual(Object.fromEntries(statuses), {
      'accounts': 200, 'accounts, native profiles': 200, 'agent create': 202, 'claim create': 200, 'claim again, another nonce': 409, 'claim switch': 200,
      'reject switch': 200, 'approve create, stale revision': 409, 'approve create': APPROVED,
      'GET /api/sessions, none': 401, 'GET /api/sessions, wrong-bearer': 401, 'GET /api/sessions, cl1': 401,
      'GET /api/sessions, cx1': 401, 'GET /api/sessions, dead-session': 401, 'GET /api/sessions, forged-session': 401,
    }, 'the statuses');
  } finally {
    for (const f of fixtures) {
      if (process.env.REQ_DEBUG) console.log(`--- ${f.side.label} output\n${f.side.output()}`);
      await f.side.stopServer();
      await f.side.stopHost();
      spawnSync('pkill', ['-KILL', '-f', path.join(f.bin, 'real', 'codex')]);
      fs.rmSync(f.bin, {recursive: true, force: true});
      removeScratch(f.side.where.scratch);
    }
  }
});
