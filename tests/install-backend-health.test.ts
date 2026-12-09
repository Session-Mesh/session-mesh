// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {promisify} from 'node:util';

const exec = promisify(execFile);
const common = path.resolve(import.meta.dirname, '../scripts/install-common.sh');

test('backend socket path uses the numeric port even with leading zeroes', async () => {
  const {stdout} = await exec('/bin/bash', ['-c', 'source "$1"; PORT=007690; backend_socket_path "$2"', '_', common, '/tmp/runtime']);
  assert.equal(stdout, '/tmp/runtime/session-mesh/web-7690.sock');
});

test('backend health accepts HTTP 404 but refuses an unavailable socket', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-health-'));
  const socket = path.join(dir, 'web.sock');
  const server = net.createServer((connection) => {
    connection.once('data', () => connection.end('HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n'));
  });
  try {
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen(socket, resolve));
    const probe = (target: string) => exec('/bin/bash', ['-c', 'source "$1"; backend_health "$2"', '_', common, target]);
    await probe(socket);
    await assert.rejects(probe(path.join(dir, 'missing.sock')));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(dir, {recursive: true, force: true});
  }
});
