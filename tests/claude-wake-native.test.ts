// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The native port of claudepolicy.py, of the launch side of claudewake.py and of agentcap.py
// (ocaml/claude_wake) against the Python modules, while both exist:
//  - the vectors of ocaml/claude_wake/test/fixtures/vectors.json, which the OCaml tests replay, are
//    recomputed from Python here and must equal the file (UPDATE_CLAUDE_WAKE_VECTORS=1 rewrites it);
//  - the program mesh-claude-wake answers like Python on the same capability, entry-argument,
//    socket-path questions, and like claudepolicy.delivers_automatically on a grid of generated worlds.
// No Claude binary is involved, no live service, the default port or the real configuration directory.
import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {nativeMeshCommand} from './helpers/native-cli.ts';

const REPO = path.resolve(import.meta.dirname, '..');
const FIXTURE = path.join(REPO, 'ocaml', 'claude_wake', 'test', 'fixtures', 'vectors.json');

function isolatedEnv(home: string): NodeJS.ProcessEnv {
  const at = (...parts: string[]): string => path.join(home, ...parts);
  return {PATH: process.env.PATH, HOME: home, MESH_CONF_DIR: at('conf'), MESH_CACHE_DIR: at('cache'), MESH_PORT: '1',
    XDG_DATA_HOME: at('data'), XDG_CONFIG_HOME: at('xdg-config'), XDG_CACHE_HOME: at('xdg-cache'), XDG_STATE_HOME: at('xdg-state'),
    MESH_HISTORY_DB_DISABLE: '1'};
}

/** Runs Python code with the repository on sys.path; the code reads the JSON `data` and prints JSON. */
function python(code: string, data: unknown): any {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-wake-native-'));
  try {
    const output = execFileSync(process.env.MESH_PYTHON || 'python3',
      ['-I', '-c', `import sys, json; sys.path.insert(0, ${JSON.stringify(REPO)})\ndata = json.loads(sys.stdin.read())\n${code}`],
      {cwd: REPO, env: isolatedEnv(home), encoding: 'utf8', input: JSON.stringify(data)});
    return JSON.parse(output);
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
}

const AGENTS = ['claude', 'codex', 'opencode', 'agy', 'copilot', 'gemini', 'pi', 'vibe'];
const FEATURES = ['board_mcp', 'history', 'resume', 'structured_output'];
const ARGVS: string[][] = [
  [], ['claude'], ['/usr/bin/claude', '--resume'], ['claude/'], ['codex', 'resume', 'x'], ['/opt/claude/versions/2.1.283', '-p'],
  ['/opt/claude/versions/2.1.x'], ['claude/versions/2.1.283'], ['/a/claude/versions/1.2.3'], ['/a/b/claude/versions/1.2.3', 'x'],
  ['node', '/n/@anthropic-ai/claude-code/cli.js', '--x'], ['nodejs', '/n/@openai/codex/bin/codex.js'], ['node', 'relative/@anthropic-ai/claude-code/cli.js'],
  ['node', '/x/opencode-ai/bin/opencode', 'run'], ['node', '/x/@google/gemini-cli/bundle/gemini.js'],
  ['node', '--max-old-space-size=4096', '/p/bin/gemini', 'chat'], ['node', '/p/bin/gemini.js'], ['node', '-e', 'x', '/p/gemini'],
  ['npx', '@anthropic-ai/claude-code'], ['npx', '-y', '@anthropic-ai/claude-code@2.1.325', 'a'], ['bunx', '--yes', '-y', '@openai/codex@latest-1.0'],
  ['npx', '@openai/codex@'], ['npx', '@openai/codex@a b'], ['npx', 'opencode-ai@1'], ['npx', '@google/gemini-cli', '--x'], ['npx', 'other'],
  ['vibe', '--resume'], ['vibe-rs', 'x'], ['/home/u/.local/bin/vibe-rs'], ['pi'], ['copilot', '--resume=x'], ['agy', '--conversation', 'y'],
  ['sh'], ['bash', '-lc', 'claude'], ['/bin/zsh', '-c', 'x'], ['sh', '-x', '-c', 'x'], ['sh', '--login', '-c', 'x'], ['sh', '-c'], ['dash', '-', '-c', 'z'],
  ['sh', 'script', '-c', 'x'], ['fish', '-c', 'x'], ['bash', '-ec', 'a', 'b'],
];
const SHLEX: string[] = [
  '', ' ', 'claude', 'claude --settings \'{"a":1}\'', 'a  b\tc\nd', '"a b" c', "'a b' c", 'a"b c"d', "a\\ b", '"a\\"b"', '"a\\nb"', "'a\\nb'",
  '"a\\\\b"', "''", '""', 'a ""', "a '' b", 'x\\', '"unclosed', "'unclosed", 'a\\\nb', "it's", 'a\rb', '--x=\'y z\'', '\\"', '"\\$x"', "café \"naïve\"",
];
const JOIN: string[][] = [[], [''], ['a'], ['a b'], ["it's"], ['a', '', 'b'], ['--x=y'], ['$HOME', '`x`', '\\'], ['a/b.c-d_e@f%g+h=i:j,k'], ['café'], ['"'], ['~']];
const NORM: string[] = ['', '.', '/', '//', '///', '//a', '/a/b/../c', 'a/b/../../..', '/..', '/../a', 'a//b/./c/', '../a', 'a/../..', '/a/../../b', './x', '/a/b/'];
const PJOIN: [string, string][] = [['/a', 'b'], ['/a/', 'b/'], ['/a', '/b'], ['/a', './b'], ['/a', 'b//c/./d'], ['/a/b', '../c'], ['/', 'x'], ['//a', 'b'], ['/a', '']];
const STRIP: string[] = ['  a  ', '\t\n{}\r', ' x ', ' y　', '​z', 'a b', '', '   ', '\u0085q ', '᠎{', ' k '];
const NONCES: string[] = ['0123456789abcdef0123456789abcdef', 'f'.repeat(32), '0'.repeat(32), 'abcdefabcdefabcdefabcdefabcdef12'];

const COMPUTE = `
import agentcap, claudewake, shlex, os, posixpath
from pathlib import Path
def entry(kind, argv):
    return agentcap.entry_args(kind, argv)
def split(s):
    try: return shlex.split(s)
    except ValueError: return None
out = {
  "shlex_split": [{"input": s, "output": split(s)} for s in data["shlex"]],
  "shlex_join": [{"args": a, "output": shlex.join(a)} for a in data["join"]],
  "normpath": [{"input": p, "output": os.path.normpath(p)} for p in data["norm"]],
  "path_join": [{"a": a, "b": b, "output": str(Path(a) / b)} for a, b in data["pjoin"]],
  "strip": [{"input": s, "output": s.strip()} for s in data["strip"]],
  "entry_args": [{"agent": k, "argv": a, "output": entry(k, a)} for k in data["agents"] for a in data["argvs"]],
  "shell_command_index": [{"argv": a, "output": agentcap.shell_command_index(a)} for a in data["argvs"]],
  "socket_name": [{"nonce": n, "output": claudewake._socket_name(n)} for n in data["nonces"]],
  "capability": [{"agent": a, "feature": f, "output": agentcap.status(a, agentcap.Feature(f)).value} for a in data["agents"] for f in data["features"]],
}
print(json.dumps(out))
`;
const INPUT = {shlex: SHLEX, join: JOIN, norm: NORM, pjoin: PJOIN, strip: STRIP, agents: AGENTS, argvs: ARGVS, nonces: NONCES, features: FEATURES};

function native(request: unknown, env?: NodeJS.ProcessEnv): any {
  const [program, ...args] = nativeMeshCommand('mesh-claude-wake');
  const result = spawnSync(program, args, {input: JSON.stringify(request), encoding: 'utf8', env: env ?? {PATH: process.env.PATH}});
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test('the OCaml vectors are what Python computes', () => {
  const computed = python(COMPUTE, INPUT);
  if (process.env.UPDATE_CLAUDE_WAKE_VECTORS === '1') {
    fs.writeFileSync(FIXTURE, `${JSON.stringify(computed, null, 1)}\n`);
  }
  assert.deepEqual(JSON.parse(fs.readFileSync(FIXTURE, 'utf8')), computed);
});

test('the program answers the capability, entry-argument and socket questions like Python', () => {
  const expected = python(COMPUTE, INPUT);
  for (const c of expected.capability) assert.deepEqual(native({op: 'capability', agent: c.agent, feature: c.feature}), {status: c.output});
  for (const c of expected.entry_args) assert.deepEqual(native({op: 'entry-args', agent: c.agent, argv: c.argv}), {args: c.output}, JSON.stringify(c));
  for (const c of expected.shell_command_index) assert.deepEqual(native({op: 'shell-command-index', argv: c.argv}), {index: c.output}, JSON.stringify(c));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-'));
  try {
    const sockets = python(`
import claudewake
from pathlib import Path
print(json.dumps([str(claudewake.socket_path(Path(data["dir"]), n)) for n in data["nonces"]]))`, {dir, nonces: NONCES});
    NONCES.forEach((nonce, i) => assert.deepEqual(native({op: 'socket-path', directory: dir, nonce}), {path: sockets[i]}));
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('the program refuses what is not a closed, well-typed request', () => {
  const [program, ...args] = nativeMeshCommand('mesh-claude-wake');
  for (const bad of ['', '[]', '{}', '{"op":"nope"}', '{"op":"capability","agent":"x","feature":"resume"}',
    '{"op":"capability","agent":"claude","feature":"resume","extra":1}', '{"op":"socket-path","directory":"rel","nonce":"' + 'a'.repeat(32) + '"}',
    '{"op":"socket-path","directory":"/tmp","nonce":"ABC"}']) {
    const result = spawnSync(program, args, {input: bad, encoding: 'utf8'});
    assert.equal(result.status, 2, bad);
    assert.equal(result.stdout, '', bad);
  }
});

// ----------------------------------------------------------- policy against Python

const KEY = 'crossSessionInbound';
const VALUES: unknown[] = ['accept', 'hold', 'refuse', 'ACCEPT', 7, null, ['accept']];

function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

test('the policy answers like claudepolicy.delivers_automatically on generated settings', () => {
  const random = rng(20261129);
  const pick = <T>(items: T[]): T => items[Math.floor(random() * items.length)];
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-policy-'));
  try {
    const cases: {argv: string[]; cwd: string; env: Record<string, string>}[] = [];
    for (let i = 0; i < 300; i++) {
      const world = path.join(root, `w${i}`);
      const config = path.join(world, 'config');
      const project = path.join(world, 'repo', 'sub');
      fs.mkdirSync(config, {recursive: true});
      fs.mkdirSync(path.join(world, 'repo', '.git'), {recursive: true});
      fs.mkdirSync(path.join(project, '.claude'), {recursive: true});
      fs.mkdirSync(path.join(world, 'repo', '.claude'), {recursive: true});
      const put = (file: string): void => {
        const kind = random();
        let text: string | null;
        if (kind < 0.45) text = null;
        else if (kind < 0.55) text = '{broken';
        else if (kind < 0.65) text = JSON.stringify({permissions: {defaultMode: pick(['bypassPermissions', 'plan'])}});
        else text = JSON.stringify({[KEY]: pick(VALUES), ...(random() < 0.2 ? {permissions: {defaultMode: 'bypassPermissions'}} : {})});
        if (text !== null) fs.writeFileSync(file, text);
      };
      put(path.join(config, 'settings.json'));
      put(path.join(project, '.claude', 'settings.json'));
      put(path.join(project, '.claude', 'settings.local.json'));
      put(path.join(world, 'repo', '.claude', 'settings.local.json'));
      const argv = ['claude'];
      if (random() < 0.3) argv.push(pick(['--dangerously-skip-permissions', '--allow-dangerously-skip-permissions']));
      if (random() < 0.2) argv.push(pick(['--permission-mode', '--permission-mode=']) === '--permission-mode' ? '--permission-mode' : '--permission-mode=bypassPermissions', ...(argv.includes('--permission-mode') ? [pick(['plan', 'bypassPermissions'])] : []));
      if (random() < 0.3) argv.push('--settings', random() < 0.9 ? JSON.stringify({[KEY]: pick(VALUES)}) : '{x');
      if (random() < 0.2) argv.push(pick(['--setting-sources=user', '--setting-sources=project,local', '--setting-sources=user,local', '--setting-sources=bogus']));
      cases.push({argv, cwd: project, env: {HOME: path.join(world, 'home'), CLAUDE_CONFIG_DIR: config}});
    }
    const expected: boolean[] = python(`
import claudepolicy
print(json.dumps([claudepolicy.delivers_automatically(c["argv"], c["cwd"], c["env"]) for c in data]))`, cases);
    assert.ok(expected.includes(true) && expected.includes(false));
    cases.forEach((c, i) => {
      const answer = native({op: 'delivers', argv: c.argv, cwd: c.cwd, env: c.env});
      assert.equal(answer.delivers, expected[i], JSON.stringify(c));
    });
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});
