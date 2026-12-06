// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// What a restore of a lost session resumes, in server.py and in its OCaml port (ocaml/launch_effects/restore_launch.ml,
// ocaml/launch/launch_inject.ml): agentmcp.inject, _resume_argv, _conversation_found_in_root, _conversation_missing,
// discover.pi_session_path, the disk part of _restore_identity, _unavailable_pi_profile_offer,
// _restore_launch_context and _verified_restore_context. Every case runs in the real server.py (imported once by
// `python3 -I`; os.environ is the process environment updated with the case's variables) and in the probe
// ocaml/launch_effects/test/restore_launch_probe.exe (MESH_RESTORE_LAUNCH_PROBE, tests/native-probes.txt), on the same
// transcripts, links and fake Mesh programs. The outcome (the value, or the HTTP status and text, or the class of any
// other exception) is compared as serialised JSON, so key order counts. The whole set runs twice: with an
// installation that has the board bridge, the tracker and the project hook, and with one that has none.
//
// Pinned on both sides: account_folder answers from the case's table, the native profile mode from the case (Python:
// backend-profiles.json written or removed in MESH_CONF_DIR), and
// _profile_launch_context (the accounts program) answers the case's context or refusal; its calls are compared. For
// the identity cases respawn.restore_identity answers the case's (entry, reason): only the disk part is compared here.
//
// Deviations, checked apart (DEVIATIONS): a board configuration that Python's json.loads or tomllib reads and the
// strict readers refuse (a repeated JSON key, a JSON NaN, a float overflow such as 1e400, an integer beyond 63 bits)
// is refused by the port (`refused`), where Python keeps going; a bound Pi profile without a history root is refused
// (Python looks in the ambient Pi folder, or raises KeyError); a conversation id is matched literally, never as a glob;
// an alias that is not a str is refused before the accounts helper.
//
// server.py's answers are recorded in tests/fixtures/golden/restore-launch.json (tests/helpers/golden.ts, the
// scratch directory and the checkout as placeholders): without server.py, the probe is checked against them.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {Golden, pathsUnder} from './helpers/golden.ts';
import {nativeProbe} from './native-probe.ts';

const REPO = fs.realpathSync(path.resolve(import.meta.dirname, '..'));
const PROBE = nativeProbe('MESH_RESTORE_LAUNCH_PROBE');
const PYTHON = process.env.MESH_PYTHON || 'python3';
const W = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-rl-')));
after(() => fs.rmSync(W, {recursive: true, force: true}));
// The default-context revisions are digests of a folder under W (one in an answer, or an agent folder of HOME):
// recorded as the folder, computed again on reading.
const GOLDEN = new Golden('restore-launch', {'<scratch>': W, '<repo>': REPO}, [{
  name: 'revision',
  candidates: text => [...pathsUnder(text, W), path.join(HOME, '.claude'), path.join(HOME, '.codex'), ACCOUNT_CODEX].flatMap(root =>
    [`claude|implicit|${root}`, `claude|explicit|${root}`, ...['codex', 'pi', 'copilot', 'gemini', 'opencode', 'vibe', 'agy'].map(kind => `${kind}|implicit|${root}`)]),
  compute: argument => {
    const [kind, mode, root] = argument.split('|');
    return crypto.createHash('sha256').update(kind === 'claude'
      ? `mesh-default-v2\0claude\0${root}\0${mode}` : `mesh-default-v1\0${kind}\0${root}`).digest('hex');
  },
}]);

const DRIVER = `
import asyncio, json, os, sys
sys.path.insert(0, ${JSON.stringify(REPO)})
cases = json.loads(sys.stdin.read())
import server, agentmcp, discover, respawn
from aiohttp import web
base = dict(os.environ)

def run(case):
    os.environ.clear()
    os.environ.update(base)
    os.environ.update(case.get("env") or {})
    folders = case.get("folders") or {}
    # as server.account_folder compares ids: an alias that is not a str names no folder
    server.account_folder = lambda account, kind: folders.get(account) if isinstance(account, str) else None
    calls = []
    async def profile(account, agent, expected_revision=None):
        calls.append([account, agent, expected_revision])
        answer = case.get("profile")
        if isinstance(answer, dict) and set(answer) == {"status", "text"}:
            raise web.HTTPConflict(text=answer["text"])
        return answer
    server._profile_launch_context = profile
    server._native_profile_mode = lambda: case.get("native") is True
    marker = server.CONF_DIR / "backend-profiles.json"   # _restore_launch_context reads the file itself
    if case.get("native") is True:
        marker.write_text("{}")
    elif os.path.lexists(marker):
        marker.unlink()
    respawn.restore_identity = lambda entry: (entry, case.get("reason"))
    op = case["op"]
    extra = {}
    try:
        if op == "inject":
            out = {"ok": agentmcp.inject(case["kind"], case["argv"])}
        elif op == "resume":
            out = {"ok": server._resume_argv(case["agent"], case.get("context"))}
        elif op == "found":
            layout = server._conversation_layout(case["kind"], case["sid"])
            out = {"ok": bool(layout) and server._conversation_found_in_root(case.get("root"), layout[2], layout[3])}
        elif op == "missing":
            out = {"ok": server._conversation_missing(case["kind"], case["sid"], case.get("account"),
                                                      bound_default_root=case.get("bound"))}
        elif op == "pi_path":
            out = {"ok": discover.pi_session_path(case["sid"], case.get("dir"))}
        elif op == "identity":
            entry, reason = server._restore_identity(case["entry"])
            out = {"ok": [entry, reason]}
        elif op == "pi_offer":
            out = {"ok": server._unavailable_pi_profile_offer(case["entry"])}
        elif op in ("launch_context", "verified"):
            f = server._verified_restore_context if op == "verified" else server._restore_launch_context
            try:
                out = {"ok": asyncio.run(f(case["entry"]))}
            finally:
                extra["calls"] = calls
        else:
            raise SystemExit("unknown op " + op)
    except web.HTTPException as exc:
        out = {"status": exc.status, "text": exc.text}
    except Exception as exc:
        out = {"crash": type(exc).__name__}
    out.update(extra)
    return out

print(json.dumps([run(case) for case in cases]))
`;

type Case = Record<string, unknown> & {name: string; op: string};

const HOME = path.join(W, 'home');
const S = {
  claude: '0a1b2c3d-1111-4222-8333-444455556666',
  claudeAlt: '0a1b2c3d-2222-4222-8333-444455556666',
  claudeHidden: '0a1b2c3d-3333-4222-8333-444455556666',
  claudeDangling: '0a1b2c3d-4444-4222-8333-444455556666',
  claudeDir: '0a1b2c3d-5555-4222-8333-444455556666',
  claudeAccount: '0a1b2c3d-6666-4222-8333-444455556666',
  codex: '019a0000-1111-7000-8000-000000000001',
  codexEdge: '019a0000-1111-7000-8000-000000000002',
  codexDeep: '019a0000-1111-7000-8000-000000000003',
  codexAccount: '019a0000-1111-7000-8000-000000000004',
  pi: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
  piDup: 'aaaaaaaa-bbbb-cccc-dddd-000000000002',
  piV2: 'aaaaaaaa-bbbb-cccc-dddd-000000000003',
  piFloat: 'aaaaaaaa-bbbb-cccc-dddd-000000000004',
  piOut: 'aaaaaaaa-bbbb-cccc-dddd-000000000005',
  piAlt: 'aaaaaaaa-bbbb-cccc-dddd-000000000006',
  piHistory: 'aaaaaaaa-bbbb-cccc-dddd-000000000007',
  gone: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
};
const P = (...parts: string[]) => path.join(W, ...parts);
const ACCOUNT_CLAUDE = P('accounts', 'work', 'claude');
const ACCOUNT_CODEX = P('accounts', 'work', 'codex');
const EMPTY_ACCOUNT = P('accounts', 'empty');
const PI_HISTORY = P('pi-history');
const revision = (kind: string, root: string) =>
  crypto.createHash('sha256').update(kind === 'claude'
    ? `mesh-default-v2\0claude\0${root}\0implicit` : `mesh-default-v1\0${kind}\0${root}`).digest('hex');
const R = 'a'.repeat(64);

function write(file: string, text = '{}\n') {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, text);
}

function executable(file: string) {
  write(file, '#!/bin/sh\nexit 0\n');
  fs.chmodSync(file, 0o755);
}

const piHeader = (id: string, version: unknown = 3, type = 'session') =>
  `${JSON.stringify({type, version, id, cwd: '/w', timestamp: '2026-01-01T00:00:00Z'})}\n{"type":"message"}\n`;

function setup() {
  // the installation with the board bridge, the tracker and the project hook; and one without any
  for (const name of ['mesh-board-mcp', 'work-mcp', 'work-read', 'mesh-event']) executable(P('bin-full', name));
  fs.mkdirSync(P('bin-none'), {recursive: true});
  // Claude transcripts
  write(path.join(HOME, '.claude', 'projects', 'p1', `${S.claude}.jsonl`));
  write(path.join(HOME, '.claude', 'projects', '.hidden', `${S.claudeHidden}.jsonl`));
  fs.symlinkSync(P('nowhere'), path.join(HOME, '.claude', 'projects', 'p1', `${S.claudeDangling}.jsonl`));
  fs.mkdirSync(path.join(HOME, '.claude', 'projects', 'p1', `${S.claudeDir}.jsonl`), {recursive: true});
  write(P('claude-alt', 'projects', 'p', `${S.claudeAlt}.jsonl`));
  write(path.join(ACCOUNT_CLAUDE, 'projects', 'q', `${S.claudeAccount}.jsonl`));
  fs.mkdirSync(path.join(EMPTY_ACCOUNT, 'projects'), {recursive: true});
  // a project folder reached through a link
  write(P('linked-project', `${S.claudeAlt}.jsonl`));
  fs.symlinkSync(P('linked-project'), P('claude-alt', 'projects', 'link'));
  // Codex rollouts
  write(path.join(HOME, '.codex', 'sessions', '2026', '01', '02', `rollout-2026-01-02T00-00-00-${S.codex}.jsonl`));
  write(path.join(HOME, '.codex', 'sessions', '2026', '01', '02', `rollout--${S.codexEdge}.jsonl`));
  write(path.join(HOME, '.codex', 'sessions', '2026', '01', `rollout-x-${S.codexDeep}.jsonl`));
  write(path.join(HOME, '.codex', 'sessions', '.old', '01', '02', `rollout-x-${S.gone}.jsonl`));
  write(path.join(ACCOUNT_CODEX, 'sessions', '2026', '02', '03', `rollout-y-${S.codexAccount}.jsonl`));
  // Pi transcripts
  const sessions = path.join(HOME, '.pi', 'agent', 'sessions', '--w--');
  write(path.join(sessions, 'one.jsonl'), piHeader(S.pi));
  write(path.join(sessions, 'dup-a.jsonl'), piHeader(S.piDup));
  write(path.join(sessions, 'dup-b.jsonl'), piHeader(S.piDup));
  write(path.join(sessions, 'v2.jsonl'), piHeader(S.piV2, 2));
  write(path.join(sessions, 'float.jsonl'), piHeader(S.piFloat, 3.0));
  write(path.join(sessions, '.hidden.jsonl'), piHeader(S.gone));
  write(path.join(sessions, 'notjson.jsonl'), 'not json\n');
  write(path.join(sessions, 'other.txt'), piHeader(S.gone));
  write(P('pi-alt', 'sessions', 'x', 'alt.jsonl'), piHeader(S.piAlt));
  write(path.join(PI_HISTORY, 'h.jsonl'), piHeader(S.piHistory));
  write(P('pi-outside', 'out.jsonl'), piHeader(S.piOut));
  fs.symlinkSync(P('pi-outside', 'out.jsonl'), path.join(PI_HISTORY, 'out.jsonl'));
}

function cases(): Case[] {
  const out: Case[] = [];
  const add = (name: string, op: string, more: Record<string, unknown> = {}) => out.push({name, op, ...more});

  // agentmcp.inject
  const oldBoard = {command: '/opt/old/old-board-mcp', args: []};
  const mcp = (servers: Record<string, unknown>, more: Record<string, unknown> = {}) =>
    JSON.stringify({...more, mcpServers: servers});
  const inject = (name: string, kind: string, argv: string[]) => add(`inject: ${name}`, 'inject', {kind, argv});
  inject('claude, bare', 'claude', ['claude', '--resume', S.claude]);
  inject('claude, old board only', 'claude', ['claude', '--mcp-config', mcp({'old-board': oldBoard})]);
  inject('claude, old board and own server', 'claude',
    ['claude', '--mcp-config', mcp({'old-board': oldBoard, mine: {command: 'mine'}}, {other: 1}), '--model', 'x']);
  inject('claude, two values', 'claude', ['claude', '--mcp-config', mcp({'mesh-board': {}}), 'file.json', '-p']);
  inject('claude, flag without value', 'claude', ['claude', '--mcp-config', '--model', 'x']);
  inject('claude, equals form', 'claude', ['claude', `--mcp-config=${mcp({'mesh-work': {}})}`, 'a']);
  inject('claude, equals form kept', 'claude', ['claude', `--mcp-config=${mcp({'x': {command: 'y'}})}`]);
  inject('claude, opam board', 'claude',
    ['claude', '--mcp-config', mcp({'o-board': {command: 'opam', args: ['exec', '--switch=/s', '--', 'o-board-mcp']}})]);
  inject('claude, board with env is a user server', 'claude',
    ['claude', '--mcp-config', mcp({'u-board': {command: '/a/u-board-mcp', args: [], env: {}}})]);
  inject('claude, path value', 'claude', ['claude', '--mcp-config', '/tmp/mcp.json']);
  inject('claude, unicode kept', 'claude', ['claude', '--mcp-config', mcp({'mesh-board': {}, 'é': {command: 'ü'}})]);
  const c = (item: string) => ['-c', item];
  inject('codex, bare', 'codex', ['codex', 'resume', S.codex]);
  inject('codex, old board items', 'codex', ['codex', ...c('mcp_servers.old-board.command="/x/old-board-mcp"'),
    ...c('mcp_servers.old-board.args=[]'), ...c('mcp_servers.old-board.env_vars=["MESH_SESSION_TOKEN"]'), 'resume', S.codex]);
  inject('codex, user limits on the board kept', 'codex', ['codex', ...c('mcp_servers.mesh-board.enabled=false'),
    ...c('mcp_servers.mesh-board.disabled_tools=["a"]'), ...c('mcp_servers.mesh-board.env={X="1"}')]);
  inject('codex, mesh table rewritten to its limits', 'codex',
    ['codex', '--config', 'mcp_servers.mesh-board={command="/x",enabled=false,tools={t={approval_mode="prompt",x=1},u={approval_mode="auto"}}}']);
  inject('codex, keyed override on a Mesh server rewritten', 'codex',
    ['codex', ...c('mcp_servers.mesh-board.tools.t={approval_mode="prompt",x=1}')]);
  inject('codex, keyed override on a Mesh server dropped', 'codex', ['codex', ...c('mcp_servers.mesh-work.tools.t={x=1}')]);
  inject('codex, mesh table already limits', 'codex', ['codex', '-cmcp_servers.mesh-work={enabled=false}']);
  inject('codex, root table mixed', 'codex',
    ['codex', '-c=mcp_servers={old-board={command="/o/old-board-mcp"},mine={command="m"},mesh-board={enabled=false,cwd="/"}}']);
  inject('codex, root table only board', 'codex', ['codex', '-c', 'mcp_servers={mesh-work={command="w"}}']);
  inject('codex, own server kept', 'codex', ['codex', ...c('mcp_servers.mine.command="m"')]);
  inject('codex, old project hook replaced', 'codex',
    ['codex', ...c('hooks.SessionStart=[{hooks=[{type="command",command="/old/bin/work-read context --format codex",timeout=5}]}]')]);
  inject('codex, user hook keeps the event', 'codex',
    ['codex', ...c('hooks.SessionStart=[{hooks=[{type="command",command="mine"}]}]')]);
  inject('codex, user hooks table', 'codex', ['codex', ...c('hooks={}')]);
  inject('codex, control character', 'codex', ['codex', ...c('mcp_servers.mesh-board.x="a\u0001"')]);
  inject('codex, dangling -c', 'codex', ['codex', 'resume', '-c']);
  inject('codex, quoted key cut', 'codex', ['codex', ...c('mcp_servers.x.tools."a=b".approval_mode="prompt"')]);
  inject('codex, float and int values', 'codex', ['codex', ...c('mcp_servers.mesh-board={enabled=false,startup_timeout_sec=1.5,n=3}')]);
  inject('pi, bare', 'pi', ['pi', '--session', '/x.jsonl']);
  inject('pi, builtin already', 'pi', ['pi', '-e', 'builtin:mcp']);
  inject('pi, no mcp', 'pi', ['pi', '--no-mcp']);
  for (const kind of ['opencode', 'gemini', 'agy', 'vibe', 'copilot']) inject(`${kind} unchanged`, kind, [kind, 'x']);

  // _resume_argv
  const agent = (type: string, sid: unknown, argv: string[] = [], more: Record<string, unknown> = {}) =>
    ({type, session_id: sid, argv, ...more});
  const resume = (name: string, a: unknown, context: unknown = null, env: Record<string, string> = {}) =>
    add(`resume: ${name}`, 'resume', {agent: a, context, env});
  resume('no conversation', agent('claude', null));
  resume('empty conversation', agent('claude', ''));
  resume('guessed conversation', agent('claude', S.claude, [], {identity_source: 'history_cwd'}));
  resume('hooks conversation', agent('claude', S.claude, ['claude'], {identity_source: 'hooks'}));
  resume('claude with model and old board', agent('claude', S.claude,
    ['claude', '--model', 'opus', '--mcp-config', mcp({'old-board': oldBoard})]));
  resume('codex exec refused', agent('codex', S.codex, ['codex', 'exec', 'x']));
  resume('codex with old board', agent('codex', S.codex,
    ['codex', '-c', 'mcp_servers.old-board.command="/x/old-board-mcp"', '--model', 'm']));
  resume('codex sandbox kept', agent('codex', S.codex, ['codex', '--sandbox', 'read-only']));
  resume('opencode', agent('opencode', 'ses_abcdefgh', ['opencode', '--model', 'x']));
  resume('gemini', agent('gemini', S.claude, ['gemini']));
  resume('unknown agent', agent('nope', S.claude));
  resume('pi default folder', agent('pi', S.pi, ['pi']));
  resume('pi duplicate', agent('pi', S.piDup));
  resume('pi version 2', agent('pi', S.piV2));
  resume('pi version 3.0', agent('pi', S.piFloat));
  resume('pi in PI_CODING_AGENT_DIR', agent('pi', S.piAlt), null, {PI_CODING_AGENT_DIR: P('pi-alt')});
  resume('pi in the profile history', agent('pi', S.piHistory), {roots: {history: PI_HISTORY}});
  resume('pi link out of the history', agent('pi', S.piOut), {roots: {history: PI_HISTORY}});
  resume('pi relative history', agent('pi', S.piHistory), {roots: {history: 'pi-history'}});
  resume('pi not a uuid', agent('pi', 'ABCDEFGH-bbbb-cccc-dddd-eeeeeeeeeeee'));
  resume('pi history not a str', agent('pi', S.piHistory), {roots: {history: {}}});
  resume('saved word not a str', agent('claude', S.claude, ['claude', '--disallowedTools', 5 as unknown as string, 'Bash']));

  // _conversation_found_in_root
  const found = (name: string, root: unknown, kind: string, sid: string) => add(`found: ${name}`, 'found', {root, kind, sid});
  found('claude home', path.join(HOME, '.claude'), 'claude', S.claude);
  found('claude hidden project', path.join(HOME, '.claude'), 'claude', S.claudeHidden);
  found('claude dangling', path.join(HOME, '.claude'), 'claude', S.claudeDangling);
  found('claude directory', path.join(HOME, '.claude'), 'claude', S.claudeDir);
  found('claude through a link', P('claude-alt'), 'claude', S.claudeAlt);
  found('claude trailing slash', `${path.join(HOME, '.claude')}/`, 'claude', S.claude);
  found('claude no root', null, 'claude', S.claude);
  found('claude empty root', '', 'claude', S.claude);
  found('claude other root', P('claude-alt'), 'claude', S.claude);
  found('codex home', path.join(HOME, '.codex'), 'codex', S.codex);
  found('codex empty middle', path.join(HOME, '.codex'), 'codex', S.codexEdge);
  found('codex too shallow', path.join(HOME, '.codex'), 'codex', S.codexDeep);
  found('codex hidden year', path.join(HOME, '.codex'), 'codex', S.gone);
  found('pi has no layout', PI_HISTORY, 'pi', S.piHistory);

  // _conversation_missing
  const missing = (name: string, kind: string, sid: string, more: Record<string, unknown> = {}) =>
    add(`missing: ${name}`, 'missing', {kind, sid, ...more});
  missing('claude present', 'claude', S.claude);
  missing('claude gone', 'claude', S.gone);
  missing('claude in CLAUDE_CONFIG_DIR', 'claude', S.claudeAlt, {env: {CLAUDE_CONFIG_DIR: P('claude-alt')}});
  missing('claude gone, relative CLAUDE_CONFIG_DIR', 'claude', S.gone, {env: {CLAUDE_CONFIG_DIR: 'rel'}});
  missing('claude account present', 'claude', S.claudeAccount, {account: 'work', folders: {work: ACCOUNT_CLAUDE}});
  missing('claude account gone', 'claude', S.claude, {account: 'work', folders: {work: ACCOUNT_CLAUDE}});
  missing('claude account without folder', 'claude', S.gone, {account: 'nope', folders: {}});
  missing('claude account empty', 'claude', S.gone, {account: 'e', folders: {e: EMPTY_ACCOUNT}});
  missing('claude bound default present', 'claude', S.claudeAlt, {bound: P('claude-alt')});
  missing('claude bound default elsewhere', 'claude', S.claude, {bound: P('claude-alt')});
  missing('claude bound default with an account', 'claude', S.claude, {bound: P('claude-alt'), account: 'work',
    folders: {work: path.join(HOME, '.claude')}});
  missing('codex present', 'codex', S.codex);
  missing('codex gone', 'codex', S.gone);
  missing('codex account', 'codex', S.codexAccount, {account: 'work', folders: {work: ACCOUNT_CODEX}});
  missing('codex no folder at all', 'codex', S.gone, {env: {HOME: P('nohome')}});
  missing('gemini never known gone', 'gemini', S.gone);

  // discover.pi_session_path
  const pi = (name: string, sid: unknown, dir: unknown = null, env: Record<string, string> = {}) =>
    add(`pi path: ${name}`, 'pi_path', {sid, dir, env});
  pi('default', S.pi);
  pi('duplicate', S.piDup);
  pi('hidden file', S.gone);
  pi('history folder', S.piHistory, PI_HISTORY);
  pi('history folder, trailing slash', S.piHistory, `${PI_HISTORY}/`);
  pi('link leaving the folder', S.piOut, PI_HISTORY);
  pi('relative folder', S.piHistory, 'pi-history');
  pi('missing folder', S.piHistory, P('nothing'));
  pi('upper case', S.pi.toUpperCase());
  pi('PI_CODING_AGENT_DIR with ~', S.piAlt, null, {PI_CODING_AGENT_DIR: '~/../pi-alt'});

  // _restore_identity (disk part) and _unavailable_pi_profile_offer
  const entry = (a: unknown, more: Record<string, unknown> = {}) =>
    ({name: 's1', cwd: W, created: 1.5, agent: a, cmd: null, lost_at: 2, org: {label: null, folder: null, rank: null}, ...more});
  const identity = (name: string, e: unknown, reason: unknown = null, more: Record<string, unknown> = {}) =>
    add(`identity: ${name}`, 'identity', {entry: e, reason, ...more});
  identity('present', entry(agent('claude', S.claude, ['claude'])));
  identity('gone', entry(agent('claude', S.gone, ['claude'], {identity_source: 'hooks'})));
  identity('contested kept', entry(agent('claude', null, ['claude'])), 'contested');
  identity('shell', entry(null));
  identity('account gone', entry(agent('codex', S.codex), {account: 'work'}), null, {folders: {work: ACCOUNT_CODEX}});
  identity('account bound: the profile decides', entry(agent('codex', S.gone), {account: 'work', account_context_revision: R}));
  const homeClaude = path.join(HOME, '.claude');
  identity('bound default present', entry(agent('claude', S.claude), {default_context_revision: revision('claude', homeClaude)}));
  identity('bound default elsewhere', entry(agent('claude', S.claudeAlt), {default_context_revision: R}));
  identity('bound default unbound', entry(agent('claude', S.gone), {default_context_revision: R}), null,
    {env: {CLAUDE_CONFIG_DIR: 'relative'}});
  identity('bound default codex transcript only in ambient home',
    entry(agent('codex', S.codex), {default_context_revision: revision('codex', ACCOUNT_CODEX)}), null,
    {env: {CODEX_HOME: ACCOUNT_CODEX}});
  identity('pi not checked', entry(agent('pi', S.gone)));
  identity('account not a str: no default folder', entry(agent('claude', S.gone)), null, {});
  for (const account of [1, ['work'], true]) {
    identity(`account ${JSON.stringify(account)} looks in no folder`, entry(agent('claude', S.gone), {account}));
  }
  identity('empty agent', entry({}, {account: 'work'}));
  const piOffer = (name: string, e: unknown) => add(`pi offer: ${name}`, 'pi_offer', {entry: e});
  piOffer('account without revision', entry(agent('pi', S.pi), {account: 'work'}));
  piOffer('account with revision', entry(agent('pi', S.pi), {account: 'work', account_context_revision: R}));
  piOffer('no account', entry(agent('pi', S.pi)));
  piOffer('claude', entry(agent('claude', S.pi), {account: 'work'}));
  piOffer('shell', entry(null, {account: 'work'}));

  // _restore_launch_context and _verified_restore_context
  const ctx = (roots: Record<string, string>) => ({backend: 'claude', id: 'work', label: 'Work', env: {}, unset: [],
    roots, registry_revision: R, context_revision: R});
  for (const op of ['launch_context', 'verified']) {
    const v = (name: string, e: unknown, more: Record<string, unknown> = {}) => add(`${op}: ${name}`, op, {entry: e, ...more});
    v('shell', entry(null));
    v('default, no revision', entry(agent('claude', S.claude)));
    v('default, bound present', entry(agent('claude', S.claude), {default_context_revision: revision('claude', homeClaude)}));
    v('default, bound transcript elsewhere', entry(agent('claude', S.claudeAlt),
      {default_context_revision: revision('claude', homeClaude)}));
    v('default, changed', entry(agent('claude', S.claude), {default_context_revision: R}));
    v('default, unbound', entry(agent('claude', S.claude), {default_context_revision: R}), {env: {CLAUDE_CONFIG_DIR: 'x'}});
    v('default codex bound present', entry(agent('codex', S.codex),
      {default_context_revision: revision('codex', path.join(HOME, '.codex'))}));
    v('default, shell offer with revision', entry(agent('claude', null), {default_context_revision: revision('claude', homeClaude)}));
    v('account, not native', entry(agent('claude', S.claude), {account: 'work'}));
    v('account, not native, revision', entry(agent('claude', S.claude), {account: 'work', account_context_revision: R}));
    v('account, native, no revision', entry(agent('claude', S.claude), {account: 'work'}), {native: true});
    v('account, native, shell offer, no revision', entry(agent('claude', null), {account: 'work'}), {native: true});
    v('account, native, present', entry(agent('claude', S.claudeAccount), {account: 'work', account_context_revision: R}),
      {native: true, profile: ctx({config: ACCOUNT_CLAUDE})});
    v('account, native, not in the profile', entry(agent('claude', S.claude), {account: 'work', account_context_revision: R}),
      {native: true, profile: ctx({config: ACCOUNT_CLAUDE})});
    v('account, native, profile without config', entry(agent('claude', S.claudeAccount),
      {account: 'work', account_context_revision: R}), {native: true, profile: ctx({})});
    v('account, native, profile refused', entry(agent('claude', S.claude), {account: 'work', account_context_revision: R}),
      {native: true, profile: {status: 409, text: 'Account profile context changed; resume refused'}});
    v('account, native, no profile', entry(agent('codex', S.codex), {account: 'work', account_context_revision: R}),
      {native: true, profile: null});
    v('pi account, history present', entry(agent('pi', S.piHistory), {account: 'work', account_context_revision: R}),
      {native: true, profile: ctx({history: PI_HISTORY})});
    v('pi account, history elsewhere', entry(agent('pi', S.pi), {account: 'work', account_context_revision: R}),
      {native: true, profile: ctx({history: PI_HISTORY})});
    v('gemini account', entry(agent('gemini', S.gone), {account: 'work', account_context_revision: R}),
      {native: true, profile: ctx({config: ACCOUNT_CLAUDE})});
    for (const account of [1, ['work'], true]) {
      const a = JSON.stringify(account);
      v(`account ${a}, native, no revision`, entry(agent('claude', S.claude), {account}), {native: true});
      v(`account ${a}, not native, revision`, entry(agent('claude', S.claude), {account, account_context_revision: R}));
      v(`account ${a}, not native`, entry(agent('claude', S.claude), {account}));
    }
    v('empty agent with an account', entry({}, {account: 'work'}), {native: true});
  }
  return out;
}

// what the port refuses where Python keeps going (see the header): `ocaml` is the port's answer
const DEVIATIONS: (Case & {ocaml: unknown})[] = [
  {name: 'deviation: duplicate key in a board value', op: 'inject', kind: 'claude',
    argv: ['claude', '--mcp-config', '{"mcpServers": {"mesh-board": {}, "mesh-board": {}}}'], ocaml: {refused: true}},
  {name: 'deviation: NaN in a board value', op: 'inject', kind: 'claude',
    argv: ['claude', '--mcp-config', '{"mcpServers": {"mesh-board": NaN}}'], ocaml: {refused: true}},
  {name: 'deviation: float overflow in a board value', op: 'inject', kind: 'claude',
    argv: ['claude', '--mcp-config', '{"mcpServers": {"mesh-board": 1e400}}'], ocaml: {refused: true}},
  {name: 'deviation: integer beyond 63 bits in a Codex server override', op: 'inject', kind: 'codex',
    argv: ['codex', '-c', 'mcp_servers.mesh-board.startup_timeout_sec=99999999999999999999'], ocaml: {refused: true}},
  // Python falls back to the ambient Pi folder for a bound profile without a history root; the port refuses
  {name: 'deviation: Pi history root null', op: 'resume', agent: {type: 'pi', session_id: S.pi, argv: []},
    context: {roots: {history: null}}, ocaml: {status: 409, text: 'Pi conversation missing or ambiguous; resume refused'}},
  // Python raises KeyError (500)
  {name: 'deviation: Pi context without a history root', op: 'resume', agent: {type: 'pi', session_id: S.pi, argv: []},
    context: {roots: {}}, ocaml: {status: 409, text: 'Pi conversation missing or ambiguous; resume refused'}},
  // Python globs the id; the port reads it literally (a snapshot id never holds these characters)
  {name: 'deviation: glob characters in an id', op: 'found', root: path.join(HOME, '.claude'), kind: 'claude',
    sid: '0a1b2c3d-1111-*', ocaml: {ok: false}},
  // Python hands an alias that is not a str to the accounts helper
  {name: 'deviation: account not a str, native, revision', op: 'verified', native: true,
    entry: {name: 's1', cwd: '/', created: 1, agent: {type: 'claude', session_id: S.claude, argv: []}, cmd: null,
      lost_at: null, org: {label: null, folder: null, rank: null}, account: 1, account_context_revision: R},
    profile: {roots: {config: ACCOUNT_CLAUDE}},
    ocaml: {status: 409, text: 'Account profile context unknown; resume refused', calls: []}},
];

function run(program: string, args: string[], env: Record<string, string>, input: string) {
  return new Promise<{status: number | null; stdout: string; stderr: string}>((resolve, reject) => {
    const child = spawn(program, args, {env, cwd: W});
    let stdout = '', stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', reject);
    child.on('close', (status) => resolve({status, stdout, stderr}));
    child.stdin.end(input);
  });
}

async function both(key: string, all: Case[], bin: string) {
  const env: Record<string, string> = {
    HOME, PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', MESH_BIN_DIR: P(bin), MESH_CONF_DIR: P('conf'),
  };
  const input = JSON.stringify(all);
  const python = await GOLDEN.valueAsync(key, async () => {
    const py = await run(PYTHON, ['-I', '-c', DRIVER], env, input);
    assert.equal(py.status, 0, `python failed: ${py.stderr}`);
    return JSON.parse(py.stdout) as Record<string, unknown>[];
  });
  const ml = await run(PROBE, [REPO], env, input);
  assert.equal(ml.status, 0, `probe failed: ${ml.stderr}`);
  return {python, ocaml: JSON.parse(ml.stdout) as Record<string, unknown>[]};
}

let ready = false;
function prepare() {
  if (ready) return;
  setup();
  fs.mkdirSync(P('conf'), {recursive: true, mode: 0o700});
  ready = true;
}

for (const bin of ['bin-full', 'bin-none']) {
  test(`restore launch (${bin}): server.py (or its recorded answers) and the OCaml port agree on every case`, async () => {
    prepare();
    const all = cases();
    const {python, ocaml} = await both(`every case, ${bin}`, all, bin);
    assert.equal(python.length, all.length);
    assert.equal(ocaml.length, all.length);
    const differ: string[] = [];
    all.forEach((c, i) => {
      const a = JSON.stringify(python[i]), b = JSON.stringify(ocaml[i]);
      if (a !== b) differ.push(`${c.name}\n  python: ${a}\n  ocaml:  ${b}`);
    });
    assert.deepEqual(differ, [], `${differ.length} of ${all.length} cases differ:\n${differ.join('\n')}`);
    // the cases reach what they are meant to cover (Python's answers)
    const by = (name: string) => python[all.findIndex(c => c.name === name)];
    assert.equal(by('found: claude home').ok, true);
    for (const a of ['1', '["work"]', 'true']) {
      assert.equal(by(`verified: account ${a}, native, no revision`).text, 'Account profile context unknown; resume refused');
      assert.equal(by(`verified: account ${a}, not native, revision`).text, 'Account profile context changed; resume refused');
    }
    assert.equal(by('resume: saved word not a str').crash, 'AttributeError');
    assert.equal(by('found: claude hidden project').ok, false);
    assert.equal(by('found: claude through a link').ok, true);
    assert.equal(by('found: codex home').ok, true);
    assert.equal(by('missing: claude gone').ok, true);
    assert.equal(by('missing: claude bound default elsewhere').ok, true);
    assert.equal(by('pi path: default').ok, path.join(HOME, '.pi', 'agent', 'sessions', '--w--', 'one.jsonl'));
    assert.equal(by('pi path: link leaving the folder').ok, null);
    assert.equal(by('resume: no conversation').status, 400);
    assert.equal(by('resume: pi duplicate').status, 409);
    assert.equal(by('resume: codex exec refused').status, 409);
    assert.equal(by('inject: pi, no mcp').crash, 'ValueError');
    assert.deepEqual(by('verified: account, native, no revision'),
      {status: 409, text: 'Account profile context unknown; resume refused', calls: []});
    assert.deepEqual(by('verified: account, native, not in the profile'),
      {status: 409, text: 'Bound account conversation unavailable; restore refused', calls: [['work', 'claude', R]]});
    assert.equal(by('verified: default, bound present').ok, null);
    assert.equal(by('verified: default, bound transcript elsewhere').status, 409);
    assert.deepEqual((by('identity: gone').ok as unknown[])[1], 'not found');
    const [boundCodex, unavailable] = by('identity: bound default codex transcript only in ambient home').ok as
      [{agent: {session_id: string | null}}, string];
    assert.equal(boundCodex.agent.session_id, null);
    assert.equal(unavailable, 'not found');
    const injected = by('inject: claude, old board only').ok as string[];
    if (bin === 'bin-full') {
      assert.deepEqual(injected.slice(0, 2), ['claude', '--mcp-config']);
      assert.match(injected[2], /"mesh-board"/);
      assert.ok((by('inject: codex, bare').ok as string[]).some(w => w.startsWith('hooks.')), 'the project hook is added');
    } else {
      assert.deepEqual(injected, ['claude']);
    }
  });
}

test('restore launch: the listed deviations, where the port refuses or reads literally', async () => {
  prepare();
  const {python, ocaml} = await both('deviations', DEVIATIONS, 'bin-full');
  DEVIATIONS.forEach((c, i) => {
    assert.notDeepEqual(python[i], ocaml[i], `${c.name}: no longer a deviation`);
    assert.deepEqual(ocaml[i], c.ocaml, c.name);
  });
});
