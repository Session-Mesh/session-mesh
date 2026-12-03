// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {nativeProbe} from './native-probe.ts';
import {removeScratch, REPO, scratchHome} from './mesh-server-lib.ts';

test('real Pi connects to the native Mesh MCP catalogue from its prepared overlay', {timeout: 30_000}, async t => {
  const where = await scratchHome('pi-mcp-list-');
  try {
    const boardMcp = nativeProbe('MESH_BOARD_MCP_CMD');
    const launchProbe = nativeProbe('MESH_LAUNCH_HELPERS_PROBE');
    const bin = path.join(where.scratch, 'bin');
    fs.mkdirSync(bin);
    fs.symlinkSync(boardMcp, path.join(bin, 'mesh-board-mcp'));
    fs.mkdirSync(where.confDir, {recursive: true, mode: 0o700});
    const env = {
      HOME: where.home,
      PATH: [process.env.PATH ?? '/usr/bin:/bin', path.join(os.homedir(), '.local/bin')].join(path.delimiter),
      MESH_BIN_DIR: bin,
      MESH_CONF_DIR: where.confDir,
      PI_CODING_AGENT_DIR: path.join(where.home, 'pi'),
      PI_OFFLINE: '1',
    };
    const request = {
      op: 'pi', source_dir: REPO, conf_dir: where.confDir, port: String(where.port),
      pty_socket: path.join(where.env.XDG_RUNTIME_DIR!, 'session-mesh/ptyhost.sock'),
      linux: process.platform === 'linux', names: ['catalogue'],
    };
    const prepared = spawnSync(launchProbe, [], {
      env, cwd: where.home, input: JSON.stringify(request), encoding: 'utf8', timeout: 5000,
    });
    assert.ifError(prepared.error);
    assert.equal(prepared.status, 0, prepared.stderr);
    const reply = JSON.parse(prepared.stdout) as {ok?: [string, string]; status?: number; text?: string};
    const unavailable = /^(Pi not found in |Could not check the Pi version$|Unknown Pi version; |Pi .*does not support Mesh MCP)/;
    if (reply.status === 503 && unavailable.test(reply.text ?? '')) {
      t.skip(reply.text);
      return;
    }
    assert.ok(reply.ok, prepared.stdout);
    const [executable, overlay] = reply.ok;

    const listed = spawnSync(executable, ['mcp', 'list', '--json'], {
      cwd: where.home, encoding: 'utf8', timeout: 20_000,
      env: {...env, PI_CODING_AGENT_DIR: overlay, MESH_SESSION_TOKEN: 'invalid-test-token'},
    });
    assert.ifError(listed.error);
    assert.equal(listed.status, 0, listed.stderr);
    const report = JSON.parse(listed.stdout) as {servers: {name: string; state: string; tools: string[]}[]};
    const mesh = report.servers.find(server => server.name === 'mesh-board');
    assert.ok(mesh, listed.stdout);
    assert.equal(mesh.state, 'connected', listed.stdout);
    assert.deepEqual([...mesh.tools].sort(), ['agent_guide_read', 'control', 'demo', 'mail', 'session', 'whiteboard']);
  } finally {
    removeScratch(where.scratch);
  }
});
