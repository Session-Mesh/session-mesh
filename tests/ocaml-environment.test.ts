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
  // Track local opens through nested expressions. Ignore parentheses in
  // strings, character literals and nested OCaml comments.
  const opens: boolean[] = [];
  let active = false;
  let comments = 0;
  let opening = false;
  let previous = '';
  let owner = '';
  for (const [token] of source.matchAll(/"(?:\\[\s\S]|[^"\\])*"|'(?:\\.|[^'\\])'|\(\*|\*\)|[\w']+|\S/g)) {
    if (token === '(*') { comments++; continue; }
    if (comments) {
      if (token === '*)') comments--;
      continue;
    }
    if (token === '(') {
      opens.push(active);
      active ||= previous === '.' && modules.has(owner);
    } else if (token === ')') {
      active = opens.pop() ?? false;
    } else if (modules.has(token) && opening) {
      active = true;
    } else if (/^(?:getenv(?:_opt)?|secure_getenv|unsafe_environment|environment)$/.test(token)) {
      if (previous === '.' ? modules.has(owner) : active) return true;
    }
    opening = token === 'open' || (opening && ['!', 'Stdlib', '.'].includes(token));
    owner = previous;
    previous = token;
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

test('a local open covers its entire expression', () => {
  assert.equal(readsEnvironment('Sys.(let key = "HOME" in getenv_opt key)'), true);
  assert.equal(readsEnvironment('module U = Unix\nU.(ignore (lazy ()); environment ())'), true);
  assert.equal(readsEnvironment('Sys.(ignore ")"; getenv "HOME")'), true);
  assert.equal(readsEnvironment('Sys.(ignore ()); getenv "HOME"'), false);
  assert.equal(readsEnvironment('Sys.( (* ) (* ( *) *) getenv_opt "HOME")'), true);
  assert.equal(readsEnvironment('let open! Stdlib.Sys in getenv_opt "HOME"'), true);
  assert.equal(readsEnvironment('let open Sys in Context . (* injected *) getenv'), false);
});

test('an injected lookup stays qualified across whitespace', () => {
  assert.equal(readsEnvironment('open Sys\nlet lookup = Context . getenv'), false);
  assert.equal(readsEnvironment('Sys.(let lookup = Context . getenv in lookup)'), false);
  assert.equal(readsEnvironment('let open Sys in let lookup = Context . getenv in getenv "HOME"'), true);
});

test('only the environment registry reads the process environment', () => {
  const readers = [...sources('ocaml')].filter(file => readsEnvironment(readFileSync(file, 'utf8')));
  const allowed = readFileSync('tests/ocaml-environment-readers.txt', 'utf8').split('\n').filter(Boolean);
  assert.deepEqual(allowed, [], 'The migration list must stay empty');
  assert.deepEqual(readers.sort(), [], 'Move new reads to Mesh_environment and remove converted paths');
});

test('the generated reference covers every inventoried reader exactly once', () => {
  const map = readFileSync('docs/architecture.md', 'utf8');
  const inventory = map.split('| Key | Timing |')[1]?.split('\n\n')[0];
  assert.ok(inventory, 'Missing environment inventory in docs/architecture.md');
  const reference = readFileSync('ocaml/base/environment/environment.reference.md', 'utf8');
  const keys = new Set<string>();
  for (const [, key] of reference.matchAll(/^\| `([A-Z][A-Z0-9_]*)` \|/gm)) {
    assert.ok(!keys.has(key!), 'Duplicate environment key ' + key);
    keys.add(key!);
  }
  const rows = inventory.split('\n').slice(2);
  assert.ok(rows.length > 0, 'Empty environment inventory');
  for (const row of rows) {
    const [, name, timing] = row.split('|').map(cell => cell.trim());
    assert.ok(name && timing, 'Invalid environment row ' + row);
    // Child-only assignments need no process lookup.
    if (timing !== 'child') assert.ok(keys.has(name), 'Missing environment key ' + name);
  }
});
