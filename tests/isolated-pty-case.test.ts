// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {isolatedPtyCase} from './helpers/isolated-pty-case.ts';
import {removeScratch} from './mesh-server-lib.ts';
import {waitFor} from './ptyhost-wire-lib.ts';

test('a failed isolated PTY case retains files after every detached child exits',
  {skip: process.platform !== 'linux'}, async t => {
    const run = () => isolatedPtyCase(import.meta.filename, t.name, 20_000, async () => {
      for (const side of ['front', 'outside']) {
        const ready = '/tmp/' + side + '.ready';
        const child = spawn('flock', ['/tmp/' + side, 'sh', '-c', 'touch "$1"; exec sleep 120', 'sh', ready],
          {detached: true, stdio: 'ignore'});
        child.unref();
        await waitFor('detached fixture holds its lock', 5_000, () => fs.existsSync(ready));
      }
      throw new Error('injected failure after both children started');
    });
    if (process.pid === 1 && process.env.MESH_PTY_CASE === t.name) return run();
    await assert.rejects(run, (error: Error & {scratch?: string}) => {
      assert.match(error.message, /injected failure after both children started/);
      assert.ok(error.scratch);
      assert.equal(path.dirname(error.scratch), os.tmpdir());
      assert.match(path.basename(error.scratch), /^pty-case-/);
      for (const side of ['front', 'outside']) {
        assert.ok(fs.existsSync(path.join(error.scratch, side + '.ready')));
        assert.equal(spawnSync('flock', ['-n', path.join(error.scratch, side), 'true']).status, 0,
          'the detached process released its lock: ' + side);
      }
      removeScratch(error.scratch);
      return true;
    });
  });

test('the isolated PTY runner receives completion from the requested case',
  {skip: process.platform !== 'linux'}, async t =>
    isolatedPtyCase(import.meta.filename, t.name, 20_000, async () => {
      assert.equal(process.pid, 1);
      const account = os.userInfo();
      assert.equal(account.homedir, process.env.HOME);
      assert.ok(fs.statSync(account.homedir).isDirectory());
      assert.equal(fs.realpathSync(os.tmpdir()), '/tmp');
    }));
