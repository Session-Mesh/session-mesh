// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The restore of a default-account Claude or Codex session whose conversation is gone. Its offer carries the
// default account's context revision; when that identity still holds, the default account's folder can be listed
// and the transcript is not in it, the session comes back as a plain shell (no agent, no account, no claim on the
// conversation) and the offer is consumed. A folder that cannot be listed, a changed identity, or a named account's
// missing conversation refuse the restore and keep the offer. Real server.py and PTY host (tests/restore-exact-lib.ts).
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {waitFor} from './ptyhost-wire-lib.ts';
import {type Lab, SID, withLab} from './restore-exact-lib.ts';

const TIMEOUT = {timeout: 120000};
// The default account is the scratch home's ~/.claude and ~/.codex: no folder variable, no credential override.
const env = {CLAUDE_CONFIG_DIR: undefined, CODEX_HOME: undefined, OPENAI_API_KEY: undefined, CODEX_API_KEY: undefined,
  CODEX_ACCESS_TOKEN: undefined, OPENAI_BASE_URL: undefined, ANTHROPIC_API_KEY: undefined, ANTHROPIC_AUTH_TOKEN: undefined,
  CLAUDE_CODE_OAUTH_TOKEN: undefined, CLAUDE_CODE_OAUTH_REFRESH_TOKEN: undefined, CLAUDE_CODE_USE_BEDROCK: undefined,
  CLAUDE_CODE_USE_VERTEX: undefined, CLAUDE_CODE_USE_FOUNDRY: undefined, AWS_BEARER_TOKEN_BEDROCK: undefined,
  ANTHROPIC_FOUNDRY_API_KEY: undefined, ANTHROPIC_BASE_URL: undefined};
const REFUSED = 'Bound account conversation unavailable; restore refused';

/** The revision accountswitch.default_context derives for the default account of `kind` rooted at `root`, without a
 * folder variable (Claude's identity then says `implicit`). */
const revision = (kind: string, root: string) => createHash('sha256').update(kind === 'claude'
  ? `mesh-default-v2\0claude\0${root}\0implicit` : `mesh-default-v1\0${kind}\0${root}`).digest('hex');
// withLab's scratch home is only known in `prepare`: the offer is written there, with the revision of that home.
const rootOf = (home: string, kind: string) => path.join(home, kind === 'claude' ? '.claude' : '.codex');

/** Rewrite alpha's offer in the snapshot (`prepare` runs after the lab wrote it). */
function offer(confDir: string, extra: (home: string) => object, home: string): void {
  const file = path.join(confDir, 'sessions-snapshot.json');
  const snapshot = JSON.parse(fs.readFileSync(file, 'utf8'));
  snapshot.lost = snapshot.lost.map((entry: any) => entry.name === 'alpha' ? {...entry, ...extra(home)} : entry);
  fs.writeFileSync(file, JSON.stringify(snapshot));
}

const claudeTranscript = (home: string) => path.join(home, '.claude', 'projects', '-home-x', `${SID}.jsonl`);

function registry(lab: Lab): any[] {
  const file = path.join(lab.mesh.confDir, 'session-identities.json');
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).entries : [];
}

const claims = (lab: Lab) => registry(lab).filter(entry => entry.id === SID).length;

/** The restore answered ok as a plain shell, the offer consumed, no agent started, no new claim on the conversation. */
async function assertShell(lab: Lab, kind: string, claimsBefore: number): Promise<void> {
  const answer = await lab.post({names: ['alpha']});
  assert.equal(answer.status, 200, `${answer.text}\n${lab.mesh.output()}`);
  const result = answer.json.results.alpha;
  assert.equal(result.ok, true, `${answer.text}\n${lab.mesh.output()}`);
  assert.equal(result.resumed, false);
  assert.match(result.note, /^Conversation not found: restarted as a plain shell/);
  assert.ok((await lab.listed()).some(session => session.name === result.id), 'the shell is running');
  assert.ok(!lab.snapshotLost().some(entry => entry.name === 'alpha'), 'the offer is consumed');
  const listed = await lab.sessionsJson();
  const row = listed.json.mesh.find((session: any) => session.name === result.id);
  assert.ok(row, JSON.stringify(listed.json.mesh));
  assert.equal(row.agent ?? null, null, `no ${kind} relaunched: ${JSON.stringify(row)}`);
  assert.equal(row.account, undefined);
  assert.equal(claims(lab), claimsBefore, 'the shell claims no conversation');
  await new Promise(resolve => setTimeout(resolve, 500));
  assert.equal(lab.starts(), 0, 'no agent was started');
}

/** The restore refused with `error`, nothing created, the offer kept as it was. */
async function assertRefused(lab: Lab, error: RegExp | string): Promise<void> {
  const before = lab.snapshotLost().find(entry => entry.name === 'alpha');
  assert.ok(before, 'alpha is offered');
  const sessions = (await lab.listed()).length;
  const answer = await lab.post({names: ['alpha']});
  assert.equal(answer.status, 200, `${answer.text}\n${lab.mesh.output()}`);
  const result = answer.json.results.alpha;
  assert.equal(result.ok, false, answer.text);
  if (typeof error === 'string') assert.equal(result.error, error);
  else assert.match(result.error, error);
  assert.equal((await lab.listed()).length, sessions, 'nothing created');
  assert.deepEqual(lab.snapshotLost().find(entry => entry.name === 'alpha'), before, 'the offer is kept');
  assert.equal(lab.starts(), 0, 'no agent was started');
}

const codexAgent = {type: 'codex', session_id: SID, argv: ['codex']};

test('a default Claude session whose transcript is gone from its listable folder restarts as a plain shell', TIMEOUT, () =>
  withLab(lab => assertShell(lab, 'claude', 0), {env, prepare: (home, confDir) => {
    fs.rmSync(claudeTranscript(home));
    offer(confDir, h => ({default_context_revision: revision('claude', rootOf(h, 'claude'))}), home);
  }}));

test('a default Codex session whose rollout is gone from its listable folder restarts as a plain shell', TIMEOUT, () =>
  withLab(lab => assertShell(lab, 'codex', 0), {env, prepare: (home, confDir) => {
    fs.mkdirSync(path.join(home, '.codex', 'sessions', '2026', '10', '01'), {recursive: true});
    offer(confDir, h => ({agent: codexAgent, default_context_revision: revision('codex', rootOf(h, 'codex'))}), home);
  }}));

test('a default session whose account folder is absent refuses the restore and keeps the offer', TIMEOUT, () =>
  withLab(lab => assertRefused(lab, REFUSED), {env, prepare: (home, confDir) => {
    fs.rmSync(path.join(home, '.claude'), {recursive: true});
    offer(confDir, h => ({default_context_revision: revision('claude', rootOf(h, 'claude'))}), home);
  }}));

test('a default Codex session whose account folder is absent refuses the restore and keeps the offer', TIMEOUT, () =>
  withLab(lab => assertRefused(lab, REFUSED), {env, prepare: (home, confDir) => {
    offer(confDir, h => ({agent: codexAgent, default_context_revision: revision('codex', rootOf(h, 'codex'))}), home);
  }}));

test('a default session whose default account changed refuses the restore and keeps the offer', TIMEOUT, () =>
  withLab(lab => assertRefused(lab, 'Default account context changed; resume refused'), {env, prepare: (home, confDir) => {
    fs.rmSync(claudeTranscript(home));
    offer(confDir, () => ({default_context_revision: revision('claude', '/elsewhere/.claude')}), home);
  }}));

/** accounts.json declaring the named account `work`, its Claude folder holding no transcript. */
function namedAccount(home: string, confDir: string): void {
  const work = path.join(home, '.agent-accounts', 'work', '.claude');
  fs.mkdirSync(path.join(work, 'projects'), {recursive: true, mode: 0o700});
  fs.writeFileSync(path.join(confDir, 'accounts.json'),
    JSON.stringify({v: 1, accounts: [{id: 'work', label: 'Work', claude_config_dir: work}]}), {mode: 0o600});
  fs.rmSync(claudeTranscript(home));
}

// Without native backend profiles, a bound named offer is refused before its transcript is looked for.
test('a named account session whose conversation is missing refuses the restore and keeps the offer', TIMEOUT, () =>
  withLab(lab => assertRefused(lab, 'Account profile context changed; resume refused'), {env, prepare: (home, confDir) => {
    namedAccount(home, confDir);
    offer(confDir, () => ({account: 'work', account_context_revision: 'a'.repeat(64)}), home);
  }}));

test('a named account session without a conversation to resume refuses the restore and keeps the offer', TIMEOUT, () =>
  withLab(lab => assertRefused(lab, REFUSED), {env, prepare: (home, confDir) => {
    namedAccount(home, confDir);
    offer(confDir, () => ({account: 'work', account_context_revision: 'a'.repeat(64),
      agent: {type: 'claude', session_id: null, argv: ['claude']}}), home);
  }}));

test('a default session resumed once, then lost with its transcript, restarts as a plain shell', TIMEOUT, () =>
  withLab(async lab => {
    const first = await lab.post({names: ['alpha']});
    assert.equal(first.json.results.alpha.resumed, true, `${first.text}\n${lab.mesh.output()}`);
    await waitFor('the agent started', 20000, () => lab.starts() === 1);
    const name = first.json.results.alpha.id;
    await waitFor('the resumed session listed with its default revision', 20000, async () =>
      (await lab.sessionsJson()).json.mesh.some((row: any) => row.name === name && row.default_context_revision));
    await lab.restartHost();
    await waitFor('the session offered again', 20000, async () =>
      (await lab.sessionsJson()).json.restorable?.some((item: any) => item.name === name));
    const entry = lab.snapshotLost().find(item => item.name === name);
    assert.ok(entry, 'the session is offered in the snapshot');
    assert.equal(entry.default_context_revision, revision('claude', rootOf(lab.mesh.home, 'claude')), JSON.stringify(entry));
    fs.rmSync(claudeTranscript(lab.mesh.home));
    const claimsBefore = claims(lab);
    const answer = await lab.post({names: [name]});
    const result = answer.json.results[name];
    assert.equal(result.ok, true, `${answer.text}\n${lab.mesh.output()}`);
    assert.equal(result.resumed, false);
    assert.match(result.note, /^Conversation not found: restarted as a plain shell/);
    assert.ok(!lab.snapshotLost().some(item => item.name === name), 'the offer is consumed');
    assert.equal(claims(lab), claimsBefore, 'the shell claims no conversation');
    await new Promise(resolve => setTimeout(resolve, 500));
    assert.equal(lab.starts(), 1, 'the agent was not started again');
  }, {env, prepare: (home, confDir) =>
    offer(confDir, h => ({default_context_revision: revision('claude', rootOf(h, 'claude'))}), home)}));
