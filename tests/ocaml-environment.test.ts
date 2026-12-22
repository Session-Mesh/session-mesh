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
  // Match quoted strings before ordinary strings, including inside comments.
  const tokens = /\{([a-z_]*)\|[\s\S]*?\|\1\}|"(?:\\[\s\S]|[^"\\])*"|'(?:\\.|[^'\\])'|\(\*|\*\)|[\w']+|\S/g;
  let alias = '';
  const opens: boolean[] = [];
  let active = false;
  let comments = 0;
  let opening = false;
  let previous = '';
  let owner = '';
  for (const [token] of source.matchAll(tokens)) {
    if (token === '(*') { comments++; continue; }
    if (comments) {
      if (token === '*)') comments--;
      continue;
    }
    // Only code tokens participate in module A = [Stdlib.]B.
    if (alias && (previous === '=' || (owner === 'Stdlib' && previous === '.'))) {
      if (modules.has(token)) modules.add(alias);
      if (token !== 'Stdlib') alias = '';
    } else if (owner === 'module' && token === '=' && /^[A-Z]/.test(previous)) {
      alias = previous;
    } else if (token !== '.' || previous !== 'Stdlib') {
      alias = '';
    }
    if (token === '(' || token === '[' || token === '{') {
      opens.push(active);
      active ||= previous === '.' && modules.has(owner);
    } else if (token === ')' || token === ']' || token === '}') {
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

test('module aliases follow code tokens across comments', () => {
  assert.equal(readsEnvironment('(* module Context = Sys *) let lookup = Context.getenv'), false);
  assert.equal(readsEnvironment('let text = "module Context = Sys" in Context.getenv'), false);
  assert.equal(readsEnvironment('module U = (* note *) Sys\nlet home = U.getenv "HOME"'), true);
  assert.equal(readsEnvironment('module U = Stdlib.(* note *)Unix\nlet snapshot = U.environment'), true);
});

test('quoted strings cannot hide or invent environment readers', () => {
  assert.equal(readsEnvironment('let text = {|"|}\nlet home = Sys.getenv "HOME"'), true);
  assert.equal(readsEnvironment('let text = {note|Sys.getenv "HOME" |} (* |note}'), false);
  assert.equal(readsEnvironment('let text = {|module Context = Sys|} in Context.getenv'), false);
});

test('bracket local opens end at the matching delimiter', () => {
  assert.equal(readsEnvironment('Sys.[getenv "HOME"]'), true);
  assert.equal(readsEnvironment('Sys.[| getenv "X" |]'), true);
  assert.equal(readsEnvironment('Sys.[[1]; [2]]; getenv "X"'), false);
  assert.equal(readsEnvironment('Sys.[| (getenv_opt "X") |]; Context.getenv'), true);
});

test('only the environment registry reads the process environment', () => {
  const readers = [...sources('ocaml')].filter(file => readsEnvironment(readFileSync(file, 'utf8')));
  const allowed = readFileSync('tests/ocaml-environment-readers.txt', 'utf8').split('\n').filter(Boolean);
  assert.deepEqual(allowed, [], 'The migration list must stay empty');
  assert.deepEqual(readers.sort(), [], 'Move new reads to Mesh_environment and remove converted paths');
});
