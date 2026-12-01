// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Two steps of server._listing after the hook state, as the front's listing applies them
// (ocaml/front_listing/listing_routes.ml, through the probe MESH_FRONT_LISTING_ROUTES_PROBE), against server.py's
// own functions on the same rows, compared byte for byte (json.dumps of the rows):
// - _apply_history_identity, with history.newest_for answering from one table on both sides;
// - _apply_opencode_routes, on real processes: an OpenCode stand-in whose environment names its route socket and
//   which answers on it with a scripted report, in every activity and state, and the refusals (a report of another
//   shape, a process without the variable, a socket folder open to others, an agent in the background, a session
//   that is not switch-qualified).
import assert from 'node:assert/strict';
import {spawn, spawnSync, type ChildProcess} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {nativeProbe, REPO} from './native-probe.ts';

const PROBE = nativeProbe('MESH_FRONT_LISTING_ROUTES_PROBE');
const PYTHON = process.env.MESH_PYTHON || 'python3';

const PY_PROBE = `
import json, sys
sys.path.insert(0, sys.argv[1])
import server
request = json.load(sys.stdin)
mesh = request["mesh"]
if request["op"] == "history":
    table = request["newest"]
    def newest_for(agent, cwd, since, exclude=()):
        for kind, folder, start, held, sid in table:
            if kind == agent and folder == cwd and start == since and sorted(held) == sorted(exclude):
                return sid
        return None
    server.history.newest_for = newest_for
    server._apply_history_identity(mesh)
else:
    server._apply_opencode_routes(mesh)
print(json.dumps(mesh))
`;

// answers each connection on $MESH_OPENCODE_ROUTE_SOCKET with the text of the control file
const ROUTE_SERVER = `
const fs = require('node:fs'); const net = require('node:net');
const [control] = process.argv.slice(1);
const address = process.env.MESH_OPENCODE_ROUTE_SOCKET;
const server = net.createServer(socket => { socket.on('error', () => undefined); socket.end(fs.readFileSync(control)); });
try { fs.unlinkSync(address); } catch {}
server.listen(address, () => process.stdout.write('ready\\n'));
`;

type Env = NodeJS.ProcessEnv;

function both(request: unknown, env: Env, work: string): [string, string] {
  const input = JSON.stringify(request);
  const python = spawnSync(PYTHON, ['-I', path.join(work, 'probe', 'routes.py'), REPO], {input, env, cwd: path.join(work, 'probe'), encoding: 'utf8', timeout: 120_000});
  assert.equal(python.status, 0, python.stderr);
  const front = spawnSync(PROBE, [], {input, env, cwd: work, encoding: 'utf8', timeout: 60_000});
  assert.equal(front.status, 0, front.stderr);
  // server.py prints its own start-up lines: the rows are the last line
  return [python.stdout.trimEnd().split('\n').at(-1)!, front.stdout.trimEnd()];
}

async function routeServer(socket: string, control: string, children: ChildProcess[]): Promise<number> {
  const child = spawn(process.execPath, ['-e', ROUTE_SERVER, control],
    {env: {PATH: '/usr/bin:/bin', MESH_OPENCODE_ROUTE_SOCKET: socket}, stdio: ['ignore', 'pipe', 'inherit']});
  children.push(child);
  await new Promise<void>((resolve, reject) => {
    child.stdout!.on('data', chunk => { if (String(chunk).includes('ready')) resolve(); });
    child.on('exit', code => reject(new Error(`route server exited ${code}`)));
  });
  return child.pid!;
}

test('the history identity and the OpenCode routes of the front are server.py\'s', {timeout: 300_000}, async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'routes-diff-'));
  const children: ChildProcess[] = [];
  try {
    fs.mkdirSync(path.join(work, 'probe'));
    fs.writeFileSync(path.join(work, 'probe', 'routes.py'), PY_PROBE);
    const env: Env = {PATH: process.env.PATH, HOME: path.join(work, 'home'), LANG: 'C.UTF-8',
      MESH_CONF_DIR: path.join(work, 'conf'), MESH_CACHE_DIR: path.join(work, 'cache'), XDG_RUNTIME_DIR: path.join(work, 'run'),
      MESH_PORT: '1'};
    for (const d of ['home', 'conf', 'cache', 'run']) fs.mkdirSync(path.join(work, d), {mode: 0o700});
    const failures: string[] = [];
    let compared = 0;
    const check = (name: string, request: unknown): void => {
      const [python, front] = both(request, env, work);
      compared += 1;
      if (python !== front) failures.push(`${name}:\n  python ${python}\n  front  ${front}`);
    };

    // ------------------------------------------------------------ history identity
    const agent = (type: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({type, started: 1_700_000_000.5, ...extra});
    check('history: one per folder, one taken', {op: 'history', newest: [
      ['gemini', '/w/a', 1_700_000_000.5 - 2, ['held-1'], 'gem-1'],
      ['agy', '/w/b', 1_700_000_000.5 - 2, [], 'agy-1'],
      ['copilot', '/w/c', 1_700_000_000.5 - 2, [], 'cop-1'],
    ], mesh: [
      {name: 'a', cwd: '/w/a', agent: agent('gemini')},
      {name: 'h', cwd: '/w/z', agent: agent('gemini', {session_id: 'held-1', identity_source: 'hook'})},
      {name: 'b', cwd: null, agent: agent('agy', {cwd: '/w/b'})},
      {name: 'c', cwd: '/w/c', agent: agent('copilot', {session_id: null})},
      {name: 'p', cwd: '/w/a', agent: agent('pi')},
      {name: 'n', cwd: '/w/a', agent: null},
    ]});
    check('history: two of a kind in one folder, a start that is not a number, none named', {op: 'history', newest: [
      ['gemini', '/w/a', 1_700_000_000.5 - 2, [], 'gem-1'],
    ], mesh: [
      {name: 'a1', cwd: '/w/a', agent: agent('gemini')},
      {name: 'a2', cwd: '/w/a', agent: agent('gemini')},
      {name: 'b', cwd: '/w/b', agent: agent('agy', {started: 'x'})},
      {name: 'c', cwd: '/w/c', agent: agent('copilot', {started: 0})},
    ]});

    // ------------------------------------------------------------ OpenCode routes
    const sockets = path.join(work, 'sockets');
    fs.mkdirSync(sockets, {mode: 0o700});
    const socket = path.join(sockets, 'route.sock');
    const control = path.join(work, 'route.json');
    fs.writeFileSync(control, '');
    const pid = await routeServer(socket, control, children);
    const sleeper = spawn('sleep', ['1000'], {env: {PATH: '/usr/bin:/bin'}, stdio: 'ignore'});
    children.push(sleeper);
    const bare = sleeper.pid!;
    const row = (status: unknown, more: Record<string, unknown> = {}, agentMore: Record<string, unknown> = {}): Record<string, unknown> => ({
      name: 'oc', switch_qualified: true, ...more,
      agent: {type: 'opencode', started: 1.5, session_id: 'ses_fromdiscovery', identity_source: 'argv_session',
        ...(status === undefined ? {} : {status}), pid, argv: ['opencode'], foreground: true, ...agentMore}});
    const reports: [string, string][] = [
      ['running', '{"session": "ses_routefixture1", "activity": "running"}\n'],
      ['pending', '{"session": "ses_routefixture1", "activity": "pending"}\n'],
      ['idle', '{"activity": "idle", "session": "ses_routefixture1"}\n'],
      ['null', '{"session": "ses_routefixture1", "activity": null}\n'],
      ['another shape', '{"session": "ses_routefixture1", "activity": "idle", "x": 1}\n'],
      ['no newline', '{"session": "ses_routefixture1", "activity": "idle"}'],
      ['bad id', '{"session": "conversation", "activity": "idle"}\n'],
    ];
    for (const [name, report] of reports) {
      fs.writeFileSync(control, report);
      for (const status of [undefined, 'idle', 'busy', 'waiting']) {
        check(`route ${name}, status ${status}`, {op: 'routes', mesh: [row(status)]});
      }
    }
    fs.writeFileSync(control, reports[0]![1]);
    check('route: not switch-qualified, background, another agent', {op: 'routes', mesh: [
      row('idle', {switch_qualified: false}), row('idle', {}, {foreground: false}), row('idle', {}, {type: 'pi'}), {name: 'x', agent: null}]});
    check('route: a process without the variable', {op: 'routes', mesh: [row('idle', {}, {pid: bare})]});
    fs.chmodSync(sockets, 0o755);
    check('route: a socket folder open to others', {op: 'routes', mesh: [row('idle')]});
    fs.chmodSync(sockets, 0o700);
    // what the scenario covers: the route replaced the conversation and set the state
    const [, front] = both({op: 'routes', mesh: [row('idle')]}, env, work);
    const covered = JSON.parse(front) as {agent: Record<string, unknown>}[];
    assert.equal(covered[0]!.agent.identity_source, 'opencode_route');
    assert.equal(covered[0]!.agent.status, 'busy');

    assert.deepEqual(failures, [], `${failures.length} of ${compared} differ:\n${failures.join('\n')}`);
    console.log(`routes differential: ${compared} compared, 0 differ`);
  } finally {
    for (const child of children) { try { child.kill('SIGKILL'); } catch { /* gone */ } }
    fs.rmSync(work, {recursive: true, force: true});
  }
});
