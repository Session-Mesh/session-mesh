// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {isolatedPtyCase} from './helpers/isolated-pty-case.ts';
import {nativePtyhost} from './helpers/native-ptyhost.ts';
import {removeScratch, scratchHome} from './mesh-server-lib.ts';
import {nativeProbe} from './native-probe.ts';
import {request, waitFor} from './ptyhost-wire-lib.ts';
import {http, Side} from './web-front-sides-lib.ts';

async function withPrograms(programs: Record<string, string>, body: () => Promise<void>): Promise<void> {
  const saved = Object.fromEntries(Object.keys(programs).map(key => [key, process.env[key]]));
  Object.assign(process.env, programs);
  try { await body(); } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test('a failed isolated PTY case retains files after every detached child exits',
  {skip: process.platform !== 'linux'}, async t => {
    const run = () => isolatedPtyCase(import.meta.filename, t.name, 20_000, async () => {
      for (const side of ['front', 'outside']) {
        const ready = '/tmp/' + side + '.ready';
        const child = spawn('flock', ['/tmp/' + side, 'sh', '-c', 'touch "$1"; exec sleep 120', 'sh', ready],
          {detached: true, stdio: 'ignore'});
        child.unref();
        await waitFor('detached fixture holds its lock', 5_000, () => fs.existsSync(ready));
      }
      throw new Error('injected failure after both children started');
    });
    if (process.pid === 1 && process.env.MESH_PTY_CASE === t.name) return run();
    await assert.rejects(run, (error: Error & {scratch?: string}) => {
      assert.match(error.message, /injected failure after both children started/);
      assert.ok(error.scratch);
      assert.equal(path.dirname(error.scratch), os.tmpdir());
      assert.match(path.basename(error.scratch), /^pty-case-/);
      for (const side of ['front', 'outside']) {
        assert.ok(fs.existsSync(path.join(error.scratch, side + '.ready')));
        assert.equal(spawnSync('flock', ['-n', path.join(error.scratch, side), 'true']).status, 0,
          'the detached process released its lock: ' + side);
      }
      removeScratch(error.scratch);
      return true;
    });
  });

test('the isolated PTY runner receives completion from the requested case',
  {skip: process.platform !== 'linux'}, async t =>
    isolatedPtyCase(import.meta.filename, t.name, 20_000, async () => {
      assert.equal(process.pid, 1);
      const account = os.userInfo();
      assert.equal(account.homedir, process.env.HOME);
      assert.ok(fs.statSync(account.homedir).isDirectory());
      assert.equal(fs.realpathSync(os.tmpdir()), '/tmp');
    }));

test('isolated command roles execute from one renamed Runner image and standalone probes',
  {skip: process.platform !== 'linux'}, async t => {
    const run = () => isolatedPtyCase(import.meta.filename, t.name, 30_000, async () => {
      const where = await scratchHome('role-execution-');
      const host = new Side('roles', where);
      host.writeToken();
      try {
        await host.startHost();
        assert.deepEqual(await request(host.socket, {op: 'list'}), []);
        const history = spawnSync(process.env.MESH_MESH_HISTORY_CMD!, ['--conversation-names'], {
          env: where.env, input: '{"version":1,"op":"snapshot"}\n', encoding: 'utf8', timeout: 5000,
        });
        assert.equal(history.status, 0, history.stderr);
        assert.deepEqual(JSON.parse(history.stdout), {version: 1, result: []});
        const platform = spawnSync(process.env.MESH_MESH_PLATFORM_CMD!, ['accounts', 'carry-capabilities', 'opencode'],
          {encoding: 'utf8', timeout: 5000});
        assert.equal(platform.status, 0, platform.stderr);
        const capabilities = JSON.parse(platform.stdout);
        assert.equal(capabilities.version, 1);
        assert.equal(capabilities.revision_bound, true);
        assert.ok(capabilities.opencode_versions.includes('2.4.2'));
        for (const variable of ['MESH_WEB_CMD', 'MESH_FRONT_ALL_WEB', 'MESH_FRONT_FORWARD_WEB']) {
          const web = new Side(variable, where, variable);
          web.token = host.token;
          try {
            await web.startServer();
            const response = await web.send(http('GET', '/', web.token));
            assert.equal(response.status, 200, variable + ': ' + response.body);
            assert.match(response.body, /<html/i);
          } finally { await web.stopServer(); }
        }
      } finally { await host.stopHost(); }
    }, {platform: process.env.MESH_MESH_PLATFORM_CMD!});
    if (process.env.MESH_PTY_CASE === t.name) return run();
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'isolated-image-'));
    try {
      const image = path.join(directory, 'unlabelled-image');
      fs.copyFileSync(nativeProbe('MESH_WEB_CMD'), image);
      fs.chmodSync(image, 0o755);
      await withPrograms({MESH_PTYHOST_CMD: image, MESH_MESH_HISTORY_CMD: image, MESH_WEB_CMD: image,
        MESH_MESH_PLATFORM_CMD: image}, run);
    } finally { removeScratch(directory); }
  });

test('isolated program overrides preserve host arguments and filter the inherited environment',
  {skip: process.platform !== 'linux'}, async t => {
    const run = () => isolatedPtyCase(import.meta.filename, t.name, 20_000, async () => {
      const [host, ...hostArgs] = nativePtyhost();
      const programs: [string, string[]][] = [
        [host!, hostArgs],
        [process.env.MESH_MESH_HISTORY_CMD!, ['--conversation-names']],
        [process.env.MESH_MESH_PLATFORM_CMD!, ['accounts', 'carry-capabilities', 'opencode']],
        ...['MESH_WEB_CMD', 'MESH_FRONT_ALL_WEB', 'MESH_FRONT_FORWARD_WEB']
          .map(variable => [nativeProbe(variable), ['/fixture/static']] as [string, string[]]),
      ];
      for (const [program, args] of programs) {
        const result = spawnSync(program, args, {encoding: 'utf8', timeout: 5000});
        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(JSON.parse(result.stdout), {
          source: 'configured recorder', args, home: '/fixture-home', path: '/runtime:/usr/bin:/bin',
          lang: 'C.UTF-8', language: 'en', inherited: null,
        });
      }
      assert.deepEqual(hostArgs, ['first', '--flag=value', 'last']);
    }, {platform: process.env.MESH_MESH_PLATFORM_CMD!});
    if (process.env.MESH_PTY_CASE === t.name) return run();
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'isolated-recorder-'));
    try {
      const image = path.join(directory, 'custom-program');
      fs.writeFileSync(image, '#!/runtime/node\n' +
        'process.stdout.write(JSON.stringify({source:"configured recorder",args:process.argv.slice(2),' +
        'home:process.env.HOME,path:process.env.PATH,lang:process.env.LANG,language:process.env.LANGUAGE,' +
        'inherited:process.env.MESH_ISOLATED_SENTINEL??null}));\n', {mode: 0o755});
      await withPrograms({MESH_PTYHOST_CMD: image + ' first --flag=value last', MESH_MESH_HISTORY_CMD: image,
        MESH_WEB_CMD: image, MESH_FRONT_ALL_WEB: image, MESH_FRONT_FORWARD_WEB: image,
        MESH_MESH_PLATFORM_CMD: image,
        MESH_ISOLATED_SENTINEL: 'outside'}, run);
    } finally { removeScratch(directory); }
  });
