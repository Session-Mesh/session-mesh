// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Agent mail across a restoration (POST /api/restore), on a real mesh-web and a real PTY host (restore-exact-lib.ts):
// the mail of the offered incarnation (its messages, wakes, consent requests and permanent permissions) moves to the
// restored one, while unrelated identities and another incarnation with the same name are not remapped; a transfer
// that fails keeps the mail for the old identity and the offer; an exact restore whose transfer failed completes on
// its retry. The store's own rules (pruning, the hold, the merge of permissions) are the vectors of
// ocaml/agent_mail/test; the route's reactions to a stubbed transfer are the vectors of ocaml/g7b/test (restore.json).
import assert from 'node:assert/strict';
import {createHash, createHmac} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {describe, test} from 'node:test';
import {ALPHA_CREATED, Lab, SID, writeClaudeTranscript, type LabOptions} from './restore-exact-lib.ts';
import {request, waitFor} from './ptyhost-wire-lib.ts';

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
  test('a bound watch remains protected when the target disappears before completion', UNPRIVILEGED,
    () => withMailLab(async lab => {
      await seedWatch(lab);
      blockMail(lab, true);
      const first = await lab.post({names: ['alpha']});
      blockMail(lab, false);
      assert.equal(first.status, 200, first.text + '\n' + lab.mesh.output());
      const result = first.json.results.alpha;
      assert.equal(result.ok, true, first.text);
      assert.ok(result.warnings.includes('agent mail not transferred (kept for the old identity)'));
      const fresh = await liveIdentity(lab, result.id);
      assertWatch(lab, fresh);
      const marker = lab.snapshotLost().find(row => row.name === 'alpha')?.restoring;
      assert.equal(marker?.target_name, result.id);
      assert.equal(marker?.created, fresh.created);
      await lab.restartHost();
      const retry = await lab.post({names: ['alpha']});
      assert.notEqual(retry.json?.results?.alpha?.ok, true, retry.text);
      assert.deepEqual(await lab.listed(), []);
      assert.ok(lab.snapshotLost().some(row => row.name === 'alpha'));
      assertWatch(lab, fresh);
      const discard = await fetch(`${lab.mesh.base}/api/restore/discard`, {method: 'POST',
        headers: {Authorization: `Bearer ${lab.mesh.token()}`, Origin: lab.mesh.base, 'Content-Type': 'application/json'},
        body: JSON.stringify({names: ['alpha']})});
      assert.equal(discard.status, 200, await discard.text());
      assert.ok(!lab.snapshotLost().some(row => row.name === 'alpha'));
    }));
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

const BINDING = 'https://github.com/example/project/pull/42';
const GRANT = id32('a');
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const recipientKey = (recipient: Identity) => digest([recipient.id, recipient.created, recipient.agent]);
const WATCH = digest([recipientKey(OLD), BINDING, GRANT]);
const NOTICE = digest([WATCH, 'new-comment']);
const watchDb = (lab: Lab) => path.join(lab.mesh.confDir, 'forge-watch', 'watch.sqlite3');

function withWatchDb<T>(lab: Lab, f: (database: DatabaseSync) => T): T {
  const db = new DatabaseSync(watchDb(lab));
  try {
    db.exec('PRAGMA busy_timeout=1000');
    return f(db);
  } finally { db.close(); }
}

// The web process has already created its private store. Seed the durable state
// of the absent incarnation, without sending any request to a real forge.
async function seedWatch(lab: Lab): Promise<void> {
  assert.equal((await lab.sessionsJson()).status, 200);
  withWatchDb(lab, db => {
    db.exec('BEGIN IMMEDIATE');
    db.prepare(`INSERT INTO grants(id,recipient,recipient_key,binding,state,created,decided,request_id,activation)
      VALUES(?,?,?,?, 'granted',1,2,?,1)`).run(GRANT, JSON.stringify(OLD), recipientKey(OLD), BINDING, GRANT);
    db.prepare(`INSERT INTO watches(id,active,recipient,recipient_key,binding,notice_consent,grant_id,activation,next_poll)
      VALUES(?,1,?,?,?,1,?,1,?)`).run(WATCH, JSON.stringify(OLD), recipientKey(OLD), BINDING, GRANT, Date.now() / 1000 + 3600);
    db.prepare('INSERT INTO events(watch,key,message,state) VALUES(?,?,?,?)').run(WATCH, 'baseline', 'Existing comment', 3);
    db.prepare('INSERT INTO events(watch,key,message,state) VALUES(?,?,?,?)').run(WATCH, 'new-comment', 'New comment', 2);
    db.prepare('INSERT INTO notices(id,watch,key) VALUES(?,?,?)').run(NOTICE, WATCH, 'new-comment');
    db.exec('COMMIT');
  });
}

function blockWatchTransfer(lab: Lab, on: boolean): void {
  withWatchDb(lab, db => db.exec(on
    ? `CREATE TRIGGER fail_transfer BEFORE UPDATE OF recipient ON grants
       BEGIN SELECT RAISE(ABORT, 'fixture transfer failure'); END`
    : 'DROP TRIGGER fail_transfer'));
}

function assertWatch(lab: Lab, recipient: Identity): void {
  withWatchDb(lab, db => {
    const grant = db.prepare('SELECT recipient,recipient_key,state FROM grants WHERE id=?').get(GRANT)!;
    assert.deepEqual(JSON.parse(grant.recipient as string), recipient);
    assert.equal(grant.state, 'granted');
    const watch = db.prepare('SELECT recipient,recipient_key,active,notice_consent FROM watches WHERE id=?').get(WATCH)!;
    assert.deepEqual(JSON.parse(watch.recipient as string), recipient);
    assert.equal(watch.recipient_key, grant.recipient_key);
    assert.equal(watch.active, 1);
    assert.equal(watch.notice_consent, 1);
    assert.deepEqual(db.prepare('SELECT key,state FROM events WHERE watch=? ORDER BY key').all(WATCH).map(r => [r.key, r.state]),
      [['baseline', 3], ['new-comment', 2]]);
    assert.deepEqual(db.prepare('SELECT id,acknowledged FROM notices WHERE watch=?').all(WATCH).map(r => [r.id, r.acknowledged]),
      [[NOTICE, 0]]);
  });
}

async function watchRows(lab: Lab, recipient: Identity): Promise<{url: string}[]> {
  const cookie = createHmac('sha256', lab.mesh.token()).update('session-mesh').digest('hex');
  const url = `${lab.mesh.base}/api/session-info?session=${encodeURIComponent(recipient.id)}&created=${recipient.created}`;
  const response = await fetch(url, {headers: {Cookie: `mesh_auth=${cookie}`}});
  assert.equal(response.status, 200, await response.clone().text());
  return (await response.json()).rows;
}

describe('the restored session keeps its forge watches', () => {
  for (const corruption of ['wrong agent', 'duplicate name'] as const)
    test(`guarded restore refuses ${corruption} before all handoffs`, TIMEOUT, async () => {
      let launched = false, corrupted = false, active: Lab | undefined;
      await withMailLab(async lab => {
        active = lab;
        await seedWatch(lab);
        const artifacts = path.join(lab.mesh.confDir, 'session-artifacts.json');
        const beforeArtifacts = fs.readFileSync(artifacts, 'utf8');
        const boardFile = path.join(lab.mesh.confDir, 'board.json');
        const beforeBoard = fs.existsSync(boardFile) ? fs.readFileSync(boardFile, 'utf8') : null;
        const answer = await lab.exact(lab.offers.alpha);
        assert.equal(corrupted, true);
        assert.equal(answer.json.code, 'restore-interrupted', answer.text);
        const marker = lab.snapshotLost().find(row => row.name === 'alpha')?.restoring;
        assert.ok(marker?.nonce);
        assert.equal(marker?.created, undefined);
        assert.equal(marker?.target_name, undefined);
        assertWatch(lab, OLD);
        assert.deepEqual(targetOf(lab, 1), OLD);
        assert.equal(fs.readFileSync(artifacts, 'utf8'), beforeArtifacts);
        assert.equal(fs.existsSync(boardFile) ? fs.readFileSync(boardFile, 'utf8') : null, beforeBoard);
        const organization = JSON.parse(fs.readFileSync(path.join(lab.mesh.confDir, 'mesh.json'), 'utf8'));
        assert.equal(organization.sessions.alpha, undefined);
      }, {alphaExtra: {org: {label: 'Original', folder: 'First', rank: 0}}, prepare: (_home, conf) => {
        const reference = {connector: 'notes', id: 'fixture', kind: 'note', title: 'Fixture',
          url: 'https://example.invalid/s/fixture', availability: 'observed-present', created_at: 1, updated_at: 1};
        fs.writeFileSync(path.join(conf, 'session-artifacts.json'), JSON.stringify({version: 1,
          sessions: [{session: {name: 'alpha', created: ALPHA_CREATED}, references: [reference]}]}));
        fs.writeFileSync(path.join(conf, 'mesh.json'), JSON.stringify({folders: ['First'], sessions: {}, order: []}));
      }, intercept: req => {
        if (req.op === 'new') launched = true;
        if (req.op !== 'list' || !launched || corrupted || !active) return;
        corrupted = true;
        const socket = path.join(active.mesh.home, 'run/real/session-mesh/ptyhost.sock');
        return {replyAfter: request(socket, {op: 'list'}).then((value: any) => {
          const rows = value as any[];
          if (corruption === 'wrong agent') rows[0].meta.known_agent = 'codex';
          else rows.push({...rows[0], meta: {...rows[0].meta, nonce: id32('9')}});
          return rows;
        })};
      }});
    });
  for (const contents of ['{broken', '[{}]']) test('malformed restore intents report storage failure without erasing offers: ' + contents, TIMEOUT,
    () => withMailLab(async lab => {
      const intents = path.join(lab.mesh.confDir, 'sessions-ordinary-intents.json');
      fs.writeFileSync(intents, contents, {mode: 0o600});
      const first = await lab.post({names: ['alpha']});
      assert.equal(first.status, 503, first.text);
      assert.match(first.text, /Restore storage is unreadable/);
      assert.ok(lab.snapshotLost().some(row => row.name === 'alpha'));
      assert.deepEqual(await lab.listed(), []);
      fs.rmSync(intents);
      const retry = await lab.post({names: ['alpha']});
      assert.equal(retry.json.results.alpha.ok, true, retry.text);
    }));
  test('unreadable restore intents report storage failure without erasing offers', UNPRIVILEGED,
    () => withMailLab(async lab => {
      const intents = path.join(lab.mesh.confDir, 'sessions-ordinary-intents.json');
      fs.writeFileSync(intents, '[]', {mode: 0o000});
      fs.chmodSync(intents, 0o000);
      try {
        const answer = await lab.post({names: ['alpha']});
        assert.equal(answer.status, 503, answer.text);
        assert.match(answer.text, /Restore storage is unreadable/);
        assert.ok(lab.snapshotLost().some(row => row.name === 'alpha'));
        assert.deepEqual(await lab.listed(), []);
      } finally { fs.chmodSync(intents, 0o600); }
    }));
  test('an unreadable snapshot is not replaced by a listing', UNPRIVILEGED,
    () => withMailLab(async lab => {
      const file = path.join(lab.mesh.confDir, 'sessions-snapshot.json');
      const before = fs.readFileSync(file, 'utf8');
      const registry = path.join(lab.mesh.confDir, 'session-identities.json');
      const beforeRegistry = fs.readFileSync(registry, 'utf8');
      fs.chmodSync(file, 0o000);
      try {
        assert.equal((await lab.sessionsJson()).status, 200);
        const answer = await lab.post({names: ['alpha']});
        assert.equal(answer.status, 503, answer.text);
      } finally { fs.chmodSync(file, 0o600); }
      assert.equal(fs.readFileSync(file, 'utf8'), before);
      assert.equal(fs.readFileSync(registry, 'utf8'), beforeRegistry);
      assert.ok(lab.snapshotLost().some(row => row.name === 'alpha'));
    }, {identities: [{session: {name: 'alpha', created: ALPHA_CREATED, nonce: null}, agent: 'claude', id: SID,
      source: 'observed', evidence: 'observed:pid_metadata', agent_started: null,
      observed_at: 1, generation: 1, state: 'active', holds_open: false}]}));
  test('a malformed snapshot is not replaced by a listing', TIMEOUT,
    () => withMailLab(async lab => {
      const file = path.join(lab.mesh.confDir, 'sessions-snapshot.json');
      fs.writeFileSync(file, '{malformed');
      assert.equal((await lab.sessionsJson()).status, 200);
      assert.equal(fs.readFileSync(file, 'utf8'), '{malformed');
      const answer = await lab.post({names: ['alpha']});
      assert.equal(answer.status, 503, answer.text);
      assert.match(answer.text, /Restore storage is unreadable/);
      assert.equal(fs.readFileSync(file, 'utf8'), '{malformed');
    }));
  test('guarded watch transfer retry preserves later organization edits', UNPRIVILEGED,
    () => withMailLab(async lab => {
      await seedWatch(lab);
      blockWatchTransfer(lab, true);
      const first = await lab.exact(lab.offers.alpha);
      assert.equal(first.json.code, 'completion-failed', first.text);
      let listing = await lab.sessionsJson();
      let session = listing.json.mesh.find((row: {name: string}) => row.name === 'alpha');
      assert.equal(session.label, 'Original');
      assert.equal(session.folder, 'First');
      for (const op of [{op: 'rename', id: 'alpha', label: 'Updated'}, {op: 'move', id: 'alpha', folder: 'Second'}]) {
        const response = await fetch(`${lab.mesh.base}/api/organize`, {method: 'POST',
          headers: {Authorization: `Bearer ${lab.mesh.token()}`, Origin: lab.mesh.base, 'Content-Type': 'application/json'},
          body: JSON.stringify(op)});
        assert.equal(response.status, 200, await response.text());
      }
      blockWatchTransfer(lab, false);
      const retry = await lab.exact(lab.offers.alpha);
      assert.equal(retry.json.ok, true, retry.text);
      listing = await lab.sessionsJson();
      session = listing.json.mesh.find((row: {name: string}) => row.name === 'alpha');
      assert.equal(session.label, 'Updated');
      assert.equal(session.folder, 'Second');
      assertWatch(lab, await liveIdentity(lab, 'alpha'));
    }, {alphaExtra: {org: {label: 'Original', folder: 'First', rank: 0}}, prepare: (_home, conf) => {
      fs.writeFileSync(path.join(conf, 'mesh.json'), JSON.stringify({folders: ['First', 'Second'], sessions: {}, order: []}));
    }}));
  test('a missing conversation keeps its watch-bearing offer until the conversation is available', TIMEOUT,
    () => withMailLab(async lab => {
      await seedWatch(lab);
      fs.rmSync(path.join(lab.mesh.home, '.claude/projects/-home-x', `${SID}.jsonl`));
      const first = await lab.post({names: ['alpha']});
      assert.equal(first.json.results.alpha.ok, false, first.text);
      assert.match(first.json.results.alpha.error, /may have forge watches/);
      assert.deepEqual(await lab.listed(), []);
      assertWatch(lab, OLD);
      assert.ok(lab.snapshotLost().some(e => e.name === 'alpha' && !e.restoring));
      writeClaudeTranscript(lab.mesh.home, SID, lab.offers.alpha.cwd);
      const retry = await lab.post({names: ['alpha']});
      assert.equal(retry.json.results.alpha.ok, true, retry.text);
      assertWatch(lab, await liveIdentity(lab, 'alpha'));
    }));
  test('an unreadable watch store prevents a missing conversation from falling back to a shell', TIMEOUT,
    () => withMailLab(async lab => {
      fs.rmSync(path.join(lab.mesh.home, '.claude/projects/-home-x', `${SID}.jsonl`));
      // The server listens before it creates its watch store: corrupting the file earlier lets that creation overwrite it.
      assert.equal((await lab.sessionsJson()).status, 200);
      const store = path.join(lab.mesh.confDir, 'forge-watch');
      fs.mkdirSync(store, {recursive: true, mode: 0o700});
      fs.writeFileSync(path.join(store, 'watch.sqlite3'), 'not a database', {mode: 0o600});
      const answer = await lab.post({names: ['alpha']});
      assert.equal(answer.json.results.alpha.ok, false, answer.text);
      assert.match(answer.json.results.alpha.error, /may have forge watches/);
      assert.deepEqual(await lab.listed(), []);
      assert.ok(lab.snapshotLost().some(e => e.name === 'alpha' && !e.restoring));
    }));
  test('a bound account refusal remains specific when its conversation has watches', TIMEOUT,
    () => withMailLab(async lab => {
      await seedWatch(lab);
      fs.rmSync(path.join(lab.mesh.home, '.claude/projects/-home-x', `${SID}.jsonl`));
      const answer = await lab.post({names: ['alpha']});
      assert.equal(answer.json.results.alpha.ok, false, answer.text);
      assert.match(answer.json.results.alpha.error, /Bound account conversation unavailable|Account profile context unknown|Account profile context changed/);
      assert.deepEqual(await lab.listed(), []);
      assertWatch(lab, OLD);
    }, {alphaExtra: {account: 'work', account_context_revision: 'a'.repeat(64),
      agent: {type: 'claude', session_id: null, argv: ['claude']}}}));
  for (const mode of ['page', 'exact'] as const) {
    test(`${mode} restoration carries a previously approved watch and its notice history`, TIMEOUT, async () => {
      const lab = await Lab.start();
      try {
        await seedWatch(lab);
        const answer = mode === 'page' ? await lab.post({names: ['alpha']}) : await lab.exact(lab.offers.alpha);
        assert.equal(answer.status, 200, answer.text);
        const result = mode === 'page' ? answer.json.results.alpha : answer.json;
        assert.equal(result.ok, true, answer.text);
        assertWatch(lab, await liveIdentity(lab, 'alpha'));
        const fresh = await liveIdentity(lab, 'alpha');
        await waitFor('watch displayed on the restored incarnation', 5000,
          async () => (await watchRows(lab, fresh)).some(row => row.url === BINDING));
      } finally { await lab.stop(); }
    });
  }

  test('page restoration transfers under the new name and leaves the homonymous shell without a watch', TIMEOUT, async () => {
    const lab = await Lab.start();
    try {
      await seedWatch(lab);
      await lab.newShell('alpha');
      const shell = await liveIdentity(lab, 'alpha');
      const answer = await lab.post({names: ['alpha']});
      const result = answer.json.results.alpha;
      assert.equal(result.ok, true, answer.text);
      assert.notEqual(result.id, 'alpha');
      const fresh = await liveIdentity(lab, result.id);
      assertWatch(lab, fresh);
      assert.equal((await watchRows(lab, shell)).some(row => row.url === BINDING), false);
      await waitFor('watch displayed under the new session name', 5000,
        async () => (await watchRows(lab, fresh)).some(row => row.url === BINDING));
    } finally { await lab.stop(); }
  });

  test('page restoration refuses to transfer if the listed nonce is not the one issued for the launch', TIMEOUT, async () => {
    let lab: Lab;
    let launching = false;
    lab = await Lab.start({intercept: request => {
      if (request.op === 'new' && request.name === 'alpha') launching = true;
      if (launching && request.op === 'list') {
        return {replyAfter: lab.listed().then(rows => rows.map(row => row.name === 'alpha'
          ? {...row, meta: {...(row as any).meta, nonce: id32('f')}} : row))};
      }
    }});
    try {
      await seedWatch(lab);
      const answer = await lab.post({names: ['alpha']});
      assert.ok(!answer.json?.results?.alpha?.ok, answer.text);
      assertWatch(lab, OLD);
      assert.ok(lab.snapshotLost().some(e => e.name === 'alpha' && e.restoring?.nonce));
    } finally { await lab.stop(); }
  });

  test('exact restoration retries a failed forge watch transfer without another creation', TIMEOUT, async () => {
    const lab = await Lab.start();
    try {
      await seedWatch(lab);
      blockWatchTransfer(lab, true);
      const first = await lab.exact(lab.offers.alpha);
      assert.deepEqual([first.json.ok, first.json.code, first.json.phase], [false, 'completion-failed', 'created'], first.text);
      assertWatch(lab, OLD);
      assert.ok(lab.snapshotLost().some(e => e.name === 'alpha' && e.restoring?.nonce));
      const fresh = await liveIdentity(lab, 'alpha');
      blockWatchTransfer(lab, false);
      const second = await lab.exact(lab.offers.alpha);
      assert.equal(second.json?.ok, true, second.text);
      assert.deepEqual(await liveIdentity(lab, 'alpha'), fresh);
      assertWatch(lab, fresh);
      assert.ok(!lab.snapshotLost().some(e => e.name === 'alpha'));
    } finally { await lab.stop(); }
  });

  for (const renamed of [false, true]) {
    test(`page restoration${renamed ? ' under a new name' : ''} retries a failed forge transfer and carries mail independently`, TIMEOUT,
      () => withMailLab(async lab => {
        await seedWatch(lab);
        if (renamed) await lab.newShell('alpha');
        blockWatchTransfer(lab, true);
        const first = await lab.post({names: ['alpha']});
        const result = first.json.results.alpha;
        assert.equal(result.ok, true, first.text);
        assert.ok(result.warnings.includes('forge watches not transferred (kept for the old identity)'), first.text);
        assert.equal(result.id !== 'alpha', renamed);
        const fresh = await liveIdentity(lab, result.id);
        const offer = lab.snapshotLost().find(e => e.name === 'alpha');
        assert.match(offer?.restoring?.nonce ?? '', /^[0-9a-f]{32}$/);
        assert.equal(offer?.restoring?.ordinary_resumed, true);
        assert.equal(offer?.restoring?.created, fresh.created);
        assertWatch(lab, OLD);
        assert.deepEqual(targetOf(lab, 1), fresh, 'mail transfer is independent of the watch store');
        blockWatchTransfer(lab, false);
        const second = await lab.post({names: ['alpha']});
        assert.equal(second.json.results.alpha.ok, true, second.text);
        assert.equal(second.json.results.alpha.id, result.id);
        assert.deepEqual(await liveIdentity(lab, result.id), fresh);
        assertWatch(lab, fresh);
        assert.deepEqual(targetOf(lab, 1), fresh);
        assert.ok(!lab.snapshotLost().some(e => e.name === 'alpha'));
        await waitFor('the fake agent started', 10000, () => lab.starts() >= 1);
        assert.equal(lab.starts(), 1, 'repeating the request created no second session');
      }));
  }

  test('page restoration reports pending mail when the second target lookup fails', TIMEOUT, async () => {
    let restoring: Lab | undefined;
    let failedCreated: number | undefined;
    await withMailLab(async lab => {
      restoring = lab;
      const first = await lab.post({names: ['alpha']});
      restoring = undefined;
      const result = first.json.results.alpha;
      assert.equal(result.ok, true, first.text);
      assert.deepEqual(targetOf(lab, 1), OLD);
      assert.deepEqual(result.warnings, ['forge watches and agent mail not transferred (kept for the old identity)'], first.text);
      const marker = lab.snapshotLost().find(e => e.name === 'alpha')?.restoring;
      assert.equal(marker?.ordinary_resumed, true);
      assert.equal(marker?.ordinary_org_state, 'done');
      const fresh = await liveIdentity(lab, result.id);
      assert.equal(failedCreated, fresh.created, 'the first lookup bound the exact restored incarnation');
      const retry = await lab.post({names: ['alpha']});
      assert.equal(retry.json.results.alpha.ok, true, retry.text);
      assert.deepEqual(await liveIdentity(lab, result.id), fresh);
      assert.deepEqual(targetOf(lab, 1), fresh);
      await waitFor('the fake agent started', 10000, () => lab.starts() >= 1);
      assert.equal(lab.starts(), 1);
    }, {intercept: request => {
      // Background lists share this socket. Wait until the first target lookup
      // has bound the restored incarnation before failing its verification.
      if (request.op !== 'list' || !restoring) return;
      const marker = restoring.snapshotLost().find(row => row.name === 'alpha')?.restoring;
      if (marker?.target_name !== 'alpha' || typeof marker.created !== 'number') return;
      if (failedCreated === undefined) {
        failedCreated = marker.created;
        return {reply: {error: 'temporary listing failure'}};
      }
      // A background list may have taken that failure. Keep the nonce unavailable
      // for this attempt, but preserve the exact live identities for organisation.
      return {replyAfter: restoring.listed().then(rows => rows.map(row =>
        row.name === marker.target_name && row.created === marker.created
          ? {...row, meta: {...(row as any).meta, nonce: null}} : row))};
    }});
  });

  test('page restoration retains the intent when both transfers fail, and completes both on retry', UNPRIVILEGED,
    () => withMailLab(async lab => {
      await seedWatch(lab);
      blockWatchTransfer(lab, true);
      blockMail(lab, true);
      const first = await lab.post({names: ['alpha']});
      const result = first.json.results.alpha;
      assert.equal(result.ok, true, first.text);
      assert.ok(result.warnings.includes('forge watches and agent mail not transferred (kept for the old identity)'), first.text);
      assertWatch(lab, OLD);
      assert.deepEqual(targetOf(lab, 1), OLD);
      assert.ok(lab.snapshotLost().some(e => e.name === 'alpha' && e.restoring?.ordinary_resumed));
      const fresh = await liveIdentity(lab, 'alpha');
      blockWatchTransfer(lab, false);
      blockMail(lab, false);
      const second = await lab.post({names: ['alpha']});
      assert.equal(second.json.results.alpha.ok, true, second.text);
      assert.deepEqual(await liveIdentity(lab, 'alpha'), fresh);
      assertWatch(lab, fresh);
      assert.deepEqual(targetOf(lab, 1), fresh);
      assert.ok(!lab.snapshotLost().some(e => e.name === 'alpha'));
    }));

  test('artifact failure retains the watch warning and transfers mail independently', UNPRIVILEGED,
    () => withMailLab(async lab => {
      await seedWatch(lab);
      blockWatchTransfer(lab, true);
      const first = await lab.post({names: ['alpha']});
      const result = first.json.results.alpha;
      assert.equal(result.code, 'completion-failed', first.text);
      assert.ok(result.warnings.includes('forge watches not transferred (kept for the old identity)'), first.text);
      const fresh = await liveIdentity(lab, result.id);
      assert.deepEqual(targetOf(lab, 1), fresh);
      assertWatch(lab, OLD);
      blockWatchTransfer(lab, false);
      const source = {name: 'alpha', created: ALPHA_CREATED};
      const reference = {connector: 'notes', id: 'fixture', kind: 'note', title: 'Fixture',
        url: 'https://example.invalid/s/fixture', availability: 'observed-present', created_at: 1, updated_at: 1};
      fs.writeFileSync(path.join(lab.mesh.confDir, 'session-artifacts.json'),
        JSON.stringify({version: 1, sessions: [{session: source, references: [reference]}]}), {mode: 0o600});
      const retry = await lab.post({names: ['alpha']});
      assert.equal(retry.json.results.alpha.ok, true, retry.text);
      assert.deepEqual(await liveIdentity(lab, result.id), fresh);
      assertWatch(lab, fresh);
    }, {prepare: (_home, conf) => {
      fs.writeFileSync(path.join(conf, 'session-artifacts.json'), '{damaged', {mode: 0o600});
    }}));

  test('an older snapshot writer cannot erase a pending ordinary restore intent', UNPRIVILEGED,
    () => withMailLab(async lab => {
      await seedWatch(lab);
      await lab.newShell('alpha');
      blockWatchTransfer(lab, true);
      const first = await lab.post({names: ['alpha']});
      const result = first.json.results.alpha;
      assert.equal(result.ok, true, first.text);
      assert.notEqual(result.id, 'alpha');
      const fresh = await liveIdentity(lab, result.id);
      const snapshotFile = path.join(lab.mesh.confDir, 'sessions-snapshot.json');
      const snapshot = JSON.parse(fs.readFileSync(snapshotFile, 'utf8'));
      const offer = snapshot.lost.find((e: {name: string}) => e.name === 'alpha');
      offer.restoring = {nonce: offer.restoring.nonce, created: offer.restoring.created};
      fs.writeFileSync(snapshotFile, JSON.stringify(snapshot));
      blockWatchTransfer(lab, false);
      const guarded = await lab.exact(lab.offers.alpha);
      assert.equal(guarded.json.code, 'restore-interrupted', guarded.text);
      assert.match(guarded.json.error, /repeat the page restore/);
      const second = await lab.post({names: ['alpha']});
      assert.equal(second.json.results.alpha.ok, true, second.text);
      assert.equal(second.json.results.alpha.id, result.id);
      assert.deepEqual(await liveIdentity(lab, result.id), fresh);
      assertWatch(lab, fresh);
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(lab.mesh.confDir, 'sessions-ordinary-intents.json'), 'utf8')), []);
      await waitFor('the fake agent started', 10000, () => lab.starts() >= 1);
      assert.equal(lab.starts(), 1);
    }));

  test('a prepared ordinary intent retries a launch that was never sent', TIMEOUT, async () => {
    const lab = await Lab.start({alphaExtra: {restoring: {nonce: id32('a'), ordinary_resumed: true,
      ordinary_prepared: true, artifacts_empty_confirmed: true}}});
    try {
      const answer = await lab.post({names: ['alpha']});
      assert.equal(answer.json.results.alpha.ok, true, answer.text);
      const live = await liveIdentity(lab, 'alpha');
      assert.notEqual(live.created, OLD.created);
      const [row] = await lab.listed() as ({meta: {nonce: string}} & {name: string})[];
      assert.notEqual(row.meta.nonce, id32('a'), 'the never-sent intent receives a fresh nonce');
      await waitFor('the fake agent started', 10000, () => lab.starts() >= 1);
      assert.equal(lab.starts(), 1);
    } finally { await lab.stop(); }
  });

  test('a failed pre-send host lookup withdraws the prepared intent', TIMEOUT, async () => {
    let conf = '', failed = false;
    const lab = await Lab.start({prepare: (_home, dir) => { conf = dir; }, intercept: request => {
      if (failed || request.op !== 'list' || !conf) return;
      try {
        const snapshot = JSON.parse(fs.readFileSync(path.join(conf, 'sessions-snapshot.json'), 'utf8'));
        if (snapshot.lost.find((e: {name: string}) => e.name === 'alpha')?.restoring?.ordinary_prepared === true) {
          failed = true;
          return {rawReply: '{not json'};
        }
      } catch { /* the snapshot is not ready yet */ }
    }});
    try {
      const first = await lab.post({names: ['alpha']});
      assert.equal(first.status, 503, first.text);
      assert.equal(failed, true);
      assert.equal(lab.snapshotLost().find(e => e.name === 'alpha')?.restoring, undefined);
      assert.deepEqual(await lab.listed(), []);
      const retry = await lab.post({names: ['alpha']});
      assert.equal(retry.json.results.alpha.ok, true, retry.text);
    } finally { await lab.stop(); }
  });

  test('a possibly sent ordinary intent is not relaunched without proof', TIMEOUT, async () => {
    const lab = await Lab.start({alphaExtra: {restoring: {nonce: id32('a'), ordinary_resumed: true,
      ordinary_prepared: false, artifacts_empty_confirmed: true}}});
    try {
      const answer = await lab.post({names: ['alpha']});
      assert.equal(answer.status, 503, answer.text);
      assert.deepEqual(await lab.listed(), []);
      assert.equal(lab.starts(), 0);
    } finally { await lab.stop(); }
  });

  test('a stale prepared snapshot cannot override a durable sent intent', UNPRIVILEGED,
    () => withMailLab(async lab => {
      await seedWatch(lab);
      blockWatchTransfer(lab, true);
      const first = await lab.post({names: ['alpha']});
      assert.equal(first.json.results.alpha.ok, true, first.text);
      await waitFor('the fake agent started', 10000, () => lab.starts() >= 1);
      const snapshotFile = path.join(lab.mesh.confDir, 'sessions-snapshot.json');
      const snapshot = JSON.parse(fs.readFileSync(snapshotFile, 'utf8'));
      const offer = snapshot.lost.find((e: {name: string}) => e.name === 'alpha');
      offer.restoring.ordinary_prepared = true;
      delete offer.restoring.created;
      fs.writeFileSync(snapshotFile, JSON.stringify(snapshot));
      const intentsFile = path.join(lab.mesh.confDir, 'sessions-ordinary-intents.json');
      const intents = JSON.parse(fs.readFileSync(intentsFile, 'utf8'));
      delete intents.find((e: {name: string}) => e.name === 'alpha').restoring.created;
      fs.writeFileSync(intentsFile, JSON.stringify(intents));
      const socket = path.join(lab.mesh.home, 'run', 'session-mesh/ptyhost.sock');
      await request(socket, {op: 'kill', name: first.json.results.alpha.id});
      await waitFor('the session ended', 10000, async () => (await lab.listed()).length === 0);
      blockWatchTransfer(lab, false);
      const retry = await lab.post({names: ['alpha']});
      assert.notEqual(retry.json?.results?.alpha?.ok, true, retry.text);
      assert.deepEqual(await lab.listed(), []);
      assert.equal(lab.starts(), 1);
    }));

  test('retry preserves a later rename and move after organization was restored', UNPRIVILEGED,
    () => withMailLab(async lab => {
      await seedWatch(lab);
      blockWatchTransfer(lab, true);
      const first = await lab.post({names: ['alpha']});
      assert.equal(first.json.results.alpha.ok, true, first.text);
      let listed = await lab.sessionsJson();
      let row = listed.json.mesh.find((s: {name: string}) => s.name === 'alpha');
      assert.equal(row.label, 'Original');
      assert.equal(row.folder, 'First');
      const organize = async (op: object) => {
        const response = await fetch(`${lab.mesh.base}/api/organize`, {method: 'POST',
          headers: {Authorization: `Bearer ${lab.mesh.token()}`, Origin: lab.mesh.base, 'Content-Type': 'application/json'},
          body: JSON.stringify(op)});
        assert.equal(response.status, 200, await response.text());
      };
      await organize({op: 'rename', id: 'alpha', label: 'Updated'});
      await organize({op: 'move', id: 'alpha', folder: 'Second'});
      blockWatchTransfer(lab, false);
      const retry = await lab.post({names: ['alpha']});
      assert.equal(retry.json.results.alpha.ok, true, retry.text);
      listed = await lab.sessionsJson();
      row = listed.json.mesh.find((s: {name: string}) => s.name === 'alpha');
      assert.equal(row.label, 'Updated');
      assert.equal(row.folder, 'Second');
    }, {alphaExtra: {org: {label: 'Original', folder: 'First', rank: 0}}, prepare: (_home, conf) => {
      fs.writeFileSync(path.join(conf, 'mesh.json'), JSON.stringify({folders: ['First', 'Second'], sessions: {}, order: []}));
    }}));

  test('a page restore intent whose directory sync fails before launch is withdrawn', UNPRIVILEGED, async () => {
    const lab = await Lab.start();
    try {
      await seedWatch(lab);
      lab.denyDirectoryRead(true);
      const first = await lab.post({names: ['alpha']}).finally(() => lab.denyDirectoryRead(false));
      assert.ok(!first.json?.results?.alpha?.ok, first.text);
      assert.deepEqual(await lab.listed(), [], 'nothing was launched before the intent was committed');
      assert.match(lab.mesh.output(), /respawn: snapshot not written/, 'the required snapshot write failed');
      const offer = lab.snapshotLost().find(e => e.name === 'alpha');
      assert.ok(offer);
      assert.equal(offer.restoring, undefined, 'the unlaunched intent was withdrawn');
      assertWatch(lab, OLD);
      const retried = await lab.post({names: ['alpha']});
      assert.equal(retried.json.results.alpha.ok, true, retried.text);
      assertWatch(lab, await liveIdentity(lab, 'alpha'));
    } finally { await lab.stop(); }
  });

  for (const bound of [false, true]) test(`a ${bound ? 'bound' : 'unbound'} page intent from before web startup completes its renamed target`, TIMEOUT, async () => {
    const before = await Lab.start();
    try {
      await seedWatch(before);
      await before.mesh.halt();
      const nonce = id32('f');
      // The registry can have supplied the conversation before the interrupted
      // launch, even when the offer itself had no recorded conversation id.
      const restored = await Lab.start({alphaExtra: {restoring: {nonce, ordinary_resumed: true, artifacts_empty_confirmed: true},
        agent: {type: 'claude', session_id: null, argv: ['claude']}}, prepare: (_home, confDir) => {
        const forge = path.join(confDir, 'forge-watch');
        fs.mkdirSync(path.join(forge, 'tokens'), {recursive: true, mode: 0o700});
        const copy = path.join(forge, 'watch.sqlite3');
        fs.copyFileSync(watchDb(before), copy);
        fs.chmodSync(copy, 0o600);
      }});
      try {
        const socket = path.join(restored.mesh.home, 'run', 'session-mesh', 'ptyhost.sock');
        const target = 'alpha-resumed';
        const made = await request(socket, {op: 'new', name: target, cwd: restored.offers.alpha.cwd, command: null, env: {},
          meta: {agent: 'claude', known_agent: 'claude', nonce}}) as {ok: boolean};
        assert.equal(made.ok, true, JSON.stringify(made));
        const fresh = await liveIdentity(restored, target);
        assertWatch(restored, OLD);
        if (bound) {
          const file = path.join(restored.mesh.confDir, 'sessions-snapshot.json');
          const snapshot = JSON.parse(fs.readFileSync(file, 'utf8'));
          snapshot.lost.find((e: {name: string}) => e.name === 'alpha').restoring.created = fresh.created;
          fs.writeFileSync(file, JSON.stringify(snapshot));
          blockWatchTransfer(restored, true);
        }
        const answer = await restored.post({names: ['alpha']});
        assert.equal(answer.json.results.alpha.ok, true, answer.text);
        assert.equal(answer.json.results.alpha.id, target);
        assert.deepEqual(await liveIdentity(restored, target), fresh);
        if (bound) {
          const marker = restored.snapshotLost().find(e => e.name === 'alpha')?.restoring;
          assert.equal(marker?.target_name, target, 'the verified target name was persisted before transfer');
          blockWatchTransfer(restored, false);
          const retry = await restored.post({names: ['alpha']});
          assert.equal(retry.json.results.alpha.ok, true, retry.text);
        }
        assertWatch(restored, fresh);
        assert.ok(!restored.snapshotLost().some(e => e.name === 'alpha'));
        assert.equal(restored.starts(), 0, 'the existing nonce was sufficient to complete the restore');
      } finally { await restored.stop(); }
    } finally { await before.stop(); }
  });

  for (const enabled of [true, false]) {
    test(`restoring after web startup with forge watch ${enabled ? 'enabled' : 'disabled'} carries the durable watch`, TIMEOUT, async () => {
      const before = await Lab.start();
      try {
        await seedWatch(before);
        await before.mesh.halt();
        // The next isolated web process sees the previously committed database
        // before startup, with the original session still absent from the host.
        const restored = await Lab.start({prepare: (_home, confDir) => {
          const forge = path.join(confDir, 'forge-watch');
          fs.mkdirSync(forge, {mode: 0o700});
          const tokens = path.join(forge, 'tokens');
          fs.mkdirSync(tokens, {mode: 0o700});
          // A missing directory is now provisioned on startup. A present
          // unsafe directory still disables forge watch without touching its database.
          if (!enabled) fs.chmodSync(tokens, 0o770);
          const copy = path.join(forge, 'watch.sqlite3');
          fs.copyFileSync(watchDb(before), copy);
          fs.chmodSync(copy, 0o600);
        }});
        try {
          const tokens = path.join(restored.mesh.confDir, 'forge-watch', 'tokens');
          assert.equal(fs.statSync(tokens).mode & 0o777, enabled ? 0o700 : 0o770);
          const listing = await restored.sessionsJson();
          assert.equal(listing.status, 200);
          assert.equal(listing.json.forgeWatch.enabled, enabled);
          if (!enabled) assert.equal(listing.json.forgeWatch.startupNotice, 'credentials-directory');
          assertWatch(restored, OLD);
          const answer = await restored.exact(restored.offers.alpha);
          assert.equal(answer.json?.ok, true, answer.text);
          const fresh = await liveIdentity(restored, 'alpha');
          assertWatch(restored, fresh);
          if (enabled) await waitFor('watch displayed after startup and restoration', 5000,
            async () => (await watchRows(restored, fresh)).some(row => row.url === BINDING));
        } finally { await restored.stop(); }
      } finally { await before.stop(); }
    });
  }
});
