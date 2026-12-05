// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The native listing (mesh-web's own body, no server.py behind it) carries the pending agent-message approval
// requests in `agentMailConsent`, as server.py's _read_extras does: the page opens its approval prompt from that
// field. A message from one session to another leaves the field with one request naming both, and the owner's
// answer empties it again. Fixture: tests/web-front-production-lib.ts.
import assert from 'node:assert/strict';
import test from 'node:test';
import {production} from './web-front-production-lib.ts';

type Identity = {id: string; created: number; agent: string};

test('the native listing lists the pending agent-message approval requests', {timeout: 180_000}, async () => {
  const lab = await production('mail-consent-');
  try {
    const consent = async (): Promise<{id: string; message_id: string; source: Identity; target: Identity}[]> => {
      const listing = await lab.send('GET', '/api/sessions', 'bearer');
      assert.equal(listing.status, 200, listing.body);
      return (JSON.parse(listing.body) as {agentMailConsent: never[]}).agentMailConsent;
    };
    assert.deepEqual(await consent(), [], 'nothing pending at first');

    const peers = await lab.send('GET', '/api/agent-mail/@self/peers', 'cx1');
    assert.equal(peers.status, 200, peers.body);
    const target = (JSON.parse(peers.body) as {peers: Identity[]}).peers.find(p => p.id === 'cx2');
    assert.ok(target, `cx2 is a peer: ${peers.body}`);
    const sent = await lab.send('POST', '/api/agent-mail/@self/send', 'cx1',
      JSON.stringify({target: target.id, target_created: target.created, kind: 'message', text: 'hello'}));
    assert.equal(sent.status, 200, sent.body);
    const receipt = (JSON.parse(sent.body) as {receipt: {id: string}}).receipt;

    const pending = await consent();
    assert.equal(pending.length, 1, 'one approval request is listed');
    assert.equal(pending[0]!.message_id, receipt.id);
    assert.equal(pending[0]!.source.id, 'cx1');
    assert.equal(pending[0]!.target.id, 'cx2');

    const decided = await lab.send('POST', `/api/agent-mail/consent/${pending[0]!.id}/decision`, 'cookie-origin',
      JSON.stringify({decision: 'yes'}));
    assert.equal(decided.status, 200, decided.body);
    assert.deepEqual(await consent(), [], 'an answered request leaves the listing');
  } finally {
    await lab.cleanup();
  }
});
