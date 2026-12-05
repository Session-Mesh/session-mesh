// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The mail of agents that are gone, pruned as server.py does (agentmail._prune). Agent mail is never pruned until
// a durable listing round has read the PTY host's list and written the snapshot with the restore offers
// (agentmail.release_pruning, called by _listing); after that an agent operation drops the messages, wakes and
// approval requests whose target is neither live nor offered for a restore (respawn.mail_offers). The native
// listing (ocaml/web/front_main.ml, front_listing_wiring.ml) must do the same: before this, it never released or
// held anything and its mailbox knew no offers, so nothing was ever pruned.
//
// Each side (server.py, the front with no server.py behind it) has its own home and native PTY host running the
// same three sessions. After the first listing, a1 writes to a2 and to a3. a2 is then closed by the owner
// (POST /api/kill: no restore offer), then the PTY host restarts without a3 (the snapshot offers it for a restore); after
// one more listing and one agent operation, the message to a2 is gone from agent-mail.json and the one to a3 is
// kept, on both sides.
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
const mailOf = (side: Side): Mail =>
  JSON.parse(fs.readFileSync(path.join(side.where.confDir, 'agent-mail.json'), 'utf8')) as Mail;

test('the native listing releases the mail pruning and prunes with the restore offers, as server.py does', {timeout: 300_000}, async () => {
  const sides: Side[] = [];
  const bins: string[] = [];
  try {
    for (const label of ['python', 'front']) {
      // the sessions run a fake Codex that holds its rollout open: the listing then knows each one's agent, which a
      // restore offer (and so a mail retention) needs
      const bin = fs.mkdtempSync(path.join(os.tmpdir(), `front-mailprune-bin-${label}-`));
      bins.push(bin);
      const {PATH} = installFakeCodex(bin);
      sides.push(new Side(label, await scratchHome(`front-mailprune-${label}-`,
        {MESH_MESH_HISTORY_CMD: HISTORY, PATH, CODEX_HOME: undefined, CLAUDE_CONFIG_DIR: undefined})));
    }
    const [python, front] = sides as [Side, Side];
    for (const side of sides) {
      fs.chmodSync(side.where.home, 0o700);
      fs.mkdirSync(side.where.confDir, {recursive: true, mode: 0o700});
      await side.startHost();
      for (const name of NAMES) {
        const reply = await hostRequest(side.socket, {op: 'new', name, cwd: side.where.home, command: 'codex',
          env: {MESH_SESSION: name}, meta: {agent: 'codex', known_agent: 'codex', nonce: NONCES[name]}}) as Record<string, unknown>;
        assert.equal(reply.ok, true, JSON.stringify(reply));
      }
    }
    await python.startServer();
    fs.writeFileSync(path.join(front.where.confDir, 'token'), python.token + '\n', {mode: 0o600});
    fs.writeFileSync(path.join(front.where.confDir, 'cookie-generation'), '0\n', {mode: 0o600});
    await front.startServer();
    front.token = python.token;

    const call = async (side: Side, method: string, target: string, auth: string, body?: string) => {
      const answer = await side.send(http(method, target, side.token, auth, body));
      assert.equal(answer.status, 200, `${side.label}: ${method} ${target}: ${answer.body}`);
      return JSON.parse(answer.body) as Record<string, any>;
    };
    const listing = (side: Side) => call(side, 'GET', '/api/sessions', 'bearer');
    for (const side of sides) {
      // the first durable round: the host's list read, the snapshot written, the pruning released
      await waitFor(`${side.label}: every agent listed`, 60_000, async () =>
        ((await listing(side)).mesh as {agent: unknown}[]).filter(r => r.agent !== null).length === NAMES.length);
      await waitFor(`${side.label}: the snapshot`, 30_000, async () => fs.existsSync(path.join(side.where.confDir, 'sessions-snapshot.json')));
      const peers = (await call(side, 'GET', '/api/agent-mail/@self/peers', 'a1')).peers as {id: string; created: number}[];
      for (const target of ['a2', 'a3']) {
        const peer = peers.find(p => p.id === target);
        assert.ok(peer, `${side.label}: ${target} is a peer of a1`);
        await call(side, 'POST', '/api/agent-mail/@self/send', 'a1',
          JSON.stringify({target, target_created: peer.created, kind: 'message', text: `for ${target}`}));
      }
      assert.deepEqual(mailOf(side).messages.map(m => m.target.id).sort(), ['a2', 'a3'], `${side.label}: both messages are stored`);
      // a2 is closed by the owner, the PTY host restarts without a3
      const created = ((await listing(side)).mesh as {name: string; created: number}[]).find(r => r.name === 'a2')!.created;
      await call(side, 'POST', '/api/kill/a2', 'bearer', JSON.stringify({created}));
      await side.stopHost();
      await side.startHost();
      const reply = await hostRequest(side.socket, {op: 'new', name: 'a1', cwd: side.where.home, command: 'codex',
        env: {MESH_SESSION: 'a1'}, meta: {agent: 'codex', known_agent: 'codex', nonce: NONCES.a1}}) as Record<string, unknown>;
      assert.equal(reply.ok, true, JSON.stringify(reply));
      // a listing round, then an agent operation: it prunes what no live incarnation or offer can receive
      await waitFor(`${side.label}: a3 is no longer listed`, 30_000, async () =>
        !((await listing(side)).mesh as {name: string}[]).some(r => r.name === 'a3'));
      await call(side, 'GET', '/api/agent-mail/@self/inbox', 'a1');
    }
    for (const side of sides) {
      const mail = mailOf(side);
      assert.deepEqual(mail.messages.map(m => m.target.id), ['a3'], `${side.label}: only the mail of the offered target is kept`);
      assert.deepEqual(mail.wakes.map(w => w.target.id).filter(id => id !== 'a3'), [], `${side.label}: no wake for a gone target`);
    }
    const [py, fr] = [mailOf(python), mailOf(front)];
    assert.equal(fr.messages.length, py.messages.length);
    assert.equal(fr.consent_requests.length, py.consent_requests.length);
    assert.equal(fr.wakes.length, py.wakes.length);
  } finally {
    for (const side of sides) {
      await side.server?.stop();
      await side.stopHost();
      removeScratch(side.where.scratch);
    }
    for (const bin of bins) fs.rmSync(bin, {recursive: true, force: true});
  }
});
