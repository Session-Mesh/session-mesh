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
// Texts around the edge of JSON (RFC 8259), most of them not JSON: what Yojson's lexer lets through (identifier keys,
// NaN, Infinity), what other parsers take (JSON5, comments, trailing commas, single quotes, Python literals), numbers,
// escapes, white space, and strict JSON that must still be read.
const KEY_TEXT = 'crossSessionInbound';
const JSON_SYNTAX: string[] = [
  '{a: 1}', `{${KEY_TEXT}:"accept"}`, `{${KEY_TEXT}: "accept"}`, '{"a":1, b:2}', '{"a":{b:1}}', '{_x:1}', '{$a:1}',
  '{"a":(1,2)}', '(1,2)', '<"A">', '{"a":<"A">}', '{"a":<"A":1>}', '{"a":<A>}', '[<"A">]',
  '{"a":1,}', '[1,]', '[1,,2]', '{,}', '[,1]', '{"a":1,,"b":2}', '{\'a\':1}', '{"a":\'x\'}',
  '{"a":NaN}', '{"a":Infinity}', '{"a":-Infinity}', 'NaN', '{"a":nan}', '{"a":inf}', '{"a":+Infinity}',
  '{"a":01}', '{"a":-01}', '{"a":00}', '{"a":1.}', '{"a":.5}', '{"a":+1}', '{"a":0x10}', '{"a":1e}', '{"a":1e+}', '{"a":-}', '{"a":1_000}',
  '{"a":0}', '{"a":-0}', '{"a":-0.0e-0}', '{"a":1.5E+3}', '{"a":123456789012345678901234567890}', '{"a":1e400}',
  '{"a":1}//c', '/*c*/{}', '{"a":1 /*c*/}', '{"a":1 # c}', '# c\n{}',
  '{"a":"\\x"}', '{"a":"\\u12"}', '{"a":"\\U0041"}', '{"a":"\\\'"}', '{"a":"\\ud800"}', '{"a":"\\udc00x"}', '{"a":"\\u00e9\\/\\b\\f"}',
  '{"a":"\t"}', '{"a":"\n"}', '{"a":"\u007f"}', '{"a":"é"}',
  '{"a":1}{"b":2}', '{"a":1} x', ' \t\r\n{"a":1}\n ', '\u000c{}', '\u00a0{}', '\u000b{}', '\ufeff{}', '',  ' ', '{',
  '{"a":True}', '{"a":None}', '{"a":undefined}', '{"a":tru}', '{"a":nul}', '{"a":true}', '{"a":[true,false,null]}',
  '{"a" 1}', '{"a":1 "b":2}', '{1:2}', '{null:1}', '{"a":[1 2]}', '[]', '{}', '"s"', '1', '{"a":1,"a":2}',
  '{"a":"x"', '{"a":1', '[[[[]]]]', '{"a":[{"b":[{}]}]}',
  // json.loads refuses an integer literal of more than 4300 digits (int()'s default limit; the sign does not count),
  // not a float of any length.
  `{"a":${'7'.repeat(4300)}}`, `{"a":${'7'.repeat(4301)}}`, `{"a":-${'7'.repeat(4300)}}`, `{"a":-${'7'.repeat(4301)}}`,
  `[${'7'.repeat(4301)}]`, `{"a":${'7'.repeat(4301)}.5}`, `{"a":${'7'.repeat(4301)}e2}`, `{"a":0.${'7'.repeat(5000)}}`,
];

const COMPUTE = `
import agentcap, claudewake, shlex, os, posixpath
from pathlib import Path
def entry(kind, argv):
    return agentcap.entry_args(kind, argv)
def loads(s, finite=False):
    def refuse(_): raise ValueError("not finite")
    try:
        json.loads(s, **({"parse_constant": refuse} if finite else {}))
        return True
    except ValueError:
        return False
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
  "json_syntax": [{"input": s, "python": loads(s), "python_finite": loads(s, finite=True)} for s in data["json_syntax"]],
  "capability": [{"agent": a, "feature": f, "output": agentcap.status(a, agentcap.Feature(f)).value} for a in data["agents"] for f in data["features"]],
}
print(json.dumps(out))
`;
const INPUT = {shlex: SHLEX, join: JOIN, norm: NORM, pjoin: PJOIN, strip: STRIP, agents: AGENTS, argvs: ARGVS, nonces: NONCES, features: FEATURES, json_syntax: JSON_SYNTAX};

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
    // Only a directory checked private gets a path: a shared or a missing one gets none.
    const shared = path.join(dir, 'shared');
    fs.mkdirSync(shared, {mode: 0o755});
    fs.chmodSync(shared, 0o755);
    assert.deepEqual(native({op: 'socket-path', directory: shared, nonce: NONCES[0]}), {path: null});
    assert.deepEqual(native({op: 'socket-path', directory: path.join(dir, 'missing'), nonce: NONCES[0]}), {path: null});
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('the program refuses what is not a closed, well-typed request', () => {
  const [program, ...args] = nativeMeshCommand('mesh-claude-wake');
  for (const bad of ['', '[]', '{}', '{"op":"nope"}', '{"op":"capability","agent":"x","feature":"resume"}',
    '{"op":"capability","agent":"claude","feature":"resume","extra":1}', '{"op":"socket-path","directory":"rel","nonce":"' + 'a'.repeat(32) + '"}',
    '{"op":"socket-path","directory":"/tmp","nonce":"ABC"}',
    // a key given twice, at the top or nested, and keys that are not JSON strings
    '{"op":"capability","agent":"claude","feature":"resume","agent":"codex"}',
    '{"op":"delivers","argv":["claude"],"cwd":"/","env":{"HOME":"/a","HOME":"/b"}}',
    '{"op":"delivers","argv":["claude"],"cwd":"/","env":{"HOME":"/a","\\u0048OME":"/b"}}',
    '{op:"capability","agent":"claude","feature":"resume"}', '{"op":"capability","agent":"claude","feature":"resume",}',
    // a lone surrogate (a byte that is not UTF-8, as json.dumps writes it) outside delivers and launch
    '{"op":"socket-path","directory":"/tmp/x\\udcff","nonce":"' + 'a'.repeat(32) + '"}',
    '{"op":"clear-socket","directory":"/tmp/x\\udcff","nonce":"' + 'a'.repeat(32) + '"}',
    '{"op":"entry-args","agent":"claude","argv":["claude","\\ud800"]}']) {
    const result = spawnSync(program, args, {input: bad, encoding: 'utf8'});
    assert.equal(result.status, 2, bad);
    assert.equal(result.stdout, '', bad);
  }
});

// ----------------------------------------------------------- policy against Python

const KEY = 'crossSessionInbound';
const VALUES: unknown[] = ['accept', 'hold', 'refuse', 'ACCEPT', 7, null, ['accept']];
// Settings text Yojson's lexer reads but json.loads does not, or the reverse risk: each must be unreadable.
const NON_STRICT: string[] = [`{${KEY}:"accept"}`, `{${KEY}: "accept"}`, '{a: 1}', `{"${KEY}":"accept",}`, `{'${KEY}':'accept'}`,
  `{"${KEY}":"accept","n":01}`, `{"${KEY}":"accept"}//c`, `{"${KEY}":"accept","t":<"A">}`];
// Accepted by json.loads, but not RFC 8259 JSON: the native policy is stricter by design (fail-closed) and must say no.
const NON_FINITE: string[] = [`{"${KEY}":"accept","n":NaN}`, '{"n":-Infinity}'];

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
    const cases: {argv: string[]; cwd: string; env: Record<string, string>; nonFinite: boolean}[] = [];
    for (let i = 0; i < 400; i++) {
      const world = path.join(root, `w${i}`);
      const config = path.join(world, 'config');
      const project = path.join(world, 'repo', 'sub');
      fs.mkdirSync(config, {recursive: true});
      fs.mkdirSync(path.join(world, 'repo', '.git'), {recursive: true});
      fs.mkdirSync(path.join(project, '.claude'), {recursive: true});
      fs.mkdirSync(path.join(world, 'repo', '.claude'), {recursive: true});
      let nonFinite = false;
      const text = (): string | null => {
        const kind = random();
        if (kind < 0.4) return null;
        if (kind < 0.47) return '{broken';
        if (kind < 0.57) return pick(NON_STRICT);
        if (kind < 0.6) {
          nonFinite = true;
          return pick(NON_FINITE);
        }
        if (kind < 0.68) return JSON.stringify({permissions: {defaultMode: pick(['bypassPermissions', 'plan'])}});
        return JSON.stringify({[KEY]: pick(VALUES), ...(random() < 0.2 ? {permissions: {defaultMode: 'bypassPermissions'}} : {})});
      };
      // A settings file is written in place, or behind a symbolic link (which Claude and Python follow), or is a
      // dangling link (absent for Python: ENOENT).
      const put = (file: string): void => {
        const content = text();
        const shape = random();
        if (content === null) {
          if (shape < 0.1) fs.symlinkSync(path.join(world, 'nowhere.json'), file);
          return;
        }
        if (shape < 0.25) {
          const target = path.join(world, `target-${path.basename(path.dirname(path.dirname(file)))}-${path.basename(file)}`);
          fs.writeFileSync(target, content);
          fs.symlinkSync(target, file);
        } else {
          fs.writeFileSync(file, content);
        }
      };
      put(path.join(config, 'settings.json'));
      put(path.join(project, '.claude', 'settings.json'));
      put(path.join(project, '.claude', 'settings.local.json'));
      put(path.join(world, 'repo', '.claude', 'settings.local.json'));
      // The session folder itself is sometimes reached through a link.
      const link = path.join(world, 'linked-sub');
      fs.symlinkSync(project, link);
      const cwd = random() < 0.2 ? link : project;
      const argv = ['claude'];
      if (random() < 0.3) argv.push(pick(['--dangerously-skip-permissions', '--allow-dangerously-skip-permissions']));
      if (random() < 0.3) {
        const mode = pick(['plan', 'bypassPermissions', 'default']);
        if (random() < 0.5) argv.push('--permission-mode', mode);
        else argv.push(`--permission-mode=${mode}`);
      }
      const settingsArg = random();
      if (settingsArg < 0.2) {
        argv.push('--settings', random() < 0.9 ? JSON.stringify({[KEY]: pick(VALUES)}) : '{x');
      } else if (settingsArg < 0.3) {
        const inline = text() ?? '{}';
        argv.push(`--settings=${inline}`);
      } else if (settingsArg < 0.5) {
        // --settings <file>: absolute or relative to the session folder, possibly a link, possibly missing.
        const file = path.join(world, 'cli-settings.json');
        const content = text();
        if (content !== null) {
          if (random() < 0.3) {
            fs.writeFileSync(path.join(world, 'cli-target.json'), content);
            fs.symlinkSync(path.join(world, 'cli-target.json'), file);
          } else {
            fs.writeFileSync(file, content);
          }
        }
        argv.push('--settings', random() < 0.5 ? file : path.relative(cwd, file));
      }
      if (random() < 0.2) argv.push(pick(['--setting-sources=user', '--setting-sources=project,local', '--setting-sources=user,local', '--setting-sources=bogus']));
      cases.push({argv, cwd, env: {HOME: path.join(world, 'home'), CLAUDE_CONFIG_DIR: config}, nonFinite});
    }
    // Three fixed worlds: an identifier key on the command line (with bypass, so that a wrong read would deliver),
    // in the user settings and in the project settings. Python reads none of them: no delivery.
    const fixed = (name: string, files: Record<string, string>, extra: string[]): void => {
      const world = path.join(root, name);
      const config = path.join(world, 'config');
      const project = path.join(world, 'project');
      fs.mkdirSync(config, {recursive: true});
      fs.mkdirSync(path.join(project, '.claude'), {recursive: true});
      for (const [file, content] of Object.entries(files)) fs.writeFileSync(path.join(world, file), content);
      cases.push({argv: ['claude', ...extra], cwd: project, env: {HOME: path.join(world, 'home'), CLAUDE_CONFIG_DIR: config}, nonFinite: false});
    };
    // An integer of more than 4300 digits, which json.loads refuses, in each tier: Python reads none of them.
    const long = `{"${KEY}":"accept","n":${'9'.repeat(4301)}}`;
    fixed('long-user', {'config/settings.json': long}, []);
    fixed('long-project', {'project/.claude/settings.json': long}, []);
    fixed('long-local', {'project/.claude/settings.local.json': long}, []);
    fixed('long-file', {'cli.json': long}, ['--settings', path.join(root, 'long-file', 'cli.json')]);
    fixed('long-inline', {}, ['--settings', long]);
    fixed('fits', {'config/settings.json': `{"${KEY}":"accept","n":-${'9'.repeat(4300)}}`}, []);
    // A session folder and a configuration directory whose names are not UTF-8, which refuse: Python carries each
    // byte as a lone surrogate (surrogateescape), json.dumps writes it as \udcXX, and reads the real folder.
    const bytesWorld = path.join(root, 'bytes');
    const raw = (text: string, byte: number): Buffer => Buffer.concat([Buffer.from(text), Buffer.from([byte])]);
    fs.mkdirSync(raw(path.join(bytesWorld, 'proj'), 0xff), {recursive: true});
    fs.mkdirSync(Buffer.concat([raw(path.join(bytesWorld, 'proj'), 0xff), Buffer.from('/.claude')]));
    fs.writeFileSync(Buffer.concat([raw(path.join(bytesWorld, 'proj'), 0xff), Buffer.from('/.claude/settings.json')]),
      JSON.stringify({[KEY]: 'refuse'}));
    fs.mkdirSync(raw(path.join(bytesWorld, 'cfg'), 0xfe));
    fs.writeFileSync(Buffer.concat([raw(path.join(bytesWorld, 'cfg'), 0xfe), Buffer.from('/settings.json')]),
      JSON.stringify({[KEY]: 'refuse'}));
    fs.mkdirSync(path.join(bytesWorld, 'config'));
    fs.mkdirSync(path.join(bytesWorld, 'plain'));
    cases.push({argv: ['claude'], cwd: path.join(bytesWorld, 'proj\udcff'),
      env: {HOME: path.join(bytesWorld, 'home'), CLAUDE_CONFIG_DIR: path.join(bytesWorld, 'config')}, nonFinite: false});
    cases.push({argv: ['claude'], cwd: path.join(bytesWorld, 'plain'),
      env: {HOME: path.join(bytesWorld, 'home'), CLAUDE_CONFIG_DIR: path.join(bytesWorld, 'cfg\udcfe')}, nonFinite: false});
    fixed('probe-command', {}, ['--settings', `{${KEY}:"accept"}`, '--permission-mode', 'bypassPermissions']);
    fixed('probe-user', {'config/settings.json': `{${KEY}: "accept"}`}, []);
    fixed('probe-project', {'project/.claude/settings.json': '{a: 1}'}, []);
    const expected: boolean[] = python(`
import claudepolicy
print(json.dumps([claudepolicy.delivers_automatically(c["argv"], c["cwd"], c["env"]) for c in data]))`, cases);
    assert.ok(expected.includes(true) && expected.includes(false));
    let compared = 0;
    cases.forEach((c, i) => {
      const answer = native({op: 'delivers', argv: c.argv, cwd: c.cwd, env: c.env});
      // A NaN or Infinity literal (read by Python, not RFC 8259) can only make the native answer stricter.
      if (c.nonFinite) assert.ok(answer.delivers === false || expected[i] === true, JSON.stringify(c));
      else {
        compared += 1;
        assert.equal(answer.delivers, expected[i], JSON.stringify(c));
      }
    });
    assert.ok(compared > 300, `${compared} worlds compared`);
    assert.deepEqual(expected.slice(-3), [false, false, false], 'Python reads none of the probes');
    assert.deepEqual(expected.slice(-11, -3), [false, false, false, false, false, true, false, false],
      'Python reads no integer over 4300 digits, and the folders that are not UTF-8 refuse');
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});
