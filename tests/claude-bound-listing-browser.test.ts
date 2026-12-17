// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {appendFixturePath} from './fixture-login-path.ts';
import {test} from 'node:test';
import {waitFor} from './ptyhost-wire-lib.ts';
import {REPO, skip, TerminalMesh} from './terminal-browser-lib.ts';

test('named Claude listing follows live profile metadata and rejects stale process identity',
  {skip: skip || process.platform !== 'linux', timeout: 60000}, async t => {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-profile-bin-'));
    t.after(() => fs.rmSync(bin, {recursive: true, force: true}));
    fs.mkdirSync(path.join(bin, 'real'));
    fs.copyFileSync('/bin/sleep', path.join(bin, 'real/claude'));
    fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/sh
if [ "$1" = --version ]; then echo "2.1.0 (Claude Code)"; exit 0; fi
echo $$ > "$HOME/fixture.pid"
exec '${bin}/real/claude' 90
`, {mode: 0o700});
    const PATH = bin + ':' + process.env.PATH;
    const mesh = new TerminalMesh({PATH, EIO_BACKEND: 'posix',
      MESH_MESH_PLATFORM_CMD: process.env.MESH_MESH_PLATFORM_CMD || path.join(REPO, 'ocaml/_build/default/platform/cli/mesh_platform_main.exe'),
      MESH_MESH_PROFILE_CMD: process.env.MESH_PROFILE_CMD || path.join(REPO, 'ocaml/_build/default/bin/mesh_profile_main.exe')});
    t.after(() => mesh.stop());
    await mesh.start();
    appendFixturePath(mesh.home, PATH);
    const conf = path.join(mesh.home, '.config/session-mesh');
    const config = path.join(mesh.home, 'config'), history = path.join(mesh.home, 'history');
    for (const dir of [conf, config, history]) fs.mkdirSync(dir, {recursive: true, mode: 0o700});
    fs.chmodSync(path.dirname(conf), 0o700);
    fs.chmodSync(conf, 0o700);
    fs.writeFileSync(path.join(conf, 'backend-profiles.json'), JSON.stringify({version: 1, profiles: [
      {backend: 'claude', id: 'work', label: 'Work', enabled: true, roots: {config, history}},
    ]}), {mode: 0o600});
    const headers = {Authorization: `Bearer ${mesh.token()}`, Origin: mesh.base, 'Content-Type': 'application/json'};
    const created = await fetch(mesh.base + '/api/new', {method: 'POST', headers,
      body: JSON.stringify({preset: 'claude', cwd: mesh.home, name: 'bound-test', account: 'work'})});
    assert.equal(created.status, 200, await created.text());
    const marker = path.join(mesh.home, 'fixture.pid');
    await waitFor('fixture', 8000, async () => fs.existsSync(marker));
    const pid = Number(fs.readFileSync(marker, 'utf8'));
    const start = fs.readFileSync('/proc/' + pid + '/stat', 'utf8').split(' ')[21];
    function write(root: string, sessionId: string, procStart = start) {
      fs.mkdirSync(path.join(root, 'sessions'), {recursive: true});
      fs.writeFileSync(path.join(root, 'sessions', pid + '.json'), JSON.stringify({sessionId, pid, procStart, status: 'busy'}));
    }
    const current = async () => {
      const response = await fetch(mesh.base + '/api/sessions', {headers});
      const row = (await response.json()).mesh.find((r: {id: string}) => r.id === 'bound-test');
      assert.equal(row?.account, 'work');
      return row.agent;
    };
    write(path.join(mesh.home, '.claude'), crypto.randomUUID());
    const sid = crypto.randomUUID();
    write(config, sid, '0');
    await waitFor('Claude visible', 8000, async () => (await current())?.type === 'claude');
    assert.ok(!(await current()).session_id);
    write(config, sid);
    await waitFor('profile session', 8000, async () => (await current()).session_id === sid);
    await waitFor('profile snapshot', 12000, async () => {
      await current();
      const file = path.join(conf, 'sessions-snapshot.json');
      if (!fs.existsSync(file)) return false;
      const snapshot = JSON.parse(fs.readFileSync(file, 'utf8'));
      return snapshot.live.some((s: {name: string; agent?: {session_id?: string}}) =>
        s.name === 'bound-test' && s.agent?.session_id === sid);
    });
    const resumed = crypto.randomUUID();
    write(config, resumed);
    await waitFor('resumed session', 8000, async () => (await current()).session_id === resumed);
  });
