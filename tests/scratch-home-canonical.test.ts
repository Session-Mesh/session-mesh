// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {removeScratch, scratchHome} from './mesh-server-lib.ts';

test('scratch homes use canonical paths even when the temporary directory is an alias', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'scratch-canonical-')));
  const actual = path.join(root, 'actual');
  const alias = path.join(root, 'alias');
  fs.mkdirSync(actual);
  fs.symlinkSync(actual, alias, 'dir');
  const previous = process.env.TMPDIR;
  let scratch: string | undefined;
  try {
    process.env.TMPDIR = alias;
    const where = await scratchHome('fixture-');
    scratch = where.scratch;
    assert.equal(where.scratch, fs.realpathSync(where.scratch));
    assert.ok(where.scratch.startsWith(`${actual}${path.sep}`));
    assert.equal(where.env.XDG_RUNTIME_DIR, fs.realpathSync(where.env.XDG_RUNTIME_DIR!));
  } finally {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
    if (scratch) removeScratch(scratch);
    fs.rmSync(root, {recursive: true, force: true});
  }
});
