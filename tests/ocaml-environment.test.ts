// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

function* sources(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, {withFileTypes: true})) {
    const file = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!['_build', 'test', 'tests', 'fixtures'].includes(entry.name)) yield* sources(file);
    } else if (entry.isFile() && /\.ml$/.test(file) && !/^test_|_test\.ml$/.test(entry.name)) {
      if (file !== 'ocaml/base/environment/mesh_environment.ml') yield file;
    }
  }
}

function readsEnvironment(source: string): boolean {
  const modules = new Set(['Sys', 'Unix', 'UnixLabels']);
  for (const [, alias, target] of source.matchAll(/\bmodule\s+([A-Z][\w']*)\s*=\s*(?:Stdlib\s*\.\s*)?([A-Z][\w']*)\b/g)) {
    if (modules.has(target!)) modules.add(alias!);
  }
  for (const [, owner] of source.matchAll(/\b([A-Z][\w']*)\s*\.\s*(?:\(\s*)?(?:getenv(?:_opt)?|secure_getenv|environment|unsafe_environment)\b/g)) {
    if (modules.has(owner!)) return true;
  }
  for (const match of source.matchAll(/\bopen!?\s+(?:Stdlib\s*\.\s*)?([A-Z][\w']*)\b/g)) {
    const owner = match[1]!;
    const rest = source.slice(match.index! + match[0].length);
    if (modules.has(owner) && /(?<![.\w'])(?:getenv(?:_opt)?|secure_getenv|unsafe_environment|environment)\b/.test(rest)) return true;
  }
  return false;
}

test('the environment guard detects qualified, locally opened and aliased readers', () => {
  for (const source of [
    'open Sys\nlet lookup = getenv_opt', 'let open Unix in environment ()',
    'Sys.getenv "HOME"', 'Unix . environment ()', 'Stdlib.Sys.(getenv_opt "HOME")',
    'module A = Stdlib.Unix\nmodule B = A\nlet snapshot = B.environment',
    'module S = Sys in S.getenv_opt', 'UnixLabels.unsafe_environment ()',
  ]) assert.equal(readsEnvironment(source), true, source);
  assert.equal(readsEnvironment('let lookup = Context.getenv'), false);
});

test('only the environment registry reads the process environment', () => {
  const readers = [...sources('ocaml')].filter(file => readsEnvironment(readFileSync(file, 'utf8')));
  const allowed = readFileSync('tests/ocaml-environment-readers.txt', 'utf8').split('\n').filter(Boolean);
  assert.deepEqual(allowed, [], 'The migration list must stay empty');
  assert.deepEqual(readers.sort(), [], 'Move new reads to Mesh_environment and remove converted paths');
});
