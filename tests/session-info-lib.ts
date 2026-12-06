// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { removeScratch, scratchHome } from './mesh-server-lib.ts';
import { request } from './ptyhost-wire-lib.ts';
import { Side } from './web-front-sides-lib.ts';

export async function sessionInfoFixture(provider = true) {
  const where = await scratchHome('session-info-');
  const side = new Side('front', where);
  const origin = `http://127.0.0.1:${where.port}`;
  const flag = path.join(where.scratch, 'provider');
  const nonce = 'b'.repeat(32);
  const token = crypto.randomBytes(32).toString('hex');
  const close = async () => {
    try { await side.stopServer(); } finally {
      try { await side.stopHost(); await side.endSessions(); } finally { removeScratch(where.scratch); }
    }
  };
  const list = () => request(side.socket, {op: 'list'}) as Promise<{name: string; created: number}[]>;
  const launch = async (name: string, {agent = 'codex', notice}: {agent?: string | null; notice?: string} = {}) => {
    const reply = await request(side.socket, {op: 'new', name, cwd: where.home, command: null, env: {},
      meta: {agent, known_agent: agent, nonce, notice}}) as {ok: boolean};
    assert.equal(reply.ok, true, JSON.stringify(reply));
    const row = (await list()).find(row => row.name === name);
    assert.ok(row);
    return row.created;
  };
  try {
    if (provider) {
      fs.writeFileSync(flag, '');
      where.env.MESH_TEST_SESSION_INFO_FLAG = flag;
    }
    fs.mkdirSync(where.confDir, {recursive: true, mode: 0o700});
    fs.writeFileSync(path.join(where.confDir, 'token'), token + '\n', {mode: 0o600});
    fs.writeFileSync(path.join(where.confDir, 'cookie-generation'), '0\n', {mode: 0o600});
    await side.startHost();
    const first = await launch('info-first'), second = await launch('info-second');
    await side.startServer();
    return {side, origin, token, flag, nonce, first, second, close, launch};
  } catch (error) {
    await close();
    throw error;
  }
}

export function infoUrl(session: string, created: number): string {
  return '/api/session-info?' + new URLSearchParams({session, created: String(created)});
}
