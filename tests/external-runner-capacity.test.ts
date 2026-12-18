// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

function runner(pool: string, system = 'Linux', arch = 'X64', otherLabels: string[] = []) {
  return {
    status: 'online', busy: false,
    labels: ['self-hosted', system, arch, pool, ...otherLabels].map(name => ({name})),
  };
}

test('external runner capacity uses separate, non-overlapping qualified pools', (t) => {
  if (spawnSync('jq', ['--version']).status !== 0) return t.skip('jq is unavailable');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-external-capacity-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  fs.writeFileSync(path.join(dir, 'gh'), '#!/bin/sh\nprintf "%s\\n" "$RUNNER_PAGES"\n', {mode: 0o755});

  function report(runners: ReturnType<typeof runner>[]) {
    const result = spawnSync('bash', ['scripts/ci-external-runner-capacity.sh', 'org/repo'], {
      cwd: new URL('..', import.meta.url),
      env: {...process.env, PATH: `${dir}:${process.env.PATH}`, RUNNER_PAGES: JSON.stringify([{runners}])},
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    const {time, ...capacity} = JSON.parse(result.stdout);
    assert.ok(Math.abs(Date.now() / 1000 - time) < 10);
    return capacity;
  }

  const internal = [runner('mesh-queue'), runner('mesh-queue-vm'), runner('mesh-queue-light'), runner('mesh-queue-ocaml'), runner('mesh-queue-macos', 'macOS', 'ARM64')];
  const empty = {native_available: false, ocaml_available: false, frontend_slots: 0,
    browser_available: false, browser_slots: 0, light_available: false, light_slots: 0, leaks_available: false, historical_available: false, macos_slots: 0};
  assert.deepEqual(report(internal), empty);

  const vm = runner('mesh-external-vm');
  for (let count = 0; count <= 7; count++) {
    assert.deepEqual(report([...internal, ...Array(count).fill(vm), {...vm, busy: true}, {...vm, status: 'offline'}]), {
      ...empty, frontend_slots: Math.min(count, 2), browser_available: count >= 3,
      browser_slots: Math.min(4, Math.max(0, count - 2)),
    });
  }

  const ready = [runner('mesh-external-native'), runner('mesh-external-ocaml'),
    runner('mesh-external-light'), runner('mesh-external-leaks'), runner('mesh-external-historical'), runner('mesh-external-macos', 'macOS', 'ARM64')];
  const readyCapacity = {...empty, native_available: true, ocaml_available: true, light_available: true, light_slots: 1,
    leaks_available: true, historical_available: true, macos_slots: 1};
  assert.deepEqual(report([...internal, ...ready]), readyCapacity);
  assert.deepEqual(report([...ready, {...runner('MESH-EXTERNAL-NATIVE', 'Linux', 'X64', ['mesh-queue']), busy: true}]),
    {...readyCapacity, native_available: false});
  assert.deepEqual(report([...ready, runner('mesh-external-light', 'Linux', 'X64', ['mesh-external-ocaml'])]),
    {...readyCapacity, light_available: false, light_slots: 0, ocaml_available: false});
  assert.deepEqual(report([runner('mesh-external-macos', 'Linux', 'ARM64'), runner('mesh-external-vm', 'macOS', 'ARM64')]), empty);
});
