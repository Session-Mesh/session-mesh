// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>
import assert from 'node:assert/strict';
import {chmodSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {open} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {isUnfinishedChoice, ownerMenuSnapshot, requireOwnerObservation} from '../backend/readonly-runner/managed-v1-selection.ts';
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
  // Replace the publication while the reader holds the old descriptor.
  const probe = await open(file, 'r');
  const prototype = Object.getPrototypeOf(probe);
  await probe.close();
  const original = prototype.stat;
  t.mock.method(prototype, 'stat', function(this: typeof probe) {
    save([next]);
    return original.call(this);
  }, {times: 1});
  assert.deepEqual(await readOwnerSessions(file, approval), [next]);
  const read = prototype.read;
  t.mock.method(prototype, 'read', async function(this: typeof probe, buffer: Buffer) {
    const result = await read.call(this, buffer);
    save([one]);
    return result;
  }, {times: 1});
  assert.deepEqual(await readOwnerSessions(file, approval), [one]);
  save([next]);
  const ready = {handoff() {}};
  await assert.rejects(ownerMenuSnapshot(file, approval, ready, one), isUnfinishedChoice);
  assert.deepEqual(await ownerMenuSnapshot(file, approval, ready, next), [next]);
  await assert.rejects(ownerMenuSnapshot(file, approval, {...ready, guardFailed: true}, next), /selection_invalid/);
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
  await assert.rejects(ownerMenuSnapshot(file, approval, ready), isUnfinishedChoice);
  await assert.rejects(readOwnerSessions(file, approval));
});

test('observation requires both the current List grant and the latest exact file row', async t => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'mesh-observe-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const file = join(dir, 'sessions.json');
  const publish = (row: typeof one) => {
    writeFileSync(file + '.new', JSON.stringify({approval, sessions: [row]}), {mode: 0o600});
    renameSync(file + '.new', file);
  };
  publish(one);
  const channel = {readyState: 'open', close() { this.readyState = 'closed'; },
    addEventListener() {}, removeEventListener() {}, send() { assert.fail(); }};
  const check = (list: () => Promise<boolean>) =>
    requireOwnerObservation(channel, {handoff() {}}, list, file, approval, one);
  await check(async () => true);
  await assert.rejects(check(async () => { publish(next); return true; }), isUnfinishedChoice);
  publish(one);
  await assert.rejects(check(async () => false), isUnfinishedChoice);
  assert.equal(channel.readyState, 'closed');
});
