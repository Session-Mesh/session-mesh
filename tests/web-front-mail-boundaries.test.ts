// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {listenerReady, removeScratch, REPO, runServer, scratchHome, stopServer} from './mesh-server-lib.ts';
import {nativeProbe} from './native-probe.ts';
import {fakePtyHost, sleep} from './web-front-lib.ts';

const wakeFront = nativeProbe('MESH_FRONT_WAKE_WEB');

function session(name: string, agent: string, created: number, tag: string) {
  return {name, created, activity: created, cwd: '/tmp', pid: 4242, attached: 0,
    meta: {agent, nonce: tag.repeat(32)}};
}

function sessionHeader(master: string, {name, meta: {nonce}}: ReturnType<typeof session>): string {
  const key = crypto.createHmac('sha256', master).update('session-mesh/session-token/v1').digest();
  const mac = crypto.createHmac('sha256', key).update(['ms1', name, nonce].join('\0')).digest('hex');
  return 'MeshSession ' + ['ms1', name, nonce, mac].join('.');
}

// mesh-web itself (the harness's server), and the test server with the wake group alone (MESH_FRONT_WAKE_WEB)
for (const server of ['mesh-web', 'wake front']) {
  test(server + ' preserves agent-mail consent, credential and incarnation boundaries', {timeout: 30_000}, async () => {
    const where = await scratchHome('mail-reg-');
    const master = crypto.randomBytes(32).toString('hex');
    const sender = session('sender', 'claude', 1_700_000_000, 'a');
    const recipient = session('recipient', 'pi', 1_700_000_001, 'b');
    let live = [sender, recipient];
    let child: ReturnType<typeof spawn> | undefined;
    let host: Awaited<ReturnType<typeof fakePtyHost>> | undefined;
    try {
      fs.mkdirSync(where.confDir, {recursive: true, mode: 0o700});
      fs.writeFileSync(path.join(where.confDir, 'token'), master + '\n', {mode: 0o600});
      fs.writeFileSync(path.join(where.confDir, 'cookie-generation'), '0\n', {mode: 0o600});
      host = await fakePtyHost(path.join(where.env.XDG_RUNTIME_DIR!, 'session-mesh', 'ptyhost.sock'), () => live);
      if (server === 'mesh-web') {
        const started = await runServer(where);
        child = started.child;
        assert.equal(started.result.listened, true, started.result.output);
      } else {
        child = spawn(wakeFront, [path.join(REPO, 'static')], {env: where.env, stdio: ['ignore', 'pipe', 'pipe']});
        let output = '';
        child.stdout?.on('data', data => { output += data; });
        child.stderr?.on('data', data => { output += data; });
        let ready = false;
        for (let attempt = 0; attempt < 200 && child.exitCode === null; attempt += 1) {
          if (await listenerReady(child, where.port)) {
            ready = true;
            break;
          }
          await sleep(25);
        }
        assert.equal(ready, true, output);
      }

      const owner = {cookie: 'mesh_auth=' + crypto.createHmac('sha256', master).update('session-mesh').digest('hex')};
      const source = {authorization: sessionHeader(master, sender)};
      const target = {authorization: sessionHeader(master, recipient)};
      const call = async (route: string, auth: HeadersInit, status: number, body?: object): Promise<string> => {
        const headers = new Headers(auth);
        if (body !== undefined) headers.set('content-type', 'application/json');
        const result = await fetch('http://127.0.0.1:' + where.port + '/api/agent-mail' + route, {
          method: body === undefined ? 'GET' : 'POST',
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        const text = await result.text();
        assert.equal(result.status, status, route + ': ' + text);
        return text;
      };
      const send = async (text: string, kind: 'message' | 'task' = 'message'): Promise<string> =>
        JSON.parse(await call('/@self/send', source, 200,
          {target: recipient.name, target_created: recipient.created, kind, text})).receipt.id;
      const read = async (message_id: string, status: number) =>
        JSON.parse(await call('/@self/read', target, status, {message_id}));
      const decision = (id: string) => '/consent/' + id + '/decision';

      await call('/@self/inbox', owner, 401);
      await call('/@self/reply', target, 400, {message_id: 'not-an-id', kind: 'message', text: 'reply'});
      await call('/@self/ack', target, 400, {message_ids: ['not-an-id']});
      await call('/consent/revoke', owner, 400, {policy_id: 'not-an-id'});

      const refused = await send('never reveal', 'task');
      const {pending} = await read(refused, 202);
      assert.equal(pending.message_id, refused);

      // The pending message is on disk and still waiting for consent, so no wake can claim it.
      const mailbox = path.join(where.confDir, 'agent-mail.json');
      const before = fs.readFileSync(mailbox);
      live = [];
      assert.deepEqual(JSON.parse(await call('/overview', owner, 200)), {sessions: []});
      assert.ok(fs.readFileSync(mailbox).equals(before), 'empty inventory preserves the mailbox bytes');
      live = [sender, recipient];

      await call(decision(pending.id), target, 401, {decision: 'yes'});
      const rejected = await call(decision(pending.id), owner, 200, {decision: 'no'});
      assert.doesNotMatch(rejected, /never reveal/);
      assert.deepEqual(JSON.parse(await call('/@self/inbox', target, 200)), {messages: []});

      const first = await send('policy origin');
      const ask = await read(first, 202);
      const {consent: {policy}} = JSON.parse(await call(decision(ask.pending.id), owner, 200, {decision: 'always'}));
      const overview = await call('/overview', owner, 200);
      const {sessions} = JSON.parse(overview);
      assert.doesNotMatch(overview, /policy origin/);
      assert.equal(sessions.find(row => row.identity.id === sender.name).outbox_count, 1);
      assert.equal(sessions.find(row => row.identity.id === recipient.name).inbox_count, 1);
      for (const row of sessions) assert.deepEqual(row.always, [policy]);

      const second = await send('read under policy');
      assert.equal((await read(second, 200)).message.text, 'read under policy');
      await call('/consent/revoke', owner, 200, {policy_id: policy.id});
      assert.equal((await read(second, 202)).pending.message_id, second);

      const replacement = session(recipient.name, 'pi', recipient.created + 1, 'c');
      live = [sender, replacement];
      const outgoing = {target: recipient.name, kind: 'message', text: 'new incarnation'};
      await call('/@self/send', source, 404, {...outgoing, target_created: recipient.created});
      const {receipt} = JSON.parse(await call('/@self/send', source, 200, {...outgoing, target_created: replacement.created}));
      assert.equal(receipt.target.created, replacement.created);
    } finally {
      if (child) await stopServer(child);
      host?.close();
      removeScratch(where.scratch);
    }
  });
}
