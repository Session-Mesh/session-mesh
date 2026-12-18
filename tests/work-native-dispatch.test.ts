// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { test } from 'node:test';
import {nativeProbeEntries} from './native-probe.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const READER = process.env.MESH_WORK_READ_CMD || path.join(ROOT, 'ocaml/_build/default/work_read/bin/work_read_main.exe');
const WRITER = process.env.MESH_WORK_WRITE_CMD || path.join(ROOT, 'ocaml/_build/default/work_write/bin/work_write_main.exe');
const MCP = process.env.MESH_WORK_MCP_CMD || path.join(ROOT, 'ocaml/_build/default/work_mcp/bin/work_mcp_main.exe');
const LOGOUT = process.env.MESH_LOGOUT_ALL_CMD || path.join(ROOT, 'ocaml/_build/default/bin/mesh_logout_all_main.exe');
const TRANSCRIPTS = process.env.MESH_READ_CMD || path.join(ROOT, 'ocaml/_build/default/bin/mesh_read_main.exe');
const RENAME = process.env.MESH_RENAME_CMD || path.join(ROOT, 'ocaml/_build/default/bin/mesh_rename_main.exe');
const ATTACH = process.env.MESH_ATTACH_CMD || path.join(ROOT, 'ocaml/_build/default/bin/mesh_attach_main.exe');
const HISTORY = process.env.MESH_MESH_HISTORY_CMD || path.join(ROOT, 'ocaml/_build/default/bin/mesh_history_main.exe');
const EXTRA_RUNNER_TARGETS = [
  ['mesh-open', 'MESH_OPEN_CMD', 'bin/mesh_open_main.exe'],
  ['mesh-profile', 'MESH_MESH_PROFILE_CMD', 'bin/mesh_profile_main.exe'],
  ['mesh-claude-wake', 'MESH_CLAUDE_WAKE_CMD', 'bin/mesh_claude_wake_main.exe'],
  ['mesh-platform', 'MESH_MESH_PLATFORM_CMD', 'platform/cli/mesh_platform_main.exe'],
  ['mesh-board-mcp', 'MESH_BOARD_MCP_CMD', 'bin/mesh_board_mcp_main.exe'],
  ['mesh-ptyhost', 'MESH_PTYHOST_CMD', 'bin/mesh_ptyhost_main.exe'],
  ['mesh-sessions', 'MESH_SESSIONS_CMD', 'mesh_sessions/bin/mesh_sessions_main.exe'],
  ['mesh-web', 'MESH_WEB_CMD', 'web/mesh_web_main.exe'],
  ['mesh-demo-maintain', 'MESH_DEMO_MAINTAIN_CMD', 'bin/mesh_demo_maintain_main.exe'],
  ['mesh-runner', 'MESH_RUNNER_CMD', 'runner/bin/mesh_runner_main.exe'],
].map(([name, env, target]) => ({name, variable: env, image: process.env[env] || path.join(ROOT, 'ocaml/_build/default', target)}));
const CLIENT = process.env.MESH_EVENT_CMD || path.join(ROOT, 'ocaml/_build/default/bin/mesh_event_main.exe');
const CANONICAL_CLIENT = process.env.MESH_CLIENT_CMD || path.join(ROOT, 'ocaml/_build/default/client/bin/mesh_client_main.exe');
const QUESTION = 'N-0000a0b1';
const REQUEST = JSON.stringify({ op: 'answer', args: { question: QUESTION, text: 'shared image answer' } });
const READ_REQUEST = JSON.stringify({ op: 'task', args: { id: 'T-3c4d' } });
const SUFFIXES = ['', '-linux-x86_64', '-linux-aarch64', '-macos-arm64'];

function fixture(run: (image: string, wl: string, env: NodeJS.ProcessEnv) => void): void {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'work-native-dispatch-'));
  try {
    const image = path.join(temp, 'renamed-helper');
    fs.copyFileSync(READER, image);
    fs.chmodSync(image, 0o755);
    const wl = path.join(temp, 'tracker');
    fs.cpSync(path.join(ROOT, 'ocaml/worklog/test/fixture'), wl, { recursive: true });
    fs.writeFileSync(path.join(wl, 'events', '2026-11.dispatch.jsonl'), JSON.stringify({
      ts: '2026-11-09T10:02:00Z', task: 'T-3c4d', type: 'question', id: QUESTION,
      text: 'Which image?', agent: 'codex', session: 'asking',
    }) + '\n');
    run(image, wl, { PATH: process.env.PATH, HOME: temp, WL_HOME: wl, WL_HOST: 'testhost',
      MESH_CONF_DIR: path.join(temp, 'conf'), MESH_CACHE_DIR: path.join(temp, 'cache'),
      MESH_RUNTIME_DIR: path.join(temp, 'runtime'), MESH_PORT: '1' });
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
}

function events(wl: string): string {
  return fs.readdirSync(path.join(wl, 'events')).sort()
    .map(name => fs.readFileSync(path.join(wl, 'events', name), 'utf8')).join('');
}

function invoke(image: string, args: string[], input: string, env: NodeJS.ProcessEnv) {
  const result = spawnSync(image, args, { input, env, encoding: 'utf8', timeout: 10_000 });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return result;
}

function document(result: ReturnType<typeof invoke>, status = 0): any {
  assert.equal(result.status, status, result.stdout + result.stderr);
  assert.equal(result.stdout.trim().split('\n').length, 1, 'one JSON document');
  return JSON.parse(result.stdout);
}

test('all public build targets use exactly one Runner image and one Client image', () => {
  const digest = (file: string) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  assert.equal(digest(READER), digest(WRITER));
  assert.equal(digest(READER), digest(MCP));
  assert.equal(digest(READER), digest(LOGOUT));
  assert.equal(digest(READER), digest(TRANSCRIPTS));
  assert.equal(digest(READER), digest(RENAME));
  assert.equal(digest(READER), digest(ATTACH));
  assert.equal(digest(READER), digest(HISTORY));
  for (const target of EXTRA_RUNNER_TARGETS) assert.equal(digest(target.image), digest(READER), target.name);
  assert.notEqual(digest(CLIENT), digest(READER), 'Client remains independent from local-machine code');
  assert.equal(digest(CANONICAL_CLIENT), digest(CLIENT), 'canonical Client and legacy event alias agree');
});

test('the strict two-image inventory runs from generated artifacts without a source build', {timeout: 60_000}, () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'native-inventory-artifacts-'));
  try {
    const producer = path.join(directory, 'producer'), consumer = path.join(directory, 'consumer');
    const images = new Map([
      ['MESH_WORK_READ_CMD', READER], ['MESH_WORK_WRITE_CMD', WRITER], ['MESH_WORK_MCP_CMD', MCP],
      ['MESH_LOGOUT_ALL_CMD', LOGOUT], ['MESH_READ_CMD', TRANSCRIPTS], ['MESH_RENAME_CMD', RENAME],
      ['MESH_ATTACH_CMD', ATTACH], ['MESH_MESH_HISTORY_CMD', HISTORY],
      ...EXTRA_RUNNER_TARGETS.map(entry => [entry.variable, entry.image]),
      ['MESH_EVENT_CMD', CLIENT], ['MESH_CLIENT_CMD', CANONICAL_CLIENT],
    ]);
    const entries = nativeProbeEntries().filter(entry => images.has(entry.variable));
    fs.mkdirSync(path.join(producer, 'ocaml'), {recursive: true});
    for (const {variable, target} of entries) {
      const file = path.join(producer, 'ocaml', '_build', 'default', target);
      fs.mkdirSync(path.dirname(file), {recursive: true});
      fs.copyFileSync(images.get(variable)!, file, fs.constants.COPYFILE_FICLONE);
    }
    const list = path.join(producer, 'native-probes.txt');
    fs.writeFileSync(list, entries.map(({variable, target}) => `${variable} ${target}\n`).join(''));
    const artifacts = path.join(consumer, 'probes');
    const script = path.join(ROOT, 'scripts', 'native-probes.sh');
    const scriptEnv = {PATH: process.env.PATH, NATIVE_PROBES_LIST: list};
    // Compilation is already complete; exercise the real build/env packaging on those exact programs.
    const built = spawnSync('bash', [script, 'build', artifacts, 'true'], {cwd: producer, env: scriptEnv, encoding: 'utf8'});
    assert.equal(built.status, 0, built.stderr);
    const exported = spawnSync('bash', [script, 'env', artifacts], {cwd: producer, env: scriptEnv, encoding: 'utf8'});
    assert.equal(exported.status, 0, exported.stderr);
    const env = Object.fromEntries(exported.stdout.trim().split('\n').map(line => {
      const equals = line.indexOf('=');
      return [line.slice(0, equals), line.slice(equals + 1)];
    }));
    fs.mkdirSync(path.join(consumer, 'tests'), {recursive: true});
    for (const name of ['work-native-dispatch.test.ts', 'native-probe.ts'])
      fs.copyFileSync(path.join(ROOT, 'tests', name), path.join(consumer, 'tests', name));
    assert.equal(fs.existsSync(path.join(consumer, 'ocaml')), false, 'consumer has no source build fallback');
    const inventory = () => spawnSync(process.execPath, ['--experimental-strip-types', '--test',
      '--test-name-pattern=^all public build targets use exactly one Runner image and one Client image$',
      'tests/work-native-dispatch.test.ts'], {cwd: consumer, env: {PATH: process.env.PATH, ...env},
      encoding: 'utf8', timeout: 10_000});
    const complete = inventory();
    assert.ifError(complete.error);
    assert.equal(complete.status, 0, complete.stdout + complete.stderr);
    assert.equal(entries.length, images.size, 'every inventory target is registered for artifact handover');
    fs.unlinkSync(env.MESH_WORK_MCP_CMD!);
    const missing = inventory();
    assert.ifError(missing.error);
    assert.equal(missing.status, 1, missing.stdout + missing.stderr);
    assert.match(missing.stdout + missing.stderr, /ENOENT.*work_mcp_main\.exe/);
    const mcpTarget = entries.find(entry => entry.variable === 'MESH_WORK_MCP_CMD')!.target;
    fs.copyFileSync(path.join(producer, 'ocaml', '_build', 'default', mcpTarget), env.MESH_WORK_MCP_CMD!);
    fs.chmodSync(env.MESH_CLIENT_CMD!, 0o755);
    fs.appendFileSync(env.MESH_CLIENT_CMD!, 'changed image');
    const mutated = inventory();
    assert.ifError(mutated.error);
    assert.equal(mutated.status, 1, mutated.stdout + mutated.stderr);
    assert.match(mutated.stdout + mutated.stderr, /canonical Client and legacy event alias agree/);
  } finally {
    fs.rmSync(directory, {recursive: true, force: true});
  }
});

const MCP_INPUT = [
  { jsonrpc: '2.0', id: 1, method: 'initialize', params: {
    protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'dispatch-test', version: '1' },
  } },
  { jsonrpc: '2.0', method: 'notifications/initialized' },
  { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
].map(frame => JSON.stringify(frame)).join('\n') + '\n';

function mcp(result: ReturnType<typeof invoke>): void {
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.stderr, '');
  const frames = result.stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(frames.map(frame => frame.id), [1, 2], 'only protocol responses before natural EOF');
  assert.equal(frames[0].result.serverInfo.name, 'work-mcp');
  assert.equal(frames[1].result.tools.length, 19);
}

function transcriptMcp(result: ReturnType<typeof invoke>): void {
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.stderr, '');
  const frames = result.stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(frames.map(frame => frame.id), [1, 2]);
  assert.equal(frames[0].result.serverInfo.name, 'mesh-read');
  assert.equal(frames[0].result.serverInfo.version, '0.1.0');
  assert.deepEqual(frames[1].result.tools.map((tool: {name: string}) => tool.name).sort(),
    ['list_sessions', 'read_transcript']);
}

for (const name of [...SUFFIXES.map(suffix => 'mesh-read' + suffix), 'mesh_read_main.exe']) {
  test(`shared native image preserves transcript MCP alias ${name} and ignores argv`, () => fixture((image, wl, env) => {
    const alias = path.join(path.dirname(image), name);
    fs.linkSync(image, alias);
    const before = events(wl);
    transcriptMcp(invoke(alias, ['mesh-logout-all', 'work-write', '--help'], MCP_INPUT, env));
    const eof = invoke(alias, [], '', env);
    assert.equal(eof.status, 0, eof.stderr);
    assert.equal(eof.stdout, '');
    assert.equal(eof.stderr, '');
    assert.equal(events(wl), before);
  }));
}

test('transcript mode preserves HOME validation and does not initialize unrelated state', () => fixture((image, _wl, env) => {
  const missing = path.join(path.dirname(image), 'uncreated-home');
  const journal = path.join(path.dirname(image), 'unused-trace.jsonl');
  const isolated = { ...env, HOME: missing, WL_HOME: path.join(missing, 'worklog'), MESH_MCP_TRACE_JOURNAL: journal };
  transcriptMcp(invoke(image, ['mesh-read', '--help'], MCP_INPUT, isolated));
  for (const home of [undefined, '', 'relative', '/']) {
    const invalid: NodeJS.ProcessEnv = { ...isolated, HOME: home, MESH_READ_HOME: env.HOME };
    if (home === undefined) delete invalid.HOME;
    const result = invoke(image, ['mesh-read'], '', invalid);
    assert.equal(result.status, 78);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, home === undefined ? 'mesh-read: HOME is required\n'
      : 'mesh-read: MESH_READ_HOME must be an absolute directory\n');
  }
  assert.equal(fs.existsSync(missing), false);
  assert.equal(fs.existsSync(journal), false);
  assert.equal(fs.existsSync(env.MESH_CONF_DIR!), false);
  assert.equal(fs.existsSync(env.MESH_CACHE_DIR!), false);
}));

test('transcript mode serves its fixed local roots and marks transcript text untrusted', () => fixture((image, wl, env) => {
  const id = '0a1b2c3d-1111-2222-3333-444455556666';
  const dir = path.join(env.HOME!, '.claude', 'projects', '-fixture');
  fs.mkdirSync(dir, {recursive: true});
  fs.writeFileSync(path.join(dir, id + '.jsonl'), JSON.stringify({
    type: 'user', message: {content: 'synthetic transcript'},
  }) + '\n');
  const before = events(wl);
  const input = MCP_INPUT + [
    {jsonrpc: '2.0', id: 3, method: 'tools/call', params: {name: 'list_sessions', arguments: {}}},
    {jsonrpc: '2.0', id: 4, method: 'tools/call', params: {name: 'read_transcript', arguments: {agent: 'claude', id}}},
    {jsonrpc: '2.0', id: 5, method: 'tools/call', params: {name: 'read_transcript', arguments: {agent: 'claude', id: '../outside'}}},
  ].map(frame => JSON.stringify(frame)).join('\n') + '\n';
  const result = invoke(image, ['mesh-read', 'work-write'], input, env);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  const frames = result.stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(frames.map(frame => frame.id), [1, 2, 3, 4, 5]);
  assert.deepEqual(frames[2].result.structuredContent.sessions, [{agent: 'claude', id}]);
  assert.deepEqual(frames[3].result.structuredContent, {
    agent: 'claude', id, untrusted: true, messages: [{role: 'user', content: 'synthetic transcript'}],
  });
  assert.equal(frames[4].result.isError, true);
  assert.equal(events(wl), before);
}));

for (const name of [...SUFFIXES.map(suffix => 'work-mcp' + suffix), 'work_mcp_main.exe']) {
  test(`shared native image preserves MCP alias ${name}, ignored argv and natural EOF`, () => fixture((image, wl, env) => {
    const alias = path.join(path.dirname(image), name);
    fs.linkSync(image, alias);
    const before = events(wl);
    // Known MCP aliases must ignore selectors and flags just as the old entry point did.
    mcp(invoke(alias, ['mesh-logout-all', 'work-write', '--request', '--help'], MCP_INPUT, env));
    const empty = invoke(alias, ['work-read'], '', env);
    assert.equal(empty.status, 0, empty.stderr);
    assert.equal(empty.stdout, '');
    assert.equal(empty.stderr, '');
    assert.equal(events(wl), before);
  }));
}

test('a renamed native image explicitly selects MCP and keeps negotiation lazy and tracing anonymous', () => fixture((image, _wl, env) => {
  const missing = path.join(path.dirname(image), 'uncreated-repository');
  const journal = path.join(path.dirname(image), 'mcp-trace.jsonl');
  const token = ['dispatch', 'private', 'credential'].join('-');
  const isolated = { ...env, WL_HOME: missing, MESH_SESSION_TOKEN: token };
  mcp(invoke(image, ['work-mcp', 'work-write', '--help'], MCP_INPUT, isolated));
  assert.equal(fs.existsSync(missing), false, 'negotiation does not initialize a repository');
  assert.equal(fs.existsSync(path.join(env.HOME!, 'worklog-data')), false);
  assert.equal(fs.existsSync(journal), false, 'tracing is opt-in');
  mcp(invoke(image, ['work-mcp'], MCP_INPUT, { ...isolated, MESH_MCP_TRACE_JOURNAL: journal }));
  const raw = fs.readFileSync(journal, 'utf8');
  assert.equal(raw.includes(token), false);
  const trace = raw.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(trace.length, 4);
  assert.ok(trace.every(event => event.server === 'work-mcp' && event.session === null));
  assert.equal(fs.existsSync(missing), false);
}));

test('reader and writer startup do not activate MCP repository setup or tracing', () => fixture((image, _wl, env) => {
  const missing = path.join(path.dirname(image), 'uncreated-repository');
  const journal = path.join(path.dirname(image), 'unused-trace.jsonl');
  for (const mode of ['work-read', 'work-write']) {
    const result = invoke(image, [mode, '--help'], '', { ...env, WL_HOME: missing, MESH_MCP_TRACE_JOURNAL: journal });
    assert.equal(document(result, 2).error.code, 'invalid_input');
    assert.equal(fs.existsSync(missing), false);
    assert.equal(fs.existsSync(journal), false);
  }
}));

for (const name of [...SUFFIXES.map(suffix => 'work-read' + suffix), 'work_read_main.exe']) {
  test(`shared native image preserves reader alias ${name} without writes`, () => fixture((image, wl, env) => {
    const alias = path.join(path.dirname(image), name);
    fs.linkSync(image, alias);
    const before = events(wl);
    assert.equal(document(invoke(alias, ['--request'], READ_REQUEST, env)).task.id, 'T-3c4d');
    assert.equal(document(invoke(alias, ['work-write', '--request'], REQUEST, env), 2).error.code, 'invalid_input');
    assert.equal(document(invoke(alias, ['mesh-logout-all'], '', env), 2).error.code, 'invalid_input');
    assert.equal(events(wl), before, 'a writer or logout selector cannot escape a known reader alias');
  }));
}

for (const name of [...SUFFIXES.map(suffix => 'work-write' + suffix), 'work_write_main.exe']) {
  test(`shared native image preserves writer alias ${name} and agent denial`, () => fixture((image, wl, env) => {
    const alias = path.join(path.dirname(image), name);
    fs.linkSync(image, alias);
    const before = events(wl);
    assert.equal(document(invoke(alias, ['--request'], REQUEST, { ...env, MESH_SESSION_TOKEN: 'agent-token' }), 9).error.code, 'agent_session');
    assert.equal(document(invoke(alias, ['mesh-logout-all'], '', env), 2).error.code, 'invalid_input');
    assert.equal(events(wl), before, 'an agent cannot record an answer');
    assert.equal(document(invoke(alias, ['--request'], REQUEST, env)).owner_verified, true);
    assert.match(events(wl), /shared image answer/);
    const readAlias = path.join(path.dirname(image), 'work-read');
    fs.linkSync(image, readAlias);
    const task = document(invoke(readAlias, ['--request'], READ_REQUEST, env));
    assert.equal(task.questions.find((q: any) => q.id === QUESTION).owner_answered, true);
  }));
}

test('an unknown executable basename requires explicit mode and never writes by default', () => fixture((image, wl, env) => {
  const before = events(wl);
  const first = invoke(image, ['--request'], REQUEST, env);
  const second = invoke(image, ['--request'], REQUEST, env);
  assert.equal(first.status, 2);
  assert.equal(first.stdout, '');
  assert.match(first.stderr, /work-read.*work-write/);
  assert.equal(second.stderr, first.stderr, 'unknown invocation failure is deterministic');
  assert.equal(invoke(image, ['other-mode', '--request'], REQUEST, env).status, 2);
  assert.equal(events(wl), before);
  assert.equal(document(invoke(image, ['work-read', '--request'], READ_REQUEST, env)).task.id, 'T-3c4d');
  assert.equal(document(invoke(image, ['work-write', '--request'], REQUEST, { ...env, MESH_SESSION_TOKEN: 'agent-token' }), 9).error.code, 'agent_session');
  assert.equal(document(invoke(image, ['work-write', '--request'], REQUEST, { ...env, WL_AGENT: 'codex' }), 9).error.code, 'agent_session');
  assert.equal(events(wl), before);
  assert.equal(document(invoke(image, ['work-write', '--request'], REQUEST, env)).owner_verified, true);
  assert.match(events(wl), /shared image answer/);
}));

for (const name of [...SUFFIXES.map(suffix => 'mesh-logout-all' + suffix), 'mesh_logout_all_main.exe']) {
  test(`shared native image preserves logout alias ${name} and strict own parsing`, () => fixture((image, wl, env) => {
    const alias = path.join(path.dirname(image), name);
    fs.linkSync(image, alias);
    const before = events(wl);
    for (const args of [['--help'], ['work-write', '--request'], ['mesh-logout-all']]) {
      const result = invoke(alias, args, REQUEST, env);
      assert.equal(result.status, 1, result.stdout + result.stderr);
      assert.equal(result.stdout, '');
      assert.match(result.stderr, /^usage: mesh-logout-all/);
    }
    assert.equal(events(wl), before);
    assert.equal(fs.existsSync(env.MESH_CONF_DIR!), false);
    assert.equal(fs.existsSync(env.MESH_CACHE_DIR!), false);
  }));
}

test('renamed logout selection preserves validation order without eager work or trace setup', () => fixture((image, _wl, env) => {
  const missing = path.join(path.dirname(image), 'uncreated-repository');
  const journal = path.join(path.dirname(image), 'unused-trace.jsonl');
  const isolated = { ...env, WL_HOME: missing, MESH_MCP_TRACE_JOURNAL: journal, MESH_PORT: 'bad' };
  const cases: [NodeJS.ProcessEnv, string[], RegExp][] = [
    [{ MESH_CONF_DIR: 'relative' }, ['--help'], /MESH_CONF_DIR/],
    [{ MESH_CACHE_DIR: 'relative' }, ['--help'], /MESH_CACHE_DIR/],
    [{}, ['--help'], /^usage: mesh-logout-all/],
    [{}, [], /unreadable token/],
  ];
  for (const [extra, args, message] of cases) {
    const result = invoke(image, ['mesh-logout-all', ...args], '', { ...isolated, ...extra });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, message);
  }
  fs.mkdirSync(env.MESH_CONF_DIR!);
  fs.writeFileSync(path.join(env.MESH_CONF_DIR!, 'token'), 'isolated-test-token');
  const badPort = invoke(image, ['mesh-logout-all'], '', isolated);
  assert.equal(badPort.status, 1);
  assert.match(badPort.stderr, /MESH_PORT must be a port number/);
  assert.deepEqual(fs.readdirSync(env.MESH_CONF_DIR!), ['token']);
  assert.equal(fs.existsSync(missing), false);
  assert.equal(fs.existsSync(journal), false);
  assert.equal(fs.existsSync(env.MESH_CACHE_DIR!), false);
}));

test('shared logout alias retains no-answer disk fallback with isolated config', async () => {
  const reserve = net.createServer();
  await new Promise<void>(resolve => reserve.listen(0, '127.0.0.1', resolve));
  const port = (reserve.address() as net.AddressInfo).port;
  await new Promise<void>((resolve, reject) => reserve.close(error => error ? reject(error) : resolve()));
  fixture((image, wl, env) => {
    const alias = path.join(path.dirname(image), 'mesh-logout-all');
    fs.linkSync(image, alias);
    fs.mkdirSync(env.MESH_CONF_DIR!);
    fs.writeFileSync(path.join(env.MESH_CONF_DIR!, 'token'), 'isolated-test-token');
    fs.writeFileSync(path.join(env.MESH_CONF_DIR!, 'cookie-generation'), '5\n');
    const before = events(wl);
    const result = invoke(alias, [], '', { ...env, MESH_PORT: String(port),
      WL_HOME: path.join(path.dirname(image), 'missing-work'), MESH_MCP_TRACE_JOURNAL: path.join(path.dirname(image), 'missing-journal') });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /generation raised on disk \(6\)/);
    assert.equal(result.stderr, '');
    assert.equal(fs.readFileSync(path.join(env.MESH_CONF_DIR!, 'cookie-generation'), 'utf8').trim(), '6');
    assert.equal(events(wl), before);
    assert.equal(fs.existsSync(path.join(path.dirname(image), 'missing-work')), false);
    assert.equal(fs.existsSync(path.join(path.dirname(image), 'missing-journal')), false);
  });
});

test('work modes and unknown images never eagerly read a logout token or create config/cache', () => fixture((image, _wl, env) => {
  fs.mkdirSync(env.MESH_CONF_DIR!);
  execFileSync('mkfifo', [path.join(env.MESH_CONF_DIR!, 'token')]);
  const historyDb = path.join(path.dirname(image), 'blocked-history.sqlite');
  execFileSync('mkfifo', [historyDb]);
  const missing = path.join(path.dirname(image), 'uncreated-repository');
  const journal = path.join(path.dirname(image), 'unused-trace.jsonl');
  const isolated = { ...env, WL_HOME: missing, MESH_MCP_TRACE_JOURNAL: journal, MESH_HISTORY_DB: historyDb };
  for (const mode of ['work-read', 'work-write']) {
    assert.equal(document(invoke(image, [mode, '--help'], '', isolated), 2).error.code, 'invalid_input');
  }
  assert.equal(invoke(image, [], '', isolated).status, 2);
  mcp(invoke(image, ['work-mcp', 'mesh-logout-all'], MCP_INPUT, { ...isolated, MESH_MCP_TRACE_JOURNAL: '' }));
  transcriptMcp(invoke(image, ['mesh-read', 'mesh-logout-all'], MCP_INPUT, isolated));
  const renameHelp = invoke(image, ['mesh-rename', '--help'], '', isolated);
  assert.equal(renameHelp.status, 0, renameHelp.stderr);
  assert.match(renameHelp.stdout, /usage: mesh-rename/);
  const attachHelp = invoke(image, ['mesh-attach', '--help'], '', isolated);
  assert.equal(attachHelp.status, 0, attachHelp.stderr);
  assert.match(attachHelp.stdout, /^mesh-attach/);
  assert.deepEqual(fs.readdirSync(env.MESH_CONF_DIR!), ['token']);
  assert.equal(fs.existsSync(env.MESH_CACHE_DIR!), false);
  assert.equal(fs.existsSync(missing), false);
  assert.equal(fs.existsSync(journal), false);
}));

for (const name of [...SUFFIXES.map(suffix => 'mesh-rename' + suffix), 'mesh_rename_main.exe']) {
  test(`shared native image preserves rename alias ${name}`, () => fixture((image, wl, env) => {
    const alias = path.join(path.dirname(image), name);
    fs.linkSync(image, alias);
    const before = events(wl);
    const help = invoke(alias, ['--help'], '', env);
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /usage: mesh-rename/);
    assert.equal(help.stderr, '');
    const wrongSelector = invoke(alias, ['work-read', '--bogus'], '', env);
    assert.equal(wrongSelector.status, 2, wrongSelector.stderr);
    assert.match(wrongSelector.stderr, /mesh-rename: error:/);
    assert.equal(events(wl), before);
  }));
}

test('renamed runner selects rename explicitly and preserves config validation before help', () => fixture((image, wl, env) => {
  const before = events(wl);
  const selected = invoke(image, ['mesh-rename', '--help'], '', env);
  assert.equal(selected.status, 0, selected.stderr);
  assert.match(selected.stdout, /usage: mesh-rename/);
  for (const key of ['MESH_CONF_DIR', 'MESH_CACHE_DIR']) {
    const bad = invoke(image, ['mesh-rename', '--help'], '', {...env, [key]: 'relative'});
    assert.equal(bad.status, 1, bad.stderr);
    assert.equal(bad.stdout, '');
    assert.match(bad.stderr, new RegExp(key));
  }
  assert.equal(events(wl), before);
}));

for (const name of [...SUFFIXES.map(suffix => 'mesh-attach' + suffix), 'mesh_attach_main.exe']) {
  test(`shared native image preserves attach alias ${name}`, () => fixture((image, wl, env) => {
    const alias = path.join(path.dirname(image), name);
    fs.linkSync(image, alias);
    const before = events(wl);
    const help = invoke(alias, ['--help'], '', env);
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /^mesh-attach/);
    assert.equal(help.stderr, '');
    const wrongSelector = invoke(alias, ['work-read', '--bogus'], '', env);
    assert.equal(wrongSelector.status, 1, wrongSelector.stderr);
    assert.match(wrongSelector.stderr, /mesh-attach: ptyhost is not responding/);
    assert.equal(events(wl), before);
  }));
}

test('renamed runner selects attach explicitly and preserves config validation before help', () => fixture((image, wl, env) => {
  const before = events(wl);
  const selected = invoke(image, ['mesh-attach', '--help'], '', env);
  assert.equal(selected.status, 0, selected.stderr);
  assert.match(selected.stdout, /^mesh-attach/);
  for (const key of ['MESH_CONF_DIR', 'MESH_CACHE_DIR']) {
    const bad = invoke(image, ['mesh-attach', '--help'], '', {...env, [key]: 'relative'});
    assert.equal(bad.status, 1, bad.stderr);
    assert.equal(bad.stdout, '');
    assert.match(bad.stderr, new RegExp(key));
  }
  assert.equal(events(wl), before);
}));

for (const name of [...SUFFIXES.map(suffix => 'mesh-history' + suffix), 'mesh_history_main.exe']) {
  test(`shared native image preserves history alias ${name} and fallback arguments`, () => fixture((image, wl, env) => {
    const alias = path.join(path.dirname(image), name);
    fs.linkSync(image, alias);
    const before = events(wl);
    const db = path.join(path.dirname(image), 'selected-history.sqlite');
    const selected = {...env, MESH_HISTORY_DB: db};
    const hello = document(invoke(alias, ['mesh-rename', '--help'], '{"op":"hello","req":7}\n', selected));
    assert.equal(hello.req, 7);
    assert.equal(hello.ok, true);
    assert.equal(hello.protocol, 1);
    assert.equal(hello.schema, 2);
    assert.equal(fs.existsSync(db), true);
    assert.equal(events(wl), before);
  }));
}

test('renamed runner selects history without opening a database at EOF and validates HOME immediately', () => fixture((image, _wl, env) => {
  const db = path.join(path.dirname(image), 'unopened-history.sqlite');
  const eof = invoke(image, ['mesh-history'], '', {...env, MESH_HISTORY_DB: db});
  assert.equal(eof.status, 0, eof.stderr);
  assert.equal(eof.stdout, '');
  assert.equal(fs.existsSync(db), false);
  const missingHome: NodeJS.ProcessEnv = {...env};
  delete missingHome.HOME;
  delete missingHome.MESH_CACHE_DIR;
  delete missingHome.MESH_HISTORY_DB;
  const invalid = invoke(image, ['mesh-history'], '', missingHome);
  assert.equal(invalid.status, 78);
  assert.equal(invalid.stdout, '');
  assert.equal(invalid.stderr, 'mesh-history: HOME is not set\n');
}));

test('history singleton flags reach their own frame and flow handlers', () => fixture((image, _wl, env) => {
  const board = invoke(image, ['mesh-history', '--board-store'], '{}\n', env);
  assert.equal(board.status, 64);
  assert.equal(board.stderr, 'mesh-history: invalid board-store invocation or frame\n');
  const registry = invoke(image, ['mesh-history', '--conversation-names'], '{}\n', env);
  assert.equal(registry.status, 0, registry.stderr);
  assert.deepEqual(JSON.parse(registry.stdout), {version: 1, error: 'invalid_request'});
  const unavailable = invoke(image, ['mesh-history', '--flow-read'], '', env);
  assert.equal(unavailable.status, 1);
  assert.equal(unavailable.stderr, 'mesh-history: flow journal unavailable\n');
  fs.mkdirSync(env.MESH_CONF_DIR!);
  const flow = document(invoke(image, ['mesh-history', '--flow-read'], '', env));
  assert.deepEqual(flow.events, []);
}));

const NATIVE_ENTRY_CASES = [
  {name: 'mesh-open', args: ['--help'], input: '', status: 0, marker: /^usage: mesh-open/},
  {name: 'mesh-profile', args: [], input: '{}\n', status: 1, marker: /invalid-request/},
  {name: 'mesh-claude-wake', args: [], input: '{}', status: 2, marker: /mesh-claude-wake: missing field op/},
  {name: 'mesh-platform', args: ['not-a-command'], input: '', status: 2, marker: /^usage: mesh-platform/},
  {name: 'mesh-board-mcp', args: ['ignored'], input: '', status: 78, marker: /mesh-board-mcp: MESH_SESSION_TOKEN is required/},
  {name: 'mesh-ptyhost', args: ['--bad-startup'], input: '', status: 2, marker: /host startup arguments/},
  {name: 'mesh-sessions', args: ['ignored'], input: '', status: 78, marker: /mesh-sessions: HOME is not set to an absolute path/, missingHome: true},
  {name: 'mesh-web', args: [], input: '', status: 2, marker: /^usage: mesh-web STATIC_DIR/},
];
for (const entry of NATIVE_ENTRY_CASES) {
  for (const name of [...SUFFIXES.map(suffix => entry.name + suffix), entry.name.replaceAll('-', '_') + '_main.exe']) {
    test(`shared Runner preserves native entry ${name}`, () => fixture((image, wl, env) => {
      const alias = path.join(path.dirname(image), name);
      fs.linkSync(image, alias);
      const before = events(wl);
      const selected: NodeJS.ProcessEnv = {...env};
      if (entry.missingHome) delete selected.HOME;
      const result = invoke(alias, entry.args, entry.input, selected);
      assert.equal(result.status, entry.status, result.stdout + result.stderr);
      assert.match(result.stdout + result.stderr, entry.marker);
      assert.equal(events(wl), before);
      assert.equal(fs.existsSync(env.MESH_CONF_DIR!), false);
      assert.equal(fs.existsSync(env.MESH_CACHE_DIR!), false);
    }));
  }
  test(`renamed Runner selects ${entry.name} explicitly`, () => fixture((image, _wl, env) => {
    const selected: NodeJS.ProcessEnv = {...env};
    if (entry.missingHome) delete selected.HOME;
    const result = invoke(image, [entry.name, ...entry.args], entry.input, selected);
    assert.equal(result.status, entry.status, result.stdout + result.stderr);
    assert.match(result.stdout + result.stderr, entry.marker);
  }));
}

test('renamed Runner web mode receives only its own arguments', () => fixture((image, _wl, env) => {
  const staticRoot = path.join(path.dirname(image), 'static');
  fs.mkdirSync(staticRoot);
  const result = invoke(image, ['mesh-web', staticRoot], '', {...env, MESH_PORT: '0'});
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.match(result.stderr, /MESH_PORT must be a port number/);
  assert.doesNotMatch(result.stderr, /usage: mesh-web/);
}));

test('the separate Client keeps event relay behavior without machine configuration', () => {
  const result = invoke(CLIENT, ['unknown-hook'], '', {PATH: process.env.PATH});
  assert.equal(result.status, 0);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, '');
});

test('the Runner image renders the invitation QR and falls back on a narrow terminal', () => {
  const image = EXTRA_RUNNER_TARGETS.find(target => target.name === 'mesh-runner')!.image;
  const render = (cols: number) => {
    const input = JSON.stringify({cols, rows: 60, text: 'manual example', runner: 'demo',
      url: 'https://app.example/app/', labels: {scan: 'scan example', private: 'private', manual: 'manual', home: 'home'}});
    const result = spawnSync(image, ['mesh-runner-console'], {input, encoding: 'utf8'});
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  const wide = render(120);
  assert.match(wide, /scan example/);
  assert.match(wide, /[▀▄█]/);
  const narrow = render(18);
  assert.match(narrow, /manual example/);
  assert.doesNotMatch(narrow, /[▀▄█]/);
});
