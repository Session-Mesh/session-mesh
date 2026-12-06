// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The launch lines and values the real-binary tests (opencode-v2-real, pi-parallel-profiles-real,
// vibe-config-merge) take from the launch helpers probe instead of server.py and agentmcp.py, and the board bridge
// sessions are told to use (board-mcp-switch): in each world of tests/helpers/launch-lines-worlds.ts the probe must
// answer what Python answered there, recorded once in tests/fixtures/golden/launch-lines.json.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, describe, test} from 'node:test';
import {nativeProbe} from './native-probe.ts';
import {GOLDEN_FILE, WORLDS, build, hide, request} from './helpers/launch-lines-worlds.ts';

const PROBE = nativeProbe('MESH_LAUNCH_HELPERS_PROBE');
const GOLDEN = JSON.parse(fs.readFileSync(GOLDEN_FILE, 'utf8')) as Record<string, unknown>;
const TOP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'launch-lines-')));
after(() => fs.rmSync(TOP, {recursive: true, force: true}));

describe('launch lines: the probe answers as server.py answered', () => {
  test('every world has a recorded answer, and every answer a world', () => {
    assert.deepEqual(Object.keys(GOLDEN).sort(), WORLDS.map(world => world.name).sort());
  });

  for (const [index, world] of WORLDS.entries()) {
    test(world.name, () => {
      const root = path.join(TOP, `w${index}`);
      const env = build(root, world);
      const run = spawnSync(PROBE, [], {env, cwd: path.join(root, 'work'), input: request(root, world), encoding: 'utf8'});
      assert.equal(run.status, 0, run.stderr);
      assert.deepEqual(hide(JSON.parse(run.stdout), root), GOLDEN[world.name]);
    });
  }
});
