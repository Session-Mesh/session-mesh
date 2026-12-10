// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Agent mail across a restoration (POST /api/restore), on a real mesh-web and a real PTY host (restore-exact-lib.ts):
// the mail of the offered incarnation (its messages, wakes, consent requests and permanent permissions) moves to the
// restored one, while unrelated identities and another incarnation with the same name are not remapped; a transfer
// that fails keeps the mail for the old identity and the offer; an exact restore whose transfer failed completes on
// its retry. The store's own rules (pruning, the hold, the merge of permissions) are the vectors of
// ocaml/agent_mail/test; the route's reactions to a stubbed transfer are the vectors of ocaml/g7b/test (restore.json).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {describe, test} from 'node:test';
import {ALPHA_CREATED, Lab, type LabOptions} from './restore-exact-lib.ts';
import {waitFor} from './ptyhost-wire-lib.ts';

type Identity = {id: string; created: number; agent: string};
const ident = (id: string, created: number, agent = 'claude'): Identity => ({id, created, agent});
const OLD = ident('alpha', ALPHA_CREATED);
const BOB = ident('bob', 3);
const CAROL = ident('carol', 7);
const OTHER = ident('alpha', ALPHA_CREATED - 100);   // the same name, another incarnation: not the offered one
const id32 = (c: string) => c.repeat(32);

function message(n: number, source: Identity, target: Identity) {
  return {id: String(n).repeat(32), conversation_id: id32('b'), source, target, kind: 'message', text: `hello ${n}`,
    created: 4, seq: n};
}

/** Mail for the offered incarnation (a message, its wake, its consent request, a permission it gave), for another
 *  identity and for another incarnation of the same name. */
function seedMail(confDir: string): void {
  fs.writeFileSync(path.join(confDir, 'agent-mail.json'), JSON.stringify({version: 4, next_seq: 4,
    // Keep every message addressed to the offered incarnation so restore transfers it. The two
    // unrelated identities are senders: unlike stale unrelated recipients, they are not subject
    // to the startup listing's pruning rule, so this fixture tests transfer mapping deterministically.
    messages: [message(1, BOB, OLD), message(2, CAROL, OLD), message(3, OTHER, OLD)],
    wakes: [{notification_id: id32('c'), target: OLD, from_seq: 1, through_seq: 1, count: 1, seqs: [1], state: 'pending'}],
    consent_requests: [{id: id32('d'), message_id: message(1, BOB, OLD).id, source: BOB, target: OLD, created: 5, state: 'granted'}],
    always_policies: [{id: id32('e'), source: OLD, target: BOB, created: 6}]}), {mode: 0o600});
}

type Stored = {messages: {id: string; source: Identity; target: Identity}[]; wakes: {target: Identity}[];
  consent_requests: {target: Identity}[]; always_policies: {source: Identity}[]};
function stored(lab: Lab): Stored {
  return JSON.parse(fs.readFileSync(path.join(lab.mesh.confDir, 'agent-mail.json'), 'utf8')) as Stored;
}
const targetOf = (lab: Lab, n: number) => stored(lab).messages.find(m => m.id === String(n).repeat(32))!.target;
const sourceOf = (lab: Lab, n: number) => stored(lab).messages.find(m => m.id === String(n).repeat(32))!.source;

/** The identity of the live session `name`, as the PTY host lists it. */
async function liveIdentity(lab: Lab, name: string): Promise<Identity> {
  const live = (await lab.listed()).filter(s => s.name === name);
  assert.equal(live.length, 1, `one live ${name}`);
  return ident(name, live[0]!.created);
}

/** While on, the lock of the mail store cannot be opened: every operation of the store fails (a storage error) and
 *  leaves the mail file as it is; nothing else is touched. (An unreadable mail file would be set aside as corrupt.) */
function blockMail(lab: Lab, on: boolean): void {
  const lock = path.join(lab.mesh.confDir, 'agent-mail.json.lock');
  if (on) fs.closeSync(fs.openSync(lock, 'a', 0o600));
  fs.chmodSync(lock, on ? 0o000 : 0o600);
}

async function withMailLab(body: (lab: Lab) => Promise<void>, options: LabOptions = {}): Promise<void> {
  const lab = await Lab.start({...options, prepare: (home, confDir) => { seedMail(confDir); options.prepare?.(home, confDir); }});
  try { await body(lab); } finally {
    try { blockMail(lab, false); } catch { /* already removed */ }
    await lab.stop();
  }
}

const TIMEOUT = {timeout: 120_000};
// root opens a mode-000 lock: the failure cannot be caused that way
const UNPRIVILEGED = {...TIMEOUT, skip: process.getuid?.() === 0 ? 'requires an unprivileged user to exercise EACCES' : false};

describe('the restored session receives the mail of its old incarnation', () => {
  for (const mode of ['page', 'exact'] as const) {
    test(`${mode} restore: messages, wakes, consents and permissions move; other identities and incarnations keep theirs`, TIMEOUT,
      () => withMailLab(async lab => {
        const answer = mode === 'page' ? await lab.post({names: ['alpha']}) : await lab.exact(lab.offers.alpha);
        assert.equal(answer.status, 200, answer.text);
        const result = mode === 'page' ? answer.json.results.alpha : answer.json;
        const fresh = await liveIdentity(lab, 'alpha');
        assert.notEqual(fresh.created, ALPHA_CREATED, 'a new incarnation');
        if (mode === 'page') assert.deepEqual(result, {ok: true, id: 'alpha', resumed: true});
        else assert.deepEqual([result.ok, result.guarded, result.created], [true, true, fresh.created], answer.text);
        const state = stored(lab);
        assert.deepEqual(targetOf(lab, 1), fresh);
        assert.deepEqual(targetOf(lab, 2), fresh);
        assert.deepEqual(sourceOf(lab, 2), CAROL, 'the unrelated identity is not remapped');
        assert.deepEqual(targetOf(lab, 3), fresh);
        assert.deepEqual(sourceOf(lab, 3), OTHER, 'another incarnation of the name is not remapped');
        assert.deepEqual(state.wakes.map(w => w.target), [fresh]);
        assert.deepEqual(state.consent_requests.map(r => r.target), [fresh]);
        assert.deepEqual(state.always_policies.map(p => p.source), [fresh]);
        assert.deepEqual(lab.snapshotLost().map(e => e.name), ['bravo'], 'the offer ends');
      }));
  }

  test('a restore under another name says so and carries the mail to that name', TIMEOUT, () => withMailLab(async lab => {
    await lab.newShell('alpha');   // the name is taken by another session
    const answer = await lab.post({names: ['alpha']});
    assert.equal(answer.status, 200, answer.text);
    const result = answer.json.results.alpha as {ok: boolean; id: string; warnings: string[]};
    assert.equal(result.ok, true, answer.text);
    assert.notEqual(result.id, 'alpha');
    assert.deepEqual(result.warnings, [`restored under another name: ${result.id}`]);
    assert.deepEqual(targetOf(lab, 1), await liveIdentity(lab, result.id), 'the exact mapping, despite the new name');
  }));

  test('mail found after the retention ended is still carried, with no warning', TIMEOUT, () => withMailLab(async lab => {
    const answer = await lab.post({names: ['alpha']});
    assert.equal(answer.status, 200, answer.text);
    assert.deepEqual(answer.json.results.alpha, {ok: true, id: 'alpha', resumed: true});
    assert.deepEqual(targetOf(lab, 1), await liveIdentity(lab, 'alpha'));
  }, {alphaExtra: {lost_at: Date.now() / 1000 - 2 * 86400}}));
});

describe('a transfer that fails keeps the mail for the old identity', () => {
  test('page restore: the session exists, a warning says the mail stayed, the offer is kept', UNPRIVILEGED, () => withMailLab(async lab => {
    blockMail(lab, true);
    const answer = await lab.post({names: ['alpha']});
    blockMail(lab, false);
    assert.equal(answer.status, 200, answer.text);
    assert.deepEqual(answer.json.results.alpha,
      {ok: true, id: 'alpha', resumed: true, warnings: ['agent mail not transferred (kept for the old identity)']});
    await liveIdentity(lab, 'alpha');
    assert.deepEqual(targetOf(lab, 1), OLD);
    assert.deepEqual(lab.snapshotLost().map(e => e.name).sort(), ['alpha', 'bravo'], 'the offer stays');
  }));

  test('exact restore: completion-failed with the intent kept; the retry completes it without a second session', UNPRIVILEGED,
    () => withMailLab(async lab => {
      blockMail(lab, true);
      const first = await lab.exact(lab.offers.alpha);
      blockMail(lab, false);
      assert.equal(first.status, 200, first.text);
      assert.deepEqual([first.json.ok, first.json.code, first.json.phase, first.json.id],
        [false, 'completion-failed', 'created', 'alpha'], first.text);
      const kept = lab.snapshotLost().find(e => e.name === 'alpha');
      assert.ok(kept, 'the offer stays');
      assert.match(kept.restoring?.nonce, /^[0-9a-f]{32}$/, 'the intent stays');
      assert.deepEqual(targetOf(lab, 1), OLD, 'the mail waits for the old identity');
      const second = await lab.exact(lab.offers.alpha);
      assert.equal(second.json?.ok, true, second.text);
      const fresh = await liveIdentity(lab, 'alpha');
      assert.deepEqual(targetOf(lab, 1), fresh);
      assert.deepEqual(stored(lab).wakes.map(w => w.target), [fresh]);
      assert.deepEqual(lab.snapshotLost().map(e => e.name), ['bravo']);
      await waitFor('the fake agent started', 10000, () => lab.starts() >= 1);
      assert.equal(lab.starts(), 1, 'the retry created no second session');
    }));
});
