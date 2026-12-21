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

test('only the environment registry reads the process environment', () => {
  const readers = [...sources('ocaml')].filter(file =>
    /\b(?:Sys|Unix|UnixLabels)\s*\.\s*(?:getenv(?:_opt)?|secure_getenv|environment|unsafe_environment)\b/.test(readFileSync(file, 'utf8')));
  const allowed = readFileSync('tests/ocaml-environment-readers.txt', 'utf8').split('\n').filter(Boolean);
  assert.deepEqual(allowed, [], 'The migration list must stay empty');
  assert.deepEqual(readers.sort(), [], 'Move new reads to Mesh_environment and remove converted paths');
});
