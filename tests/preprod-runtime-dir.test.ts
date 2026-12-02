// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// scripts/preprod.sh and MESH_RUNTIME_DIR. The hosts take MESH_RUNTIME_DIR before
// XDG_RUNTIME_DIR, so a shell that carries it names the live socket through it: the safety
// check refuses that directory as the live one, and the launcher sets MESH_RUNTIME_DIR to its own
// runtime directory, so an inherited value never reaches the pre-production processes.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {once} from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {after, describe, test} from 'node:test';

const LAUNCHER = path.resolve(import.meta.dirname, '..', 'scripts', 'preprod.sh');
const scratches: string[] = [];
after(() => { for (const dir of scratches) fs.rmSync(dir, {recursive: true, force: true}); });

function world() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pp-rt-')));
  scratches.push(root);
  const dirs = {home: path.join(root, 'home'), xdg: path.join(root, 'xdg'), mesh: path.join(root, 'mesh'),
    pre: path.join(root, 'pre'), preRuntime: path.join(root, 'prert')};
  for (const dir of [dirs.home, dirs.xdg, dirs.mesh]) fs.mkdirSync(dir, {mode: 0o700});
  return {root, ...dirs};
}

function check(where: ReturnType<typeof world>, runtime: string, extra: NodeJS.ProcessEnv = {}) {
  const env: NodeJS.ProcessEnv = {PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: where.home, LANG: 'C',
    XDG_RUNTIME_DIR: where.xdg, MESH_PREPROD_PORT: '17691', MESH_PREPROD_DIR: where.pre,
    MESH_PREPROD_RUNTIME: runtime, ...extra};
  return spawnSync('/bin/bash', [LAUNCHER, 'check'], {env, encoding: 'utf8', timeout: 20000});
}

describe('preprod.sh: MESH_RUNTIME_DIR', () => {
  test('an inherited MESH_RUNTIME_DIR is refused as the live runtime directory', () => {
    const where = world();
    const result = check(where, where.mesh, {MESH_RUNTIME_DIR: where.mesh});
    assert.notEqual(result.status, 0, result.stdout);
    assert.match(result.stderr, /refusing: runtime dir .* is the live mesh's/);
  });

  test('a separate runtime directory passes while MESH_RUNTIME_DIR names the live one', () => {
    const where = world();
    const result = check(where, where.preRuntime, {MESH_RUNTIME_DIR: where.mesh});
    assert.equal(result.status, 0, result.stderr);
  });

  test('the launcher gives its processes its own MESH_RUNTIME_DIR', () => {
    const text = fs.readFileSync(LAUNCHER, 'utf8');
    const runMesh = text.slice(text.indexOf('run_mesh() {'), text.indexOf('\n}', text.indexOf('run_mesh() {')));
    assert.match(runMesh, /MESH_RUNTIME_DIR="\$RUNTIME"/);
    assert.match(runMesh, /XDG_RUNTIME_DIR="\$RUNTIME"/);
  });
});

describe('preprod.sh: check refuses to use live resources', () => {
  test('the default and configured live ports and invalid ports are refused', () => {
    const where = world();
    const cases = [
      [{MESH_PREPROD_PORT: '7690'}, /is the live mesh's/],
      [{MESH_PORT: '7777', MESH_PREPROD_PORT: '7777'}, /is the live mesh's/],
      [{MESH_PREPROD_PORT: '80'}, /invalid port/],
      [{MESH_PREPROD_PORT: 'abc'}, /invalid port/],
    ] satisfies [NodeJS.ProcessEnv, RegExp][];
    for (const [extra, expected] of cases) {
      const result = check(where, where.preRuntime, extra);
      assert.notEqual(result.status, 0, result.stdout);
      assert.match(result.stderr, expected);
    }
  });

  test('a listening loopback port is refused', async () => {
    const where = world();
    const listener = net.createServer();
    try {
      listener.listen(0, '127.0.0.1');
      await once(listener, 'listening');
      const address = listener.address();
      assert.ok(address && typeof address === 'object');
      const result = check(where, where.preRuntime, {MESH_PREPROD_PORT: String(address.port)});
      assert.notEqual(result.status, 0, result.stdout);
      assert.match(result.stderr, /already in use/);
    } finally {
      if (listener.listening) await new Promise<void>(resolve => listener.close(() => resolve()));
    }
  });

  test('a configuration symlink or child of the live config is refused', () => {
    const where = world();
    const live = path.join(where.home, '.config', 'session-mesh');
    fs.mkdirSync(live, {recursive: true, mode: 0o700});
    fs.mkdirSync(where.pre, {mode: 0o700});
    fs.symlinkSync(live, path.join(where.pre, 'conf'));
    for (const base of [where.pre, live]) {
      const result = check(where, where.preRuntime, {MESH_PREPROD_DIR: base});
      assert.notEqual(result.status, 0, result.stdout);
      assert.match(result.stderr, /config dir .*live mesh's/);
    }
  });

  test('the XDG and default live runtime directories are refused', () => {
    const where = world();
    for (const runtime of [where.xdg, `/run/user/${os.userInfo().uid}`]) {
      const result = check(where, runtime);
      assert.notEqual(result.status, 0, result.stdout);
      assert.match(result.stderr, /runtime dir .*is the live mesh's/);
    }
  });
});
