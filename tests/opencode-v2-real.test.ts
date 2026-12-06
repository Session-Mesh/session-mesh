// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The REAL OpenCode 2 binary (MESH_OPENCODE_V2_BIN; tested: 2.3.0), a scripted OpenAI-compatible provider instead of a
// model, a stand-in board bridge, and a local endpoint standing in for the mesh's /api/event. Skipped without the
// binary. Everything runs in a temporary HOME and XDG_* directories. What it establishes on the real binary:
//   - the configuration Mesh injects (from the real `debug config --standalone`) merges with the user's own: a
//     disabled mesh-board, a permission rule survive; the tools reach the model through `execute`;
//   - --standalone makes the token and the environment those of the process launched: two terminals share nothing;
//   - the plugin reports working, permission waits, question waits and the end of a turn, with the root conversation;
//   - a resumed conversation is checked in the real store, and the real binary recalls it.
import assert from 'node:assert/strict';
import {execFileSync, spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import fs from 'node:fs';
import {createConnection} from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {after, before, describe, test} from 'node:test';
import {serveOpenCodeRoute} from '../opencode-mesh-plugin-v2/tui.ts';
import {observeSessionComposer} from '../opencode-mesh-plugin-v2/composer.ts';
import {providerConfig} from './helpers/fake-openai-provider.ts';
import {startTestPtyhost} from './helpers/managed-test-ptyhost.ts';
import {attach, request, waitFor} from './ptyhost-wire-lib.ts';
import {REPO, RealOpencode, skipReal, startListener} from './helpers/opencode-v2-real.ts';
import {nativeProbe} from './native-probe.ts';

const oc = new RealOpencode();
let listener: Awaited<ReturnType<typeof startListener>>;
let stubDir: string;
let stubLog: string;
const PEERS = '[[execute: const peers = await tools["mesh-board"]["mail"]({action: "peers"}); console.log(JSON.stringify(peers));]]';

test('OpenCode route probe observes navigation without waiting for a model turn', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-oc-route-'));
  const socket = path.join(directory, 'route.sock');
  let route: {type: string; sessionID?: string} = {type: 'session', sessionID: 'ses_original'};
  let childRunning = false, pending = false;
  const server = serveOpenCodeRoute(socket, {
    ui: {router: {current: () => route}, slot() {}},
    client: {session: {inbox: {list: async () => pending ? [{}] : []}}},
    data: {session: {get: () => ({}), family: () => ['ses_child'],
      status: id => id === 'ses_child' && childRunning ? 'running' : 'idle'}},
  });
  assert.ok(server);
  try {
    await once(server, 'listening');
    const current = async () => {
      const client = createConnection(socket);
      client.setTimeout(1000, () => client.destroy(new Error('route probe timed out')));
      const chunks: Buffer[] = [];
      for await (const chunk of client) chunks.push(chunk);
      return JSON.parse(Buffer.concat(chunks).toString());
    };
    assert.deepEqual(await current(), {session: 'ses_original', activity: 'idle'});
    route = {type: 'home'};
    assert.deepEqual(await current(), {session: null, activity: null});
    route = {type: 'session', sessionID: 'ses_replacement'};
    childRunning = true;
    assert.deepEqual(await current(), {session: 'ses_replacement', activity: 'running'});
    childRunning = false;
    pending = true;
    assert.deepEqual(await current(), {session: 'ses_replacement', activity: 'pending'});
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    fs.rmSync(directory, {recursive: true, force: true});
  }
});

test('composer reports readiness once, and only for the expected route and slot', () => {
  let route = {type: 'home', sessionID: 'ses_expected'};
  let render!: (input: {sessionID?: string}) => null;
  const observed: string[] = [];
  observeSessionComposer({ui: {
    router: {current: () => route},
    slot: (slot) => { render = slot.render; },
  }}, 'ses_expected', id => observed.push(id));

  render({sessionID: 'ses_expected'});
  route = {type: 'session', sessionID: 'ses_other'};
  render({sessionID: 'ses_expected'});
  route = {type: 'session', sessionID: 'ses_expected'};
  render({sessionID: 'ses_other'});
  assert.deepEqual(observed, []);

  render({sessionID: 'ses_expected'});
  render({sessionID: 'ses_expected'});
  assert.deepEqual(observed, ['ses_expected']);
});

before(async () => {
  if (skipReal) return;
  await oc.start();
  listener = await startListener();
  stubDir = path.join(oc.scratch, 'meshbin');
  stubLog = path.join(oc.scratch, 'stub.log');
  fs.mkdirSync(stubDir);
  fs.writeFileSync(path.join(stubDir, 'mesh-board-mcp'),
    `#!/bin/sh\nexec '${process.execPath}' '${path.join(REPO, 'tests', 'fixtures', 'fake-board-mcp.mjs')}'\n`, {mode: 0o755});
});
after(async () => {
  if (skipReal) return;
  await listener?.close();
  await oc.stop();
});

/** What the mesh would type for `command`, from the launch helpers probe (op "opencode", OpenCode's real store; see
 * tests/launch-lines-native.test.ts) against the real binary and the user's configuration. */
function launchLine(command = 'opencode', cwd = oc.work): {line?: string; notice?: string | null; refused?: string} {
  const conf = path.join(oc.scratch, 'conf');
  fs.mkdirSync(conf, {recursive: true, mode: 0o700});
  const output = execFileSync(nativeProbe('MESH_LAUNCH_HELPERS_PROBE'), [], {cwd: REPO, encoding: 'utf8',
    env: oc.env({MESH_BIN_DIR: stubDir, MESH_PORT: String(listener.port), MESH_CONF_DIR: conf}),
    input: JSON.stringify({op: 'opencode', source_dir: REPO, conf_dir: conf, port: String(listener.port),
      pty_socket: path.join(oc.scratch, 'run', 'ptyhost.sock'), linux: process.platform === 'linux', command, cwd,
      real_store: true, tokens: Array.from({length: 4}, () => randomBytes(12).toString('hex')),
      names: Array.from({length: 4}, () => randomBytes(4).toString('hex'))})});
  const answer = JSON.parse(output) as {ok?: [string, string | null]; status?: number; text?: string};
  if (answer.ok) return {line: answer.ok[0], notice: answer.ok[1]};
  assert.equal(answer.status, 409, output);
  return {refused: answer.text};
}

function injected(command = 'opencode'): Record<string, any> {
  const line = launchLine(command).line!;
  assert.match(line, /^env OPENCODE_CONFIG_CONTENT='/);
  return JSON.parse(/^env OPENCODE_CONFIG_CONTENT='(.*)' \S*opencode /.exec(line)![1]);
}

const stubEntries = (): any[] => (fs.existsSync(stubLog) ? fs.readFileSync(stubLog, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : []);
const reset = () => { fs.rmSync(stubLog, {force: true}); listener.requests.length = 0; };
const mesh = (token: string) => ({MESH_SESSION_TOKEN: token, MESH_PORT: String(listener.port), STUB_LOG: stubLog});
const stateTypes = (token: string) => listener.requests.filter(item => item.auth === `MeshSession ${token}`).map(item => item.body.type);
const toolNames = (output: unknown): string[] => JSON.parse(/\[.*\]/s.exec(String(output))![0]);

describe('the injected configuration on the real OpenCode 2', {skip: skipReal}, () => {
  test('the bridge is a tool of `execute`, and its structured result reaches the model', async () => {
    reset();
    oc.writeUserConfig(null);
    const result = await oc.run(`list peers ${PEERS}`, injected(), mesh('tok-a'));
    assert.equal(result.code, 0, result.stderr);
    assert.ok(result.texts.some(text => text.includes('zebra-peer-42')), `the model saw the peer: ${result.texts}`);
    const started = stubEntries().find(entry => entry.started);
    assert.ok(started, 'the bridge was started');
    assert.deepEqual([started.token, started.port], ['tok-a', String(listener.port)],
      'the bridge has the token of the process that launched OpenCode, and the pinned port');
    assert.ok(stubEntries().some(entry => entry.method === 'tools/call'));
  });

  test('the user\'s `disabled: true` on mesh-board survives (native form)', async () => {
    reset();
    oc.writeUserConfig({mcp: {servers: {'mesh-board': {type: 'local', command: ['/bin/false'], disabled: true}}}});
    const config = injected();
    assert.equal(config.mcp, undefined, 'Mesh read the choice and did not inject the server');
    const result = await oc.run('names [[execute: console.log(JSON.stringify(Object.keys(tools)));]]', config, mesh('tok-b'));
    assert.equal(result.code, 0, result.stderr);
    assert.ok(!toolNames(result.tools[0].output).includes('mesh-board'));
    assert.deepEqual(stubEntries(), [], 'the bridge never ran');
    assert.ok(stateTypes('tok-b').includes('done'), 'the state plugin is loaded all the same');
  });

  test('the user\'s `enabled: false` (1.x form) is normalised by OpenCode 2 and survives too', async () => {
    reset();
    oc.writeUserConfig({mcp: {'mesh-board': {type: 'local', command: ['/bin/false'], enabled: false}}});
    const config = injected();
    assert.equal(config.mcp, undefined);
    const result = await oc.run('names [[execute: console.log(JSON.stringify(Object.keys(tools)));]]', config, mesh('tok-c'));
    assert.ok(!toolNames(result.tools[0].output).includes('mesh-board'));
    assert.deepEqual(stubEntries(), []);
  });

  test('a project that disables mesh-board is read as well', async () => {
    reset();
    oc.writeUserConfig(null);
    fs.writeFileSync(path.join(oc.work, 'opencode.json'),
      JSON.stringify({mcp: {servers: {'mesh-board': {type: 'local', command: ['/bin/false'], disabled: true}}}}));
    try {
      assert.equal(injected().mcp, undefined);
    } finally {
      fs.rmSync(path.join(oc.work, 'opencode.json'));
    }
  });

  test('without the injection the user\'s disabled server is indeed off (the control for the two tests above)', async () => {
    reset();
    oc.writeUserConfig({mcp: {servers: {'mesh-board': {type: 'local', command: ['node', path.join(REPO, 'tests', 'fixtures', 'fake-board-mcp.mjs')], disabled: true}}}});
    const result = await oc.run('names [[execute: console.log(JSON.stringify(Object.keys(tools)));]]', {}, mesh('tok-d'));
    assert.ok(!toolNames(result.tools[0].output).includes('mesh-board'));
    // And what an injection that ignored the choice would do: the replaced object has no `disabled`.
    const naive = {mcp: {servers: {'mesh-board': {type: 'local', command: [path.join(stubDir, 'mesh-board-mcp')]}}}};
    const wrong = await oc.run('names [[execute: console.log(JSON.stringify(Object.keys(tools)));]]', naive, mesh('tok-d'));
    assert.ok(toolNames(wrong.tools[0].output).includes('mesh-board'), 'a naive injection would have turned the server back on');
  });

  test('the user\'s permission rule on the bridge\'s tools survives: a denied tool is not called', async () => {
    reset();
    oc.writeUserConfig({permissions: [{action: 'mesh-board_mail', resource: '*', effect: 'deny'}]});
    const result = await oc.run(`list peers ${PEERS}`, injected(), mesh('tok-e'));
    assert.equal(result.code, 0, result.stderr);
    assert.ok(!result.texts.some(text => text.includes('zebra-peer-42')), 'the peer list was not returned');
    assert.ok(!stubEntries().some(entry => entry.method === 'tools/call'), 'the bridge never received the call');
  });
});

describe('--standalone: the token and the environment are the launched process\'s own', {skip: skipReal}, () => {
  test('two terminals at once, then a third without a token: each bridge and plugin has its own and nothing is inherited', async () => {
    reset();
    oc.writeUserConfig(null);
    const config = injected();
    const logs = ['one', 'two', 'three'].map(name => path.join(oc.scratch, `stub-${name}.log`));
    const runs = await Promise.all([
      oc.run(`list peers ${PEERS}`, config, {...mesh('tok-one'), STUB_LOG: logs[0], MESH_SESSION: 'one'}),
      oc.run(`list peers ${PEERS}`, config, {...mesh('tok-two'), STUB_LOG: logs[1], MESH_SESSION: 'two'}),
      oc.run(`list peers ${PEERS}`, config, {MESH_PORT: String(listener.port), STUB_LOG: logs[2]}),
    ]);
    for (const run of runs) assert.equal(run.code, 0, run.stderr);
    const started = logs.map(file => JSON.parse(fs.readFileSync(file, 'utf8').split('\n')[0]));
    assert.deepEqual(started.map(entry => entry.token), ['tok-one', 'tok-two', null]);
    assert.deepEqual(started.map(entry => entry.session), ['one', 'two', null]);
    // The plugin reports with the token of its own process; the conversation of a request is that process's.
    const bySession = new Map<string, Set<string>>();
    for (const {auth, body} of listener.requests) {
      const set = bySession.get(body.detail.session) ?? new Set<string>();
      set.add(auth ?? 'none');
      bySession.set(body.detail.session, set);
    }
    assert.deepEqual([...bySession.get(runs[0].sessionID!)!], ['MeshSession tok-one']);
    assert.deepEqual([...bySession.get(runs[1].sessionID!)!], ['MeshSession tok-two']);
    assert.ok(!bySession.has(runs[2].sessionID!), 'a process with no token reports nothing');
    assert.ok(![...listener.requests].some(item => item.auth === 'MeshSession tok-three'));
  });

  test('no process of this scratch is left behind (no shared service was started)', () => {
    const mine = execFileSync('/bin/sh', ['-c', `grep -l '${oc.scratch}' /proc/[0-9]*/environ 2>/dev/null | wc -l`], {encoding: 'utf8',
      env: {PATH: '/usr/bin:/bin'}});
    assert.equal(Number(mine.trim()), 0, 'no process of this scratch is left running');
  });
});

describe('the state the plugin reports from the real events', {skip: skipReal}, () => {
  test('a turn: working, then done, with the conversation', async () => {
    reset();
    oc.writeUserConfig(null);
    const result = await oc.run('say hi', injected(), mesh('tok-s1'));
    assert.deepEqual(stateTypes('tok-s1'), ['working', 'done']);
    assert.ok(listener.requests.every(item => item.body.detail.session === result.sessionID));
  });

  test('a question put to the user: waiting_question, then working again when it is cancelled', async () => {
    reset();
    const result = await oc.run('ask [[question]]', injected(), mesh('tok-s2'));
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(stateTypes('tok-s2'), ['working', 'waiting_question', 'working', 'done']);
  });

  test('a permission request on the bridge\'s tool: waiting_permission, then working again once it is refused', async () => {
    reset();
    oc.writeUserConfig({permissions: [{action: 'mesh-board_mail', resource: '*', effect: 'ask'}]});
    const result = await oc.run(`list peers ${PEERS}`, injected(), mesh('tok-s3'));
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(stateTypes('tok-s3'), ['working', 'waiting_permission', 'working', 'done']);
    oc.writeUserConfig(null);
  });

  test('a slow turn is working the whole time: done comes only after the answer', async () => {
    reset();
    const started = Date.now();
    await oc.run('slow [[slow 2500]]', injected(), mesh('tok-s4'));
    const events = listener.requests.filter(item => item.auth === 'MeshSession tok-s4');
    const done = events.find(item => item.body.type === 'done')!;
    assert.ok(done.body.at * 1000 - started > 2400, 'done was reported after the 2.5 s answer, not before');
  });
});

describe('resume on the real store', {skip: skipReal}, () => {

  test('history is visible before the first input', {skip: process.platform !== 'linux'}, async () => {
    reset();
    oc.writeUserConfig(null);
    const marker = 'mesh-resume-witness-7fca';
    const first = await oc.run(marker, injected(), mesh('tok-idle-seed'));
    assert.equal(first.code, 0, first.stderr);
    const id = first.sessionID ?? '';
    assert.match(id, /^ses_[a-zA-Z0-9]+$/);
    const other = await oc.run('another conversation', injected(), mesh('tok-idle-other'));
    assert.equal(other.code, 0, other.stderr);
    assert.ok(other.sessionID);
    assert.notEqual(other.sessionID, id);
    const requests = oc.provider.requests.length;
    // The real terminal still runs on older OpenCode 2 releases. Enable the
    // TUI route assertion explicitly for a binary with the current plugin API.
    const verifyTuiRoute = process.env.MESH_OPENCODE_VERIFY_TUI_ROUTE === '1';
    const witness = path.join(oc.scratch, 'tui-route.json');
    const plugin = path.join(oc.scratch, 'mesh-route-witness');
    if (verifyTuiRoute) {
      fs.mkdirSync(plugin, {recursive: true});
      fs.writeFileSync(path.join(plugin, 'index.ts'), 'export default {id: "mesh.route-probe-server", setup() {}};');
      fs.writeFileSync(path.join(plugin, 'tui.ts'), [
        'import { writeFileSync } from "node:fs";',
        'import { observeSessionComposer } from ' + JSON.stringify(path.join(REPO, 'opencode-mesh-plugin-v2/composer.ts')) + ';',
        'export default {id: "mesh.route-witness", setup(context) {',
        '  observeSessionComposer(context, ' + JSON.stringify(id) + ', sessionID => {',
        '    const isolated = process.env.MESH_SESSION_TOKEN === "tok-idle-resume" && process.env.MESH_PORT === ' + JSON.stringify(String(listener.port)) + ';',
        '    writeFileSync(' + JSON.stringify(witness) + ', JSON.stringify({sessionID, isolated}));',
        '  });',
        '}};',
      ].join('\n'));
    }
    const config = {...injected(), ...providerConfig(oc.provider.port)};
    if (verifyTuiRoute) config.plugins = [...config.plugins, {package: plugin}];
    const terminal = spawn('script', ['-qefc', 'stty rows 30 cols 120; exec opencode --standalone --session ' + id, '/dev/null'], {
      cwd: oc.work,
      env: oc.env({TERM: 'xterm-256color', OPENCODE_CONFIG_CONTENT: JSON.stringify(config), ...mesh('tok-idle-resume')}),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let output = '';
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('OpenCode history did not appear')), 15_000);
        terminal.once('error', error => { clearTimeout(timer); reject(error); });
        terminal.once('close', code => { clearTimeout(timer); reject(new Error('OpenCode PTY closed: ' + code)); });
        terminal.stdout.on('data', chunk => {
          output = (output + chunk).slice(-65_536);
          if (output.includes(marker)) {
            clearTimeout(timer);
            resolve();
          }
        });
      });
      if (verifyTuiRoute) {
        const deadline = Date.now() + 3000;
        while (!fs.existsSync(witness) && Date.now() < deadline) {
          await new Promise(resolve => setTimeout(resolve, 50));
        }
        const report = JSON.parse(fs.readFileSync(witness, 'utf8'));
        assert.equal(report.sessionID, id);
        assert.equal(report.isolated, true, 'TUI plugin inherited the resumed terminal credentials');
      }
      assert.equal(oc.provider.requests.length, requests, 'no prompt was sent to the model');
    } finally {
      if (terminal.exitCode === null && terminal.signalCode === null && terminal.pid) {
        const closed = new Promise(resolve => terminal.once('close', resolve));
        terminal.kill('SIGTERM');
        await closed;
      }
    }
  });

  test('the native PTY relaunches OpenCode on a different explicit conversation without replacing the shell', {
    skip: process.platform !== 'linux' || !process.env.MESH_PTYHOST_CMD,
    timeout: 45_000,
  }, async () => {
    reset();
    oc.writeUserConfig(null);
    const firstMarker = 'mesh-native-relaunch-source';
    const targetMarker = 'mesh-native-relaunch-target';
    const [first, target] = [await oc.run(firstMarker, injected()), await oc.run(targetMarker, injected())];
    assert.equal(first.code, 0, first.stderr);
    assert.equal(target.code, 0, target.stderr);
    assert.ok(first.sessionID && target.sessionID);
    assert.notEqual(first.sessionID, target.sessionID);
    const runtime = path.join(oc.scratch, 'mesh-native-run');
    fs.mkdirSync(runtime, {mode: 0o700});
    const socket = path.join(runtime, 'session-mesh', 'ptyhost.sock');
    const host = startTestPtyhost([process.env.MESH_PTYHOST_CMD!], {
      cwd: oc.work, env: oc.env({SHELL: '/bin/bash', TERM: 'xterm-256color', XDG_RUNTIME_DIR: runtime}), stdio: 'ignore',
    }, socket);
    const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
    const command = (id: string) => `env XDG_RUNTIME_DIR=${quote(path.join(oc.scratch, 'run'))} `
      + `OPENCODE_CONFIG_CONTENT=${quote(JSON.stringify({...injected(), ...providerConfig(oc.provider.port)}))} `
      + `opencode --standalone --session ${quote(id)}`;
    const name = 'opencode-relaunch';
    const meta = {agent: 'opencode', known_agent: 'opencode'};
    const list = async () => (await request(socket, {op: 'list'}) as {pid: number; created: number}[])[0]!;
    let terminal: Awaited<ReturnType<typeof attach>> | undefined;
    try {
      await host.ready;
      assert.deepEqual(await request(socket, {op: 'new', name, cwd: oc.work, command: command(first.sessionID), meta}),
        {ok: true, name});
      terminal = await attach(socket, name);
      await waitFor('source conversation visible', 15_000, () => terminal!.output().includes(firstMarker));
      const before = await list();
      const stopped = await request(socket, {op: 'stop_agent_if', name, created: before.created, agent: 'opencode'}) as {
        ok: boolean; created?: number;
      };
      assert.equal(stopped.ok, true, JSON.stringify(stopped));
      assert.notEqual(stopped.created, before.created);
      const beforeResume = oc.provider.requests.length;
      assert.deepEqual(await request(socket, {op: 'start_if', name, created: stopped.created,
        command: command(target.sessionID), meta}), {ok: true});
      await waitFor('target conversation visible', 15_000, () => terminal!.output().includes(targetMarker));
      assert.equal((await list()).pid, before.pid);
      assert.equal(oc.provider.requests.length, beforeResume, 'relaunch did not send a model prompt');
    } finally {
      await terminal?.close();
      await host.stop();
    }
  });

  test('a conversation of the real store is verified and resumed with its history; an unknown id is refused', async () => {
    reset();
    oc.writeUserConfig(null);
    const first = await oc.run('remember the codeword PELICAN-77', injected(), mesh('tok-r1'));
    assert.equal(first.code, 0, first.stderr);
    const known = launchLine(`opencode --session ${first.sessionID}`);
    assert.match(known.line!, new RegExp(`opencode --standalone --session ${first.sessionID}$`));
    const unknown = launchLine('opencode --session ses_doesnotexist0000000000');
    assert.match(unknown.refused!, /would start an empty conversation/);
    const resumed = await oc.run('what was the codeword?', injected(), mesh('tok-r2'), ['--session', first.sessionID!]);
    assert.equal(resumed.sessionID, first.sessionID);
    const last = oc.provider.requests.at(-1) as {messages: {content: unknown}[]};
    assert.ok(JSON.stringify(last.messages).includes('PELICAN-77'), 'the model received the earlier conversation');
  });
});
