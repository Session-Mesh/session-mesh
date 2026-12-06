// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Which process supervises the dictation worker when server.py runs behind a front: only mesh-web
// (MESH_FRONT=1 with MESH_FRONT_OWNS_STATE=1) does; behind a front that does not say it owns the
// state, server.py still supervises it, as on its own (ocaml/web/lifecycle/front_composition.mli).
import assert from 'node:assert/strict';
import test from 'node:test';
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {REPO, removeScratch, scratchHome, stopServer} from './mesh-server-lib.ts';

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

// An absolute Node path that does not exist: a server.py that tries to start the worker reports
// "dictation disabled: runtime_unavailable"; one that does not try prints nothing of the kind.
const WHISPER = {MESH_WHISPER_URL: 'http://127.0.0.1:9/audio', MESH_NODE: '/nonexistent/node'};

/** server.py with MESH_FRONT=1, once its Unix socket accepts; what it printed meanwhile and shortly after. */
async function backendOutput(frontOwnsState: boolean, env: NodeJS.ProcessEnv): Promise<string> {
  const where = await scratchHome('dictation-front-', env);
  const socketPath = path.join(where.env.XDG_RUNTIME_DIR!, 'session-mesh', `web-${where.port}.sock`);
  fs.mkdirSync(path.dirname(socketPath), {recursive: true, mode: 0o700});
  let output = '';
  const child = spawn(process.env.MESH_PYTHON || 'python3', ['server.py'], {cwd: REPO, stdio: ['ignore', 'pipe', 'pipe'],
    env: {...where.env, MESH_FRONT: '1', MESH_FRONT_OWNS_STATE: frontOwnsState ? '1' : undefined}});
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  try {
    const connects = (): Promise<boolean> => new Promise(resolve => {
      const s = net.connect(socketPath, () => { s.destroy(); resolve(true); });
      s.on('error', () => resolve(false));
    });
    for (let attempt = 0; attempt < 400 && !(await connects()); attempt += 1) {
      assert.equal(child.exitCode, null, `server.py exited:\n${output}`);
      await sleep(50);
    }
    await sleep(500);
  } finally {
    await stopServer(child);
    removeScratch(where.scratch);
  }
  return output;
}

test('behind mesh-web (front owns the state) server.py starts no worker and says why in one line', {timeout: 60_000}, async () => {
  const output = await backendOutput(true, WHISPER);
  assert.doesNotMatch(output, /dictation disabled/);
  assert.match(output, /MESH_WHISPER_URL is set here but mesh-web serves dictation/);
});

test('behind mesh-web without MESH_WHISPER_URL server.py stays silent about dictation', {timeout: 60_000}, async () => {
  const output = await backendOutput(true, {MESH_WHISPER_URL: ''});
  assert.doesNotMatch(output, /dictation disabled|MESH_WHISPER_URL is set/);
});

test('behind a front that does not own the state server.py still supervises the worker', {timeout: 60_000}, async () => {
  const output = await backendOutput(false, WHISPER);
  assert.match(output, /dictation disabled: runtime_unavailable/);
  assert.doesNotMatch(output, /mesh-web serves dictation/);
});
