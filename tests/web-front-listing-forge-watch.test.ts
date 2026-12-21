// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The native listing (mesh-web's own body, no backend behind it) carries the pending forge watch requests in
// `forgeWatchRequests` and the feature's state in `forgeWatch`: the page opens its approval dialog from them. A
// session's `watch.register` adds one request naming the session, the request URL in its canonical form, its host,
// repository and number; the owner's answer removes it; a request of another session is independent. Forge watch is
// enabled by the private directory <conf>/forge-watch/tokens/; the host used here never resolves (.invalid), so an
// approval's baseline read fails without leaving the machine. Fixture: tests/web-front-production-lib.ts.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {waitFor} from './ptyhost-wire-lib.ts';
import {production} from './web-front-production-lib.ts';

type Identity = {id: string; created: number; agent: string};
type Request = {id: string; state: string; recipient: Identity; request: string; host: string; repository: string;
  number: number; created: number};
type Listing = {forgeWatchRequests: Request[]; forgeWatch: {enabled: boolean; autoApprove: boolean; startupNotice?: string}};

const HOST = 'forge.invalid';
const PULL = `https://${HOST}/example/project/pull/42`;

test('forge watch initializes an empty credential store and reports unsafe stores to the owner', {timeout: 180_000}, async () => {
  const lab = await production('forge-watch-startup-', {
    beforeServer: async where => { where.env.MESH_SESSIONS_WAIT = '0'; },
  });
  try {
    const expectNotice = async (startupNotice: string) => {
      const owner = await lab.send('GET', '/api/sessions?since=0', 'bearer');
      assert.equal(owner.status, 200);
      assert.deepEqual((JSON.parse(owner.body) as Listing).forgeWatch,
        {enabled: false, autoApprove: false, startupNotice});
    };
    const forgeConfig = path.join(lab.where.confDir, 'forge-watch');
    const tokens = path.join(forgeConfig, 'tokens');
    const owner = await lab.send('GET', '/api/sessions?since=0', 'bearer');
    assert.equal(owner.status, 200);
    assert.equal((JSON.parse(owner.body) as Listing).forgeWatch.enabled, true);
    assert.equal(fs.statSync(tokens).mode & 0o777, 0o700);
    const configuration = await lab.send('GET', '/api/forge-watch/configuration', 'cookie-origin');
    assert.equal(configuration.status, 200);
    assert.deepEqual(JSON.parse(configuration.body).accounts, []);
    const session = await lab.send('GET', '/api/sessions', 'cx1');
    assert.equal(session.status, 401);
    assert.doesNotMatch(session.body, /credentials-missing/);

    await lab.side.stopServer();
    fs.chmodSync(tokens, 0o770);
    await lab.restartServer();
    await expectNotice('credentials-directory');

    await lab.side.stopServer();
    fs.chmodSync(tokens, 0o700);
    const database = path.join(forgeConfig, 'watch.sqlite3');
    fs.unlinkSync(database);
    fs.mkdirSync(database, {mode: 0o700});
    await lab.restartServer();
    await expectNotice('startup-failed');
  } finally {
    await lab.cleanup();
  }
});

test('the native listing lists the pending forge watch requests', {timeout: 180_000}, async () => {
  const lab = await production('forge-watch-', {
    beforeServer: async where => {
      // the first start is without auto-approve, whatever the developer's environment says
      delete where.env.MESH_FORGE_WATCH_AUTO_APPROVE;
      const tokens = path.join(where.confDir, 'forge-watch', 'tokens');
      fs.mkdirSync(tokens, {recursive: true, mode: 0o700});
      fs.chmodSync(path.dirname(tokens), 0o700);
      fs.writeFileSync(path.join(tokens, HOST), 'fixture\n', {mode: 0o600});
    },
  });
  try {
    const listing = async (): Promise<Listing> => {
      const answer = await lab.send('GET', '/api/sessions', 'bearer');
      assert.equal(answer.status, 200, answer.body);
      return JSON.parse(answer.body) as Listing;
    };
    const requests = async (count: number): Promise<Request[]> => {
      let last: Request[] = [];
      await waitFor(`${count} forge watch requests listed`, 15000, async () => {
        last = (await listing()).forgeWatchRequests;
        return last.length === count;
      });
      return last;
    };
    const register = (session: string, request: string) =>
      lab.send('POST', '/api/forge-watch/@self', session, JSON.stringify({op: 'register', request}));
    const decide = (id: string, decision: string) =>
      lab.send('POST', `/api/forge-watch/requests/${id}/decision`, 'cookie-origin', JSON.stringify({decision}));

    const first = await listing();
    assert.deepEqual(first.forgeWatch, {enabled: true, autoApprove: false}, 'enabled by tokens/, no auto-approve');
    assert.deepEqual(first.forgeWatchRequests, [], 'nothing pending at first');

    const asked = await register('cx1', `https://Forge.Invalid/example/project/pull/42/`);
    assert.equal(asked.status, 202, asked.body);
    const id = (JSON.parse(asked.body) as {pending: {id: string}}).pending.id;
    assert.match(id, /^[0-9a-f]{32}$/);
    const unconfigured = await register('cx1', 'https://gitlab.invalid/group/project/-/merge_requests/1');
    assert.equal(unconfigured.status, 409, unconfigured.body);

    const [pending] = await requests(1);
    assert.equal(pending!.id, id);
    assert.equal(pending!.state, 'pending');
    assert.equal(pending!.recipient.id, 'cx1');
    assert.equal(pending!.recipient.agent, 'codex');
    assert.equal(typeof pending!.recipient.created, 'number');
    assert.equal(pending!.request, PULL, 'the canonical form of the URL');
    assert.equal(pending!.host, HOST);
    assert.equal(pending!.repository, 'example/project');
    assert.equal(pending!.number, 42);
    assert.equal(typeof pending!.created, 'number');

    const other = await register('cx2', PULL);
    assert.equal(other.status, 202, other.body);
    const otherId = (JSON.parse(other.body) as {pending: {id: string}}).pending.id;
    assert.notEqual(otherId, id, 'another session asks independently');
    const both = await requests(2);
    assert.deepEqual(both.map(r => r.recipient.id).sort(), ['cx1', 'cx2']);

    const refused = await decide(otherId, 'no');
    assert.equal(refused.status, 200, refused.body);
    assert.equal((await decide(otherId, 'yes')).status, 404, 'answered once');
    assert.deepEqual((await requests(1)).map(r => r.id), [id], 'a refused request leaves the listing');

    const approved = await decide(id, 'yes');
    assert.equal(approved.status, 200, approved.body);
    assert.deepEqual(await requests(0), [], 'an approved request leaves the listing');

    // the operator turns auto-approve on: read at the next start
    await lab.side.stopServer();
    lab.where.env.MESH_FORGE_WATCH_AUTO_APPROVE = '*';
    await lab.restartServer();
    await waitFor('auto-approve listed', 15000, async () => (await listing()).forgeWatch.autoApprove);
    assert.deepEqual((await listing()).forgeWatch, {enabled: true, autoApprove: true});
  } finally {
    await lab.cleanup();
  }
});

test('a named account policy updates the automatic-watch listing and survives restart', {timeout: 180_000}, async () => {
  const lab = await production('forge-watch-policy-', {
    beforeServer: async where => {
      delete where.env.MESH_FORGE_WATCH_AUTO_APPROVE;
      const config = path.join(where.confDir, 'forge-watch');
      const account = path.join(config, 'tokens', '@work');
      fs.mkdirSync(account, {recursive: true, mode: 0o700});
      fs.writeFileSync(path.join(account, 'github.com'), 'fixture\n', {mode: 0o600});
    },
  });
  try {
    const expect = async (automatic: boolean) => {
      await waitFor(`automatic watch indication is ${automatic}`, 10000, async () => {
        const response = await lab.send('GET', '/api/sessions?since=0', 'bearer');
        assert.equal(response.status, 200);
        const {forgeWatch} = JSON.parse(response.body) as Listing;
        return forgeWatch.enabled && forgeWatch.autoApprove === automatic;
      });
    };
    const set = async (automatic: boolean) => {
      const response = await lab.send('POST', '/api/forge-watch/accounts/policy', 'cookie-origin',
        JSON.stringify({host: 'github.com', account: 'work', automatic}));
      assert.equal(response.status, 200, response.body);
      assert.deepEqual(JSON.parse(response.body), {ok: true});
    };
    await expect(false);
    await set(true);
    await expect(true);
    await lab.side.stopServer();
    await lab.restartServer();
    await expect(true);
    await set(false);
    await expect(false);
    await lab.side.stopServer();
    await lab.restartServer();
    await expect(false);
  } finally { await lab.cleanup(); }
});
