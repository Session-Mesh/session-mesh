// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// POST /api/restore answered by the front's restore owner (ocaml/web/lifecycle/restore_owner.ml) against server.py.
// Each side has its own home, configuration directory and real native PTY host, with fake agent programs in
// ~/.local/bin. Sessions are started through POST /api/new and arranged through POST /api/organize; then the PTY host
// is killed and started again: the listing that follows turns the sessions it ran into restore offers (a kill through
// /api/kill forgets a session instead). Offers seeded in the recovery snapshot before the servers start cover the
// rest: the saved order, a board to carry, an account-bound offer in the native profile mode, the exact restore.
// Both sides get the same requests in the same order; every answer must be equal but for the headers each server
// writes itself and the creation times each host gives; the statuses and the outcomes are pinned. Then each side's
// PTY host, snapshot, organisation and boards must show the same thing, and the session token a relaunched agent
// received must be sessiontoken.issue(name, nonce) of its new incarnation.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {removeScratch, REPO, scratchHome} from './mesh-server-lib.ts';
import {request as hostRequest, waitFor} from './ptyhost-wire-lib.ts';
import {HISTORY, HOST, http, Side, type Normal} from './web-front-sides-lib.ts';

const PYTHON = process.env.MESH_PYTHON || 'python3';
const SID = '11111111-2222-4333-8444-555555555555';      // the conversation c1 resumes (its transcript exists)
const ACCOUNT_SID = '66666666-7777-4888-8999-aaaaaaaaaaaa';
const OLD_SID = '77777777-8888-4999-8aaa-bbbbbbbbbbbb';   // an offer lost two days ago, its transcript kept
const NONCE = '0123456789abcdef0123456789abcdef';
const EMPTY_BOARD = {elements: [], appState: {}, files: {}, version: 0};

/** A fake agent: answers --version, else records its words and environment and waits, its process named as the
 * agent (argv[0]) so that the listing recognises it. */
function fakeAgent(bin: string, name: string, version: string): void {
  fs.writeFileSync(path.join(bin, name), `#!/bin/bash
case "$1" in --version) echo '${version}'; exit 0;; esac
printf '%s\\n' "$0" "$@" > "$HOME/agent-argv-$MESH_SESSION"
env > "$HOME/agent-env-$MESH_SESSION"
exec -a "$0" bash -c 'sleep 600; :' "$0" "$@"
`, {mode: 0o755});
}

function pythonToken(confDir: string, name: string, nonce: string): string {
  return execFileSync(PYTHON, ['-I', '-c', `
import pathlib, sys
sys.path.insert(0, ${JSON.stringify(REPO)})
import sessiontoken
sessiontoken.configure(pathlib.Path(sys.argv[1], "token").read_text().strip())
print(sessiontoken.issue(sys.argv[2], sys.argv[3]))
`, confDir, name, nonce], {encoding: 'utf8'}).trim();
}

type Listed = {name: string; created: number; cwd: string; meta: Record<string, unknown>; [key: string]: unknown};
type Entry = {name: string; created: number; cwd: string; agent: Record<string, unknown> | null; org: Record<string, unknown>;
  restoring?: unknown; [key: string]: unknown};

/** The side's own values replaced by placeholders: its folders, and the creation times its host gave. */
function placeholders(side: Side, text: string): string {
  return text.replaceAll(side.where.confDir, '<CONF>').replaceAll(side.where.home, '<HOME>')
    .replaceAll(side.where.scratch, '<SCRATCH>')
    .replace(/"created":\s*(\d{10,}(\.\d+)?)/g, (whole, value: string) => SEEDED.has(Number(value)) ? whole : '"created":"<CREATED>"');
}

const SEEDED = new Set([1_700_000_000.5, 1_700_000_001, 1_700_000_002, 1_700_000_003, 1_700_000_004, 1_700_000_005,
  1_700_000_006, 1_700_000_007, 1_700_000_008]);

/** Offers seeded before the servers start: lost a minute ago, so that their mail retention has not ended. */
function seededSnapshot(home: string, outside: string): string {
  const now = Date.now() / 1000;
  const work = path.join(home, 'work');
  const lost = (name: string, created: number, extra: Partial<Entry> = {}) => ({name, cwd: work, created, agent: null,
    cmd: null, lost_at: now - 60, org: {label: null, folder: null, rank: null}, ...extra});
  return JSON.stringify({version: 1, host: null, live: [], lost: [
    lost('old1', 1_700_000_000.5, {org: {label: 'First', folder: null, rank: 1}}),
    lost('old2', 1_700_000_001, {org: {label: null, folder: null, rank: 0}}),
    lost('old3', 1_700_000_002),
    lost('gone', 1_700_000_003, {cwd: path.join(home, 'nowhere')}),
    lost('acct', 1_700_000_004, {agent: {type: 'claude', session_id: ACCOUNT_SID, argv: ['claude']}, account: 'work'}),
    lost('exact1', 1_700_000_005),
    // an exact restore of this one is refused after its intent is written (outside the workspace roots): withdrawn
    lost('outside', 1_700_000_006, {cwd: outside}),
    // an exact restore was recorded and its session never appeared
    lost('marked', 1_700_000_007, {restoring: {nonce: NONCE}}),
    // its mail retention ended: nothing to carry, a note says so
    lost('oldc', 1_700_000_008, {agent: {type: 'claude', session_id: OLD_SID, argv: ['claude']}, lost_at: now - 2 * 86400}),
  ]}, null, 1);
}

test('the front restores lost sessions as server.py does (POST /api/restore), on real PTY hosts', {timeout: 900_000}, async () => {
  assert.ok(fs.existsSync(HISTORY), `mesh-history is required: ${HISTORY}`);
  const python = new Side('python', await scratchHome('front-restore-py-', {MESH_MESH_HISTORY_CMD: HISTORY}));
  const front = new Side('front', await scratchHome('front-restore-oc-', {MESH_MESH_HISTORY_CMD: HISTORY}));
  const sides = [python, front];
  let compared = 0;
  const outcomes: [string, number, unknown][] = [];
  const failures: string[] = [];
  /** The same request to each side in turn, built for that side; their answers must be equal. */
  const both = async (name: string, make: (side: Side) => Buffer | Promise<Buffer>): Promise<Normal[]> => {
    const answers: Normal[] = [];
    for (const side of sides) {
      const answer = await side.send(await make(side));
      const body = placeholders(side, answer.body);
      // a creation time each host gives has its own length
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
  const restore = (name: string, body: string | Buffer | ((side: Side) => string)) =>
    both(name, side => http('POST', '/api/restore', side.token, typeof body === 'function' ? body(side) : body));
  const sessionsOf = async (side: Side): Promise<Record<string, unknown>> =>
    JSON.parse((await side.send(http('GET', '/api/sessions', side.token))).body) as Record<string, unknown>;
  const restorable = async (side: Side): Promise<string[]> =>
    ((await sessionsOf(side)).restorable as {name: string}[] ?? []).map(offer => offer.name).sort();
  try {
    for (const side of sides) {
      const bin = path.join(side.where.home, '.local', 'bin');
      fs.mkdirSync(bin, {recursive: true});
      fakeAgent(bin, 'claude', '2.1.100 (Claude Code)');
      fakeAgent(bin, 'codex', 'codex-cli 0.140.0');
      fs.mkdirSync(path.join(side.where.home, 'work', 'proj'), {recursive: true});
      // c1's conversation has a transcript; c2's does not, in a folder that exists: c2 comes back as a shell
      const projects = path.join(side.where.home, '.claude', 'projects', 'proj');
      fs.mkdirSync(projects, {recursive: true});
      fs.writeFileSync(path.join(projects, `${SID}.jsonl`), '{}\n');
      fs.writeFileSync(path.join(projects, `${OLD_SID}.jsonl`), '{}\n');
      fs.mkdirSync(path.join(side.where.scratch, 'outside'));
      const settings = path.join(side.where.scratch, 'launch-settings.json');
      fs.writeFileSync(settings, JSON.stringify({v: 1, workspace_roots: [side.where.home],
        enabled_agents: ['claude', 'codex']}));
      side.where.env.MESH_LAUNCH_SETTINGS = settings;
      const platform = path.join(side.where.scratch, 'mesh-platform');
      fs.writeFileSync(platform, `#!/bin/sh
case "$2" in
list) echo '{"accounts": []}';;
*) echo '{"error": "unsupported"}'; exit 2;;
esac
`, {mode: 0o755});
      side.where.env.MESH_MESH_PLATFORM_CMD = platform;
      fs.mkdirSync(side.where.confDir, {recursive: true, mode: 0o700});
      fs.writeFileSync(path.join(side.where.confDir, 'accounts.json'), '{}', {mode: 0o600});
      fs.writeFileSync(path.join(side.where.confDir, 'sessions-snapshot.json'), seededSnapshot(side.where.home, path.join(side.where.scratch, 'outside')), {mode: 0o600});
      // the board of old1's offered incarnation: a restore carries it to the new one
      fs.writeFileSync(path.join(side.where.confDir, 'board.json'), JSON.stringify({version: 1, boards: {
        old1: {created: 1_700_000_000.5, document: {...EMPTY_BOARD, elements: [{id: 'kept'}]}},
      }}), {mode: 0o600});
      await side.startHost();
    }
    await python.startServer();
    fs.writeFileSync(path.join(front.where.confDir, 'token'), python.token + '\n', {mode: 0o600});
    fs.writeFileSync(path.join(front.where.confDir, 'cookie-generation'), '0\n', {mode: 0o600});
    await front.startServer();
    front.token = python.token;

    // the sessions the host restart will turn into offers, arranged as the page arranges them
    const proj = (side: Side) => path.join(side.where.home, 'work', 'proj');
    for (const side of sides) {
      const post = async (target: string, body: unknown) => {
        const answer = await side.send(http('POST', target, side.token, JSON.stringify(body)));
        assert.equal(answer.status, 200, `${side.label} ${target} ${JSON.stringify(body)}: ${answer.body}`);
      };
      await post('/api/new', {cwd: proj(side), name: 'sh1'});
      await post('/api/new', {cwd: proj(side), preset: 'claude', name: 'c1'});
      await post('/api/new', {cwd: proj(side), preset: 'claude', name: 'c2'});
      await post('/api/new', {cwd: proj(side), preset: 'codex', name: 'x1'});
      await post('/api/organize', {op: 'folder-add', name: 'F'});
      await post('/api/organize', {op: 'move', id: 'sh1', folder: 'F'});
      await post('/api/organize', {op: 'rename', id: 'sh1', label: 'Shell one'});
    }
    // c1 claimed SID, c2 another conversation: the claims of the launches, written in the identity registry
    for (const side of sides) {
      const file = path.join(side.where.confDir, 'session-identities.json');
      await waitFor(`${side.label}: the launch claims`, 15000, async () => fs.existsSync(file));
      const registry = JSON.parse(fs.readFileSync(file, 'utf8')) as {entries: {session: {name: string}; id: string}[]};
      const c1 = registry.entries.find(entry => entry.session.name === 'c1')!;
      // the transcript is the claimed conversation's
      fs.renameSync(path.join(side.where.home, '.claude', 'projects', 'proj', `${SID}.jsonl`),
        path.join(side.where.home, '.claude', 'projects', 'proj', `${c1.id}.jsonl`));
    }
    // a round records the agents in the snapshot
    for (const side of sides)
      await waitFor(`${side.label}: the sessions recorded live`, 30000, async () => {
        await sessionsOf(side);
        const live = side.snapshot().live as unknown as Entry[];
        const agents = new Map(live.map(entry => [entry.name, entry.agent?.type ?? null]));
        return agents.get('sh1') === null && agents.get('c1') === 'claude' && agents.get('c2') === 'claude' && agents.get('x1') === 'codex';
      });

    // the PTY host dies and starts again: the sessions it ran become offers
    for (const side of sides) {
      await side.stopHost();
      for (const file of fs.readdirSync(side.where.home)) if (/^agent-(argv|env)-/.test(file)) fs.rmSync(path.join(side.where.home, file));
      await side.startHost();
    }
    const offered = ['acct', 'c1', 'c2', 'exact1', 'marked', 'old1', 'old2', 'old3', 'oldc', 'outside', 'sh1', 'x1'];
    for (const side of sides)
      await waitFor(`${side.label}: the offers`, 30000, async () => JSON.stringify(await restorable(side)) === JSON.stringify(offered));
    if (process.env.RESTORE_DEBUG) for (const side of sides) console.log(side.label, JSON.stringify(side.snapshot(), null, 1));

    // refusals of the body
    await restore('empty body', '');
    await restore('not json', '{"names":');
    await restore('array', '[]');
    await restore('names missing', '{}');
    await restore('names not a list', '{"names":"old1"}');
    await restore('a name not a string', '{"names":["old1",3]}');
    await restore('an invalid name', '{"names":["a b"]}');
    await restore('51 names', JSON.stringify({names: Array.from({length: 51}, (_, i) => `n${i}`)}));
    await restore('bad utf-8', Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d]));
    await restore('over 1 MiB', JSON.stringify({names: [], pad: 'x'.repeat(1 << 20)}));
    await both('GET', side => http('GET', '/api/restore', side.token));
    await both('no credential', () => Buffer.from(`POST /api/restore HTTP/1.1\r\nHost: ${HOST}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`));
    // the guarded body
    const expected = (side: Side, name: string, created: number, more: Record<string, unknown> = {}) =>
      ({name, created, agent_kind: 'shell', resume_id: null, cwd: path.join(side.where.home, 'work'), ...more});
    await restore('exact, a key more', side => JSON.stringify({names: ['exact1'], expected: expected(side, 'exact1', 1_700_000_005), x: 1}));
    await restore('exact, names not [name]', side => JSON.stringify({names: ['old3'], expected: expected(side, 'exact1', 1_700_000_005)}));
    await restore('exact, expected not closed', side => JSON.stringify({names: ['exact1'], expected: {...expected(side, 'exact1', 1_700_000_005), y: 2}}));
    await restore('exact, kind unknown', side => JSON.stringify({names: ['exact1'], expected: expected(side, 'exact1', 1_700_000_005, {agent_kind: 'x'})}));
    await restore('exact, a shell with a resume id', side => JSON.stringify({names: ['exact1'], expected: expected(side, 'exact1', 1_700_000_005, {resume_id: SID})}));

    // outcomes that create nothing
    await restore('empty list', '{"names":[]}');
    await restore('unknown offer', '{"names":["nobody"]}');
    await restore('folder gone', '{"names":["gone"]}');
    await restore('exact, mismatching created and cwd', side =>
      JSON.stringify({names: ['exact1'], expected: expected(side, 'exact1', 1_700_000_006, {cwd: '/elsewhere'})}));
    await restore('exact, mismatching kind', side =>
      JSON.stringify({names: ['exact1'], expected: expected(side, 'exact1', 1_700_000_005, {agent_kind: 'claude', resume_id: SID})}));
    await restore('exact, not found', side => JSON.stringify({names: ['nobody'], expected: expected(side, 'nobody', 1_700_000_005)}));

    await restore('outside the roots', '{"names":["outside"]}');
    await restore('outside the roots, exact', side => JSON.stringify({names: ['outside'],
      expected: {...expected(side, 'outside', 1_700_000_006), cwd: path.join(side.where.scratch, 'outside')}}));
    await restore('marked', '{"names":["marked"]}');
    await restore('marked, exact', side => JSON.stringify({names: ['marked'], expected: expected(side, 'marked', 1_700_000_007)}));

    // the account-bound offer in the native profile mode (backend-profiles.json, or a backend-profiles.migrated that
    // is only a link), with no account context revision: refused, on both paths
    for (const side of sides) fs.writeFileSync(path.join(side.where.confDir, 'backend-profiles.json'), '{}', {mode: 0o600});
    await restore('account-bound, native mode', '{"names":["acct"]}');
    for (const side of sides) {
      fs.rmSync(path.join(side.where.confDir, 'backend-profiles.json'));
      fs.symlinkSync(path.join(side.where.confDir, 'nowhere'), path.join(side.where.confDir, 'backend-profiles.migrated'));
    }
    await restore('account-bound, native mode, exact', side => JSON.stringify({names: ['acct'],
      expected: {name: 'acct', created: 1_700_000_004, agent_kind: 'claude', resume_id: ACCOUNT_SID, cwd: path.join(side.where.home, 'work')}}));
    for (const side of sides) fs.rmSync(path.join(side.where.confDir, 'backend-profiles.migrated'));

    // restores: several names in the saved order (old2 is ranked before old1), a duplicate counted once
    await restore('old1 and old2', '{"names":["old1","old2","old1"]}');
    await restore('the agents and the shell', '{"names":["x1","c2","c1","sh1"]}');
    await restore('c1 again', '{"names":["c1"]}');
    await restore('oldc, retention ended', '{"names":["oldc"]}');
    await restore('exact1, exact', side => JSON.stringify({names: ['exact1'], expected: expected(side, 'exact1', 1_700_000_005)}));
    await restore('exact1, exact, again', side => JSON.stringify({names: ['exact1'], expected: expected(side, 'exact1', 1_700_000_005)}));
    // a discarded offer is gone
    await both('discard old3', side => http('POST', '/api/restore/discard', side.token, '{"names":["old3"]}'));
    await restore('old3 after its discard', '{"names":["old3"]}');
    // a kill forgets the session: never offered again
    await both('kill sh1', async side => http('POST', '/api/kill/sh1', side.token, JSON.stringify({created: (await side.listed()).get('sh1')})));
    for (const side of sides) await waitFor(`${side.label}: sh1 stopped`, 10000, async () => !(await side.listed()).has('sh1'));
    await restore('sh1 after its kill', '{"names":["sh1"]}');

    if (process.env.RESTORE_DEBUG) console.log(JSON.stringify(outcomes, null, 1), failures.join('\n'), front.output());
    // the statuses and the outcomes themselves: the same failure on both sides must not pass
    const statuses: Record<string, number> = {
      'over 1 MiB': 413, 'GET': 405, 'no credential': 401,
      'empty list': 200, 'unknown offer': 200, 'folder gone': 200, 'exact, mismatching created and cwd': 200,
      'exact, mismatching kind': 200, 'exact, not found': 200, 'account-bound, native mode': 200,
      'account-bound, native mode, exact': 200, 'old1 and old2': 200, 'the agents and the shell': 200, 'c1 again': 200,
      'exact1, exact': 200, 'exact1, exact, again': 200, 'discard old3': 200, 'old3 after its discard': 200,
      'outside the roots': 200, 'outside the roots, exact': 200, 'marked': 200, 'marked, exact': 200,
      'oldc, retention ended': 200, 'kill sh1': 200, 'sh1 after its kill': 200,
    };
    assert.deepEqual(outcomes.map(([name, status]) => [name, status]), outcomes.map(([name]) => [name, statuses[name] ?? 400]), 'the statuses');
    const result = (name: string) => outcomes.find(([n]) => n === name)![2] as {results: Record<string, Record<string, unknown>>};
    const notFound = {ok: false, error: 'Not found, already restored or folder gone'};
    assert.deepEqual(result('empty list'), {results: {}});
    assert.deepEqual(result('unknown offer'), {results: {nobody: notFound}});
    assert.deepEqual(result('folder gone'), {results: {gone: notFound}});
    assert.deepEqual(result('exact, mismatching created and cwd').results.exact1,
      {ok: false, code: 'expected-mismatch', phase: 'not-started', error: 'The offer is not the expected one', mismatched: ['created', 'cwd']});
    assert.deepEqual(result('exact, mismatching kind').results.exact1,
      {ok: false, code: 'expected-mismatch', phase: 'not-started', error: 'The offer is not the expected one', mismatched: ['agent_kind']});
    assert.equal(result('exact, not found').results.nobody!.code, 'not-found');
    assert.deepEqual(result('account-bound, native mode'), {results: {acct: {ok: false, error: 'Account profile context unknown; resume refused'}}});
    assert.deepEqual(result('account-bound, native mode, exact').results.acct,
      {ok: false, code: 'launch-refused', phase: 'not-started', error: 'Account profile context unknown; resume refused', status: 409});
    const pair = result('old1 and old2').results;
    assert.deepEqual(Object.keys(pair), ['old2', 'old1'], 'restored in the saved order');
    assert.deepEqual(pair, {old2: {ok: true, id: 'old2', resumed: false}, old1: {ok: true, id: 'old1', resumed: false}});
    const agents = result('the agents and the shell').results;
    assert.deepEqual(Object.keys(agents), ['sh1', 'x1', 'c2', 'c1'], 'restored in the saved order');
    assert.equal(agents.c1!.resumed, true, JSON.stringify(agents.c1));
    assert.deepEqual(agents.c2, {ok: true, id: 'c2', resumed: false, note: 'Conversation not found: restarted as a plain shell'});
    assert.deepEqual(agents.x1, {ok: true, id: 'x1', resumed: false, note: 'Unknown conversation ID: restarted as a plain shell'});
    assert.deepEqual(agents.sh1, {ok: true, id: 'sh1', resumed: false});
    assert.deepEqual(result('c1 again'), {results: {c1: notFound}});
    assert.deepEqual(result('exact1, exact').results.exact1, {ok: true, id: 'exact1', created: '<CREATED>', resumed: false,
      guarded: true, previous: {name: 'exact1', created: 1_700_000_005}});
    assert.equal(result('exact1, exact, again').results.exact1!.code, 'not-found');
    assert.deepEqual(result('old3 after its discard'), {results: {old3: notFound}});
    assert.deepEqual(result('sh1 after its kill'), {results: {sh1: notFound}});
    assert.equal(result('outside the roots').results.outside!.ok, false);
    assert.deepEqual(result('outside the roots, exact').results.outside, {ok: false, code: 'launch-refused', phase: 'not-started',
      error: result('outside the roots').results.outside!.error, status: 403});
    assert.deepEqual(result('marked'), {results: {marked: {ok: false,
      error: 'An exact restore is in progress for this offer: repeat the exact request, or discard the offer'}}});
    assert.equal(result('marked, exact').results.marked!.code, 'restore-interrupted');
    assert.deepEqual(result('oldc, retention ended'), {results: {oldc: {ok: true, id: 'oldc', resumed: true,
      warnings: ['mail expired: agent mail is kept 24 hours after the loss; none was found for this session']}}});
    assert.deepEqual(failures, [], `${failures.length} of ${compared} differ:\n${failures.join('\n')}`);

    // what each side holds now
    const state = async (side: Side) => {
      const listed = await hostRequest(side.socket, {op: 'list'}) as Listed[];
      const snapshot = side.snapshot() as unknown as {lost: Entry[]};
      const board = JSON.parse(fs.readFileSync(path.join(side.where.confDir, 'board.json'), 'utf8')) as {boards: Record<string, {created: number}>};
      const mesh = JSON.parse(fs.readFileSync(path.join(side.where.confDir, 'mesh.json'), 'utf8')) as
        {folders: string[]; sessions: Record<string, Record<string, unknown>>; order: string[]};
      const created = new Map(listed.map(item => [item.name, item.created]));
      return {
        sessions: listed.map(item => item.name).sort(),
        offers: snapshot.lost.map(entry => [entry.name, entry.restoring ?? null]).sort(),
        // the board followed old1 to its new incarnation
        boards: Object.entries(board.boards).map(([name, b]) => [name, b.created === created.get(name)]),
        folders: mesh.folders,
        arranged: Object.entries(mesh.sessions).map(([name, e]) => [name, e.label ?? null, e.folder ?? null,
          e.created === created.get(name)]).sort(),
        order: mesh.order,
      };
    };
    const held = await state(python);
    assert.deepEqual(await state(front), held, 'the sessions, offers, boards and organisation');
    assert.deepEqual(held.sessions, ['c1', 'c2', 'exact1', 'old1', 'old2', 'oldc', 'x1']);
    assert.deepEqual(held.offers, [['acct', null], ['gone', null], ['marked', {nonce: NONCE}], ['outside', null]],
      'the refused offers kept, the withdrawn intent gone, the recorded one kept');
    assert.deepEqual(held.boards, [['old1', true]]);
    if (process.env.RESTORE_DEBUG) console.log(JSON.stringify(held, null, 1));

    // the session token of the relaunched agent: sessiontoken.issue(name, nonce) of its new incarnation
    for (const side of sides) {
      const c1 = (await hostRequest(side.socket, {op: 'list'}) as Listed[]).find(item => item.name === 'c1')!;
      const dump = path.join(side.where.home, 'agent-env-c1');
      await waitFor(`${side.label}: the relaunched agent's environment`, 15000, async () => fs.existsSync(dump) && fs.statSync(dump).size > 0);
      const env = new Map(fs.readFileSync(dump, 'utf8').split('\n').map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
      assert.equal(env.get('MESH_SESSION'), 'c1');
      assert.equal(env.get('MESH_SESSION_TOKEN'), pythonToken(side.where.confDir, 'c1', String(c1.meta.nonce)), `${side.label}: the token`);
      const argv = fs.readFileSync(path.join(side.where.home, 'agent-argv-c1'), 'utf8').split('\n');
      assert.ok(argv.includes('--resume'), `${side.label}: c1 resumed: ${argv.join(' ')}`);
    }
    for (const side of sides)
      assert.doesNotMatch(side.output(), /handler failed|native route:|Traceback/, `${side.label}: a failure was logged`);
    console.log(`restore: ${compared} requests compared, 0 differ`);
  } finally {
    for (const side of sides) {
      await side.stopServer().catch(() => undefined);
      await side.stopHost().catch(() => undefined);
      removeScratch(side.where.scratch);
    }
  }
});
