// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {isolatedPtyCase} from './helpers/isolated-pty-case.ts';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {installFakeClaude, MANAGED} from './claude-wake-lib.ts';
import {removeScratch, scratchHome} from './mesh-server-lib.ts';
import {request, waitFor} from './ptyhost-wire-lib.ts';
import {HISTORY, http, Side} from './web-front-sides-lib.ts';

test('native restore resumes a lost Claude on the new incarnation wake socket', {
  timeout: 60_000, skip: MANAGED.length > 0 && 'managed Claude settings affect socket delivery',
}, async t => isolatedPtyCase(import.meta.filename, t.name, 60_000, async isolated => {
  const {bin, PATH, MESH_BIN_DIR} = installFakeClaude();
  let front: Side | undefined;
  try {
    const where = await scratchHome('restore-cw-', {PATH, MESH_BIN_DIR, MESH_MESH_HISTORY_CMD: HISTORY,
      CLAUDE_CONFIG_DIR: undefined});
    const side = new Side('front', where);
    front = side;
    const name = 'restore-claude';
    const cwd = path.join(where.home, 'project');
    const sid = crypto.randomUUID();
    const localBin = path.join(where.home, '.local', 'bin');
    const transcriptDir = path.join(where.home, '.claude', 'projects', 'project');
    fs.mkdirSync(localBin, {recursive: true});
    fs.symlinkSync(path.join(bin, 'claude'), path.join(localBin, 'claude'));
    fs.writeFileSync(path.join(where.home, '.profile'), 'export PATH="$HOME/.local/bin:$PATH"\n', {mode: 0o600});
    fs.mkdirSync(cwd);
    fs.mkdirSync(transcriptDir, {recursive: true});
    fs.writeFileSync(path.join(transcriptDir, `${sid}.jsonl`), `${JSON.stringify({type: 'user', sessionId: sid, cwd})}\n`);

    side.token = crypto.randomBytes(32).toString('hex');
    fs.mkdirSync(where.confDir, {recursive: true, mode: 0o700});
    fs.writeFileSync(path.join(where.confDir, 'token'), `${side.token}\n`, {mode: 0o600});
    fs.writeFileSync(path.join(where.confDir, 'cookie-generation'), '0\n', {mode: 0o600});
    const settings = path.join(where.scratch, 'launch-settings.json');
    fs.writeFileSync(settings, JSON.stringify({v: 1, workspace_roots: [where.home], enabled_agents: ['claude']}));
    where.env.MESH_LAUNCH_SETTINGS = settings;

    const flag = '--messaging-socket-path';
    const previousSocket = path.join(cwd, 'previous.sock');
    const previousCreated = 1_700_000_000;
    const snapshot = {version: 1, host: null, live: [], lost: [{
      name, cwd, created: previousCreated, lost_at: Date.now() / 1000 - 60, cmd: null,
      agent: {type: 'claude', session_id: sid, argv: ['claude', flag, previousSocket]},
      org: {label: null, folder: null, rank: null},
    }]};
    fs.writeFileSync(path.join(where.confDir, 'sessions-snapshot.json'), JSON.stringify(snapshot), {mode: 0o600});
    await side.startHost();
    await side.startServer();
    await waitFor('the native front lists the lost Claude', 10_000, async () => {
      const state = await side.send(http('GET', '/api/sessions', side.token));
      const listing = JSON.parse(state.body) as {restorable?: {name: string}[]};
      return listing.restorable?.some(item => item.name === name) ?? false;
    });

    const restored = await side.send(http('POST', '/api/restore', side.token, JSON.stringify({names: [name]})));
    assert.equal(restored.status, 200, restored.body);
    assert.deepEqual(JSON.parse(restored.body), {results: {[name]: {ok: true, id: name, resumed: true}}});
    const token = path.join(cwd, 'token');
    await waitFor('the restored Claude records its launch', 10_000, () => fs.existsSync(token));
    const words = JSON.parse(fs.readFileSync(path.join(cwd, 'argv.json'), 'utf8')) as string[];
    assert.ok(words.includes('--resume'));
    assert.equal(words[words.indexOf('--resume') + 1], sid);
    assert.equal(words.filter(word => word === flag || word.startsWith(`${flag}=`)).length, 1);
    assert.ok(!words.includes(previousSocket));

    const listing = await request(side.socket, {op: 'list'}) as {name: string; created: number; meta: {nonce?: string}}[];
    const entry = listing.find(item => item.name === name);
    assert.ok(entry && entry.created > previousCreated);
    const nonce = entry.meta.nonce;
    assert.match(nonce ?? '', /^[0-9a-f]{32}$/);
    const hash = crypto.createHash('sha256').update('session-mesh/claude-wake\0' + nonce).digest('hex').slice(0, 20);
    const socket = path.join(path.dirname(side.socket), 'claude-wake', `${hash}.sock`);
    assert.equal(words[words.indexOf(flag) + 1], socket);
    await waitFor('the restored Claude binds its wake socket', 5_000, () => fs.existsSync(socket));
    assert.ok(fs.lstatSync(socket).isSocket());
  } finally {
    if (!isolated) {
      if (front) {
        await front.stopServer().catch(() => undefined);
        await front.stopHost().catch(() => undefined);
        removeScratch(front.where.scratch);
      }
      removeScratch(bin);
    }
  }
}));
