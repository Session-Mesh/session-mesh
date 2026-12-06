// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The harness's backend switch (tests/helpers/harness-backend.ts): MESH_HARNESS_BACKEND selects
// server.py or mesh-web for the libraries that start a web server, and the native start writes the
// master token file mesh-web does not create.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {ensureMasterToken, harnessBackend, lostPort, serverArgv, serverName} from './helpers/harness-backend.ts';
import {REPO, removeScratch, runServer, scratchHome, startMesh} from './mesh-server-lib.ts';

/** Run `body` with MESH_HARNESS_BACKEND set to `value` in this process, then restore it. */
async function withBackend<T>(value: string | undefined, body: () => Promise<T>): Promise<T> {
  const saved = process.env.MESH_HARNESS_BACKEND;
  if (value === undefined) delete process.env.MESH_HARNESS_BACKEND; else process.env.MESH_HARNESS_BACKEND = value;
  try {
    return await body();
  } finally {
    if (saved === undefined) delete process.env.MESH_HARNESS_BACKEND; else process.env.MESH_HARNESS_BACKEND = saved;
  }
}

test('the backend is python unless MESH_HARNESS_BACKEND says native; any other value throws', () => {
  assert.equal(harnessBackend({}), 'python');
  assert.equal(harnessBackend({MESH_HARNESS_BACKEND: ''}), 'python');
  assert.equal(harnessBackend({MESH_HARNESS_BACKEND: 'python'}), 'python');
  assert.equal(harnessBackend({MESH_HARNESS_BACKEND: 'native'}), 'native');
  assert.throws(() => harnessBackend({MESH_HARNESS_BACKEND: 'ocaml'}), /must be python or native/);
  assert.equal(serverName('python'), 'server.py');
  assert.equal(serverName('native'), 'mesh-web');
});

test('the python command is MESH_PYTHON server.py; the native one is mesh-web on the static directory', () => {
  assert.deepEqual(serverArgv('python', REPO, {MESH_PYTHON: '/opt/py/bin/python'}), ['/opt/py/bin/python', 'server.py']);
  assert.deepEqual(serverArgv('python', REPO, {}), ['python3', 'server.py']);
  const fake = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-backend-'));
  try {
    const program = path.join(fake, 'mesh-web');
    fs.writeFileSync(program, '#!/bin/sh\n', {mode: 0o755});
    assert.deepEqual(serverArgv('native', REPO, {MESH_WEB_CMD: program}), [program, path.join(REPO, 'static')]);
    // A missing mesh-web fails the run, never falls back to server.py.
    assert.throws(() => serverArgv('native', REPO, {MESH_WEB_CMD: path.join(fake, 'missing')}), /MESH_WEB_CMD must be/);
  } finally {
    fs.rmSync(fake, {recursive: true, force: true});
  }
});

test('the master token file is created like server.py creates it, and an existing one is kept', () => {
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

test('with MESH_HARNESS_BACKEND=native, startMesh runs mesh-web alone and its token opens the API', async () => {
  await withBackend('native', async () => {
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
});

test('with MESH_HARNESS_BACKEND=native, a test that starts another Python program is refused', async () => {
  await withBackend('native', async () => {
    const where = await scratchHome('harness-native-');
    try {
      await assert.rejects(runServer(where, path.join(where.scratch, 'older-checkout')), /needs the python backend/);
      await assert.rejects(runServer(where, REPO, undefined, ['other.py']), /needs the python backend/);
    } finally {
      removeScratch(where.scratch);
    }
  });
});

test('a server that lost its port is told apart from one that failed otherwise, on each backend', () => {
  // python keeps the loose test it always had
  assert.equal(lostPort('OSError: [Errno 98] Address already in use', 'python'), true);
  assert.equal(lostPort('PermissionError: [Errno 13] Permission denied', 'python'), false);
  // mesh-web on Eio's io_uring backend, then on its POSIX backend (macOS, EIO_BACKEND=posix)
  assert.equal(lostPort('Fatal error: exception Eio.Io Unix_error (Address already in use, "bind", "")', 'native'), true);
  assert.equal(lostPort('Fatal error: exception Unix.Unix_error(Unix.EADDRINUSE, "bind", "")', 'native'), true);
  assert.equal(lostPort('Fatal error: exception Unix.Unix_error(Unix.EACCES, "bind", "")', 'native'), false);
});

test('with MESH_HARNESS_BACKEND=native, the token is written in the MESH_CONF_DIR the scratch environment names', async () => {
  await withBackend('native', async () => {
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
});
