// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {childClosed, waitForFixtureGate, withFixtureCleanup} from './helpers/fixture-cleanup.ts';

test('fixture gate surfaces early failure or completion and leaves a held result observable', async ({signal}) => {
  const pending = new Promise<void>(() => {});
  const failure = new Error('operation failed');
  await assert.rejects(waitForFixtureGate(pending, Promise.reject(failure), 'operation', signal), error => error === failure);
  await assert.rejects(waitForFixtureGate(pending, Promise.resolve('unexpected'), 'operation', signal), {
    message: 'operation completed before reaching the fixture gate',
  });
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const operation = held.then(() => 'recorded');
  await waitForFixtureGate(Promise.resolve(), operation, 'operation', signal);
  release();
  assert.equal(await operation, 'recorded');
});

test('fixture gate cancellation reaches cleanup even when neither promise settles', async () => {
  const pending = new Promise<void>(() => {});
  const controller = new AbortController();
  const reason = new Error('test cancelled');
  let cleaned = false;
  const body = () => waitForFixtureGate(pending, pending, 'operation', controller.signal);
  const result = withFixtureCleanup(body, () => [() => { cleaned = true; }]);
  controller.abort(reason);
  await assert.rejects(result, error => error === reason);
  assert.ok(cleaned);
  await assert.rejects(body(), error => error === reason);
});

test('fixture cleanup waits for a finite child final write before deleting its home', {timeout: 10_000}, async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'fixture-cleanup-'));
  const history = path.join(scratch, '.bash_history');
  const child = spawn(process.execPath, ['-e', `
    const fs = require('node:fs');
    process.stdin.once('data', () => {
      fs.writeFileSync(process.argv[1], 'final history\\n');
      process.exit(0);
    });
    process.stdout.write('ready');
  `, history], {stdio: ['pipe', 'pipe', 'inherit']});
  const closed = childClosed(child);
  try {
    await withFixtureCleanup(async () => {
      await new Promise<void>((resolve, reject) => {
        child.once('error', reject);
        child.stdout!.once('data', () => resolve());
      });
      assert.equal(fs.existsSync(history), false, 'final write is gated until cleanup');
    }, () => [
      async () => { child.stdin!.end('finish'); await closed; },
      () => {
        assert.equal(child.exitCode, 0, 'owned child has exited before deletion');
        assert.equal(fs.readFileSync(history, 'utf8'), 'final history\n');
        fs.rmSync(scratch, {recursive: true});
      },
    ]);
    assert.equal(fs.existsSync(scratch), false);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
    fs.rmSync(scratch, {recursive: true, force: true});
  }
});

test('body and cleanup failures retain their identities and every cleanup is attempted', async () => {
  const body = new Error('body sentinel');
  const stop = new Error('stop sentinel');
  const removal = new Error('removal sentinel');
  const attempted: string[] = [];
  await assert.rejects(withFixtureCleanup(async () => { throw body; }, () => [
    () => { attempted.push('stop'); throw stop; },
    async () => { attempted.push('remove home'); throw removal; },
    () => { attempted.push('remove bin'); },
  ]), error => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.errors.length, 3);
    assert.equal(error.errors[0], body);
    assert.equal(error.errors[1], stop);
    assert.equal(error.errors[2], removal);
    return true;
  });
  assert.deepEqual(attempted, ['stop', 'remove home', 'remove bin']);
});

test('a sole body or cleanup failure is rethrown unchanged', async () => {
  const body = new Error('body sentinel');
  const cleanup = new Error('cleanup sentinel');
  await assert.rejects(withFixtureCleanup(async () => { throw body; }, () => [() => {}]), error => error === body);
  await assert.rejects(withFixtureCleanup(async () => {}, () => [() => { throw cleanup; }]), error => error === cleanup);
});

test('a cleanup factory failure preserves its identity and any body failure', async () => {
  const body = new Error('body sentinel');
  const factory = new Error('cleanup factory sentinel');
  const cleanup = () => { throw factory; };
  await assert.rejects(withFixtureCleanup(async () => {}, cleanup), error => error === factory);
  await assert.rejects(withFixtureCleanup(async () => { throw body; }, cleanup), error => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.errors.length, 2);
    assert.equal(error.errors[0], body);
    assert.equal(error.errors[1], factory);
    return true;
  });
});
