// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>
import assert from 'node:assert/strict';
import {chmodSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {readOwnerSessions} from '../backend/readonly-runner/owner-session-file.ts';

const one = {name: 'terminal', created: 1.25};
const next = {...one, created: 2.5};
const approval = 'A'.repeat(43);

test('owner session file refreshes exact incarnations without retaining an earlier grant', async t => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'mesh-grants-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const file = join(dir, 'sessions.json');
  const save = (sessions: unknown) => {
    writeFileSync(file + '.new', JSON.stringify({approval, sessions}), {mode: 0o600});
    renameSync(file + '.new', file);
  };
  await assert.rejects(readOwnerSessions(file, approval));
  save([one]);
  assert.deepEqual(await readOwnerSessions(file, approval), [one]);
  save([next]);
  assert.deepEqual(await readOwnerSessions(file, approval), [next]);
  await assert.rejects(readOwnerSessions(file, 'B'.repeat(42) + 'A'));
  save([]);
  assert.deepEqual(await readOwnerSessions(file, approval), []);
  for (const invalid of [[one, one], ['*'], [{name: one.name}], [one, null], undefined]) {
    save(invalid);
    await assert.rejects(readOwnerSessions(file, approval));
  }
  save([one]);
  symlinkSync(file, file + '.link');
  await assert.rejects(readOwnerSessions(file + '.link', approval));
  chmodSync(file, 0o644);
  await assert.rejects(readOwnerSessions(file, approval));
});
