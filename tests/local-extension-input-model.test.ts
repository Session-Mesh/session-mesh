// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The Quint model of the local extension's input and resize rights and writers: its invariants hold by
// simulation, its broken variants are caught, and the traces that
// ocaml/local_extension/server/test/lx_input_itf.ml replays on the listener are the ones it
// generates (tools/check-local-extension-input.ts).
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import path from 'node:path';
import {test} from 'node:test';

const ROOT = path.resolve(import.meta.dirname, '..');

test('the local extension input model and its replay traces', {timeout: 600_000}, () => {
  const result = spawnSync(process.execPath, ['--experimental-strip-types', path.join(ROOT, 'tools/check-local-extension-input.ts')],
    {cwd: ROOT, encoding: 'utf8', timeout: 590_000});
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
});
