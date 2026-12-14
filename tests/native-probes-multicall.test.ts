// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {nativeProbe, REPO} from './native-probe.ts';

test('copied native probes retain real Runner and Client command dispatch', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'native-probes-multicall-'));
  try {
    const repo = path.join(directory, 'repo');
    const built = path.join(repo, 'ocaml', '_build', 'default', 'bin');
    fs.mkdirSync(built, {recursive: true});
    // Use real prebuilt images: this regression exercises the artifact handover, not compilation.
    const runner = nativeProbe('MESH_WEB_CMD'), client = nativeProbe('MESH_EVENT_CMD');
    for (const name of ['mesh_history_main.exe', 'mesh_profile_main.exe'])
      fs.copyFileSync(runner, path.join(built, name));
    fs.mkdirSync(path.join(repo, 'ocaml', '_build', 'default', 'web'));
    fs.copyFileSync(runner, path.join(repo, 'ocaml', '_build', 'default', 'web', 'mesh_web_main.exe'));
    fs.copyFileSync(client, path.join(built, 'mesh_event_main.exe'));
    const list = path.join(directory, 'native-probes.txt');
    fs.writeFileSync(list, 'MESH_HISTORY_PACKAGED bin/mesh_history_main.exe\n'
      + 'MESH_PROFILE_PACKAGED bin/mesh_profile_main.exe\nMESH_EVENT_PACKAGED bin/mesh_event_main.exe\n'
      + 'MESH_WEB_PACKAGED web/mesh_web_main.exe\n');
    const out = path.join(directory, 'copied probes');
    const script = path.join(REPO, 'scripts', 'native-probes.sh');
    const scriptEnv = {PATH: process.env.PATH, NATIVE_PROBES_LIST: list};
    const copy = spawnSync('bash', [script, 'build', out, 'true'], {cwd: repo, env: scriptEnv, encoding: 'utf8'});
    assert.equal(copy.status, 0, copy.stderr);
    const exported = spawnSync('bash', [script, 'env', out], {cwd: repo, env: scriptEnv, encoding: 'utf8'});
    assert.equal(exported.status, 0, exported.stderr);
    const env = Object.fromEntries(exported.stdout.trim().split('\n').map(line => {
      const equals = line.indexOf('=');
      return [line.slice(0, equals), line.slice(equals + 1)];
    }));
    const invoke = (variable: string, args: string[], input = '', expected = 0, extraEnv: NodeJS.ProcessEnv = {}) => {
      assert.ok(env[variable]?.startsWith(out + path.sep), `${variable} must be exported from the copied artifact`);
      const command = nativeProbe(variable, {list, repo, env});
      const result = spawnSync(command, args, {input, encoding: 'utf8', timeout: 5000,
        env: {PATH: process.env.PATH, HOME: directory, MESH_CONF_DIR: path.join(directory, 'conf'),
          MESH_CACHE_DIR: path.join(directory, 'cache'), ...extraEnv}});
      assert.ifError(result.error);
      assert.equal(result.status, expected, result.stdout + result.stderr);
      if (expected === 0) assert.equal(result.stderr, '');
      return result;
    };
    assert.deepEqual(JSON.parse(invoke('MESH_HISTORY_PACKAGED', ['--conversation-names'],
      '{"version":1,"op":"snapshot"}\n').stdout), {version: 1, result: []});
    assert.match(invoke('MESH_PROFILE_PACKAGED', ['--help']).stdout, /^Usage: mesh-profile /);
    assert.equal(invoke('MESH_EVENT_PACKAGED', ['unknown-hook']).stdout, '');
    const web = invoke('MESH_WEB_PACKAGED', [path.join(REPO, 'static')], '', 2, {MESH_PORT: '0'});
    assert.match(web.stderr, /MESH_PORT must be a port number/);
    assert.doesNotMatch(web.stderr, /renamed runner requires a command/);
  } finally {
    fs.rmSync(directory, {recursive: true, force: true});
  }
});
