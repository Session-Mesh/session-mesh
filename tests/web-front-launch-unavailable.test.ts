// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {removeScratch, scratchHome} from './mesh-server-lib.ts';
import {Side, http} from './web-front-sides-lib.ts';

test('native shell launch answers 503 without a PTY host', {timeout: 30000}, async () => {
  const front = new Side('front', await scratchHome('front-new-no-host-'));
  try {
    fs.mkdirSync(front.where.confDir, {recursive: true, mode: 0o700});
    front.token = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(path.join(front.where.confDir, 'token'), `${front.token}\n`, {mode: 0o600});
    fs.writeFileSync(path.join(front.where.confDir, 'cookie-generation'), '0\n', {mode: 0o600});
    const settings = path.join(front.where.scratch, 'launch-settings.json');
    fs.writeFileSync(settings, JSON.stringify({v: 1, workspace_roots: [front.where.home], enabled_agents: ['claude']}));
    front.where.env.MESH_LAUNCH_SETTINGS = settings;
    await front.startServer();

    assert.equal(fs.existsSync(front.socket), false, 'the fixture has no PTY host socket');
    const body = JSON.stringify({preset: 'shell', cwd: front.where.home});
    const response = await front.send(http('POST', '/api/new', front.token, body));
    assert.equal(response.status, 503, response.body);
  } finally {
    await front.stopServer().catch(() => undefined);
    removeScratch(front.where.scratch);
  }
});
