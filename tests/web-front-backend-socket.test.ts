// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// server.py's socket for the front (MESH_FRONT=1): a second server for the same port stops before it
// can remove the live socket, and a socket path over sun_path is refused with a message.
import assert from 'node:assert/strict';
import {type ChildProcess, spawn} from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import {REPO, removeScratch, scratchHome, stopServer} from './mesh-server-lib.ts';
import {backendSocket, startBackendPython} from './web-front-lib.ts';

const PYTHON = process.env.MESH_PYTHON || 'python3';

function runToExit(env: NodeJS.ProcessEnv): Promise<{code: number | null; output: string}> {
  return new Promise(resolve => {
    let output = '';
    const child = spawn(PYTHON, ['server.py'], {cwd: REPO, env: {...env, MESH_FRONT: '1'}, stdio: ['ignore', 'pipe', 'pipe']});
    child.stdout!.on('data', c => { output += c; });
    child.stderr!.on('data', c => { output += c; });
    const timer = setTimeout(() => child.kill('SIGKILL'), 30_000);
    child.on('close', code => { clearTimeout(timer); resolve({code, output}); });
  });
}

const connects = (socketPath: string): Promise<boolean> => new Promise(resolve => {
  const s = net.connect(socketPath, () => { s.destroy(); resolve(true); });
  s.on('error', () => resolve(false));
});

test('a second server.py for the same port leaves the live socket alone', {timeout: 120_000}, async () => {
  const where = await scratchHome('front-socket-');
  let first: ChildProcess | undefined;
  try {
    first = await startBackendPython(where);
    const socketPath = backendSocket(where.env.XDG_RUNTIME_DIR!, where.port);
    const second = await runToExit(where.env);
    assert.notEqual(second.code, 0);
    assert.match(second.output, /another server holds .*web-\d+\.lock/);
    assert.equal(await connects(socketPath), true, 'the first server still answers on its socket');
  } finally {
    if (first) await stopServer(first);
    removeScratch(where.scratch);
  }
});

test('a socket path over sun_path is refused before anything listens', {timeout: 60_000}, async () => {
  const where = await scratchHome('front-long-');
  try {
    const runtime = path.join(where.scratch, 'r'.repeat(Math.max(1, 110 - where.scratch.length)));
    fs.mkdirSync(runtime, {mode: 0o700});
    const result = await runToExit({...where.env, XDG_RUNTIME_DIR: runtime});
    assert.notEqual(result.code, 0);
    assert.match(result.output, /socket path .* is over 10[37] bytes/);
  } finally {
    removeScratch(where.scratch);
  }
});
