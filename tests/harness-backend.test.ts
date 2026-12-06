// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The web server the harness starts (tests/helpers/harness-backend.ts): mesh-web on the checkout's static
// directory, after the master token file mesh-web does not create is written.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {ensureMasterToken, serverArgv} from './helpers/harness-backend.ts';
import {REPO, startMesh} from './mesh-server-lib.ts';

test('the command is mesh-web on the static directory', () => {
  const fake = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-backend-'));
  try {
    const program = path.join(fake, 'mesh-web');
    fs.writeFileSync(program, '#!/bin/sh\n', {mode: 0o755});
    assert.deepEqual(serverArgv(REPO, {MESH_WEB_CMD: program}), [program, path.join(REPO, 'static')]);
    // A missing mesh-web fails the run.
    assert.throws(() => serverArgv(REPO, {MESH_WEB_CMD: path.join(fake, 'missing')}), /MESH_WEB_CMD must be/);
  } finally {
    fs.rmSync(fake, {recursive: true, force: true});
  }
});

test('the master token file is created as server.py created it, and an existing one is kept', () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-backend-'));
  try {
    const confDir = path.join(scratch, 'home', '.config', 'session-mesh');
    ensureMasterToken(confDir);
    const file = path.join(confDir, 'token');
    assert.equal(fs.statSync(confDir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const token = fs.readFileSync(file, 'utf8');
    assert.match(token, /^[A-Za-z0-9_-]{32}\n$/);
    // loose modes are tightened, the token kept
    fs.chmodSync(confDir, 0o755);
    fs.chmodSync(file, 0o644);
    ensureMasterToken(confDir);
    assert.equal(fs.readFileSync(file, 'utf8'), token);
    assert.equal(fs.statSync(confDir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  } finally {
    fs.rmSync(scratch, {recursive: true, force: true});
  }
});

test('startMesh runs mesh-web alone and its token opens the API', async () => {
  const mesh = await startMesh('harness-native-');
  try {
    assert.match(mesh.output(), /^mesh-web on /m);
    const authorised = await fetch(`${mesh.base}/api/dirs`, {headers: {Authorization: `Bearer ${mesh.token()}`}});
    assert.equal(authorised.status, 200);
    await authorised.body?.cancel();
    const refused = await fetch(`${mesh.base}/api/dirs`);
    assert.equal(refused.status, 401);
    await refused.body?.cancel();
  } finally {
    await mesh.stop();
  }
});

test('the token is written in the MESH_CONF_DIR the scratch environment names', async () => {
  const holder = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-native-conf-'));
  const custom = path.join(holder, 'conf');
  try {
    const mesh = await startMesh('harness-native-', {MESH_CONF_DIR: custom});
    try {
      assert.ok(fs.existsSync(path.join(custom, 'token')));
      assert.ok(!fs.existsSync(path.join(mesh.confDir, 'token')));
      assert.equal(fs.statSync(custom).mode & 0o777, 0o700);
    } finally {
      await mesh.stop();
    }
  } finally {
    fs.rmSync(holder, {recursive: true, force: true});
  }
});
