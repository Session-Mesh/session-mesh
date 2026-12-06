// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// `mesh-platform agy-plugin` (ocaml/launch/launch_agy_plugin.ml), which scripts/agy-setup.sh runs to write the
// Session Mesh plugin of Antigravity. tests/fixtures/golden/agy-plugin.json holds, recorded once with the temporary
// HOME as <home>, the files `agentmcp.py agy-plugin` wrote for the same installations ("mesh-platform"), and what
// agentmcp.agy_plugin_files returned for a chosen bridge and event helper ("files"), which the probe
// MESH_AGY_PLUGIN_PROBE gives natively: the native texts must be the same bytes. Also checked: the refusals (no
// bridge, a target that is not empty) write nothing.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, describe, test} from 'node:test';
import {nativeProbe} from './native-probe.ts';

const REPO = path.resolve(import.meta.dirname, '..');
const PLATFORM = process.env.MESH_MESH_PLATFORM_CMD
  || path.join(REPO, 'ocaml', '_build', 'default', 'platform', 'cli', 'mesh_platform_main.exe');
const RECORDED = JSON.parse(fs.readFileSync(path.join(REPO, 'tests', 'fixtures', 'golden', 'agy-plugin.json'), 'utf8')) as {
  'mesh-platform': Record<string, {bin: string; programs: string[]; files: Record<string, string>}>;
  files: Record<string, {programs: string[]; bridge?: string; event?: string; answer: unknown}>;
};
const GOLDEN = RECORDED['mesh-platform'];

const homes: string[] = [];
after(() => { for (const home of homes) fs.rmSync(home, {recursive: true, force: true}); });

function installation(bin: string, programs: string[]): {home: string; binDir: string} {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-plugin-'));
  homes.push(home);
  const binDir = path.join(home, bin);
  fs.mkdirSync(binDir);
  for (const program of programs) fs.writeFileSync(path.join(binDir, program), '#!/bin/sh\n', {mode: 0o755});
  return {home, binDir};
}

function write(home: string, binDir: string, target: string) {
  return spawnSync(PLATFORM, ['agy-plugin', REPO, target], {encoding: 'utf8',
    env: {PATH: process.env.PATH, HOME: home, MESH_BIN_DIR: binDir, MESH_SESSION_TOKEN: 'ms1.must-not-appear'}});
}

function read(directory: string): Record<string, string> {
  return Object.fromEntries(fs.readdirSync(directory).sort().map(name => [name, fs.readFileSync(path.join(directory, name), 'utf8')]));
}

describe('mesh-platform agy-plugin', () => {
  test('mesh-platform is built', () => {
    assert.ok(fs.existsSync(PLATFORM), `no ${PLATFORM}: build platform/cli/mesh_platform_main.exe or set MESH_MESH_PLATFORM_CMD`);
  });

  for (const [name, recorded] of Object.entries(GOLDEN)) {
    test(`writes the files agentmcp.py wrote: ${name}`, () => {
      const {home, binDir} = installation(recorded.bin, recorded.programs);
      const target = path.join(home, 'out', 'session-mesh');
      const run = write(home, binDir, target);
      assert.equal(run.status, 0, run.stderr);
      const expected = Object.fromEntries(Object.entries(recorded.files).map(([file, text]) => [file, text.split('<home>').join(home)]));
      assert.deepEqual(read(target), expected);
      assert.ok(!Object.values(read(target)).join('').includes('must-not-appear'));
    });
  }

  for (const [name, recorded] of Object.entries(RECORDED.files)) {
    test(`the probe returns the files agentmcp.agy_plugin_files returned: ${name}`, () => {
      const {home, binDir} = installation('bin', recorded.programs);
      const show = (text: string | undefined) => text?.split('<home>').join(home);
      const run = spawnSync(nativeProbe('MESH_AGY_PLUGIN_PROBE'), [], {encoding: 'utf8',
        input: JSON.stringify({source_dir: REPO, bridge: show(recorded.bridge), event: show(recorded.event)}),
        env: {PATH: process.env.PATH, HOME: home, MESH_BIN_DIR: binDir, MESH_SESSION_TOKEN: 'ms1.must-not-appear'}});
      assert.equal(run.status, 0, run.stderr);
      assert.equal(run.stdout.split(home).join('<home>').trimEnd(), JSON.stringify(recorded.answer));
    });
  }

  test('without the board bridge: refused, nothing written', () => {
    const {home, binDir} = installation('bin', []);
    const target = path.join(home, 'out');
    const run = write(home, binDir, target);
    assert.equal(run.status, 1);
    assert.match(run.stderr, /no executable .*mesh-board-mcp: the plugin was not written/);
    assert.ok(!fs.existsSync(target));
  });

  test('a target that is not empty: refused, left as it was', () => {
    const {home, binDir} = installation('bin', ['mesh-board-mcp']);
    const target = path.join(home, 'out');
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, 'mine'), 'kept');
    const run = write(home, binDir, target);
    assert.equal(run.status, 1);
    assert.match(run.stderr, /is not empty/);
    assert.deepEqual(read(target), {mine: 'kept'});
  });
});
