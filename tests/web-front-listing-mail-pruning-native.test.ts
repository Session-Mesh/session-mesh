// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The agent mail of gone sessions, pruned by the native listing alone (no server.py anywhere): the front holds the
// pruning until a durable listing round has read the PTY host's list and written the snapshot with the restore
// offers, then every agent operation drops the messages, wakes and approval requests whose target is neither live
// nor offered for a restore, and an offer counts only for the mail retention after its loss
// (Respawn_snapshot.mail_retention_seconds, 24 hours).
//
// The front's own PTY host runs three sessions. After the first listing a1 writes to a2 and to a3. a2 is closed by
// the owner (no restore offer); the PTY host then restarts without a3 (offered for a restore). After one more
// listing and one agent operation, the message to a2 is gone and the one to a3 is kept. Once a3's loss is older than
// the retention, the next agent operation prunes its message too.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import os from 'node:os';
import {installFakeCodex} from './fake-codex-lib.ts';
import {removeScratch, scratchHome} from './mesh-server-lib.ts';
import {request as hostRequest, waitFor} from './ptyhost-wire-lib.ts';
import {HISTORY, HOST, Side} from './web-front-sides-lib.ts';

const NAMES = ['a1', 'a2', 'a3'];
const NONCES: Record<string, string> = {a1: 'a'.repeat(32), a2: 'b'.repeat(32), a3: 'c'.repeat(32)};
const RETENTION_SECONDS = 24 * 3600;

function credentials(auth: string, token: string): string {
  if (auth in NONCES) {
    const key = crypto.createHmac('sha256', token).update('session-mesh/session-token/v1').digest();
    const mac = crypto.createHmac('sha256', key).update(`ms1\0${auth}\0${NONCES[auth]}`).digest('hex');
    return `Authorization: MeshSession ms1.${auth}.${NONCES[auth]}.${mac}\r\n`;
  }
  return `Authorization: Bearer ${token}\r\n`;
}

function http(method: string, target: string, token: string, auth: string, body?: string): Buffer {
  const payload = Buffer.from(body ?? '', 'utf8');
  return Buffer.concat([Buffer.from(`${method} ${target} HTTP/1.1\r\nHost: ${HOST}\r\n${credentials(auth, token)}` +
    (body === undefined ? '' : 'Content-Type: application/json\r\n') +
    `Content-Length: ${payload.length}\r\nConnection: close\r\n\r\n`, 'latin1'), payload]);
}

type Mail = {messages: {target: {id: string}}[]; wakes: {target: {id: string}}[]; consent_requests: unknown[]};

test('the native listing alone prunes the mail of gone sessions, and of offered ones once the retention ends', {timeout: 300_000}, async () => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'front-mailprune-native-bin-'));
  let side: Side | null = null;
  try {
    // the sessions run a fake Codex that holds its rollout open: the listing then knows each one's agent, which a
    // restore offer (and so a mail retention) needs
    const {PATH} = installFakeCodex(bin);
    side = new Side('front', await scratchHome('front-mailprune-native-',
      {MESH_MESH_HISTORY_CMD: HISTORY, PATH, CODEX_HOME: undefined, CLAUDE_CONFIG_DIR: undefined}));
    const front = side;
    const mailOf = (): Mail => JSON.parse(fs.readFileSync(path.join(front.where.confDir, 'agent-mail.json'), 'utf8')) as Mail;
    fs.chmodSync(front.where.home, 0o700);
    fs.mkdirSync(front.where.confDir, {recursive: true, mode: 0o700});
    await front.startHost();
    for (const name of NAMES) {
      const reply = await hostRequest(front.socket, {op: 'new', name, cwd: front.where.home, command: 'codex',
        env: {MESH_SESSION: name}, meta: {agent: 'codex', known_agent: 'codex', nonce: NONCES[name]}}) as Record<string, unknown>;
      assert.equal(reply.ok, true, JSON.stringify(reply));
    }
    front.token = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(path.join(front.where.confDir, 'token'), front.token + '\n', {mode: 0o600});
    fs.writeFileSync(path.join(front.where.confDir, 'cookie-generation'), '0\n', {mode: 0o600});
    await front.startServer();

    const call = async (method: string, target: string, auth: string, body?: string) => {
      const answer = await front.send(http(method, target, front.token, auth, body));
      assert.equal(answer.status, 200, `${method} ${target}: ${answer.body}`);
      return JSON.parse(answer.body) as Record<string, any>;
    };
    const listing = () => call('GET', '/api/sessions', 'bearer');
    // the first durable round: the host's list read, the snapshot written, the pruning released
    await waitFor('every agent listed', 60_000, async () =>
      ((await listing()).mesh as {agent: unknown}[]).filter(r => r.agent !== null).length === NAMES.length);
    const snapshot = path.join(front.where.confDir, 'sessions-snapshot.json');
    await waitFor('the snapshot', 30_000, async () => fs.existsSync(snapshot));
    const peers = (await call('GET', '/api/agent-mail/@self/peers', 'a1')).peers as {id: string; created: number}[];
    for (const target of ['a2', 'a3']) {
      const peer = peers.find(p => p.id === target);
      assert.ok(peer, `${target} is a peer of a1`);
      await call('POST', '/api/agent-mail/@self/send', 'a1',
        JSON.stringify({target, target_created: peer.created, kind: 'message', text: `for ${target}`}));
    }
    assert.deepEqual(mailOf().messages.map(m => m.target.id).sort(), ['a2', 'a3'], 'both messages are stored');

    // a2 is closed by the owner, the PTY host restarts without a3
    const created = ((await listing()).mesh as {name: string; created: number}[]).find(r => r.name === 'a2')!.created;
    await call('POST', '/api/kill/a2', 'bearer', JSON.stringify({created}));
    await front.stopHost();
    await front.startHost();
    const reply = await hostRequest(front.socket, {op: 'new', name: 'a1', cwd: front.where.home, command: 'codex',
      env: {MESH_SESSION: 'a1'}, meta: {agent: 'codex', known_agent: 'codex', nonce: NONCES.a1}}) as Record<string, unknown>;
    assert.equal(reply.ok, true, JSON.stringify(reply));
    // a listing round, then an agent operation: it prunes what no live incarnation or offer can receive
    await waitFor('a3 is no longer listed', 30_000, async () =>
      !((await listing()).mesh as {name: string}[]).some(r => r.name === 'a3'));
    await call('GET', '/api/agent-mail/@self/inbox', 'a1');
    assert.deepEqual(mailOf().messages.map(m => m.target.id), ['a3'], 'only the mail of the offered target is kept');
    assert.deepEqual(mailOf().wakes.map(w => w.target.id).filter(id => id !== 'a3'), [], 'no wake for a gone target');

    // a3 was lost longer ago than the mail retention: its offer no longer keeps its mail
    const data = JSON.parse(fs.readFileSync(snapshot, 'utf8')) as Record<string, any>;
    const entries = (Array.isArray(data.lost) ? data.lost : []) as {name?: string; lost_at: unknown}[];
    const lost = entries.find(e => e.name === 'a3');
    assert.ok(lost, `a3 is offered for a restore: ${JSON.stringify(data)}`);
    lost.lost_at = Date.now() / 1000 - RETENTION_SECONDS - 60;
    fs.writeFileSync(snapshot, JSON.stringify(data), {mode: 0o600});
    await call('GET', '/api/agent-mail/@self/inbox', 'a1');
    assert.deepEqual(mailOf().messages.map(m => m.target.id), [], 'the retention ended: the offered target\'s mail is pruned');
    assert.deepEqual(mailOf().wakes, [], 'and its wakes');
  } finally {
    fs.rmSync(bin, {recursive: true, force: true});
    if (side) {
      await side.server?.stop();
      await side.stopHost();
      // retried: the sessions' shells may still write their history in the home as they end with the host
      for (let attempt = 0; ; attempt += 1) {
        try { removeScratch(side.where.scratch); break; } catch (error) {
          if (attempt >= 50) throw error;
          await new Promise(resolve => setTimeout(resolve, 100));
        }
      }
    }
  }
});
