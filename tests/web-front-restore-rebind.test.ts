// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// POST /api/restore/rebind answered by the front's restore owner (Restore_owner.rebind, ocaml/web/lifecycle) against
// server.py. Each side has its own home, configuration directory and real native PTY host; the offers, the identity
// registry, the profile root holding the transcripts and the offers' folder are the same on both sides (one shared
// folder), so that an offer's digest, which covers its folder and loss time, is compared byte for byte. The profile
// helper is a fake `mesh-platform accounts launch-context` whose context revision the test changes; the native
// profile mode is a backend-profiles.json. Both sides get the same requests in the same order; every answer must be
// equal but for the headers each server writes itself; the statuses and the outcomes are pinned. A confirm races
// GET /api/sessions rounds recording a session that starts meanwhile (the listing producer writes the same
// snapshot). Two offers in the side's home (a restore runs only under it; their digests are masked) are rebound:
// one is restored, its board and mail carried; the other names the conversation the first now runs (the rebind
// accepts it, as server.py's has no such guard; the restore refuses it). The snapshot, registry, boards and host
// sessions each side leaves must be the same. Needs MESH_PTYHOST_CMD (the native PTY host).
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {removeScratch, scratchHome, setFixturePath} from './mesh-server-lib.ts';
import {request as hostRequest, waitFor} from './ptyhost-wire-lib.ts';
import {HISTORY, HOST, Side, type Normal} from './web-front-sides-lib.ts';

const SID_A = 'a1111111-2222-4333-8444-555555555555';   // leg1: the snapshot's conversation, no registry entry
const SID_B = 'b1111111-2222-4333-8444-555555555555';   // legreg: held by the registry only (snapshot: null)
const SID_C = 'c1111111-2222-4333-8444-555555555555';   // legcx: a Codex conversation
const SID_D = 'd1111111-2222-4333-8444-555555555555';   // notrans: no transcript under the profile root
const SID_E = 'e1111111-2222-4333-8444-555555555555';   // legcon: contested in the registry
const SID_F = 'f1111111-2222-4333-8444-555555555555';   // legmoved: the registry holds another conversation
const NONCE = '0123456789abcdef0123456789abcdef';
const EMPTY_BOARD = {elements: [], appState: {}, files: {}, version: 0};
const CLAUDE_UNSET = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'OPENAI_API_KEY', 'GOOGLE_API_KEY', 'GEMINI_API_KEY',
  'OPENROUTER_API_KEY', 'AZURE_OPENAI_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY', 'OPENAI_BASE_URL', 'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_OAUTH_REFRESH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY', 'AWS_BEARER_TOKEN_BEDROCK', 'ANTHROPIC_FOUNDRY_API_KEY'];
const CODEX_UNSET = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'OPENAI_API_KEY', 'GOOGLE_API_KEY', 'GEMINI_API_KEY',
  'OPENROUTER_API_KEY', 'AZURE_OPENAI_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY', 'OPENAI_BASE_URL', 'ANTHROPIC_BASE_URL',
  'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN'];
const REV_1 = '1'.repeat(64);
const REV_2 = '2'.repeat(64);

const cookie = (token: string): string => crypto.createHmac('sha256', token).update('session-mesh').digest('hex');

/** The credential lines of a request. */
function credentials(auth: string, token: string): string {
  switch (auth) {
    case 'none': return '';
    case 'bearer': return `Authorization: Bearer ${token}\r\n`;
    case 'cookie': return `Cookie: mesh_auth=${cookie(token)}\r\n`;
    case 'cookie-and-bearer': return `Authorization: Bearer ${token}\r\nCookie: mesh_auth=${cookie(token)}\r\n`;
    case 'cookie-and-empty-authorization': return `Authorization: \r\nCookie: mesh_auth=${cookie(token)}\r\n`;
    case 'wrong-cookie': return `Cookie: mesh_auth=${'0'.repeat(64)}\r\n`;
    default: throw new Error(`unknown auth ${auth}`);
  }
}

function request(method: string, target: string, token: string, body: string | Buffer | undefined, auth = 'cookie',
  extra = ''): Buffer {
  const payload = body === undefined ? Buffer.alloc(0) : Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
  const head = `${method} ${target} HTTP/1.1\r\nHost: ${HOST}\r\n${credentials(auth, token)}${extra}` +
    `Content-Type: application/json\r\nContent-Length: ${payload.length}\r\nConnection: close\r\n\r\n`;
  return Buffer.concat([Buffer.from(head, 'latin1'), payload]);
}

/** The fake profile helper: `accounts list`, and `accounts launch-context FILE BACKEND ACCOUNT [REVISION]` answering
 * the context of the root under `state` with the revision in state/revision (state/fail: a refusal). */
function platform(file: string, state: string, root: string): void {
  const context = (backend: string, env: string, roles: string[], unset: string[]) =>
    `{"context":{"backend":"${backend}","id":"__ID__","label":"Work","env":{"${env}":"${root}"},` +
    `"unset":${JSON.stringify(unset)},"roots":{${roles.map(r => `"${r}":"${root}"`).join(',')}},` +
    `"registry_revision":"${'9'.repeat(64)}","context_revision":"__REV__"}}`;
  fs.writeFileSync(file, `#!/bin/sh
case "$2" in
list) echo '{"accounts": []}';;
launch-context)
  if [ -e '${state}/fail' ]; then echo '{"error": "refused", "code": "profile-unknown"}'; exit 2; fi
  rev=$(cat '${state}/revision')
  if [ -n "$6" ] && [ "$6" != "$rev" ]; then echo '{"error": "changed", "code": "profile-context-changed"}'; exit 2; fi
  case "$4" in
  claude) echo '${context('claude', 'CLAUDE_CONFIG_DIR', ['config', 'history'], CLAUDE_UNSET)}' | sed "s/__ID__/$5/; s/__REV__/$rev/";;
  codex) echo '${context('codex', 'CODEX_HOME', ['config', 'state'], CODEX_UNSET)}' | sed "s/__ID__/$5/; s/__REV__/$rev/";;
  *) echo '{"error": "unsupported"}'; exit 2;;
  esac;;
*) echo '{"error": "unsupported"}'; exit 2;;
esac
`, {mode: 0o755});
}

/** A fake agent: answers --version, else records its words and environment and waits. */
function fakeAgent(bin: string, name: string, version: string): void {
  fs.writeFileSync(path.join(bin, name), `#!/bin/bash
case "$1" in --version) echo '${version}'; exit 0;; esac
printf '%s\\n' "$0" "$@" > "$HOME/agent-argv-$MESH_SESSION"
env > "$HOME/agent-env-$MESH_SESSION"
exec -a "$0" bash -c 'sleep 600; :' "$0" "$@"
`, {mode: 0o755});
}

type Entry = {name: string; created: number; cwd: string; agent: Record<string, unknown> | null;
  org: Record<string, unknown>; account?: string; account_context_revision?: string; restoring?: unknown;
  [key: string]: unknown};

/** The offers, the same on both sides (lost a minute ago, in the shared folder) but the last one, in the side's home:
 * a restore runs only in a workspace root, which must be under the home. */
function seededSnapshot(work: string, now: number, home: string): string {
  const lost = (name: string, created: number, extra: Partial<Entry> = {}): Entry => ({name, cwd: work, created,
    agent: null, cmd: null, lost_at: now - 60, org: {label: null, folder: null, rank: null}, ...extra});
  const claude = (sid: string | null) => ({type: 'claude', session_id: sid, argv: ['claude']});
  return JSON.stringify({version: 1, host: null, live: [], lost: [
    // a legacy offer whose label is not ASCII (the digest is json.dumps(..., ensure_ascii=True))
    lost('leg1', 1_700_000_100, {agent: claude(SID_A), account: 'old', org: {label: 'Café ☕ é', folder: null, rank: 2}}),
    // a saved Claude offer: its conversation is only in the identity registry
    lost('legreg', 1_700_000_101.123457, {agent: claude(null), account: 'old'}),
    lost('legcx', 1_700_000_102, {agent: {type: 'codex', session_id: SID_C, argv: ['codex']}, account: 'old'}),
    lost('legcon', 1_700_000_103, {agent: claude(SID_E), account: 'old'}),
    lost('legunk', 1_700_000_104, {agent: claude(null), account: 'old'}),
    lost('legmoved', 1_700_000_105, {agent: claude(SID_F), account: 'old'}),
    lost('notrans', 1_700_000_106, {agent: claude(SID_D), account: 'old'}),
    lost('plain', 1_700_000_107, {agent: claude(SID_A)}),
    lost('bound', 1_700_000_108, {agent: claude(SID_A), account: 'old', account_context_revision: REV_1}),
    lost('marked', 1_700_000_109, {agent: claude(SID_A), account: 'old', restoring: {nonce: NONCE}}),
    lost('gone', 1_700_000_110, {agent: claude(SID_A), account: 'old', cwd: path.join(work, 'nowhere')}),
    // rebound, then restored: its board and mail are carried by the restore
    lost('legrs', 1_700_000_111, {agent: claude(SID_A), account: 'old', cwd: path.join(home, 'work')}),
    // the same conversation as legrs: rebound and restored while legrs runs it
    lost('legrun', 1_700_000_112, {agent: claude(SID_A), account: 'old', cwd: path.join(home, 'work')}),
  ]}, null, 1);
}

/** The identity registry, the same on both sides. */
function seededRegistry(now: number): string {
  const entry = (name: string, created: number, id: string | null, state = 'active') => ({
    session: {name, created, nonce: null}, agent: 'claude', id, source: 'chosen', evidence: 'launch:test',
    agent_started: null, observed_at: now, generation: 1, state, holds_open: false});
  return JSON.stringify({version: 1, generation: 3, entries: [
    entry('legreg', 1_700_000_101.123457, SID_B),
    entry('legcon', 1_700_000_103, null, 'contested'),
    entry('legmoved', 1_700_000_105, SID_A),
  ]}, null, 1);
}

test('the front rebinds a legacy restore offer as server.py does (POST /api/restore/rebind)', {timeout: 600_000}, async () => {
  assert.ok(fs.existsSync(HISTORY), `mesh-history is required: ${HISTORY}`);
  const shared = fs.mkdtempSync(path.join(os.tmpdir(), 'front-rebind-shared-'));
  const work = path.join(shared, 'work');
  const root = path.join(shared, 'profile');
  const state = path.join(shared, 'helper');
  const python = new Side('python', await scratchHome('front-rebind-py-', {MESH_MESH_HISTORY_CMD: HISTORY}));
  const front = new Side('front', await scratchHome('front-rebind-oc-', {MESH_MESH_HISTORY_CMD: HISTORY}));
  const sides = [python, front];
  let compared = 0;
  const outcomes: [string, number, unknown][] = [];
  const failures: string[] = [];
  // the digest of the offer whose folder is in the side's home differs by side
  const digests = new Map<Side, string[]>();
  const swap = (text: string, from: string, to: string): string => text.split(from).join(to);
  const placeholders = (side: Side, text: string): string =>
    swap(swap((digests.get(side) ?? []).reduce((t, digest) => swap(t, digest, '<DIGEST>'), text), side.where.confDir, '<CONF>'),
      side.where.home, '<HOME>')
      .replace(/"created":\s*(\d{10,}(\.\d+)?)/g, (whole: string, value: string) => Number(value) >= 1_700_000_100 &&
        Number(value) <= 1_700_000_112 ? whole : '"created":"<CREATED>"');
  /** The same request to each side in turn, built for that side; their answers must be equal. */
  const both = async (name: string, make: (side: Side) => Buffer): Promise<Normal[]> => {
    const answers: Normal[] = [];
    for (const side of sides) {
      const answer = await side.send(make(side));
      const body = placeholders(side, answer.body);
      const headers = body === answer.body ? answer.headers : answer.headers.filter(([header]) => header !== 'content-length');
      answers.push({...answer, headers, body});
    }
    compared += 1;
    let body: unknown = answers[0]!.body;
    try { body = JSON.parse(answers[0]!.body); } catch { /* text */ }
    outcomes.push([name, answers[0]!.status, body]);
    try { assert.deepEqual(answers[1], answers[0]); } catch {
      failures.push(`${name}:\n  python ${JSON.stringify(answers[0])}\n  front  ${JSON.stringify(answers[1])}`);
    }
    return answers;
  };
  const rebind = (name: string, body: string | Buffer, auth = 'cookie', extra = '') =>
    both(name, side => request('POST', '/api/restore/rebind', side.token, body, auth, extra));
  const expected = (name: string, created: number, kind: string, sid: string | null, more: Record<string, unknown> = {}) =>
    ({name, created, agent_kind: kind, resume_id: sid, cwd: work, ...more});
  const preview = (exp: unknown, account = 'work') => JSON.stringify({action: 'preview', expected: exp, account});
  const confirm = (exp: unknown, digest: string, revision: string, account = 'work') =>
    JSON.stringify({action: 'confirm', expected: exp, account, offer_digest: digest, context_revision: revision});
  const answerOf = (answers: Normal[]): Record<string, string> => {
    assert.equal(answers[0]!.status, 200, `${answers[0]!.body}\n${failures.join('\n')}`);
    return JSON.parse(answers[0]!.body) as Record<string, string>;
  };
  const lost = (side: Side) => side.snapshot().lost as unknown as Entry[];
  const now = Date.now() / 1000;   // fractional: the loss time is a float in the digest
  try {
    fs.mkdirSync(work, {recursive: true});
    fs.mkdirSync(state, {recursive: true});
    fs.writeFileSync(path.join(state, 'revision'), REV_1);
    // the transcripts under the profile's config root: Claude's (projects/*/<sid>.jsonl) and Codex's rollout
    const projects = path.join(root, 'projects', 'proj');
    fs.mkdirSync(projects, {recursive: true});
    for (const sid of [SID_A, SID_B, SID_E, SID_F]) fs.writeFileSync(path.join(projects, `${sid}.jsonl`), '{}\n');
    const rollouts = path.join(root, 'sessions', '2026', '01', '01');
    fs.mkdirSync(rollouts, {recursive: true});
    fs.writeFileSync(path.join(rollouts, `rollout-2026-01-01T00-00-00-${SID_C}.jsonl`), '{}\n');
    for (const side of sides) {
      const bin = path.join(side.where.home, '.local', 'bin');
      fs.mkdirSync(bin, {recursive: true});
      fakeAgent(bin, 'claude', '2.1.100 (Claude Code)');
      fakeAgent(bin, 'codex', 'codex-cli 0.140.0');
      setFixturePath(side.where, `${bin}:${side.where.env.PATH ?? '/usr/bin:/bin'}`);
      const settings = path.join(side.where.scratch, 'launch-settings.json');
      fs.writeFileSync(settings, JSON.stringify({v: 1, workspace_roots: [side.where.home],
        enabled_agents: ['claude', 'codex']}));
      side.where.env.MESH_LAUNCH_SETTINGS = settings;
      const helper = path.join(side.where.scratch, 'mesh-platform');
      platform(helper, state, root);
      side.where.env.MESH_MESH_PLATFORM_CMD = helper;
      fs.mkdirSync(side.where.confDir, {recursive: true, mode: 0o700});
      fs.mkdirSync(path.join(side.where.home, 'work'));
      fs.writeFileSync(path.join(side.where.confDir, 'accounts.json'), '{}', {mode: 0o600});
      fs.writeFileSync(path.join(side.where.confDir, 'backend-profiles.json'), '{}', {mode: 0o600});
      fs.writeFileSync(path.join(side.where.confDir, 'sessions-snapshot.json'), seededSnapshot(work, now, side.where.home), {mode: 0o600});
      fs.writeFileSync(path.join(side.where.confDir, 'session-identities.json'), seededRegistry(now), {mode: 0o600});
      // legrs's board and mail: a rebind carries neither; the restore of the rebound offer carries both
      fs.writeFileSync(path.join(side.where.confDir, 'board.json'), JSON.stringify({version: 1, boards: {
        legrs: {created: 1_700_000_111, document: {...EMPTY_BOARD, elements: [{id: 'kept'}]}},
      }}), {mode: 0o600});
      const message = (n: number, source: unknown, target: unknown) => ({id: `${n}`.repeat(32),
        conversation_id: `${n + 4}`.repeat(32), source, target, kind: 'message', text: `hello ${n}`,
        created: 1_700_000_200 + n, seq: n});
      const legrs = {id: 'legrs', created: 1_700_000_111, agent: 'claude'};
      const other = {id: 'legcx', created: 1_700_000_102, agent: 'codex'};
      fs.writeFileSync(path.join(side.where.confDir, 'agent-mail.json'), JSON.stringify({version: 4, next_seq: 3,
        messages: [message(1, other, legrs), message(2, legrs, other)], wakes: [], consent_requests: [],
        always_policies: []}), {mode: 0o600});
      await side.startHost();
    }
    await python.startServer();
    fs.writeFileSync(path.join(front.where.confDir, 'token'), python.token + '\n', {mode: 0o600});
    fs.writeFileSync(path.join(front.where.confDir, 'cookie-generation'), '0\n', {mode: 0o600});
    await front.startServer();
    front.token = python.token;
    const before = new Map(sides.map(side => [side, JSON.stringify(lost(side))]));

    // the offers the page lists (GET, answered by Front_lifecycle): the registry's conversation of legreg
    await both('GET offers', side => request('GET', '/api/restore/rebind', side.token, undefined));

    // who may call it: the owner's browser only, same origin
    const e1 = expected('leg1', 1_700_000_100, 'claude', SID_A);
    for (const auth of ['none', 'bearer', 'cookie-and-bearer', 'cookie-and-empty-authorization', 'wrong-cookie'])
      await rebind(`auth ${auth}`, preview(e1), auth);
    await rebind('cross-site origin', preview(e1), 'cookie', 'Origin: https://evil.test\r\n');
    await rebind('same origin', preview(e1), 'cookie', `Origin: http://${HOST}\r\n`);
    await rebind('Sec-Fetch-Site cross-site', preview(e1), 'cookie', 'Sec-Fetch-Site: cross-site\r\n');
    await both('PUT', side => request('PUT', '/api/restore/rebind', side.token, preview(e1)));

    // the body
    await rebind('empty body', '');
    await rebind('not json', '{"action":');
    await rebind('array', '[]');
    await rebind('bad utf-8', Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d]));
    await rebind('over 1 MiB', JSON.stringify({action: 'preview', expected: e1, account: 'work', pad: 'x'.repeat(1 << 20)}));
    await rebind('no keys', '{}');
    await rebind('action unknown', JSON.stringify({action: 'bind', expected: e1, account: 'work'}));
    await rebind('a key more', JSON.stringify({action: 'preview', expected: e1, account: 'work', x: 1}));
    await rebind('preview with a digest', JSON.stringify({action: 'preview', expected: e1, account: 'work', offer_digest: 'a'.repeat(64)}));
    await rebind('account upper case', preview(e1, 'Work'));
    await rebind('account default', preview(e1, 'default'));
    await rebind('account not a string', JSON.stringify({action: 'preview', expected: e1, account: 3}));
    await rebind('expected not closed', preview({...e1, y: 2}));
    await rebind('expected cwd relative', preview({...e1, cwd: 'work'}));
    await rebind('expected a shell', preview(expected('leg1', 1_700_000_100, 'shell', null)));
    await rebind('expected pi', preview(expected('leg1', 1_700_000_100, 'pi', SID_A)));
    await rebind('expected no conversation', preview(expected('leg1', 1_700_000_100, 'claude', null)));
    await rebind('confirm, no digest', JSON.stringify({action: 'confirm', expected: e1, account: 'work', context_revision: REV_1}));
    await rebind('confirm, digest not hex', confirm(e1, 'Z'.repeat(64), REV_1));
    await rebind('confirm, revision short', confirm(e1, 'a'.repeat(64), '1'.repeat(63)));

    // refusals: the offer
    await rebind('unknown offer', preview(expected('nobody', 1_700_000_100, 'claude', SID_A)));
    await rebind('no account', preview(expected('plain', 1_700_000_107, 'claude', SID_A)));
    await rebind('already bound', preview(expected('bound', 1_700_000_108, 'claude', SID_A)));
    await rebind('restore in progress', preview(expected('marked', 1_700_000_109, 'claude', SID_A)));
    await rebind('folder gone', preview(expected('gone', 1_700_000_110, 'claude', SID_A, {cwd: path.join(work, 'nowhere')})));
    await rebind('created differs', preview(expected('leg1', 1_700_000_101, 'claude', SID_A)));
    await rebind('kind differs', preview(expected('leg1', 1_700_000_100, 'codex', SID_A)));
    await rebind('cwd differs', preview(expected('leg1', 1_700_000_100, 'claude', SID_A, {cwd: shared})));
    await rebind('conversation differs', preview(expected('leg1', 1_700_000_100, 'claude', SID_B)));
    // the registry: a contested conversation, one it does not know, one it holds instead of the snapshot's
    await rebind('contested', preview(expected('legcon', 1_700_000_103, 'claude', SID_E)));
    await rebind('unknown conversation', preview(expected('legunk', 1_700_000_104, 'claude', SID_A)));
    await rebind('registry holds another', preview(expected('legmoved', 1_700_000_105, 'claude', SID_F)));
    await rebind('the snapshot\'s, registry ignored', preview(expected('legreg', 1_700_000_101.123457, 'claude', SID_A)));
    // the profile and the transcript
    await rebind('no transcript', preview(expected('notrans', 1_700_000_106, 'claude', SID_D)));
    for (const side of sides) fs.renameSync(path.join(side.where.confDir, 'backend-profiles.json'), path.join(side.where.confDir, 'off.json'));
    await rebind('not the native mode', preview(e1));
    for (const side of sides) fs.renameSync(path.join(side.where.confDir, 'off.json'), path.join(side.where.confDir, 'backend-profiles.json'));
    fs.writeFileSync(path.join(state, 'fail'), '');
    await rebind('helper refuses', preview(e1));
    fs.rmSync(path.join(state, 'fail'));

    // previews: nothing written
    const p1 = answerOf(await rebind('leg1 preview', preview(e1)));
    const eReg = expected('legreg', 1_700_000_101.123457, 'claude', SID_B);
    const pReg = answerOf(await rebind('legreg preview', preview(eReg)));
    const eCx = expected('legcx', 1_700_000_102, 'codex', SID_C);
    const pCx = answerOf(await rebind('legcx preview', preview(eCx)));
    for (const side of sides) assert.equal(JSON.stringify(lost(side)), before.get(side), `${side.label}: a preview writes nothing`);

    // confirms
    await rebind('leg1 confirm, stale digest', confirm(e1, 'b'.repeat(64), p1.context_revision!));
    fs.writeFileSync(path.join(state, 'revision'), REV_2);
    await rebind('legcx confirm, profile changed', confirm(eCx, pCx.offer_digest!, pCx.context_revision!));
    fs.writeFileSync(path.join(state, 'revision'), REV_1);
    fs.renameSync(path.join(projects, `${SID_A}.jsonl`), path.join(shared, 'aside.jsonl'));
    await rebind('leg1 confirm, transcript gone', confirm(e1, p1.offer_digest!, p1.context_revision!));
    fs.renameSync(path.join(shared, 'aside.jsonl'), path.join(projects, `${SID_A}.jsonl`));
    await rebind('leg1 confirm', confirm(e1, p1.offer_digest!, p1.context_revision!));
    await rebind('leg1 confirm again', confirm(e1, p1.offer_digest!, p1.context_revision!));
    await rebind('leg1 preview after', preview(e1));
    await both('GET offers after', side => request('GET', '/api/restore/rebind', side.token, undefined));

    if (process.env.REBIND_DEBUG) console.log(JSON.stringify(outcomes, null, 1), failures.join('\n'), front.output());
    const statuses: Record<string, number> = {
      'GET offers': 200, 'same origin': 200, 'PUT': 405, 'over 1 MiB': 413,
      'auth none': 401, 'auth bearer': 401, 'auth cookie-and-bearer': 401, 'auth cookie-and-empty-authorization': 401,
      'auth wrong-cookie': 401, 'cross-site origin': 403, 'Sec-Fetch-Site cross-site': 200,
      'unknown offer': 409, 'no account': 409, 'already bound': 409, 'restore in progress': 409, 'folder gone': 409,
      'created differs': 409, 'kind differs': 409, 'cwd differs': 409, 'conversation differs': 409, 'contested': 409,
      'unknown conversation': 409, 'registry holds another': 409, 'the snapshot\'s, registry ignored': 409,
      'no transcript': 409, 'not the native mode': 409, 'helper refuses': 400,
      'leg1 preview': 200, 'legreg preview': 200, 'legcx preview': 200,
      'leg1 confirm, stale digest': 409, 'legcx confirm, profile changed': 409,
      'leg1 confirm, transcript gone': 409, 'leg1 confirm': 200, 'leg1 confirm again': 409, 'leg1 preview after': 409,
      'GET offers after': 200,
    };
    assert.deepEqual(outcomes.map(([name, status]) => [name, status]), outcomes.map(([name]) => [name, statuses[name] ?? 400]), 'the statuses');
    const result = (name: string) => outcomes.find(([n]) => n === name)![2];
    const notExpected = 'The offer is not the expected one';
    for (const name of ['unknown offer', 'no account', 'already bound', 'restore in progress', 'folder gone',
      'created differs', 'kind differs', 'cwd differs', 'conversation differs', 'contested', 'unknown conversation',
      'registry holds another', 'the snapshot\'s, registry ignored', 'leg1 confirm, stale digest', 'leg1 confirm again',
      'leg1 preview after'])
      assert.equal(result(name), notExpected, name);
    assert.equal(result('no transcript'), 'Bound account conversation unavailable; restore refused');
    assert.equal(result('leg1 confirm, transcript gone'), 'Bound account conversation unavailable; restore refused');
    assert.equal(result('not the native mode'), 'Account profile context unknown; resume refused');
    assert.equal(result('legcx confirm, profile changed'), 'Account profile context changed; resume refused');
    assert.deepEqual(result('GET offers'), {offers: ['leg1', 'legreg', 'legcx', 'legmoved', 'notrans', 'legrs', 'legrun'].map(name => {
      const sid = {leg1: SID_A, legreg: SID_B, legcx: SID_C, legmoved: SID_A, notrans: SID_D, legrs: SID_A, legrun: SID_A}[name]!;
      const entry = JSON.parse(seededSnapshot(work, now, '<HOME>')).lost.find((e: Entry) => e.name === name) as Entry;
      return {expected: {name, created: entry.created, agent_kind: (entry.agent as {type: string}).type, resume_id: sid, cwd: entry.cwd},
        previous_account: 'old'};
    })});
    assert.deepEqual(result('leg1 preview'), {ok: true, action: 'preview', expected: e1, previous_account: 'old',
      account: 'work', label: 'Work', config_root: root, context_revision: REV_1, offer_digest: p1.offer_digest});
    assert.match(p1.offer_digest!, /^[0-9a-f]{64}$/);
    assert.equal((result('legreg preview') as Record<string, unknown>).ok, true);
    assert.deepEqual((result('leg1 confirm') as Record<string, unknown>).action, 'confirm');
    assert.deepEqual(failures, [], `${failures.length} of ${compared} differ:\n${failures.join('\n')}`);

    // a confirm while a session starts on the host and GET /api/sessions asks for rounds that record it: both the
    // binding and the new live session must be in the snapshot after. This end-to-end step does not force the two
    // writes to interleave; that the shared process lock serialises them is ocaml/front_lifecycle/test/
    // test_snapshot_writers.ml's.
    for (const side of sides) {
      const rounds = Array.from({length: 6}, () => side.send(request('GET', '/api/sessions', side.token, undefined, 'bearer')));
      const bound = side.send(request('POST', '/api/restore/rebind', side.token, confirm(eReg, pReg.offer_digest!, pReg.context_revision!)));
      const [answer] = await Promise.all([bound, side.newSessions(['live1']), ...rounds]);
      assert.equal(answer.status, 200, `${side.label}: ${answer.body}`);
      await waitFor(`${side.label}: live1 recorded`, 30000, async () => {
        await side.send(request('GET', '/api/sessions', side.token, undefined, 'bearer'));
        return side.snapshot().live.some(entry => entry.name === 'live1');
      });
      const entry = lost(side).find(e => e.name === 'legreg')!;
      assert.equal(entry.account, 'work', `${side.label}: legreg rebound`);
      assert.equal(entry.account_context_revision, REV_1);
      assert.equal(entry.agent!.session_id, null, `${side.label}: the conversation stays the registry's`);
    }

    // what each side holds: the rebound offers, the others unchanged, no session started, boards and mail kept
    const held = async (side: Side) => {
      const seeded = new Map((JSON.parse(seededSnapshot(work, now, side.where.home)).lost as Entry[]).map(e => [e.name, e]));
      const listed = await hostRequest(side.socket, {op: 'list'}) as {name: string}[];
      return {
        offers: lost(side).map(e => {
          const was = seeded.get(e.name)!;
          const changed = Object.keys({...was, ...e}).filter(k => JSON.stringify(was[k]) !== JSON.stringify(e[k])).sort();
          return [e.name, changed, e.account ?? null, e.account_context_revision ?? null];
        }).sort(),
        registry: (JSON.parse(fs.readFileSync(path.join(side.where.confDir, 'session-identities.json'), 'utf8')) as
          {entries: {session: {name: string}; id: string | null; state: string}[]}).entries
          .map(e => [e.session.name, e.id, e.state]).sort(),
        sessions: listed.map(item => item.name).sort(),
        boards: Object.keys((JSON.parse(fs.readFileSync(path.join(side.where.confDir, 'board.json'), 'utf8')) as {boards: object}).boards),
      };
    };
    const pythonHeld = await held(python);
    assert.deepEqual(await held(front), pythonHeld, 'the offers, registry, sessions and boards');
    assert.deepEqual(pythonHeld.offers.filter(([, changed]) => (changed as string[]).length > 0),
      [['leg1', ['account', 'account_context_revision'], 'work', REV_1], ['legreg', ['account', 'account_context_revision'], 'work', REV_1]]);
    assert.deepEqual(pythonHeld.sessions, ['live1']);

    // offers in the side's home (their folder, hence their digest, differs by side): legrs rebound, then restored,
    // resumed from the profile's root, its board and mail carried
    const inHome = (side: Side, name: string, created: number) =>
      expected(name, created, 'claude', SID_A, {cwd: path.join(side.where.home, 'work')});
    const eRs = (side: Side) => inHome(side, 'legrs', 1_700_000_111);
    const eRun = (side: Side) => inHome(side, 'legrun', 1_700_000_112);
    const homeDigest = new Map<Side, string>();
    const previewInHome = async (exp: (side: Side) => unknown) => {
      for (const side of sides) {
        const answer = await side.send(request('POST', '/api/restore/rebind', side.token, preview(exp(side))));
        assert.equal(answer.status, 200, `${side.label}: ${answer.body}`);
        const digest = (JSON.parse(answer.body) as {offer_digest: string}).offer_digest;
        homeDigest.set(side, digest);
        digests.set(side, [...(digests.get(side) ?? []), digest]);
      }
    };
    await previewInHome(eRs);
    const rs = await both('legrs confirm', side => request('POST', '/api/restore/rebind', side.token,
      confirm(eRs(side), homeDigest.get(side)!, REV_1)));
    assert.equal(rs[0]!.status, 200, rs[0]!.body);
    assert.equal((JSON.parse(rs[0]!.body) as {offer_digest: string}).offer_digest, '<DIGEST>');
    const restored = await both('restore legrs', side => request('POST', '/api/restore', side.token, '{"names":["legrs"]}', 'bearer'));
    assert.equal(restored[0]!.status, 200);
    assert.deepEqual(JSON.parse(restored[0]!.body), {results: {legrs: {ok: true, id: 'legrs', resumed: true}}});
    for (const side of sides) {
      const live = await hostRequest(side.socket, {op: 'list'}) as {name: string; created: number}[];
      const created = live.find(item => item.name === 'legrs')!.created;
      const board = JSON.parse(fs.readFileSync(path.join(side.where.confDir, 'board.json'), 'utf8')) as {boards: Record<string, {created: number}>};
      assert.equal(board.boards.legrs!.created, created, `${side.label}: the board followed legrs`);
      const mail = JSON.parse(fs.readFileSync(path.join(side.where.confDir, 'agent-mail.json'), 'utf8')) as
        {messages: {source: {id: string; created: number}; target: {id: string; created: number}}[]};
      assert.deepEqual(mail.messages.map(m => [m.source.id, m.source.created === created, m.target.id, m.target.created === created]),
        [['legcx', false, 'legrs', true], ['legrs', true, 'legcx', false]], `${side.label}: the mail followed legrs`);
      const dump = path.join(side.where.home, 'agent-env-legrs');
      await waitFor(`${side.label}: legrs's environment`, 15000, async () => fs.existsSync(dump) && fs.statSync(dump).size > 0);
      const env = fs.readFileSync(dump, 'utf8');
      assert.match(env, new RegExp(`^CLAUDE_CONFIG_DIR=${root}$`, 'm'), `${side.label}: resumed from the profile's root`);
      const argv = fs.readFileSync(path.join(side.where.home, 'agent-argv-legrs'), 'utf8').split('\n');
      assert.ok(argv.includes('--resume') && argv.includes(SID_A), `${side.label}: ${argv.join(' ')}`);
    }

    // legrun names the conversation legrs now runs: server.py's rebind has no running-conversation guard (the
    // restore has one), so the rebind is accepted and the restore refuses
    await previewInHome(eRun);
    const run = await both('legrun confirm, its conversation running', side => request('POST', '/api/restore/rebind', side.token,
      confirm(eRun(side), homeDigest.get(side)!, REV_1)));
    assert.equal(run[0]!.status, 200, run[0]!.body);
    const refused = await both('restore legrun, its conversation running', side =>
      request('POST', '/api/restore', side.token, '{"names":["legrun"]}', 'bearer'));
    assert.equal(refused[0]!.status, 200);
    assert.deepEqual(JSON.parse(refused[0]!.body), {results: {legrun: {ok: false,
      error: 'This conversation is already running (another session): nothing was restarted'}}});
    for (const side of sides)
      assert.deepEqual([...(await side.listed()).keys()].sort(), ['legrs', 'live1'], `${side.label}: legrun not started`);
    assert.deepEqual(failures, [], `${failures.length} of ${compared} differ:\n${failures.join('\n')}`);
    for (const side of sides)
      assert.doesNotMatch(side.output(), /handler failed|native route:|Traceback/, `${side.label}: a failure was logged`);
    console.log(`rebind: ${compared} requests compared, 0 differ`);
  } finally {
    for (const side of sides) {
      await side.stopServer().catch(() => undefined);
      await side.stopHost().catch(() => undefined);
      removeScratch(side.where.scratch);
    }
    removeScratch(shared);
  }
});
