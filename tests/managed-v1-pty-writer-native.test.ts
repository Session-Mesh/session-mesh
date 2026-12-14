// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtemp, mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import {connect} from 'node:net';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {test} from 'node:test';
import {ManagedV1PtyWriter} from '../backend/readonly-runner/managed-v1-pty-writer.ts';
import {ptyhostArgv} from './ptyhost-command.ts';

async function request(path: string, value: object): Promise<unknown> {
  const socket = connect(path);
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve); socket.once('error', reject);
    });
    const body = Buffer.from(JSON.stringify(value));
    const header = Buffer.alloc(5); header[0] = 67; header.writeUInt32BE(body.length, 1);
    socket.write(Buffer.concat([header, body]));
    return await new Promise((resolve, reject) => {
      let buffer = Buffer.alloc(0);
      socket.on('data', chunk => {
        buffer = Buffer.concat([buffer, chunk]);
        if (buffer.length >= 5 && buffer.length >= 5 + buffer.readUInt32BE(1)) {
          try { resolve(JSON.parse(buffer.subarray(5, 5 + buffer.readUInt32BE(1)).toString())); }
          catch (error) { reject(error); }
        }
      });
      socket.once('error', reject);
    });
  } finally { socket.destroy(); }
}

async function until<T>(check: () => Promise<T | null>, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await check();
    if (result !== null) return result;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error('native_test_timeout');
}

test('real PTY host ACKs exact-incarnation input and confirms size claim', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'managed-writer-native-'));
  const runtime = join(dir, 'runtime'), home = join(dir, 'home');
  const socketPath = join(runtime, 'session-mesh', 'ptyhost.sock');
  const shellPath = join(dir, 'shell.sh'), receiptPath = join(dir, 'received');
  await Promise.all([mkdir(runtime, {recursive: true, mode: 0o700}), mkdir(home)]);
  await writeFile(shellPath, `#!/bin/sh\nIFS= read -r line\nprintf '%s' "$line" > '${receiptPath}'\nsleep 2\n`, {mode: 0o700});
  const [command, ...args] = ptyhostArgv();
  const host = spawn(command!, args, {cwd: new URL('../', import.meta.url),
    env: {...process.env, HOME: home, XDG_RUNTIME_DIR: runtime,
      SHELL: shellPath, MESH_TEST_INSTANCE: '1'}, stdio: 'ignore'});
  const hostClosed = new Promise<void>(resolve => { host.once('close', () => resolve()); });
  let writer: ManagedV1PtyWriter | null = null;
  try {
    await until(async () => {
      try { await request(socketPath, {op: 'list'}); return true; }
      catch { if (host.exitCode !== null) throw new Error('native_host_exited'); return null; }
    });
    assert.equal((await request(socketPath, {op: 'new', name: 'one', cwd: home}) as {ok: boolean}).ok, true);
    const selected = await until(async () => {
      const rows = await request(socketPath, {op: 'list'}) as Array<{name: string; created: number}>;
      return rows.find(row => row.name === 'one') ?? null;
    });
    writer = await ManagedV1PtyWriter.open(socketPath, selected);
    assert.deepEqual(await writer.resize(24, 80),
      {accepted: true, rows: 24, cols: 80, owner: 'you'});
    assert.equal(await writer.input(1, Buffer.from('native-ok\n')), true);
    const receipt = await until(async () => {
      const value = await readFile(receiptPath, 'utf8').catch(() => null);
      return value === 'native-ok' ? value : null;
    });
    assert.equal(receipt, 'native-ok');
  } finally {
    writer?.close();
    host.kill('SIGKILL');
    await hostClosed;
    await rm(dir, {recursive: true, force: true});
  }
});
