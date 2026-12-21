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
      if (!['_build', 'test', 'tests', 'fixtures'].includes(entry.name) &&
          file !== 'ocaml/base/environment') yield* sources(file);
    } else if (entry.isFile() && /\.ml$/.test(file) && !/^test_|_test\.ml$/.test(entry.name)) {
      yield file;
    }
  }
}

test('direct OCaml environment readers stay within the migration list', () => {
  const readers = [...sources('ocaml')].filter(file =>
    /\b(?:Sys|Unix)\s*\.\s*(?:getenv(?:_opt)?|secure_getenv|environment)\b/.test(readFileSync(file, 'utf8')));
  const allowed = readFileSync('tests/ocaml-environment-readers.txt', 'utf8').split('\n').filter(Boolean);
  assert.deepEqual(readers.sort(), allowed, 'Move new reads to Mesh_environment and remove converted paths');
});
