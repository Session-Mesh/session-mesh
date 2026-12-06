// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// GET and POST /api/session-actions/@self/request answered by the front (ocaml/web/lifecycle/session_action_effects.ml
// on Front_session_actions) against server.py: an agent's own requests (a restart, a new session, a settings change,
// an account switch) and its control view. The routes need the listing's describer and alias cache, so the front is
// the test server with every native group (ocaml/web/lifecycle/test/front_all_web.exe), with no server.py behind it.
//
// Each side has its own home, configuration directory, request store, mesh-platform and real native PTY host running
// the same sessions: a fake Codex that holds its rollout open (the listing then knows its conversation, as for a real
// one), a Claude session whose agent is not running, and a shell. Both get the same requests in the same order, and
// every answer must be equal byte for byte, but for the headers each server writes for itself and for what differs
// by side: the request ids each store draws, the creation times (the request's and the session's), the home folder
// and the conversation id each fake drew. The account switch runs with legacy aliases, then with native profiles
// (the switch binds the foreground process, read in /proc). The routes' execution, once the owner decides, is
// compared by tests/web-front-session-exec.test.ts.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {installFakeCodex} from './fake-codex-lib.ts';
import {appendFixturePath} from './fixture-login-path.ts';
import {removeScratch, REPO, scratchHome} from './mesh-server-lib.ts';
import {request as hostRequest, waitFor} from './ptyhost-wire-lib.ts';
import {HOST, Side, type Normal} from './web-front-sides-lib.ts';

const PLATFORM = process.env.MESH_MESH_PLATFORM_CMD
  || path.join(REPO, 'ocaml', '_build', 'default', 'platform', 'cli', 'mesh_platform_main.exe');
const NONCE = (c: string): string => c.repeat(32);
const SESSIONS: {name: string; command: string | null; meta: Record<string, unknown>}[] = [
  {name: 'cx1', command: 'codex', meta: {agent: 'codex', known_agent: 'codex', nonce: NONCE('a')}},
  {name: 'cl1', command: null, meta: {agent: 'claude', known_agent: 'claude', nonce: NONCE('b')}},
  {name: 'shell1', command: null, meta: {agent: null, known_agent: null, nonce: NONCE('c')}},
];
const ROUTE = '/api/session-actions/@self/request';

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

type Fixture = {side: Side; bin: string; created: Map<string, number>; ids: Set<string>; sid: string};

/** What differs by side, replaced by a name in the raw text: the rest is compared byte for byte. */
function mask(f: Fixture, answer: Normal): Normal {
  let body = answer.body.split(f.side.where.home).join('<home>');
  if (f.sid) body = body.split(f.sid).join('<conversation>');
  body = body.replace(/"id": "([A-Za-z0-9_-]{16,64})"/g, (whole, id: string) => {
    if (!f.ids.has(id)) f.ids.add(id);
    return '"id": "<request>"';
  });
  body = body.replace(/"created_at": (-?[0-9][0-9.eE+-]*)/g, (_whole, digits: string) => {
    assert.ok(Math.abs(Number(digits) - Date.now() / 1000) < 3600, `${f.side.label}: a creation time near now`);
    return '"created_at": "<now>"';
  });
  // The whole token as listed: one session's time can be a prefix of another's (1796558100.33 and
  // 1796558100.33968), and the same value written another way (1.79655810033968e9) is a difference.
  const created = new Set([...f.created.values()].map(String));
  body = body.replace(/"created": (-?[0-9][0-9.eE+-]*)/g, (whole, digits: string) =>
    created.has(digits) ? '"created": "<created>"' : whole);
  const headers = answer.headers.filter(([name]) => name !== 'content-length');
  return {...answer, headers, body};
}

test('the front answers an agent\'s own requests as server.py does, on real PTY hosts', {timeout: 900_000}, async () => {
  assert.ok(fs.existsSync(PLATFORM), `mesh-platform is required: ${PLATFORM}`);
  const fixtures: Fixture[] = [];
  for (const label of ['python', 'front']) {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), `front-req-bin-${label}-`));
    const {PATH} = installFakeCodex(bin);
    const where = await scratchHome(`front-req-${label}-`, {MESH_MESH_PLATFORM_CMD: PLATFORM, PATH,
      CODEX_HOME: undefined, CLAUDE_CONFIG_DIR: undefined});
    appendFixturePath(where.home, PATH);
    fixtures.push({side: new Side(label, where), bin, created: new Map(), ids: new Set(), sid: ''});
  }
  const [python, front] = fixtures.map(f => f.side) as [Side, Side];
  let compared = 0;
  const statuses: [string, number][] = [];
  const failures: string[] = [];
  const both = async (name: string, method: string, target: string, auth: string, body?: string): Promise<Normal[]> => {
    const answers: Normal[] = [];
    for (const f of fixtures) answers.push(mask(f, await f.side.send(http(method, target, f.side.token, auth, body))));
    compared += 1;
    statuses.push([name, answers[0]!.status]);
    if (process.env.REQ_DEBUG) console.log(name, JSON.stringify(answers[0]).slice(0, 700));
    try { assert.deepEqual(answers[1], answers[0]); } catch {
      failures.push(`${name}:\n  python ${JSON.stringify(answers[0])}\n  front  ${JSON.stringify(answers[1])}`);
    }
    return answers;
  };
  const post = (name: string, auth: string, body: unknown) =>
    both(name, 'POST', ROUTE, auth, typeof body === 'string' ? body : JSON.stringify(body));
  const writeAccounts = (f: Fixture): void => {
    const root = path.join(f.side.where.home, '.agent-accounts');
    for (const folder of ['work/.codex', 'work/.claude', 'travel/.codex', 'work/state', 'travel/state'])
      fs.mkdirSync(path.join(root, folder), {recursive: true, mode: 0o700});
    fs.chmodSync(root, 0o700);
    fs.writeFileSync(path.join(f.side.where.confDir, 'accounts.json'), JSON.stringify({v: 1, accounts: [
      {id: 'work', label: 'Work', codex_home: path.join(root, 'work/.codex'), claude_config_dir: path.join(root, 'work/.claude')},
      {id: 'travel', label: 'Travel', codex_home: path.join(root, 'travel/.codex')},
    ]}), {mode: 0o600});
  };
  try {
    for (const f of fixtures) {
      const side = f.side;
      fs.chmodSync(side.where.home, 0o700);
      fs.mkdirSync(side.where.confDir, {recursive: true, mode: 0o700});
      writeAccounts(f);
      await side.startHost();
      for (const {name, command, meta} of SESSIONS) {
        const reply = await hostRequest(side.socket, {op: 'new', name, cwd: side.where.home, command,
          env: {MESH_SESSION: name}, meta}) as Record<string, unknown>;
        assert.equal(reply.ok, true, JSON.stringify(reply));
      }
      for (const [name, created] of await side.listed()) f.created.set(name, created);
    }
    await python.startServer();
    fs.writeFileSync(path.join(front.where.confDir, 'token'), python.token + '\n', {mode: 0o600});
    fs.writeFileSync(path.join(front.where.confDir, 'cookie-generation'), '0\n', {mode: 0o600});
    await front.startServer();
    front.token = python.token;
    // the fake Codex is listed with its conversation on each side
    for (const f of fixtures) {
      await waitFor(`${f.side.label}: the fake codex listed with its conversation`, 30000, async () => {
        const rollouts = path.join(f.side.where.home, '.codex', 'sessions', '2026', '11', '20');
        const found = fs.existsSync(rollouts) ? fs.readdirSync(rollouts) : [];
        if (found.length !== 1) return false;
        f.sid = found[0]!.replace(/^rollout-2026-11-20T10-00-00-/, '').replace(/\.jsonl$/, '');
        const control = await f.side.send(http('GET', `${ROUTE}?view=control`, f.side.token, 'cx1'));
        return control.status === 200 && JSON.parse(control.body).control.state !== null;
      });
    }

    // the owner's switch is answered by the front too (no server.py behind it would give a 502); compared with
    // server.py by web-front-operator-switch.test.ts
    const opSwitch = await front.send(http('POST', '/api/session-actions/operator/switch', front.token, 'cookie', '{}'));
    assert.deepEqual([opSwitch.status, opSwitch.body], [400, 'Invalid switch selection'], 'the operator\'s switch answered natively');

    // who may call it: the agent of a live session, by its token alone
    for (const auth of ['none', 'bearer', 'cookie', 'wrong-bearer', 'shell1', 'dead-session', 'forged-session'])
      await both(`GET auth ${auth}`, 'GET', `${ROUTE}?view=control`, auth);
    for (const auth of ['none', 'bearer', 'cookie', 'shell1', 'forged-session'])
      await post(`POST auth ${auth}`, auth, {action: 'restart'});

    // GET: the control view, a request by id, and nothing else
    await both('control cx1', 'GET', `${ROUTE}?view=control`, 'cx1');
    await both('control cl1 (no agent running)', 'GET', `${ROUTE}?view=control`, 'cl1');
    for (const query of ['', '?', '?view=other', '?view=control&view=control', '?view=control&x=1', '?id=nobody',
      '?id=', '?id=a&id=b', '?x=1'])
      await both(`GET query ${query || 'none'}`, 'GET', ROUTE + query, 'cx1');
    await both('HEAD control', 'HEAD', `${ROUTE}?view=control`, 'cx1');

    // POST: the body
    for (const [name, body] of [['empty', ''], ['not json', '{"action":'], ['array', '[1]'], ['string', '"x"'],
      ['no action', '{}'], ['unknown action', '{"action":"explode"}'], ['extra field', '{"action":"restart","x":1}'],
      ['duplicate key', '{"action":"x","action":"restart"}'], ['NaN', '{"action":NaN}']] as const)
      await post(`body ${name}`, 'cl1', body);
    // a new session
    await post('create, no preset', 'cl1', {action: 'create'});
    await post('create, unknown preset', 'cl1', {action: 'create', preset: 'nobody'});
    await post('create, invalid name', 'cl1', {action: 'create', preset: 'codex', name: 'a b'});
    await post('create codex-yolo', 'cl1', {action: 'create', preset: 'codex-yolo'});
    await post('create codex', 'cl1', {action: 'create', preset: 'codex', name: 'made-by-agent'});
    await post('create codex again', 'cl1', {action: 'create', preset: 'codex', name: 'made-by-agent'});
    // a restart
    await post('restart, with a preset', 'cx1', {action: 'restart', preset: 'codex'});
    await post('restart, invalid model', 'cx1', {action: 'restart', model: 7});
    const [restart] = await post('restart cx1', 'cx1', {action: 'restart', model: 'gpt-5.1'});
    await post('restart cx1 again', 'cx1', {action: 'restart'});
    // the request read back by its id, by its own session only
    if (restart!.status === 202) {
      const own = (f: Fixture): string => [...f.ids].at(-1)!;
      const answers: Normal[] = [];
      for (const f of fixtures) answers.push(mask(f, await f.side.send(http('GET', `${ROUTE}?id=${own(f)}`, f.side.token, 'cx1'))));
      compared += 1;
      statuses.push(['GET own request', answers[0]!.status]);
      try { assert.deepEqual(answers[1], answers[0]); } catch { failures.push(`GET own request: ${JSON.stringify(answers)}`); }
      const other: Normal[] = [];
      for (const f of fixtures) other.push(mask(f, await f.side.send(http('GET', `${ROUTE}?id=${own(f)}`, f.side.token, 'cl1'))));
      statuses.push(['GET another session\'s request', other[0]!.status]);
      try { assert.deepEqual(other[1], other[0]); } catch { failures.push(`GET another session's request: ${JSON.stringify(other)}`); }
    }
    // a settings change: the conversation and folder checks, then the settings program
    await post('settings, no model nor effort', 'cx1', {action: 'settings'});
    await post('settings, effort', 'cx1', {action: 'settings', effort: 'high'});
    await post('settings, from claude without its agent', 'cl1', {action: 'settings', effort: 'high'});

    // an account switch, legacy aliases (accounts.json alone)
    await post('switch, no account', 'cx1', {action: 'switch_account'});
    await post('switch, extra field', 'cx1', {action: 'switch_account', account: 'work', x: 1});
    await post('switch, account not a string', 'cx1', {action: 'switch_account', account: 3});
    await post('switch, unknown account', 'cx1', {action: 'switch_account', account: 'nobody'});
    await post('switch, same account', 'cx1', {action: 'switch_account', account: 'default'});
    await post('switch, claude without its agent', 'cl1', {action: 'switch_account', account: 'work'});
    await post('switch, a shell', 'shell1', {action: 'switch_account', account: 'work'});
    await post('switch to work (legacy)', 'cx1', {action: 'switch_account', account: 'work'});
    await post('switch to travel, a second request', 'cx1', {action: 'switch_account', account: 'travel'});

    // native profiles: the switch binds the foreground process and both profiles' contexts
    for (const f of fixtures) {
      const root = path.join(f.side.where.home, '.agent-accounts');
      const profiles = [
        {backend: 'codex', id: 'work', label: 'Work', enabled: true,
          roots: {config: path.join(root, 'work/.codex'), state: path.join(root, 'work/state')}},
        {backend: 'codex', id: 'travel', label: 'Travel', enabled: true,
          roots: {config: path.join(root, 'travel/.codex'), state: path.join(root, 'travel/state')}},
      ];
      fs.writeFileSync(path.join(f.side.where.confDir, 'backend-profiles.json'), JSON.stringify({version: 1, profiles}),
        {mode: 0o600});
    }
    await post('switch (native), unknown account', 'cx1', {action: 'switch_account', account: 'nobody'});
    await post('switch (native), same account', 'cx1', {action: 'switch_account', account: 'default'});
    const nativeSwitch = await post('switch (native) to travel', 'cx1', {action: 'switch_account', account: 'travel'});
    await post('switch (native), claude without its agent', 'cl1', {action: 'switch_account', account: 'work'});
    await both('control cx1 (native)', 'GET', `${ROUTE}?view=control`, 'cx1');

    for (const f of fixtures) {
      if (process.env.REQ_DEBUG) console.log(f.side.label, f.side.output());
      assert.doesNotMatch(f.side.output(), /handler failed|Traceback/, `${f.side.label}: a handler failed`);
    }
    const expected: Record<string, number> = {
      'GET auth none': 401, 'GET auth bearer': 401, 'GET auth cookie': 401, 'GET auth wrong-bearer': 401,
      'GET auth shell1': 403, 'GET auth dead-session': 401, 'GET auth forged-session': 401,
      'POST auth none': 401, 'POST auth bearer': 401, 'POST auth cookie': 401, 'POST auth shell1': 403,
      'POST auth forged-session': 401,
      'control cx1': 200, 'control cl1 (no agent running)': 200,
      'GET query none': 400, 'GET query ?': 400, 'GET query ?view=other': 400, 'GET query ?view=control&view=control': 400,
      'GET query ?view=control&x=1': 400, 'GET query ?id=nobody': 404, 'GET query ?id=': 404, 'GET query ?id=a&id=b': 404,
      'GET query ?x=1': 400, 'HEAD control': 400,
      'body empty': 400, 'body not json': 400, 'body array': 400, 'body string': 400, 'body no action': 400,
      'body unknown action': 400, 'body extra field': 400, 'body duplicate key': 202, 'body NaN': 400,
      'create, no preset': 400, 'create, unknown preset': 400, 'create codex-yolo': 400, 'create, invalid name': 400, 'create codex': 202,
      'create codex again': 202,
      'restart, with a preset': 400, 'restart, invalid model': 400, 'restart cx1': 202, 'restart cx1 again': 202,
      'GET own request': 200, "GET another session's request": 404,
      'settings, no model nor effort': 400, 'settings, effort': 202, 'settings, from claude without its agent': 409,
      'switch, no account': 400, 'switch, extra field': 400, 'switch, account not a string': 400,
      'switch, unknown account': 400, 'switch, same account': 400, 'switch, claude without its agent': 400,
      'switch, a shell': 403, 'switch to work (legacy)': 202, 'switch to travel, a second request': 202,
      'switch (native), unknown account': 400, 'switch (native), same account': 400,
      'switch (native) to travel': 202, 'switch (native), claude without its agent': 400,
      'control cx1 (native)': 200,
    };
    if (process.env.REQ_STATUSES) console.log(JSON.stringify(Object.fromEntries(statuses)));
    assert.deepEqual(failures, [], `${failures.length} of ${compared} answers differ:\n${failures.join('\n')}`);
    assert.deepEqual(Object.fromEntries(statuses), expected, 'the statuses');

    // the stores: the same requests, and the switch bindings (none for the legacy switches; the native one binds
    // the foreground fake Codex, its conversation and both profiles' context revisions)
    const rows = (f: Fixture): Record<string, unknown>[] => {
      const db = new DatabaseSync(path.join(f.side.where.confDir, 'session-requests.sqlite3'), {readOnly: true});
      try {
        return (db.prepare('SELECT id, action, preset, requested_name, model, state, account, from_account, switch_binding_json, ' +
          'source_json FROM session_requests ORDER BY created_at, rowid').all() as Record<string, unknown>[])
          .map(row => ({...row, source_json: 'checked'}));
      } finally { db.close(); }
    };
    const bindings: Record<string, unknown>[] = [];
    for (const [index, f] of fixtures.entries()) {
      const switches = rows(f).filter(row => row.action === 'switch_account');
      assert.deepEqual(switches.map(row => [row.account, row.switch_binding_json === null]),
        [['work', true], ['travel', true], ['travel', false]], `${f.side.label}: the switches`);
      const binding = JSON.parse(switches[2]!.switch_binding_json as string) as Record<string, unknown> & {
        source: {id: string; context_revision: string}; target: {id: string; context_revision: string}};
      assert.equal(binding.backend, 'codex');
      assert.equal(binding.conversation, f.sid, `${f.side.label}: the fake's conversation`);
      // the foreground fake Codex itself (its pid kept through exec) and its incarnation (/proc/<pid>/stat, field 22)
      const pid = Number(fs.readFileSync(path.join(f.bin, 'launches.log.cx1'), 'utf8').trim());
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      assert.equal(binding.agent_pid, pid, `${f.side.label}: the foreground fake Codex`);
      assert.equal(binding.agent_start, stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19], `${f.side.label}: its incarnation`);
      assert.equal(binding.source.id, 'default');
      assert.equal(binding.target.id, 'travel');
      assert.match(binding.source.context_revision, /^[0-9a-f]{64}$/);
      assert.match(binding.target.context_revision, /^[0-9a-f]{64}$/);
      const {id} = switches[2]!;
      assert.equal(typeof id, 'string', `${f.side.label}: the stored switch request id`);
      const posted = JSON.parse(nativeSwitch[index]!.body).request;
      assert.equal(Object.hasOwn(posted, 'switch_binding'), false, `${f.side.label}: the switch response keeps the binding internal`);
      const read = await f.side.send(http('GET', `${ROUTE}?id=${id}`, f.side.token, 'cx1'));
      assert.equal(read.status, 200, read.body);
      assert.deepEqual(JSON.parse(mask(f, read).body).request, posted, `${f.side.label}: reading the switch returns the same public request`);
      bindings.push({...binding, conversation: '<conversation>', agent_pid: '<pid>', agent_start: '<start>',
        source: {...binding.source, context_revision: '<revision>'}, target: {...binding.target, context_revision: '<revision>'}});
    }
    assert.deepEqual(bindings[1], bindings[0], 'the native bindings');
    const plain = (f: Fixture) => rows(f).map(row => ({...row,
      id: '<request>', switch_binding_json: row.switch_binding_json === null ? null : '<binding>'}));
    assert.deepEqual(plain(fixtures[1]!), plain(fixtures[0]!), 'the stored requests');

    for (const f of fixtures) {
      const side = f.side;
      const session = SESSIONS.find(s => s.name === 'cl1')!;
      const original = rows(f).find(row => row.action === 'create' && row.requested_name === 'made-by-agent');
      assert.ok(original, `${side.label}: the original create request is stored`);
      const target = `${ROUTE}?id=${original.id}`;
      const read = () => side.send(http('GET', target, side.token, session.name));
      assert.equal((await read()).status, 200, `${side.label}: the original incarnation can read its request`);
      const created = f.created.get(session.name);
      assert.ok(created !== undefined);
      const stopped = await hostRequest(side.socket, {op: 'kill_if', name: session.name, created}) as Record<string, unknown>;
      assert.equal(stopped.ok, true, JSON.stringify(stopped));
      await waitFor(`${side.label}: the original incarnation stopped`, 10000, async () => !(await side.listed()).has(session.name));
      // Reuse the synthetic nonce so the credential is valid for both incarnations.
      const replaced = await hostRequest(side.socket, {op: 'new', name: session.name, cwd: side.where.home,
        command: session.command, env: {MESH_SESSION: session.name}, meta: session.meta}) as Record<string, unknown>;
      assert.equal(replaced.ok, true, JSON.stringify(replaced));
      const actual = (await side.listed()).get(session.name);
      assert.ok(actual !== undefined);
      assert.notEqual(actual, created, `${side.label}: the name now refers to a different incarnation`);
      assert.equal((await side.send(http('GET', `${ROUTE}?view=control`, side.token, session.name))).status, 200);
      assert.ok(rows(f).some(row => row.id === original.id), `${side.label}: the original request is still in SQLite`);
      assert.equal((await read()).status, 404, `${side.label}: the replacement cannot read the original request`);
    }
  } finally {
    for (const f of fixtures) {
      if (process.env.REQ_DEBUG) console.log(`--- ${f.side.label} output
${f.side.output()}`);
      await f.side.stopServer();
      await f.side.stopHost();
      spawnSync('pkill', ['-KILL', '-f', path.join(f.bin, 'real', 'codex')]);
      fs.rmSync(f.bin, {recursive: true, force: true});
      removeScratch(f.side.where.scratch);
    }
  }
});
