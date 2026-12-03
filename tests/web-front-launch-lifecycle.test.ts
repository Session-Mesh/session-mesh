// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {removeScratch, scratchHome} from './mesh-server-lib.ts';
import {waitFor} from './ptyhost-wire-lib.ts';
import {HISTORY, HOST, Side, http} from './web-front-sides-lib.ts';

test('a session token is revoked when a native launch is stopped and its name is reused', {timeout: 120_000}, async () => {
  const front = new Side('front', await scratchHome('front-launch-life-', {MESH_MESH_HISTORY_CMD: HISTORY}));
  const name = 'cycle';
  const dump = path.join(front.where.home, 'session-token');
  const command = 'umask 077; printf "%s\\n" "$MESH_SESSION_TOKEN" > "$HOME/session-token.tmp" && '
    + 'mv "$HOME/session-token.tmp" "$HOME/session-token"; exec sleep 600';
  const boardStatus = async (token: string) => {
    const request = Buffer.from(`GET /api/board/@self HTTP/1.1\r\nHost: ${HOST}\r\n`
      + `Authorization: MeshSession ${token}\r\nConnection: close\r\n\r\n`, 'latin1');
    return (await front.send(request)).status;
  };
  const launch = async () => {
    fs.rmSync(dump, {force: true});
    const body = JSON.stringify({preset: 'custom', name, cwd: front.where.home, command});
    const response = await front.send(http('POST', '/api/new', front.token, body));
    assert.equal(response.status, 200, response.body);
    assert.deepEqual(JSON.parse(response.body), {id: name});
    await waitFor('the launched shell wrote its session token', 10000, () => fs.existsSync(dump));
    const token = fs.readFileSync(dump, 'utf8').trim();
    assert.ok(token, 'the shell received a session token');
    const created = (await front.listed()).get(name);
    assert.ok(created !== undefined, 'the real PTY host lists the new incarnation');
    return {token, created};
  };

  try {
    fs.mkdirSync(front.where.confDir, {recursive: true, mode: 0o700});
    front.token = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(path.join(front.where.confDir, 'token'), `${front.token}\n`, {mode: 0o600});
    fs.writeFileSync(path.join(front.where.confDir, 'cookie-generation'), '0\n', {mode: 0o600});
    const settings = path.join(front.where.scratch, 'launch-settings.json');
    fs.writeFileSync(settings, JSON.stringify({v: 1, workspace_roots: [front.where.home], enabled_agents: ['claude']}));
    front.where.env.MESH_LAUNCH_SETTINGS = settings;
    await front.startHost();
    await front.startServer();

    const first = await launch();
    assert.equal(await boardStatus(first.token), 200);
    const stopped = await front.send(http('POST', `/api/kill/${name}`, front.token, JSON.stringify({created: first.created})));
    assert.equal(stopped.status, 200, stopped.body);
    await waitFor('the original incarnation left the PTY host', 10000, async () => !(await front.listed()).has(name));
    assert.equal(await boardStatus(first.token), 401, 'the stopped session token is revoked');

    const replacement = await launch();
    assert.notEqual(replacement.created, first.created);
    assert.ok(replacement.token !== first.token, 'the replacement receives a fresh token');
    assert.equal(await boardStatus(first.token), 401, 'reusing the name does not reactivate the old token');
    assert.equal(await boardStatus(replacement.token), 200, 'the replacement can access its own board');
  } finally {
    await front.stopServer().catch(() => undefined);
    await front.stopHost().catch(() => undefined);
    removeScratch(front.where.scratch);
  }
});
