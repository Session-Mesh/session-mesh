// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

test('the app baseline cannot trade old diagnostics for new ones', t => {
  const root = mkdtempSync(join(tmpdir(), 'app-check-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  for (const dir of ['tools', 'static', 'tests']) mkdirSync(join(root, dir));
  symlinkSync(resolve('node_modules'), join(root, 'node_modules'), 'dir');
  for (const file of ['tools/check-app.ts', 'tsconfig.base.json', 'tsconfig.app.json']) copyFileSync(file, join(root, file));
  writeFileSync(join(root, 'static/app-globals.d.ts'), '');
  const app = join(root, 'static/app.js');
  const baseline = join(root, 'tests/app-diagnostics.txt');
  const check = (...args: string[]) => spawnSync(process.execPath,
    ['--experimental-strip-types', 'tools/check-app.ts', ...args], {cwd: root, encoding: 'utf8'});
  const leaf = 'const sample = (vel) => vel;';
  const message = "Parameter 'vel' implicitly has an 'any' type.";
  const digest = createHash('sha256').update(JSON.stringify(['app.js', leaf, leaf.indexOf('vel'), message, ['sample']]))
    .digest('hex').slice(0, 20);
  const original = '7006-' + digest + '\n7006-' + digest + '\n';
  writeFileSync(baseline, original);
  writeFileSync(app, leaf + '\n');
  assert.equal(check('--shrink').status, 0);
  const reduced = readFileSync(baseline, 'utf8');
  assert.ok(reduced.length < original.length && reduced.trim().length > 0);
  writeFileSync(app, leaf.replaceAll('vel', 'speed') + '\n');
  const swapped = check('--shrink');
  assert.equal(swapped.status, 1);
  assert.match(swapped.stderr, /new diagnostics/);
  assert.equal(readFileSync(baseline, 'utf8'), reduced);
  writeFileSync(app, '');
  assert.match(check().stderr, /Remove resolved diagnostics/);
  assert.equal(check('--shrink').status, 0);
  assert.equal(readFileSync(baseline, 'utf8'), '');

  const call = '  x.missing();';
  const scope = (name: string, broken: boolean) =>
    `function ${name}() {\n  const x = ${broken ? '{}' : '{ missing() {} }'};\n${call}\n}\n`;
  const detail = "Property 'missing' does not exist on type '{}'.";
  const hash = createHash('sha256').update(JSON.stringify(['app.js', call, 4, detail, ['first']]))
    .digest('hex').slice(0, 20);
  const reference = '2339-' + hash + '\n';
  writeFileSync(baseline, reference);
  writeFileSync(app, '\n\n' + scope('first', true) + scope('second', false));
  assert.equal(check().status, 0);
  writeFileSync(app, scope('first', false) + scope('second', true));
  for (const args of [[], ['--shrink']]) {
    const moved = check(...args);
    assert.equal(moved.status, 1);
    assert.match(moved.stderr, /new diagnostics/);
    assert.equal(readFileSync(baseline, 'utf8'), reference);
  }
});
