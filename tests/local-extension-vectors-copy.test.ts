// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The OCaml tests of the local session extension read ocaml/local_extension/test/vectors-v1.jsonl,
// an ordinary copy of docs/local-extension/vectors-v1.jsonl kept inside the dune project so ocaml/
// builds on its own. The two must stay identical, byte for byte; the OCaml test checks that the
// copy is what ocaml/local_extension/test/lx_vectors_gen.exe prints.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLISHED = path.join(REPO, 'docs', 'local-extension', 'vectors-v1.jsonl');
const COPY = path.join(REPO, 'ocaml', 'local_extension', 'test', 'vectors-v1.jsonl');

test('the vectors copy is an ordinary file', () => {
  assert.ok(fs.lstatSync(COPY).isFile(), `${COPY} must be a regular file, not a link`);
});

test('the vectors copy is docs/local-extension/vectors-v1.jsonl, byte for byte', () => {
  assert.ok(
    fs.readFileSync(PUBLISHED).equals(fs.readFileSync(COPY)),
    `${COPY} differs from ${PUBLISHED}: copy the docs file over it`,
  );
});

test('every vector line is one JSON object with an id and steps', () => {
  const lines = fs.readFileSync(PUBLISHED, 'utf8').split('\n').filter(line => line !== '');
  assert.equal(lines.length, 12);
  for (const line of lines) {
    const vector = JSON.parse(line);
    assert.equal(typeof vector.id, 'string');
    assert.ok(Array.isArray(vector.steps) && vector.steps.length > 0, vector.id);
  }
});
