// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {ensureReplaySocketPath} from './lifecycle-replay-path.ts';

test('lifecycle replay accepts the platform PTY socket path limit and cleans up an overlong scratch', () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'lrf-path-'));
  const socketBase = path.join('/', 'run', 'session-mesh', 'ptyhost.sock');
  const homeForBytes = (bytes: number) => '/'.concat('x'.repeat(bytes - Buffer.byteLength(socketBase) - 1));
  const limit = process.platform === 'linux' ? 107 : 103;
  const marker = path.join(scratch, 'marker');
  fs.writeFileSync(marker, 'present');
  try {
    assert.equal(Buffer.byteLength(path.join(homeForBytes(limit), 'run', 'session-mesh', 'ptyhost.sock')), limit);
    ensureReplaySocketPath({home: homeForBytes(limit), scratch});
    assert.equal(fs.readFileSync(marker, 'utf8'), 'present');

    assert.equal(Buffer.byteLength(path.join(homeForBytes(limit + 1), 'run', 'session-mesh', 'ptyhost.sock')), limit + 1);
    assert.throws(() => ensureReplaySocketPath({home: homeForBytes(limit + 1), scratch}), /platform limit/);
    assert.equal(fs.existsSync(scratch), false);
  } finally {
    fs.rmSync(scratch, {recursive: true, force: true});
  }
});
