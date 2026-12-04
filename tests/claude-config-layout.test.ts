// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {startMesh} from './mesh-server-lib.ts';

for (const redirected of [false, true]) {
  test(`Claude config advice over HTTP, explicit redirect=${redirected}`, {timeout: 60_000}, async () => {
    const mesh = await startMesh('claude-config-', {CLAUDE_CONFIG_DIR: undefined}, scratch => {
      if (redirected) scratch.env.CLAUDE_CONFIG_DIR = path.join(scratch.home, '.claude');
    });
    try {
      const cookie = `mesh_auth=${crypto.createHmac('sha256', mesh.token()).update('session-mesh').digest('hex')}`;
      const read = async () => {
        const response = await fetch(`${mesh.base}/api/config`, {headers: {Cookie: cookie}});
        assert.equal(response.status, 200);
        const text = await response.text();
        assert.ok(!text.includes('PRIVATE-CLAUDE'), 'no config contents in API');
        return JSON.parse(text).claude_config_layout;
      };
      const legacy = path.join(mesh.home, '.claude.json');
      const target = path.join(mesh.home, '.claude', '.claude.json');
      const layout = redirected ? 'redirected' : 'legacy';
      assert.equal(await read(), null);
      fs.writeFileSync(legacy, 'PRIVATE-CLAUDE-OLD', {mode: 0o600});
      assert.deepEqual(await read(), {state: 'legacy-only', default_layout: layout}, 'warn before the first redirected launch');
      fs.mkdirSync(path.dirname(target), {mode: 0o700, recursive: true});
      fs.writeFileSync(target, 'PRIVATE-CLAUDE-NEW', {mode: 0o600});
      assert.deepEqual(await read(), {state: 'split', default_layout: layout});
      assert.equal(fs.readFileSync(legacy, 'utf8'), 'PRIVATE-CLAUDE-OLD');
      assert.equal(fs.readFileSync(target, 'utf8'), 'PRIVATE-CLAUDE-NEW');
      fs.unlinkSync(target);
      fs.symlinkSync('../.claude.json', target);
      assert.equal(await read(), null, 'one file through two paths');
      fs.unlinkSync(target);
      fs.mkdirSync(target);
      assert.equal(await read(), null, 'a directory is not a config file');
    } finally { await mesh.stop(); }
  });
}

test('Claude migration report resolves parents after directory symlinks', {timeout: 60_000}, async () => {
  const mesh = await startMesh('claude-config-parent-', {}, scratch => {
    const other = path.join(scratch.home, 'other');
    fs.mkdirSync(path.join(other, 'child'), {recursive: true});
    fs.mkdirSync(path.join(other, '.claude'));
    fs.mkdirSync(path.join(scratch.home, '.claude'));
    fs.writeFileSync(path.join(scratch.home, '.claude.json'), 'PRIVATE-CLAUDE-OLD');
    const link = path.join(scratch.home, 'linked-child');
    fs.symlinkSync(path.join(other, 'child'), link);
    scratch.env.CLAUDE_CONFIG_DIR = `${link}/../.claude`;
  });
  try {
    const cookie = `mesh_auth=${crypto.createHmac('sha256', mesh.token()).update('session-mesh').digest('hex')}`;
    const response = await fetch(`${mesh.base}/api/config`, {headers: {Cookie: cookie}});
    assert.equal(response.status, 200);
    assert.equal((await response.json()).claude_config_layout, null, 'the selected directory is unrelated to the conventional files');
  } finally { await mesh.stop(); }
});
