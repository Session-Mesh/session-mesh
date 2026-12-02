// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// GET /api/session-actions/@self/accounts answered by the front (ocaml/web/lifecycle/session_self_accounts.ml)
// against server.py. The route reads the server's alias cache, so the front is the test server with every native
// group (ocaml/web/lifecycle/test/front_all_web.exe), with no server.py behind it. Each side has its own home,
// configuration directory, accounts.json, mesh-platform and real native PTY host running the same sessions (agents
// named in their meta, with or without an alias); both get the same requests in the same order, and every answer
// must be equal byte for byte, but for the headers each server writes for itself. The aliases are read in the
// legacy mode (accounts.json alone), then in the native profile mode (backend-profiles.json), where a bound
// session can be switched natively; then with a refused and an absent accounts.json.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {removeScratch, REPO, scratchHome} from './mesh-server-lib.ts';
import {request as hostRequest} from './ptyhost-wire-lib.ts';
import {HOST, Side, type Normal} from './web-front-sides-lib.ts';

const PLATFORM = process.env.MESH_MESH_PLATFORM_CMD
  || path.join(REPO, 'ocaml', '_build', 'default', 'platform', 'cli', 'mesh_platform_main.exe');
const NONCE = (c: string): string => c.repeat(32);
const REV = 'c'.repeat(64);
// the agents name their kind in the meta (known_agent); shell1 runs none, so its token is not an agent's
const SESSIONS: {name: string; meta: Record<string, unknown>}[] = [
  {name: 'agent1', meta: {agent: 'claude', known_agent: 'claude', account: 'work', nonce: NONCE('a')}},
  {name: 'agent2', meta: {agent: 'codex', known_agent: 'codex', nonce: NONCE('b')}},
  {name: 'agent3', meta: {agent: 'codex', known_agent: 'codex', account: 'gone', nonce: NONCE('c')}},
  {name: 'agent4', meta: {agent: 'codex', known_agent: 'codex', account: 'work', account_context_revision: REV, nonce: NONCE('d')}},
  {name: 'agent5', meta: {agent: 'opencode', known_agent: 'opencode', account: 'perso', account_context_revision: REV, nonce: NONCE('e')}},
  {name: 'shell1', meta: {agent: null, known_agent: null, nonce: NONCE('f')}},
];

function sessionToken(master: string, name: string, n: string): string {
  const key = crypto.createHmac('sha256', master).update('session-mesh/session-token/v1').digest();
  const mac = crypto.createHmac('sha256', key).update(`ms1\0${name}\0${n}`).digest('hex');
  return `ms1.${name}.${n}.${mac}`;
}

const cookie = (token: string): string => crypto.createHmac('sha256', token).update('session-mesh').digest('hex');

/** The credential lines of a request: a session's token by its name, or the owner's credentials. */
function credentials(auth: string, token: string): string {
  const session = SESSIONS.find(s => s.name === auth);
  if (session) return `Authorization: MeshSession ${sessionToken(token, session.name, session.meta.nonce as string)}\r\n`;
  switch (auth) {
    case 'none': return '';
    case 'bearer': return `Authorization: Bearer ${token}\r\n`;
    case 'cookie': return `Cookie: mesh_auth=${cookie(token)}\r\n`;
    case 'cookie-and-agent':
      return `Authorization: MeshSession ${sessionToken(token, 'agent1', NONCE('a'))}\r\nCookie: mesh_auth=${cookie(token)}\r\n`;
    case 'wrong-bearer': return `Authorization: Bearer ${'x'.repeat(43)}\r\n`;
    case 'dead-session': return `Authorization: MeshSession ${sessionToken(token, 'gone1', NONCE('9'))}\r\n`;
    case 'forged-session': return `Authorization: MeshSession ms1.agent1.${NONCE('a')}.${'0'.repeat(64)}\r\n`;
    default: throw new Error(`unknown auth ${auth}`);
  }
}

function http(method: string, target: string, token: string, auth: string): Buffer {
  return Buffer.from(`${method} ${target} HTTP/1.1\r\nHost: ${HOST}\r\n${credentials(auth, token)}` +
    'Content-Length: 0\r\nConnection: close\r\n\r\n', 'latin1');
}

const ROUTE = '/api/session-actions/@self/accounts';

test('the front answers GET /api/session-actions/@self/accounts as server.py does, on a real PTY host', {timeout: 600_000}, async () => {
  assert.ok(fs.existsSync(PLATFORM), `mesh-platform is required: ${PLATFORM} (set MESH_MESH_PLATFORM_CMD or build platform/cli/mesh_platform_main.exe)`);
  const python = new Side('python', await scratchHome('front-selfacc-py-', {MESH_MESH_PLATFORM_CMD: PLATFORM}));
  const front = new Side('front', await scratchHome('front-selfacc-oc-', {MESH_MESH_PLATFORM_CMD: PLATFORM}));
  const sides = [python, front];
  let compared = 0;
  const statuses: [string, number][] = [];
  const failures: string[] = [];
  /** The same request to each side in turn; their answers must be equal. */
  const both = async (name: string, method: string, target: string, auth: string): Promise<Normal[]> => {
    const answers: Normal[] = [];
    for (const side of sides) answers.push(await side.send(http(method, target, side.token, auth)));
    compared += 1;
    statuses.push([name, answers[0]!.status]);
    if (process.env.SELFACC_DEBUG) console.log(name, JSON.stringify(answers[0]).slice(0, 600));
    try { assert.deepEqual(answers[1], answers[0]); } catch {
      failures.push(`${name}:\n  python ${JSON.stringify(answers[0])}\n  front  ${JSON.stringify(answers[1])}`);
    }
    return answers;
  };
  /** Every session's answer, under the name of a mode. */
  const everyone = async (mode: string): Promise<void> => {
    for (const {name} of SESSIONS) await both(`${mode}: ${name}`, 'GET', ROUTE, name);
  };
  const folders = (side: Side) => {
    const root = path.join(side.where.home, '.agent-accounts');
    return {root, workClaude: path.join(root, 'work', '.claude'), workCodex: path.join(root, 'work', '.codex'),
      persoCodex: path.join(root, 'perso', '.codex')};
  };
  const writeAccounts = (side: Side): void => {
    const f = folders(side);
    fs.writeFileSync(path.join(side.where.confDir, 'accounts.json'), JSON.stringify({v: 1, accounts: [
      {id: 'work', label: 'Atacama', claude_config_dir: f.workClaude, codex_home: f.workCodex},
      {id: 'perso', label: 'Perso', codex_home: f.persoCodex},
    ]}), {mode: 0o600});
  };
  try {
    for (const side of sides) {
      await side.startHost();
      for (const {name, meta} of SESSIONS) {
        const reply = await hostRequest(side.socket, {op: 'new', name, cwd: side.where.home, command: null,
          env: {MESH_SESSION: name}, meta}) as Record<string, unknown>;
        assert.equal(reply.ok, true, JSON.stringify(reply));
      }
      fs.mkdirSync(side.where.confDir, {recursive: true, mode: 0o700});
      fs.chmodSync(side.where.home, 0o700);
      const f = folders(side);
      for (const folder of [f.workClaude, f.workCodex, f.persoCodex]) fs.mkdirSync(folder, {recursive: true, mode: 0o700});
      fs.chmodSync(f.root, 0o700);
      writeAccounts(side);
    }
    await python.startServer();
    // what server.py would have created: the token and the cookie generation 0
    fs.writeFileSync(path.join(front.where.confDir, 'token'), python.token + '\n', {mode: 0o600});
    fs.writeFileSync(path.join(front.where.confDir, 'cookie-generation'), '0\n', {mode: 0o600});
    await front.startServer();
    front.token = python.token;

    // the session-action routes the front still forwards (no server.py behind it: a 502)
    for (const [method, target, auth] of [['GET', '/api/session-actions/@self/request?id=x', 'agent1'],
      ['POST', '/api/session-actions/@self/request', 'agent1'], ['POST', '/api/session-actions/operator/switch', 'cookie'],
      ['POST', '/api/session-actions/x/recover-fence', 'bearer'], ['POST', '/api/session-actions/x/decision', 'bearer']])
      assert.equal((await front.send(http(method!, target!, front.token, auth!))).status, 502, `${method} ${target} stays forwarded`);

    // who may call it: the agent of a live session, by its token alone
    for (const auth of ['none', 'bearer', 'cookie', 'cookie-and-agent', 'wrong-bearer', 'shell1', 'dead-session',
      'forged-session'])
      await both(`auth ${auth}`, 'GET', ROUTE, auth);
    // the route takes no parameter, checked before the session
    for (const query of ['?agent=codex', '?session=agent2', '?x', '?=', '?&', '?', '?a=1&a=2'])
      await both(`query ${query}`, 'GET', ROUTE + query, 'agent1');
    await both('query from a shell', 'GET', ROUTE + '?x=1', 'shell1');
    await both('HEAD', 'HEAD', ROUTE, 'agent1');
    await both('POST', 'POST', ROUTE, 'agent1');
    await both('a trailing slash', 'GET', ROUTE + '/', 'agent1');

    // the legacy aliases (accounts.json alone): no session can be switched natively
    await everyone('legacy');

    // the native profile mode: the profiles' labels by backend, the OpenCode and Pi columns, and a bound session
    // (an alias and its context revision, or the default account) can be switched natively
    for (const side of sides) {
      const f = folders(side);
      const under = (...parts: string[]): string => path.join(f.root, ...parts);
      const profiles = [
        {backend: 'codex', id: 'work', label: 'Work', enabled: true, roots: {config: f.workCodex, state: under('work', 'state')}},
        {backend: 'claude', id: 'work', label: 'Work (Claude)', enabled: true,
          roots: {config: f.workClaude, history: under('work', 'history')}},
        {backend: 'opencode-v2', id: 'perso', label: 'Perso (OpenCode)', enabled: true,
          roots: {config: f.persoCodex, data: under('perso', 'data'), state: under('perso', 'state'), cache: under('perso', 'cache')}},
      ];
      for (const profile of profiles)
        for (const folder of Object.values(profile.roots)) fs.mkdirSync(folder, {recursive: true, mode: 0o700});
      fs.writeFileSync(path.join(side.where.confDir, 'backend-profiles.json'), JSON.stringify({version: 1, profiles}),
        {mode: 0o600});
    }
    await everyone('native');
    const native = JSON.parse((await front.send(http('GET', ROUTE, front.token, 'agent4'))).body) as Record<string, unknown>;
    assert.equal(native.accounts_file, 'ok', 'the native profiles were read whole');
    assert.equal(native.switch_qualified, true, 'a bound Codex session can be switched natively');
    assert.deepEqual(native.current, {id: 'work', label: 'Work', declared: true}, "the label of the session's backend");

    // a refused accounts.json: said, the default account offered alone, the current alias still named
    for (const side of sides) fs.rmSync(path.join(side.where.confDir, 'backend-profiles.json'));
    for (const side of sides)
      fs.writeFileSync(path.join(side.where.confDir, 'accounts.json'), '{"v": 1, "accounts": [', {mode: 0o600});
    await everyone('refused');
    // an absent one
    for (const side of sides) fs.rmSync(path.join(side.where.confDir, 'accounts.json'));
    await everyone('absent');

    for (const side of sides) {
      if (process.env.SELFACC_DEBUG) console.log(side.label, side.output());
      assert.doesNotMatch(side.output(), /handler failed|Traceback/, `${side.label}: a handler failed`);
    }
    // the statuses themselves, not only their equality: the same failure on both sides must not pass
    const expected: Record<string, number> = {
      'auth none': 401, 'auth bearer': 401, 'auth cookie': 401, 'auth cookie-and-agent': 200, 'auth wrong-bearer': 401,
      'auth shell1': 403, 'auth dead-session': 401, 'auth forged-session': 401,
      'query ?agent=codex': 400, 'query ?session=agent2': 400, 'query ?x': 400, 'query ?=': 400, 'query ?&': 200,
      'query ?': 200, 'query ?a=1&a=2': 400, 'query from a shell': 400, HEAD: 200, POST: 401, 'a trailing slash': 401,
    };
    for (const mode of ['legacy', 'native', 'refused', 'absent'])
      for (const {name} of SESSIONS) expected[`${mode}: ${name}`] = name === 'shell1' ? 403 : 200;
    assert.deepEqual(Object.fromEntries(statuses), expected, 'the statuses');
    assert.deepEqual(failures, [], `${failures.length} of ${compared} answers differ:\n${failures.join('\n')}`);

    // what the answers say, read on the front's side
    const body = async (auth: string): Promise<Record<string, unknown>> => {
      const answer = await front.send(http('GET', ROUTE, front.token, auth));
      assert.equal(answer.status, 200, answer.body);
      return JSON.parse(answer.body) as Record<string, unknown>;
    };
    const absent = await body('agent1');
    assert.equal(absent.accounts_file, 'absent');
    assert.deepEqual(absent.current, {id: 'work', label: 'work', declared: false});
    assert.deepEqual(absent.accounts, [{id: 'default', label: 'Default account', claude: true, codex: true}]);
  } finally {
    for (const side of sides) {
      await side.stopServer();
      await side.stopHost();
      removeScratch(side.where.scratch);
    }
  }
});
