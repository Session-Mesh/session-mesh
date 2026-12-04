// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// mesh-web creates the master token and the cookie generation when no server has run in the configuration directory,
// as server.py's load_token and GENERATION.current() do at start-up: directory 0700, token 0600 holding
// secrets.token_urlsafe(24) and a newline, cookie-generation "0\n" at 0600, no temporary file left. An existing token
// is kept (same file, same bytes) with loose modes tightened, and a token too short to be one is still refused.
// The last test compares with server.py, the oracle while it exists.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {REPO, removeScratch, runServer, type Scratch, scratchHome, stopServer} from './mesh-server-lib.ts';
import {MESH_WEB, startFront} from './web-front-lib.ts';

const TOKEN = /^[A-Za-z0-9_-]{32}\n$/;

type Files = {dirMode: number; tokenMode: number; token: string; generationMode: number; generation: string; temporaries: string[]};

function files(confDir: string): Files {
  const mode = (name: string): number => fs.lstatSync(path.join(confDir, name)).mode & 0o7777;
  return {
    dirMode: fs.lstatSync(confDir).mode & 0o7777,
    tokenMode: mode('token'),
    token: fs.readFileSync(path.join(confDir, 'token'), 'utf8'),
    generationMode: mode('cookie-generation'),
    generation: fs.readFileSync(path.join(confDir, 'cookie-generation'), 'utf8'),
    temporaries: fs.readdirSync(confDir).filter(name => name.startsWith('.token.')),
  };
}

function assertFresh(found: Files, who: string): void {
  assert.equal(found.dirMode, 0o700, `${who}: configuration directory mode`);
  assert.equal(found.tokenMode, 0o600, `${who}: token mode`);
  assert.match(found.token, TOKEN, `${who}: token format`);
  assert.equal(found.generationMode, 0o600, `${who}: cookie-generation mode`);
  assert.equal(found.generation, '0\n', `${who}: cookie-generation`);
  assert.deepEqual(found.temporaries, [], `${who}: no temporary file`);
}

async function withFront<T>(where: Scratch, body: () => Promise<T>): Promise<T> {
  const front = await startFront(where.env, where.port);
  try {
    return await body();
  } finally {
    await front.stop();
  }
}

test('mesh-web creates the token and the cookie generation in a fresh configuration directory', {timeout: 60_000}, async () => {
  const where = await scratchHome('front-token-fresh-');
  try {
    assert.equal(fs.existsSync(where.confDir), false);
    await withFront(where, async () => assertFresh(files(where.confDir), 'mesh-web'));
    const first = files(where.confDir).token;
    await withFront(where, async () => undefined);
    assert.equal(files(where.confDir).token, first, 'a second start keeps the token');
  } finally {
    removeScratch(where.scratch);
  }
});

test('mesh-web keeps an existing token and tightens loose modes', {timeout: 60_000}, async () => {
  const where = await scratchHome('front-token-kept-');
  try {
    fs.mkdirSync(where.confDir, {recursive: true, mode: 0o755});
    fs.chmodSync(where.confDir, 0o755);
    const token = path.join(where.confDir, 'token');
    const kept = 'k'.repeat(40) + '\n';
    fs.writeFileSync(token, kept, {mode: 0o644});
    fs.chmodSync(token, 0o644);
    const inode = fs.statSync(token).ino;
    await withFront(where, async () => {
      const found = files(where.confDir);
      assert.equal(found.token, kept);
      assert.equal(fs.statSync(token).ino, inode, 'the same file');
      assert.equal(found.tokenMode, 0o600);
      assert.equal(found.dirMode, 0o700);
    });
  } finally {
    removeScratch(where.scratch);
  }
});

test('mesh-web still refuses a token too short to be one', {timeout: 60_000}, async () => {
  const where = await scratchHome('front-token-short-');
  try {
    fs.mkdirSync(where.confDir, {recursive: true, mode: 0o700});
    fs.writeFileSync(path.join(where.confDir, 'token'), 'short\n', {mode: 0o600});
    const run = spawnSync(MESH_WEB, [path.join(REPO, 'static')], {env: where.env, encoding: 'utf8', timeout: 30_000});
    assert.notEqual(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stderr, /token is too short/);
    assert.equal(fs.readFileSync(path.join(where.confDir, 'token'), 'utf8'), 'short\n');
  } finally {
    removeScratch(where.scratch);
  }
});

// server.py as the oracle; this test goes with server.py.
test('the files mesh-web creates are those server.py creates', {timeout: 120_000}, async () => {
  const front = await scratchHome('front-token-oracle-web-');
  const python = await scratchHome('front-token-oracle-py-');
  try {
    const web = await withFront(front, async () => files(front.confDir));
    const started = await runServer(python);
    assert.ok(started.result.listened, started.output());
    let oracle: Files;
    try {
      oracle = files(python.confDir);
    } finally {
      await stopServer(started.child);
    }
    assertFresh(oracle, 'server.py');
    const shape = (f: Files) => ({...f, token: f.token.replace(/[A-Za-z0-9_-]/g, 'x')});
    assert.deepEqual(shape(web), shape(oracle));
  } finally {
    removeScratch(front.scratch);
    removeScratch(python.scratch);
  }
});
