// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {fakeRelaunchingClaude, installFakeClaude, MANAGED} from './claude-wake-lib.ts';
import {removeScratch, scratchHome} from './mesh-server-lib.ts';
import {request, waitFor} from './ptyhost-wire-lib.ts';
import {HISTORY, Side} from './web-front-sides-lib.ts';
import {childClosed, withFixtureCleanup} from './helpers/fixture-cleanup.ts';

type Session = {id: string; agent?: {session_id?: string} | null};
type Listed = {name: string; created: number; meta: {nonce?: string}};

test('the native front restarts Claude on the original wake socket', {
  timeout: 90_000, skip: MANAGED.length > 0 && 'managed Claude settings affect socket delivery',
}, async () => {
  const {bin, PATH, MESH_BIN_DIR} = installFakeClaude(fakeRelaunchingClaude());
  let front: Side | undefined;
  let hostReady = false;
  let hostClosed: Promise<void> | undefined;
  let serverClosed: Promise<void> | undefined;
  await withFixtureCleanup(async () => {
    const where = await scratchHome('crw-oc-', {PATH, MESH_BIN_DIR, MESH_MESH_HISTORY_CMD: HISTORY});
    const side = new Side('front', where);
    front = side;
    const name = 'restart-claude';
    const cwd = path.join(where.home, name);
    const localBin = path.join(where.home, '.local', 'bin');
    fs.mkdirSync(localBin, {recursive: true});
    fs.symlinkSync(path.join(bin, 'claude'), path.join(localBin, 'claude'));
    fs.writeFileSync(path.join(where.home, '.profile'), 'export PATH="$HOME/.local/bin:$PATH"\n', {mode: 0o600});
    fs.mkdirSync(cwd);
    side.token = crypto.randomBytes(32).toString('hex');
    fs.mkdirSync(where.confDir, {recursive: true, mode: 0o700});
    fs.writeFileSync(path.join(where.confDir, 'token'), `${side.token}\n`, {mode: 0o600});
    fs.writeFileSync(path.join(where.confDir, 'cookie-generation'), '0\n', {mode: 0o600});
    const settings = path.join(where.scratch, 'launch-settings.json');
    fs.writeFileSync(settings, JSON.stringify({v: 1, workspace_roots: [where.home], enabled_agents: ['claude']}));
    where.env.MESH_LAUNCH_SETTINGS = settings;
    await side.startHost();
    hostClosed = childClosed(side.host!);
    hostReady = true;
    await side.startServer();
    serverClosed = childClosed(side.child!);

    const origin = `http://127.0.0.1:${where.port}`;
    const post = (target: string, value: Record<string, unknown>, credentials: Record<string, string>) =>
      fetch(`${origin}${target}`, {method: 'POST', headers: {Origin: origin, 'Content-Type': 'application/json', ...credentials},
        body: JSON.stringify(value)});
    const bearer = {Authorization: `Bearer ${side.token}`};
    const launched = await post('/api/new', {name, cwd, preset: 'claude'}, bearer);
    assert.equal(launched.status, 200, await launched.text());
    const eventLog = path.join(cwd, 'events.log');
    const readBinding = async (index: number) => {
      let event = '';
      await waitFor(`Claude launch ${index + 1} records its binding`, 10_000, () => {
        if (fs.existsSync(eventLog)) event = fs.readFileSync(eventLog, 'utf8').trimEnd().split('\n')[index] ?? '';
        return event !== '';
      });
      const match = /^bound (\d+) (.+)$/.exec(event);
      assert.ok(match, event);
      return {pid: match[1]!, socket: match[2]!};
    };
    const first = await readBinding(0);
    const listing = async () => {
      const entries = await request(side.socket, {op: 'list'}) as Listed[];
      const entry = entries.find(item => item.name === name);
      assert.ok(entry, 'the PTY host still lists the Claude terminal');
      return {created: entry.created, nonce: entry.meta.nonce};
    };
    const incarnation = await listing();
    assert.match(incarnation.nonce ?? '', /^[0-9a-f]{32}$/);
    const socketHash = crypto.createHash('sha256').update('session-mesh/claude-wake\0' + incarnation.nonce).digest('hex').slice(0, 20);
    assert.equal(first.socket, path.join(path.dirname(side.socket), 'claude-wake', `${socketHash}.sock`));
    const conversation = async () => {
      const response = await fetch(`${origin}/api/sessions`, {headers: bearer});
      assert.equal(response.status, 200);
      const {mesh} = await response.json() as {mesh: Session[]};
      return mesh.find(item => item.id === name)?.agent?.session_id;
    };
    let sid: string | undefined;
    await waitFor('the native front discovers the conversation', 10_000, async () => {
      sid = await conversation();
      return Boolean(sid);
    });
    assert.ok(sid);
    const tokenFile = path.join(cwd, 'token');
    const sessionToken = fs.readFileSync(tokenFile, 'utf8');
    assert.ok(sessionToken);

    const login = await fetch(`${origin}/login`, {method: 'POST', redirect: 'manual',
      headers: {'Content-Type': 'application/x-www-form-urlencoded'}, body: new URLSearchParams({token: side.token})});
    const cookie = login.headers.get('set-cookie')?.split(';')[0];
    assert.ok(cookie);
    const made = await post('/api/session-actions/@self/request', {action: 'restart'}, {Authorization: `MeshSession ${sessionToken}`});
    assert.equal(made.status, 202, await made.clone().text());
    const {request: action} = await made.json() as {request: {id: string}};
    const claimed = await post(`/api/session-actions/${action.id}/claim`, {tab_nonce: 'd'.repeat(32)}, {Cookie: cookie});
    assert.equal(claimed.status, 200, await claimed.clone().text());
    const {claim_nonce} = await claimed.json() as {claim_nonce: string};

    // Keep an inode reference while the native relaunch unlinks and replaces the stale socket.
    const oldSocket = path.join(cwd, 'initial-wake.sock');
    fs.linkSync(first.socket, oldSocket);
    const decision = await post(`/api/session-actions/${action.id}/decision`, {approve: true, claim_nonce}, {Cookie: cookie});
    assert.equal(decision.status, 200, await decision.clone().text());
    const {request: approved} = await decision.json() as {request: {state: string; result: {id: string} | null}};
    assert.equal(approved.state, 'completed', JSON.stringify(approved));
    assert.equal(approved.result?.id, name);

    const second = await readBinding(1);
    assert.notEqual(second.pid, first.pid);
    assert.equal(second.socket, first.socket);
    assert.ok(fs.lstatSync(second.socket).isSocket());
    assert.notEqual(fs.lstatSync(second.socket).ino, fs.lstatSync(oldSocket).ino, 'the stale socket was replaced');
    const restarted = await listing();
    assert.equal(restarted.nonce, incarnation.nonce, 'the terminal keeps its socket nonce');
    assert.ok(restarted.created > incarnation.created, 'the PTY host advances its operation fence');
    assert.equal(fs.readFileSync(tokenFile, 'utf8'), sessionToken);
    const args = JSON.parse(fs.readFileSync(path.join(cwd, 'launch.json'), 'utf8')) as string[];
    assert.ok(args.includes('--resume'));
    assert.equal(args[args.indexOf('--resume') + 1], sid);
    await waitFor('the native front lists the resumed conversation', 10_000, async () => await conversation() === sid);
  }, () => [
    async () => { await front?.stopServer(); },
    async () => { await serverClosed; },
    async () => {
      if (!front || !hostReady) return;
      const side = front;
      const sessions = await request(side.socket, {op: 'list'}) as {name: string}[];
      await withFixtureCleanup(async () => {}, () => [
        ...sessions.map(session => async () => {
          assert.deepEqual(await request(side.socket, {op: 'kill', name: session.name}), {ok: true});
        }),
        async () => { await waitFor('the restart fixture sessions are reaped', 20_000,
          async () => (await request(side.socket, {op: 'list'}) as unknown[]).length === 0); },
      ]);
    },
    async () => { await front?.stopHost(); },
    async () => { await hostClosed; },
    async () => { await front?.endSessions(); },
    () => { if (front) removeScratch(front.where.scratch); },
    () => { removeScratch(bin); },
  ]);
});
