// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The program mesh-claude-wake (ocaml/claude_wake: the native port of the Claude wake policy, of the launch side of
// the wake and of the agent capability matrix) answers the capability, entry-argument, shell-command and
// socket questions as the recorded vectors of ocaml/claude_wake/test/fixtures/vectors.json say (the OCaml tests
// replay the same vectors against the library), and refuses any request that is not closed and well typed.
// No Claude binary is involved, no live service, the default port or the real configuration directory.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {nativeProbe} from './native-probe.ts';

const REPO = path.resolve(import.meta.dirname, '..');
const FIXTURE = path.join(REPO, 'ocaml', 'claude_wake', 'test', 'fixtures', 'vectors.json');
const VECTORS = JSON.parse(fs.readFileSync(FIXTURE, 'utf8')) as {
  capability: {agent: string; feature: string; output: string}[];
  entry_args: {agent: string; argv: string[]; output: string[] | null}[];
  shell_command_index: {argv: string[]; output: number | null}[];
  socket_name: {nonce: string; output: string}[];
};

function native(request: unknown, env?: NodeJS.ProcessEnv): any {
  const program = nativeProbe('MESH_CLAUDE_WAKE_CMD');
  const result = spawnSync(program, [], {input: JSON.stringify(request), encoding: 'utf8', env: env ?? {PATH: process.env.PATH}});
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test('the program answers the capability, entry-argument and socket questions as the vectors say', () => {
  assert.ok(VECTORS.capability.length >= 32 && VECTORS.entry_args.length >= 300, 'the vectors are complete');
  for (const c of VECTORS.capability) assert.deepEqual(native({op: 'capability', agent: c.agent, feature: c.feature}), {status: c.output});
  for (const c of VECTORS.entry_args) assert.deepEqual(native({op: 'entry-args', agent: c.agent, argv: c.argv}), {args: c.output}, JSON.stringify(c));
  for (const c of VECTORS.shell_command_index) assert.deepEqual(native({op: 'shell-command-index', argv: c.argv}), {index: c.output}, JSON.stringify(c));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-'));
  try {
    for (const {nonce, output} of VECTORS.socket_name) {
      assert.deepEqual(native({op: 'socket-path', directory: dir, nonce}), {path: path.join(dir, output)});
    }
    // Only a directory checked private gets a path: a shared or a missing one gets none.
    const shared = path.join(dir, 'shared');
    fs.mkdirSync(shared, {mode: 0o755});
    fs.chmodSync(shared, 0o755);
    const nonce = VECTORS.socket_name[0]!.nonce;
    assert.deepEqual(native({op: 'socket-path', directory: shared, nonce}), {path: null});
    assert.deepEqual(native({op: 'socket-path', directory: path.join(dir, 'missing'), nonce}), {path: null});
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('the program refuses what is not a closed, well-typed request', () => {
  const program = nativeProbe('MESH_CLAUDE_WAKE_CMD');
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
    const result = spawnSync(program, [], {input: bad, encoding: 'utf8'});
    assert.equal(result.status, 2, bad);
    assert.equal(result.stdout, '', bad);
  }
});
