// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {execFileSync} from 'node:child_process';
import {nativeProbe} from './native-probe.ts';

const probe = nativeProbe('MESH_ENVIRONMENT_PROBE');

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
  return execFileSync(probe, [], {input: source, encoding: 'utf8'}).trim() !== '';
}

test('the environment guard detects qualified, locally opened and aliased readers', () => {
  for (const source of [
    'open Sys\nlet lookup = getenv_opt', 'let open Unix in environment ()',
    'Sys.getenv "HOME"', 'Unix . environment ()', 'Stdlib.Sys.(getenv_opt "HOME")',
    'module A = Stdlib.Unix\nmodule B = A\nlet snapshot = B.environment',
    'let module S = Sys in S.getenv_opt', 'UnixLabels.unsafe_environment ()',
  ]) assert.equal(readsEnvironment(source), true, source);
  assert.equal(readsEnvironment('let lookup = Context.getenv'), false);
});

test('a local open covers its entire expression', () => {
  assert.equal(readsEnvironment('Sys.(let key = "HOME" in getenv_opt key)'), true);
  assert.equal(readsEnvironment('module U = Unix\nlet () = U.(ignore (lazy ()); environment ())'), true);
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

test('let open ends with its expression', () => {
  for (const rhs of ['let open Sys in getcwd ()', '(let open Sys in getcwd ())']) {
    assert.equal(readsEnvironment('let cwd = ' + rhs + '\nlet getenv _ = None'), false);
  }
  assert.equal(readsEnvironment('open Sys\nlet cwd = getcwd ()\nlet lookup = getenv'), true);
});

test('local modules cannot hide explicit Stdlib paths', () => {
  const local = 'module Sys = struct let getenv_opt _ = None end\n';
  assert.equal(readsEnvironment(local + 'let lookup = Sys.getenv_opt'), false);
  assert.equal(readsEnvironment(local + 'let lookup = Stdlib.Sys.getenv_opt'), true);
  assert.equal(readsEnvironment(local + 'module S = Stdlib.Sys let lookup = S.getenv_opt'), true);
});

test('Stdlib namespace aliases follow module bindings and scopes', () => {
  assert.equal(readsEnvironment('Unix.unsafe_getenv "HOME"'), true);
  assert.equal(readsEnvironment('module S = Stdlib let home = S.Sys.getenv "HOME"'), true);
  assert.equal(readsEnvironment('module S = Stdlib module T = S module U = T.Sys let f = U.getenv'), true);
  assert.equal(readsEnvironment('let module S = Stdlib in S.Sys.(getenv_opt "HOME")'), true);
  assert.equal(readsEnvironment('module S = Stdlib let f = let module S = Context in S.Sys.getenv'), false);
});

test('value bindings shadow open readers only within their lexical scope', () => {
  for (const body of [
    'let getenv _ = None let f = getenv',
    'let f = let getenv = Context.getenv in getenv "HOME"',
    'let rec getenv x = getenv x',
    'let f (getenv, _) = getenv "HOME"',
    'let f = function Some getenv -> getenv "X" | None -> None',
    'let f = let* getenv = source in getenv "X"',
  ]) assert.equal(readsEnvironment('open Sys\n' + body), false, body);
  for (const body of [
    'let getenv = getenv',
    'let f ?(getenv = getenv) () = getenv',
    'let f = function Some getenv -> getenv | None -> getenv',
    'let f getenv = getenv let g = getenv',
    'let getenv _ = None open Sys let g = getenv',
  ]) assert.equal(readsEnvironment('open Sys\n' + body), true, body);
});

test('opening Stdlib restores Sys only in the opened scope', () => {
  const local = 'module Sys = struct let getenv _ = "" end\nmodule S = Stdlib\n';
  for (const body of [
    'open! Stdlib let home = Sys.getenv "HOME"',
    'open S let lookup = Sys.getenv_opt',
    'let lookup = let open S in Sys.getenv',
    'let lookup = Stdlib.(Sys.getenv)',
    'let lookup = let open! Stdlib in let module U = Sys in U.getenv',
  ]) assert.equal(readsEnvironment(local + body), true, body);
  for (const body of [
    'let value = S.(1) let lookup = Sys.getenv',
    'module M = struct open Stdlib end let lookup = Sys.getenv',
    'open Stdlib module Sys = Context let lookup = Sys.getenv',
  ]) assert.equal(readsEnvironment(local + body), false, body);
});

test('nested module scopes restore aliases and opens', () => {
  assert.equal(readsEnvironment('module M = struct open Sys end let getenv _ = None'), false);
  assert.equal(readsEnvironment('module M = struct module A = Sys end let f = A.getenv'), false);
  assert.equal(readsEnvironment('module A = Sys module M = struct module A = Context end let f = A.getenv'), true);
  assert.equal(readsEnvironment('include Unix let capture = environment'), true);
});

test('only the environment registry reads the process environment', () => {
  const files = [...sources('ocaml')];
  assert.ok(files.length > 0);
  const readers = execFileSync(probe, files, {encoding: 'utf8'}).split('\n').filter(Boolean);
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
