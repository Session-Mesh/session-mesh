// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync,
  rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { outputs } from '../tools/build-manifest.ts';

test('manifest entries have unique destinations and configured scopes', () => {
  assert.equal(new Set(outputs.map(entry => entry.output)).size, outputs.length);
  for (const entry of outputs) {
    assert.ok(existsSync(entry.input), entry.input);
    assert.ok(existsSync(entry.output), entry.output);
    if (entry.scope) assert.ok(existsSync('tsconfig.' + entry.scope + '.json'), entry.scope);
  }
});

test('one additional entry supports listing, isolated build and read-only checks', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'build-entry-'));
  t.after(() => rmSync(cwd, {recursive: true, force: true}));
  mkdirSync(join(cwd, 'tools'));
  symlinkSync(resolve('node_modules'), join(cwd, 'node_modules'), 'dir');
  for (const file of ['tools/build.ts', 'tools/build-manifest.ts']) copyFileSync(file, join(cwd, file));
  appendFileSync(join(cwd, 'tools/build-manifest.ts'), `
    outputs.push({group: 'fixture', input: 'leaf.ts', output: 'leaf.js',
      format: 'esm', target: 'es2022', scope: null});
  `);
  const source = join(cwd, 'leaf.ts');
  const output = join(cwd, 'leaf.js');
  writeFileSync(source, 'export const count: number = 1;');
  const run = (...args: string[]) => spawnSync(process.execPath,
    ['--experimental-strip-types', 'tools/build.ts', ...args], {cwd, encoding: 'utf8'});
  assert.match(run('--list').stdout, /^fixture leaf\.js$/m);
  assert.equal(run('--only', 'unknown').status, 1);
  assert.equal(existsSync(output), false);
  assert.equal(run('--only', 'fixture').status, 0);
  assert.equal(run('--check', '--only', 'fixture').status, 0);
  const bytes = readFileSync(output);
  writeFileSync(source, 'export const count: number = 2;');
  const stale = run('--only', 'fixture', '--check');
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /leaf.js is stale/);
  assert.deepEqual(readFileSync(output), bytes);
});

test('board checks reject obsolete outputs without deleting them', async t => {
  const {checkBoardFiles} = await import('../tools/board-assets.mjs');
  const root = mkdtempSync(join(tmpdir(), 'board-files-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const vendor = join(root, 'static/vendor');
  mkdirSync(join(vendor, 'excalidraw-assets/locales'), {recursive: true});
  writeFileSync(join(vendor, 'other.js'), '');
  await checkBoardFiles(root, new Set());
  for (const name of ['board-ABCD.js', 'board-ABCD.js.LEGAL.txt', 'excalidraw-assets/locales/old.json']) {
    const file = join(vendor, name);
    writeFileSync(file, 'obsolete');
    await assert.rejects(checkBoardFiles(root, new Set()), /obsolete board asset/);
    assert.equal(readFileSync(file, 'utf8'), 'obsolete');
    await checkBoardFiles(root, new Set([join('static/vendor', name)]));
    rmSync(file);
  }
});
