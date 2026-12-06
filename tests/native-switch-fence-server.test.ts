// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The operator inventory of orphaned account-switch input fences, the shell recipe of docs/operations.md
// ("Recovering an orphaned account-switch input fence"), run as written on a scratch MESH_CONF_DIR. The server's
// side of the recovery (POST /api/session-actions/{id}/recover-fence, the fence evidence it keeps) is checked by
// the "fences" case of ocaml/front_lifecycle/test/test_session_actions.ml.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {test} from 'node:test';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';

const repo = path.resolve(import.meta.dirname, '..');

function recipe(): string {
  const docs = fs.readFileSync(path.join(repo, 'docs/operations.md'), 'utf8');
  const section = docs.split('### Recovering an orphaned account-switch input fence')[1]!;
  const code = section.match(/```sh\n([\s\S]*?)\n```/)?.[1];
  assert.ok(code, 'the recipe is a sh block of the section');
  assert.doesNotMatch(code, /python/i, 'the recipe needs no Python');
  return code;
}

test('operator inventory distinguishes orphan receipts without exposing fence secrets', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-fence-inventory-'));
  try {
    const folder = path.join(dir, 'switch-fences');
    fs.mkdirSync(folder);
    const receipt = (id: string, value: unknown) => fs.writeFileSync(path.join(folder, `${id}.json`), JSON.stringify(value));
    for (const [id, name, created] of [['a'.repeat(64), 'same-name', 1], ['b'.repeat(64), 'same-name', 2.5]] as const)
      receipt(id, {name, created, fence_id: 'secret-owner', creation_receipt: 'secret-receipt'});
    receipt('c'.repeat(64), {name: 7, created: 1, fence_id: 'secret-owner'});                 // a name that is not a string
    receipt('d'.repeat(64), {name: 'big', created: 1, pad: 'x'.repeat(5000), fence_id: 'secret-owner'});   // over 4096 bytes
    fs.symlinkSync(path.join(folder, `${'a'.repeat(64)}.json`), path.join(folder, `${'e'.repeat(64)}.json`));   // a link
    execFileSync('mkfifo', [path.join(folder, `${'f'.repeat(64)}.json`)]);                    // never opened
    receipt('not-a-handle', {name: 'ignored', created: 1});
    receipt('A'.repeat(64), {name: 'ignored', created: 1});
    const output = execFileSync('sh', ['-c', recipe()],
      {cwd: dir, env: {PATH: process.env.PATH, HOME: dir, MESH_CONF_DIR: dir}, encoding: 'utf8', timeout: 10_000});
    assert.deepEqual(output.trim().split('\n'), [
      `sha256-${'a'.repeat(64)} "same-name" 1`,
      `sha256-${'b'.repeat(64)} "same-name" 2.5`,
      `sha256-${'c'.repeat(64)} unreadable; inspect locally`,
      `sha256-${'d'.repeat(64)} unreadable; inspect locally`,
      `sha256-${'e'.repeat(64)} unreadable; inspect locally`,
      `sha256-${'f'.repeat(64)} unreadable; inspect locally`,
    ]);
    assert.doesNotMatch(output, /secret-owner|secret-receipt|ignored/);
  } finally { fs.rmSync(dir, {recursive: true, force: true}); }
});

test('the inventory of a configuration folder without fences prints nothing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-fence-inventory-'));
  try {
    const output = execFileSync('sh', ['-c', recipe()],
      {cwd: dir, env: {PATH: process.env.PATH, HOME: dir, MESH_CONF_DIR: dir}, encoding: 'utf8', timeout: 10_000});
    assert.equal(output, '');
  } finally { fs.rmSync(dir, {recursive: true, force: true}); }
});
