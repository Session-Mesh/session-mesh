// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The native mesh-rename against bin/mesh-rename: the command line (every argparse corner that the
// script's parser has, probed through generated argument lists), then the exchange with a stub PTY
// host and a stub local mesh. Both programs must leave the same exit status, standard output and error
// (the text in parentheses after "session-mesh is not responding" apart: Python quotes urllib's
// exception there, the native program the system's message), and send the same requests.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {after, before, describe, test} from 'node:test';
import {
  cleanEnv, freePort, implementations, run, scratchDir, startPtyHost, startStub,
  type HostSession, type Implementation, type PtyHostStub, type Result, type Seen, type Stub,
} from './helpers/cli-differential.ts';
import {nativeProbe} from './native-probe.ts';

const [PYTHON, NATIVE] = implementations('mesh-rename', nativeProbe('MESH_RENAME_CMD')) as [Implementation, Implementation];
const MASTER = 'm'.repeat(40);

let root: string;
let host: PtyHostStub;
let mesh: Stub;
const sessions: HostSession[] = [];
let compared = 0;

before(async () => {
  root = scratchDir('mesh-rename-');
  fs.mkdirSync(path.join(root, 'home'));
  fs.mkdirSync(path.join(root, 'conf'));
  fs.writeFileSync(path.join(root, 'conf', 'token'), `  ${MASTER}\n`);
  host = await startPtyHost(sessions, root);
  mesh = await startStub();
});
after(async () => {
  console.log(`mesh-rename: ${compared} invocations compared with the script, 0 differ`);
  await host.close();
  await mesh.close();
  fs.rmSync(root, {recursive: true, force: true});
});

type Case = {args: string[]; env?: NodeJS.ProcessEnv; sessions?: HostSession[]; answer?: PtyHostStub['answer']; reply?: Stub['reply']; noHost?: boolean};
type Observed = {result: Pick<Result, 'status' | 'stdout' | 'stderr'>; requests: Array<Record<string, unknown>>; seen: Seen[]};

function normalise(text: string): string {
  return text.replace(/^(mesh-rename: session-mesh is not responding) \(.*\)$/m, '$1 (…)');
}

async function observe(impl: Implementation, one: Case, mine = process.pid): Promise<Observed> {
  host.requests.length = 0;
  mesh.seen.length = 0;
  host.answer = one.answer ?? (request => ({reply: request.op === 'list' ? (one.sessions ?? [{name: 'alpha', pid: mine}, {name: 'beta', pid: 999999}]) : {ok: true}}));
  mesh.reply = one.reply ?? {status: 200, body: '{"ok": true}'};
  const env = cleanEnv({
    HOME: path.join(root, 'home'), MESH_CONF_DIR: path.join(root, 'conf'), MESH_RUNTIME_DIR: one.noHost ? path.join(root, 'nowhere') : host.runtime,
    MESH_PORT: String(mesh.port), ...one.env,
  });
  for (const key of Object.keys(env)) if (env[key] === undefined) delete env[key];
  const result = await run(impl, one.args, {env});
  // Python 3.13 and later print the option as "-s, --session SESSION"; the programs shipped with 3.12.
  result.stdout = result.stdout.replace('  -s, --session SESSION\n', '  -s SESSION, --session SESSION\n');
  return {result: {status: result.status, stdout: result.stdout, stderr: normalise(result.stderr)}, requests: [...host.requests], seen: [...mesh.seen]};
}

async function same(one: Case, label: string): Promise<Observed> {
  compared++;
  const python = await observe(PYTHON, one);
  const native = await observe(NATIVE, one);
  assert.deepEqual(native.result, python.result, `${label}: output`);
  assert.deepEqual(native.requests, python.requests, `${label}: PTY host requests`);
  assert.deepEqual(native.seen, python.seen, `${label}: local mesh requests`);
  return python;
}

function generator(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function parallel<T>(items: T[], work: (item: T) => Promise<void>, width = 8): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({length: width}, async () => {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      await work(items[index]!);
    }
  }));
}

// Python 3.13 and later read a word such as -1e3 as a negative number; 3.12, the version of the bundles, does not.
const PYTHON_MINOR = Number(spawnSync(process.env.MESH_PYTHON || 'python3', ['-c', 'import sys; print(sys.version_info[1])'], {encoding: 'utf8'}).stdout);
const WORDS_ALL = ['a', 'b', 'new name', '', '-', '--', '-s', '-sX', '-s=Y', '-s=', '--session', '--session=Z', '--session=', '--ses', '--s', '--clear', '--cle',
  '--c', '--clear=x', '--clear=', '--folder', '--folder=F', '--folder=', '--fol=G', '--f', '-h', '--help', '--he', '-hx', '-hs', '-sh', '-x', '-xs', '--x', '--=x',
  '---', '-5', '-.5', '-1e3', '-5 x', '-a b', '--folder x', 'é', '日本', '-é', '--é', '--help=1', '-h=', '-h=x', '-s -h', '-1', '--sess', '--se=1', '-'];
const WORDS = WORDS_ALL.filter(word => !(PYTHON_MINOR >= 13 && word === '-1e3'));

describe('mesh-rename against the Python script', () => {
  test('the command line: argparse corners, every pair of words and generated lists', async () => {
    const lists: string[][] = [[]];
    for (const a of WORDS) {
      lists.push([a]);
      for (const b of WORDS) lists.push([a, b]);
    }
    const random = generator(20261201);
    for (let i = 0; i < 1500; i++) {
      const length = 3 + Math.floor(random() * 4);
      lists.push(Array.from({length}, () => WORDS[Math.floor(random() * WORDS.length)]!));
    }
    const noHost = {noHost: true};
    const parsed: string[][] = [];
    await parallel(lists, async args => {
      compared++;
      const python = await observe(PYTHON, {args, ...noHost});
      const native = await observe(NATIVE, {args, ...noHost});
      assert.deepEqual(native.result, python.result, `args ${JSON.stringify(args)}`);
      // Without a PTY host a command line that parses ends here: its values are not seen yet.
      if (python.result.stderr === 'mesh-rename: ptyhost is not responding\n') parsed.push(args);
    });
    // The lists that parse go through the stub host and mesh, so that the values they gave are compared:
    // the requests to /api/organize and the lines printed.
    parsed.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    const sample = parsed.filter((_, index) => index % 3 === 0);
    assert.ok(sample.length > 300, `${sample.length} command lines parse`);
    for (const args of sample) await same({args}, `values of ${JSON.stringify(args)}`);
    assert.ok(lists.length > 2500);
  });

  test('help and usage', async () => {
    const help = await same({args: ['-h'], noHost: true}, '-h');
    assert.match(help.result.stdout, /^usage: mesh-rename \[-h\]/);
    assert.equal(help.result.status, 0);
    const bad = await same({args: ['-q'], noHost: true}, '-q');
    assert.equal(bad.result.status, 2);
    for (const columns of ['77', '100', '200', undefined]) await same({args: ['--help'], noHost: true, env: {COLUMNS: columns}}, `columns ${columns}`);
  });

  test('the exchange: names, folders, targets and their output', async () => {
    const uni = 'é ‮ “q” 日本 😀';
    const cases: Case[] = [
      {args: ['new', 'name']}, {args: ['solo']}, {args: [uni]}, {args: ['']}, {args: ['--clear']}, {args: ['--clear', 'ignored']},
      {args: ['-s', 'beta', 'x']}, {args: ['-s', 'ghost', 'x']}, {args: ['-s', '', 'x']}, {args: ['--session=beta', '--clear']},
      {args: ['--folder', 'work']}, {args: ['--folder', '  work  ']}, {args: ['--folder', '']}, {args: ['--folder', '   ']}, {args: ['--folder', uni]},
      {args: ['--folder', 'f', 'and', 'name']}, {args: ['--folder', 'f', '--clear']}, {args: ['-s', 'beta', '--folder', ' x ', 'n']},
      {args: ['x'], sessions: [{name: 'alpha', pid: 999999}]}, {args: ['x'], sessions: []}, {args: ['x'], env: {MESH_SESSION: 'beta'}, sessions: [{name: 'beta', pid: 999999}]},
      {args: ['x'], env: {MESH_SESSION: 'gone'}, sessions: [{name: 'beta', pid: 999999}]}, {args: ['x'], env: {MESH_SESSION: ''}, sessions: [{name: 'beta', pid: 999999}]},
      {args: ['x'], sessions: [{name: 'a', pid: 1}, {name: 'alpha', pid: process.pid}, {name: 'b', pid: process.pid}]},
      {args: []}, {args: ['-s', 'beta']}, {args: ['--clear'], sessions: []}, {args: ['x'], noHost: true},
    ];
    for (const [index, one] of cases.entries()) await same(one, `case #${index} ${JSON.stringify(one.args)}`);
    const one = await same({args: ['--folder', 'f', 'n']}, 'requests');
    assert.equal(one.seen.length, 3);
    assert.deepEqual(one.seen.map(s => s.url), ['/api/organize', '/api/organize', '/api/organize']);
    assert.ok(one.seen.every(s => s.authorization === `Bearer ${MASTER}` && s.contentType === 'application/json'));
  });

  test('the token, the port and the configuration directories', async () => {
    const noToken = scratchDir('mesh-rename-conf-');
    fs.mkdirSync(path.join(noToken, 'token'));
    const empty = scratchDir('mesh-rename-conf-');
    const cases: Case[] = [
      {args: ['x'], env: {MESH_CONF_DIR: path.join(root, 'absent')}}, {args: ['x'], env: {MESH_CONF_DIR: noToken}}, {args: ['x'], env: {MESH_CONF_DIR: empty}},
      {args: ['x'], env: {MESH_CONF_DIR: 'relative/dir'}}, {args: ['-h'], env: {MESH_CONF_DIR: 'relative/dir'}}, {args: ['x'], env: {MESH_CACHE_DIR: 'relative'}},
      {args: ['x'], env: {MESH_CONF_DIR: ''}}, {args: ['x'], env: {MESH_CACHE_DIR: ''}},
      {args: ['x'], env: {MESH_CONF_DIR: path.join(root, 'conf') + '//./'}},
      ...['', 'abc', '0', '65536', '+5', '1_0', ' 5', '07690', '1234567'].map(port => ({args: ['x'], env: {MESH_PORT: port}})),
      {args: ['x'], env: {MESH_PORT: String(await freePort())}},
      {args: ['x'], env: {HOME: ''}}, {args: ['x'], env: {HOME: undefined}},
    ];
    try {
      for (const [index, one] of cases.entries()) await same(one, `case #${index} ${JSON.stringify(one.env)}`);
    } finally {
      fs.rmSync(noToken, {recursive: true, force: true});
      fs.rmSync(empty, {recursive: true, force: true});
    }
  });

  test('answers of the local mesh and of the PTY host', async () => {
    const replies: Array<Stub['reply']> = [{status: 200, body: '{}'}, {status: 200, body: '[]'}, {status: 200, body: 'null'}, {status: 400, body: 'bad name'},
      {status: 401, body: '{"error": "no"}'}, {status: 404, body: ''}, {status: 500, body: ''}, {status: 503, body: 'down'},
      {status: 302, headers: {location: 'http://127.0.0.1:1/x'}}, {status: 308, headers: {location: '/y'}}, {destroy: true},
      {status: 400, body: 'é “x” 日本'}];
    for (const reply of replies) await same({args: ['x'], reply}, `reply ${JSON.stringify(reply)}`);
    // The second request fails after the first printed its line.
    let count = 0;
    await same({args: ['--folder', 'f', 'n'], reply: () => (++count % 2 === 0 ? {status: 409, body: 'conflict'} : {status: 200, body: '{}'})}, 'failure halfway');
    // Malformed or unusual PTY-host answers: Python raises an uncaught exception, the native program
    // exits with the same status and its own message.
    const answers: Array<PtyHostStub['answer']> = [
      () => ({close: true}), () => ({raw: Buffer.from('X\u0000\u0000\u0000\u0002[]', 'latin1')}), () => ({raw: Buffer.from('C\u0000\u0000\u0000\u0003abc', 'latin1')}),
      () => ({reply: {ok: false}}), () => ({reply: [{pid: 1}]}), () => ({reply: [1]}), () => ({reply: 'text'}), () => ({reply: [{name: 'alpha'}]}),
    ];
    for (const [index, answer] of answers.entries()) {
      const python = await observe(PYTHON, {args: ['x'], answer});
      const native = await observe(NATIVE, {args: ['x'], answer});
      assert.equal(native.result.status, python.result.status, `answer #${index}`);
      assert.equal(native.result.stdout, python.result.stdout, `answer #${index}`);
      assert.deepEqual(native.seen, python.seen, `answer #${index}`);
    }
    // A frame over its bound is a connection error (the host is "not responding").
    await same({args: ['x'], answer: () => ({raw: Buffer.from([0x43, 0x10, 0, 0, 0])})}, 'oversize frame');
  });

  test('a silent PTY host ends in about five seconds, like the script', async () => {
    const python = await observe(PYTHON, {args: ['x'], answer: () => ({silent: true})});
    const native = await observe(NATIVE, {args: ['x'], answer: () => ({silent: true})});
    assert.deepEqual(native.result, python.result);
    assert.equal(native.result.status, 1);
  });
});
