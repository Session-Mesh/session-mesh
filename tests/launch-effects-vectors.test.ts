// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Launch-path functions of server.py against their OCaml port (ocaml/launch_effects): _prepare_codex_hook_trust
// with agentmcp.codex_hook_trust_executable, _is_home_directory, _validate_default_restore, the default-account
// branch of _switch_profile_context (no observed agent, no source), _profile_environ, _profile_command, _pi_command
// and parse_launch_options as api_new calls it (over the enabled presets). Every case runs in the real server.py
// (imported once by `python3 -I`, os.environ replaced by the case's environment) and in the probe
// ocaml/launch_effects/test/launch_effects_probe.exe (MESH_LAUNCH_EFFECTS_PROBE, tests/native-probes.txt), both from
// the same working directory, on the same fake codex programs and symbolic links. The outcome (the value, or the HTTP
// status and text, or the class of any other exception) is compared as serialised JSON, so key order counts.
//
// Pinned on both sides: ptyhost.clean_env() is the case's environment (the probe takes it as an argument) and
// server._selected_pi_transcript (which reads Pi transcripts) answers from the case's list; the calls it receives
// are compared. The fake codex programs append a line to a log: the number of runs per case is compared too.
//
// Left out because Python versions disagree: a HOME of ~name (Path.home() refuses it on Python 3.12, which the port
// follows, and takes it as a relative path from 3.13). NUL bytes in the environment cannot be in os.environ.
//
// server.py's answers are recorded in tests/fixtures/golden/launch-effects.json (tests/helpers/golden.ts, the
// scratch directory and the checkout as placeholders): without server.py, the probe is checked against them.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {Golden, pathsUnder} from './helpers/golden.ts';
import {nativeProbe} from './native-probe.ts';

const REPO = fs.realpathSync(path.resolve(import.meta.dirname, '..'));
const PROBE = nativeProbe('MESH_LAUNCH_EFFECTS_PROBE');
const PYTHON = process.env.MESH_PYTHON || 'python3';
const W = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-le-')));
after(() => fs.rmSync(W, {recursive: true, force: true}));
// The default-context revisions are digests of a folder under W (one in an answer, or an agent folder of HOME):
// recorded as the folder, computed again on reading.
const GOLDEN = new Golden('launch-effects', {'<scratch>': W, '<repo>': REPO}, [{
  name: 'revision',
  candidates: text => [...pathsUnder(text, W), path.join(HOME, '.claude'), path.join(HOME, '.codex')].flatMap(root =>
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
import server, agentmcp, ptyhost
from aiohttp import web

def lines(path):
    try:
        with open(path, "rb") as f:
            return f.read().count(b"\\n")
    except OSError:
        return 0

def run(case):
    env = [tuple(pair) for pair in case.get("env") or []]
    os.environ.clear()
    for key, value in env:
        os.environ[key] = value
    ptyhost.clean_env = lambda extra=None: dict(env)
    calls = []
    selected = set(case.get("selected") or [])
    def pick(path, session_dir):
        calls.append([path, session_dir])
        return path in selected
    server._selected_pi_transcript = pick
    extra = {}
    op = case["op"]
    try:
        if op == "codex_exec":
            out = {"ok": agentmcp.codex_hook_trust_executable(dict(env))}
        elif op == "codex_trust":
            before = lines(case["log"])
            try:
                out = {"ok": asyncio.run(server._prepare_codex_hook_trust(case["command"]))}
            finally:
                extra["ran"] = lines(case["log"]) - before
        elif op == "home":
            out = {"ok": server._is_home_directory(case["cwd"])}
        elif op == "restore":
            server._validate_default_restore(case.get("agent"), case["revision"])
            out = {"ok": None}
        elif op == "switch":
            out = {"ok": asyncio.run(server._switch_profile_context("default", case["agent"], case.get("expected")))}
        elif op == "profile_environ":
            out = {"ok": [list(item) for item in server._profile_environ(case["context"], "codex").items()]}
        elif op == "profile_command":
            out = {"ok": server._profile_command(case["command"], case.get("context"), "codex")}
        elif op == "pi":
            try:
                out = {"ok": server._pi_command(case["command"], tuple(case["runtime"]), case.get("session_dir"))}
            finally:
                extra["calls"] = calls
        elif op == "options":
            server.AGENT_PRESETS = {kind: [] for kind in case["enabled"]}
            out = {"ok": list(server.parse_launch_options(case["kind"], case.get("value")))}
        elif op == "board":
            out = {"ok": server.agentmcp.strip_board("claude", case["argv"]) != case["argv"]}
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

const LOG = path.join(W, 'ran.log');
const HOME = path.join(W, 'home');
const FLAG = '--dangerously-bypass-hook-trust';
const EXTENSION = path.join(REPO, 'pi_mesh_wake.mjs');

function fakeCodex(dir: string, body: string, mode = 0o755) {
  fs.mkdirSync(path.join(W, dir), {recursive: true});
  const file = path.join(W, dir, 'codex');
  fs.writeFileSync(file, `#!/bin/sh\necho run >> '${LOG}'\n${body}\n`);
  fs.chmodSync(file, mode);
}

function setup() {
  fakeCodex('bin-ok', 'echo "codex-cli 0.135.0"');
  fakeCodex('bin-old', 'echo "codex-cli 0.134.9"');
  fakeCodex('bin-new', 'printf "  codex-cli 1.0.0 \\n\\n"');
  fakeCodex('bin-beta', 'echo "codex-cli 0.135.0-beta"');
  fakeCodex('bin-fail', 'echo "codex-cli 0.200.0"; exit 1');
  fakeCodex('bin-bytes', 'printf "codex-cli 0.200.0\\377\\n"');
  fakeCodex('bin-arabic', 'printf "codex-cli \\331\\240.\\331\\241\\331\\243\\331\\245.\\331\\240\\n"');
  fakeCodex('bin-fullwidth', 'printf "codex-cli \\357\\274\\220.\\357\\274\\221\\357\\274\\223\\357\\274\\225.\\357\\274\\220\\n"');
  fakeCodex('bin-big', 'echo "codex-cli 0.99999999999999999999999999.0"');
  fakeCodex('bin-zeros', 'echo "codex-cli 00.0135.000"');
  fakeCodex('bin-two', 'echo "codex-cli 0.135"');
  fakeCodex('bin-crlf', 'printf "codex-cli 0.136.0\\r\\n"');
  fakeCodex('bin-noexec', 'echo "codex-cli 0.200.0"', 0o644);
  fakeCodex('bin-env', '[ -z "$EXTRA_VAR" ] && [ "$PWD" = / ] && [ -n "$HOME" ] && echo "codex-cli 0.150.0"');
  fs.mkdirSync(path.join(W, 'bin-dir', 'codex'), {recursive: true});
  fs.mkdirSync(path.join(HOME, 'sub'), {recursive: true});
  fs.symlinkSync(HOME, path.join(W, 'homelink'));
  fs.writeFileSync(LOG, '');
}

const revision = (kind: string, root: string, mode = 'implicit') =>
  crypto.createHash('sha256').update(kind === 'claude'
    ? `mesh-default-v2\0claude\0${root}\0${mode}` : `mesh-default-v1\0${kind}\0${root}`).digest('hex');

function cases(): Case[] {
  const out: Case[] = [];
  const env = (extra: [string, string][] = []): [string, string][] => [['HOME', HOME], ...extra];
  const bin = (dir: string) => path.join(W, dir);

  // codex_hook_trust_executable alone
  for (const dir of ['bin-ok', 'bin-old', 'bin-new', 'bin-beta', 'bin-fail', 'bin-bytes', 'bin-arabic', 'bin-fullwidth',
    'bin-big', 'bin-zeros', 'bin-two', 'bin-crlf', 'bin-noexec', 'bin-dir', 'bin-missing']) {
    out.push({name: `executable: ${dir}`, op: 'codex_exec', env: env([['PATH', bin(dir)]])});
  }
  out.push({name: 'executable: probe env has PATH and HOME only', op: 'codex_exec',
    env: env([['PATH', bin('bin-env')], ['EXTRA_VAR', 'set']])});
  out.push({name: 'executable: no HOME in the probe env', op: 'codex_exec', env: [['PATH', bin('bin-env')]]});
  out.push({name: 'executable: first match not executable, then a stable one', op: 'codex_exec',
    env: env([['PATH', `${bin('bin-noexec')}:${bin('bin-dir')}:${bin('bin-ok')}`]])});
  out.push({name: 'executable: first match too old', op: 'codex_exec',
    env: env([['PATH', `${bin('bin-old')}:${bin('bin-ok')}`]])});
  out.push({name: 'executable: trailing slash in PATH', op: 'codex_exec', env: env([['PATH', `${bin('bin-ok')}/`]])});
  out.push({name: 'executable: relative PATH entry', op: 'codex_exec', env: env([['PATH', 'bin-ok']])});
  out.push({name: 'executable: empty PATH entry is the working directory', op: 'codex_exec', env: env([['PATH', ':']])});
  out.push({name: 'executable: empty PATH', op: 'codex_exec', env: env([['PATH', '']])});
  // No case for an absent PATH (os.defpath, /bin:/usr/bin): its answer is that of a codex installed on the host.

  // _prepare_codex_hook_trust
  const trust = (name: string, command: string, dir = 'bin-ok') =>
    out.push({name: `hook trust: ${name}`, op: 'codex_trust', command, log: LOG, env: env([['PATH', bin(dir)]])});
  trust('no flag', 'codex resume abc');
  trust('empty command', '');
  trust('flag, trusted codex', `codex ${FLAG}`);
  trust('flag, trusted codex, other words quoted', `codex  ${FLAG}   'a b' "c'd" héllo`);
  trust('flag twice, trusted codex', `codex ${FLAG} resume ${FLAG} x`);
  trust('flag twice, old codex', `codex ${FLAG} resume ${FLAG} x`, 'bin-old');
  trust('flag, old codex', `codex resume ${FLAG} 'wörld x'`, 'bin-old');
  trust('flag, no codex found', `codex ${FLAG} --model o3`, 'bin-missing');
  trust('flag, failing codex', `codex ${FLAG}`, 'bin-fail');
  trust('flag, not codex', `claude ${FLAG}`);
  trust('flag, codex by path', `/usr/bin/codex ${FLAG}`);
  trust('flag with a value is not the flag', `codex ${FLAG}=1`);
  trust('flag inside a quoted word', `codex 'x ${FLAG}'`);
  trust('flag, leading blanks', `   codex\t${FLAG}`);
  trust('unclosed quote after the flag', `codex ${FLAG} 'unclosed`);
  trust('trailing backslash', `codex ${FLAG} \\`);
  trust('unclosed quote without the flag', `codex 'unclosed`);
  trust('only the flag', FLAG);
  trust('flag, codex probe env', `codex ${FLAG}`, 'bin-env');

  // _is_home_directory
  const home = (name: string, cwd: string, extra: [string, string][] | null) =>
    out.push({name: `home: ${name}`, op: 'home', cwd, env: extra ?? env()});
  home('same folder', HOME, null);
  home('cwd through a link', path.join(W, 'homelink'), null);
  home('HOME through a link', HOME, [['HOME', path.join(W, 'homelink')]]);
  home('trailing slashes', `${HOME}/`, [['HOME', `${HOME}///`]]);
  home('subfolder', path.join(HOME, 'sub'), null);
  home('subfolder and ..', path.join(HOME, 'sub', '..'), null);
  home('link then ..', path.join(W, 'homelink', 'sub', '..'), null);
  home('missing folder on both sides', path.join(W, 'missing'), [['HOME', path.join(W, 'missing')]]);
  home('empty HOME is /', '/', [['HOME', '']]);
  home('HOME of slashes is /', '/', [['HOME', '///']]);
  home('relative HOME', HOME, [['HOME', 'home']]);
  home('relative cwd', 'home', null);
  home('HOME is ~', '~', [['HOME', '~']]);
  home('HOME is ~/', '~', [['HOME', '~/']]);
  home('no HOME: the password entry', os.userInfo().homedir, []);
  home('NUL in cwd', `${HOME}\0x`, null);
  home('unicode folder', path.join(W, 'hömé'), [['HOME', path.join(W, 'hömé')]]);

  // _validate_default_restore
  const codexRoot = path.join(HOME, '.codex');
  const restore = (name: string, agent: string | null, rev: string, extra: [string, string][] = [],
    base: [string, string][] | null = null) =>
    out.push({name: `restore: ${name}`, op: 'restore', agent, revision: rev, env: [...(base ?? env()), ...extra]});
  restore('codex, same revision', 'codex', revision('codex', codexRoot));
  restore('claude, same revision', 'claude', revision('claude', path.join(HOME, '.claude')));
  restore('claude, layout changed in the same folder', 'claude', revision('claude', path.join(HOME, '.claude')),
    [['CLAUDE_CONFIG_DIR', path.join(HOME, '.claude')]]);
  restore('claude, explicit revision', 'claude', revision('claude', path.join(HOME, '.claude'), 'explicit'),
    [['CLAUDE_CONFIG_DIR', path.join(HOME, '.claude')]]);
  restore('claude given the codex revision', 'claude', revision('codex', codexRoot));
  restore('codex, other valid revision', 'codex', revision('codex', '/elsewhere'));
  restore('invalid revision', 'codex', 'abc');
  restore('upper-case revision', 'codex', revision('codex', codexRoot).toUpperCase());
  restore('revision and a newline', 'codex', `${revision('codex', codexRoot)}\n`);
  restore('empty revision', 'codex', '');
  restore('no agent', null, revision('codex', codexRoot));
  restore('pi', 'pi', revision('pi', codexRoot));
  restore('gemini, invalid revision', 'gemini', 'x');
  restore('override set', 'codex', revision('codex', codexRoot), [['OPENAI_BASE_URL', 'http://localhost']]);
  restore('override set and invalid revision', 'codex', 'nope', [['OPENAI_BASE_URL', 'http://localhost']]);
  restore('override empty', 'codex', revision('codex', codexRoot), [['CODEX_API_KEY', '']]);
  restore('CODEX_HOME set', 'codex', revision('codex', '/srv/codex'), [['CODEX_HOME', '/srv/codex']]);
  restore('CODEX_HOME relative', 'codex', revision('codex', 'rel'), [['CODEX_HOME', 'rel']]);
  restore('CODEX_HOME empty, HOME used', 'codex', revision('codex', codexRoot), [['CODEX_HOME', '']]);
  restore('HOME relative', 'codex', revision('codex', 'h/.codex'), [], [['HOME', 'h']]);
  restore('no HOME', 'claude', revision('claude', '/.claude'), [], []);
  restore('unicode HOME', 'claude', revision('claude', '/tmp/hömé/.claude'), [], [['HOME', '/tmp/hömé']]);

  // the default branch of _switch_profile_context
  const sw = (name: string, agent: string, expected: string | null, extra: [string, string][] = [],
    base: [string, string][] | null = null) =>
    out.push({name: `switch: ${name}`, op: 'switch', agent, expected, env: [...(base ?? env()), ...extra]});
  sw('codex', 'codex', null);
  sw('claude', 'claude', null);
  sw('claude, explicit conventional folder', 'claude', null, [['CLAUDE_CONFIG_DIR', path.join(HOME, '.claude')]]);
  sw('claude, empty selector', 'claude', null, [['CLAUDE_CONFIG_DIR', '']]);
  sw('codex, expected revision', 'codex', revision('codex', codexRoot));
  sw('claude, other revision', 'claude', revision('codex', codexRoot));
  sw('codex, invalid expected revision', 'codex', 'x');
  sw('codex, CODEX_HOME with a trailing slash', 'codex', null, [['CODEX_HOME', '/srv/codex/']]);
  sw('claude, CLAUDE_CONFIG_DIR', 'claude', null, [['CLAUDE_CONFIG_DIR', '/srv/clé dir']]);
  sw('claude, override set', 'claude', null, [['ANTHROPIC_BASE_URL', 'http://localhost']]);
  sw('codex, relative HOME', 'codex', null, [], [['HOME', 'rel']]);
  sw('opencode', 'opencode', null);
  sw('opencode with a revision', 'opencode', 'x');
  sw('pi', 'pi', revision('codex', codexRoot));
  sw('gemini', 'gemini', null);
  sw('copilot with an expected revision', 'copilot', 'x');
  sw('vibe', 'vibe', null);
  sw('agy', 'agy', null);

  // _profile_environ
  const context = (envPairs: Record<string, string>, unset: string[]) => ({env: envPairs, unset});
  const penv = (name: string, ctx: unknown, environ: [string, string][]) =>
    out.push({name: `profile environ: ${name}`, op: 'profile_environ', context: ctx, env: environ});
  penv('codex', context({CODEX_HOME: '/p/codex'}, ['OPENAI_API_KEY', 'MISSING']),
    [['A', '1'], ['OPENAI_API_KEY', 'set'], ['HOME', '/h'], ['B', '2']]);
  penv('replace in place', context({B: 'new', C: '3'}, []), [['A', '1'], ['B', '2']]);
  penv('unset and set the same key', context({CODEX_HOME: '/p/codex'}, ['CODEX_HOME']),
    [['CODEX_HOME', '/old'], ['A', '1']]);
  penv('opencode order', context({XDG_CONFIG_HOME: '/p/c', XDG_DATA_HOME: '/p/d', XDG_STATE_HOME: '/p/s',
    XDG_CACHE_HOME: '/p/k'}, ['OPENCODE_CONFIG', 'OPENCODE_DB']),
  [['XDG_STATE_HOME', '/x'], ['OPENCODE_DB', '/db'], ['PATH', '/usr/bin']]);
  penv('empty environ', context({}, ['A']), []);

  // _profile_command
  const pcmd = (name: string, command: string, ctx: unknown) =>
    out.push({name: `profile command: ${name}`, op: 'profile_command', command, context: ctx});
  pcmd('no context', 'codex resume x', null);
  pcmd('codex', 'codex', context({CODEX_HOME: '/p/codex home'}, ['OPENAI_API_KEY', 'CODEX_API_KEY']));
  pcmd('quoting', "claude 'a b'", context({CLAUDE_CONFIG_DIR: "/p/it's", EMPTY: '', U: 'é'}, []));
  pcmd('opencode order', 'opencode', context({XDG_CONFIG_HOME: '/p/c', XDG_DATA_HOME: '/p/d', XDG_STATE_HOME: '/p/s',
    XDG_CACHE_HOME: '/p/k'}, ['OPENCODE_CONFIG']));
  pcmd('nothing to set', 'x', context({}, []));

  // _pi_command
  const runtime = ['/opt/pi/bin/pi', path.join(W, 'conf', 'pi-agent-overlays', 'session-ab cd')];
  const sessions = '/h/.pi/agent/sessions';
  const transcript = `${sessions}/one.jsonl`;
  const pi = (name: string, command: string, sessionDir: string | null, selected: string[] = []) =>
    out.push({name: `pi: ${name}`, op: 'pi', command, runtime, session_dir: sessionDir, selected,
      extension: EXTENSION});
  pi('bare', 'pi', null);
  pi('options', "pi --model 'a b' é", null);
  pi('continue without a session dir', 'pi --continue', null);
  pi('session dir', 'pi --model x', sessions);
  pi('session dir with a space', 'pi', '/h/my sessions');
  pi('empty session dir', 'pi --continue', '');
  for (const flag of ['--continue', '-c', '--resume', '-r', '--session-id', '--fork', '--no-session', '--session-dir',
    '--session-dir=/x', '--session-id=y', '--session=z', '--fork=w']) {
    pi(`competing ${flag}`, `pi ${flag}`, sessions);
  }
  pi('--resume=x is not competing', 'pi --resume=x', sessions);
  pi('selected transcript', `pi --session ${transcript} --model m`, sessions, [transcript]);
  pi('transcript outside', `pi --session ${transcript}`, sessions);
  pi('session without a value', 'pi --model m --session', sessions, [transcript]);
  pi('two sessions', `pi --session ${transcript} --session ${transcript}`, sessions, [transcript]);
  pi('session without a session dir', `pi --session ${transcript}`, null);
  pi('not pi', 'codex', null);
  pi('pi by path', '/usr/bin/pi', null);
  pi('empty', '', null);
  pi('blank', '   ', sessions);
  pi('unclosed quote', "pi 'x", sessions);
  pi('unclosed quote in the first word', "'pi", null);

  // parse_launch_options as api_new calls it
  const enabled = ['claude', 'codex', 'codex-yolo'];
  const opt = (name: string, kind: string, value?: unknown, kinds = enabled) => {
    const c: Case = {name: `options: ${name}`, op: 'options', kind, enabled: kinds};
    if (value !== undefined) c.value = value;
    out.push(c);
  };
  opt('absent', 'claude');
  opt('null', 'claude', null);
  opt('empty', 'claude', '');
  opt('blank', 'claude', '   ');
  opt('newline only', 'claude', '\n');
  opt('no-break space only', 'claude', ' ');
  opt('next line only', 'codex', ' \u0085 ');
  opt('blank for a disabled kind', 'gemini', '  ');
  opt('shell', 'shell', '-x');
  opt('custom', 'custom', '-x');
  opt('disabled kind', 'gemini', '--yolo');
  opt('enabled list empty', 'claude', '--x', []);
  opt('tokens', 'claude', `--model opus --name 'héllo wörld' "a\\"b"`);
  opt('tab separated', 'codex-yolo', 'a\tb');
  opt('em space kept in a token', 'claude', ' x ');
  opt('number', 'claude', 123);
  opt('bool', 'claude', true);
  opt('list', 'claude', ['--x']);
  opt('object', 'claude', {a: 1});
  opt('newline', 'claude', 'a\nb');
  opt('carriage return', 'claude', 'a\rb');
  opt('NUL', 'claude', 'a\0b');
  opt('unclosed quote', 'claude', "--name 'x");
  opt('trailing backslash', 'claude', 'a \\');
  opt('empty argument', 'claude', "''");
  opt('empty argument among others', 'claude', "a '' b");
  opt('32 tokens', 'claude', Array(32).fill('a').join(' '));
  opt('33 tokens', 'claude', Array(33).fill('a').join(' '));
  opt('token of 512', 'claude', 'a'.repeat(512));
  opt('token of 513', 'claude', 'a'.repeat(513));
  opt('token of 512 two-byte characters', 'claude', 'é'.repeat(512));
  opt('2048 characters', 'claude', `${'a'.repeat(500)} `.repeat(4) + 'b'.repeat(44));
  opt('2049 characters', 'claude', 'a'.repeat(2049));
  opt('2048 two-byte characters', 'claude', `${'é'.repeat(500)} `.repeat(4) + 'é'.repeat(44));
  opt('long and on two lines', 'claude', `${'a'.repeat(2049)}\n`);
  // claudewake._has_board_entry's argv test: agentmcp.strip_board("claude", argv) != argv
  const board = (name: string, argv: string[]) => out.push({name: `board: ${name}`, op: 'board', argv});
  const cfg = (servers: unknown, extra: Record<string, unknown> = {}) => JSON.stringify({mcpServers: servers, ...extra});
  const abs = {command: '/opt/mesh/bin/mesh-board-mcp'};
  board('mesh-board by name, any value', ['claude', '--mcp-config', cfg({'mesh-board': 1})]);
  board('mesh-work by name', ['claude', '--mcp-config', cfg({'mesh-work': {command: 'x'}})]);
  board('=form', ['claude', `--mcp-config=${cfg({'mesh-board': abs})}`]);
  board('installation name, absolute executable', ['claude', '--mcp-config', cfg({'x-board': {command: '/a/x-board-mcp'}})]);
  board('installation name, args not empty', ['claude', '--mcp-config', cfg({'x-board': {command: '/a/x-board-mcp', args: ['a']}})]);
  board('installation name, args empty', ['claude', '--mcp-config', cfg({'x-board': {command: '/a/x-board-mcp', args: []}})]);
  board('installation name, extra key', ['claude', '--mcp-config', cfg({'x-board': {command: '/a/x-board-mcp', env: {}}})]);
  board('installation name, wrong executable', ['claude', '--mcp-config', cfg({'x-board': {command: '/a/y-board-mcp'}})]);
  board('relative executable', ['claude', '--mcp-config', cfg({'x-board': {command: 'x-board-mcp'}})]);
  board('opam form', ['claude', '--mcp-config', cfg({'x-board': {command: 'opam', args: ['exec', '--switch=/s', '--', 'x-board-mcp']}})]);
  board('opam relative switch', ['claude', '--mcp-config', cfg({'x-board': {command: 'opam', args: ['exec', '--switch=s', '--', 'x-board-mcp']}})]);
  board('opam three args', ['claude', '--mcp-config', cfg({'x-board': {command: 'opam', args: ['exec', '--switch=/s', 'x-board-mcp']}})]);
  board('name -board alone', ['claude', '--mcp-config', cfg({'-board': {command: '/a/-board-mcp'}})]);
  board('non-object server', ['claude', '--mcp-config', cfg({'x-board': 'x'})]);
  board('other servers only', ['claude', '--mcp-config', cfg({'other': {command: '/a/b'}})]);
  board('other keys beside', ['claude', '--mcp-config', cfg({'mesh-board': abs}, {other: 1})]);
  board('a path', ['claude', '--mcp-config', '/etc/mcp.json']);
  board('malformed json', ['claude', '--mcp-config', '{"mcpServers":']);
  board('json list', ['claude', '--mcp-config', '[1]']);
  board('mcpServers not an object', ['claude', '--mcp-config', '{"mcpServers": []}']);
  board('several values, second has it', ['claude', '--mcp-config', '/p', cfg({'mesh-board': abs}), '--print']);
  board('value after a flag is not one', ['claude', '--mcp-config', '--print', cfg({'mesh-board': abs})]);
  board('flag without values', ['claude', '--mcp-config']);
  board('no flag', ['claude', cfg({'mesh-board': abs})]);
  board('duplicate server name, last wins (not board)', ['claude', '--mcp-config', '{"mcpServers": {"x-board": {"command": "/a/x-board-mcp"}, "x-board": {"command": "/a/y"}}}']);
  board('duplicate server name, last wins (board)', ['claude', '--mcp-config', '{"mcpServers": {"x-board": {"command": "/a/y"}, "x-board": {"command": "/a/x-board-mcp"}}}']);
  board('duplicate mcpServers, last wins', ['claude', '--mcp-config', '{"mcpServers": {"mesh-board": 1}, "mcpServers": {}}']);
  board('duplicate command key', ['claude', '--mcp-config', '{"mcpServers": {"x-board": {"command": "/a/y", "command": "/a/x-board-mcp"}}}']);
  board('whitespace around json', ['claude', '--mcp-config', ` ${cfg({'mesh-board': abs})}\n`]);
  board('NaN inside', ['claude', '--mcp-config', '{"mcpServers": {"mesh-board": NaN}}']);
  return out;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const {port} = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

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

test('launch effects: server.py (or its recorded answers) and the OCaml port agree on every case', async () => {
  setup();
  const all = cases();
  const input = JSON.stringify(all);
  const port = await freePort();
  fs.mkdirSync(path.join(W, 'conf'), {mode: 0o700});
  const env: Record<string, string> = {
    HOME: path.join(W, 'process-home'), PATH: '/usr/bin:/bin', LANG: 'C.UTF-8',
    MESH_CONF_DIR: path.join(W, 'conf'), MESH_PORT: String(port), MESH_BIN_DIR: path.join(W, 'mesh-bin'),
    MESH_RUNTIME_DIR: path.join(W, 'run'),
  };
  const expected = await GOLDEN.valueAsync('every case', async () => {
    const py = await run(PYTHON, ['-I', '-c', DRIVER], env, input);
    assert.equal(py.status, 0, `python failed: ${py.stderr}`);
    return JSON.parse(py.stdout) as unknown[];
  });
  const ml = await run(PROBE, [], env, input);
  assert.equal(ml.status, 0, `probe failed: ${ml.stderr}`);
  const actual = JSON.parse(ml.stdout) as unknown[];
  assert.equal(expected.length, all.length);
  assert.equal(actual.length, all.length);
  const differ: string[] = [];
  all.forEach((c, i) => {
    const a = JSON.stringify(expected[i]), b = JSON.stringify(actual[i]);
    if (a !== b) differ.push(`${c.name}\n  python: ${a}\n  ocaml:  ${b}`);
  });
  assert.deepEqual(differ, [], `${differ.length} of ${all.length} cases differ:\n${differ.join('\n')}`);
  // The cases reach the outcomes they are meant to cover (Python's answers, so a world that broke both sides the
  // same way fails here).
  const by = (name: string) => expected[all.findIndex(c => c.name === name)] as Record<string, unknown>;
  for (const dir of ['bin-ok', 'bin-new', 'bin-arabic', 'bin-fullwidth', 'bin-big', 'bin-zeros', 'bin-crlf']) {
    assert.equal(by(`executable: ${dir}`).ok, path.join(W, dir, 'codex'), dir);
  }
  for (const dir of ['bin-old', 'bin-beta', 'bin-fail', 'bin-bytes', 'bin-two', 'bin-noexec', 'bin-dir']) {
    assert.equal(by(`executable: ${dir}`).ok, null, dir);
  }
  assert.equal(by('executable: probe env has PATH and HOME only').ok, path.join(W, 'bin-env', 'codex'));
  assert.deepEqual(by('hook trust: flag, trusted codex'), {ok: `${path.join(W, 'bin-ok', 'codex')} ${FLAG}`, ran: 1});
  assert.deepEqual(by('hook trust: flag, old codex'), {ok: "codex resume 'wörld x'", ran: 1});
  assert.equal(by('hook trust: flag with a value is not the flag').ran, 0);
  assert.equal(by('hook trust: unclosed quote after the flag').crash, 'ValueError');
  assert.equal(by('home: cwd through a link').ok, true);
  assert.equal(by('home: subfolder').ok, false);
  assert.deepEqual(by('restore: codex, same revision'), {ok: null});
  assert.deepEqual(by('restore: claude, same revision'), {ok: null});
  assert.deepEqual(by('restore: claude, explicit revision'), {ok: null});
  assert.equal(by('restore: claude, layout changed in the same folder').status, 409);
  const implicit = by('switch: claude').ok as any;
  const explicit = by('switch: claude, explicit conventional folder').ok as any;
  assert.deepEqual(implicit.env, {HOME});
  assert.ok(implicit.unset.includes('CLAUDE_CONFIG_DIR'));
  assert.deepEqual(explicit.env, {CLAUDE_CONFIG_DIR: path.join(HOME, '.claude')});
  assert.ok(!explicit.unset.includes('CLAUDE_CONFIG_DIR'));
  assert.equal(implicit.roots.config, explicit.roots.config);
  assert.notEqual(implicit.context_revision, explicit.context_revision);
  assert.deepEqual(by('switch: claude, empty selector').ok, implicit);
  for (const name of ['switch: opencode', 'switch: pi', 'switch: gemini', 'switch: copilot with an expected revision',
    'switch: vibe', 'switch: agy']) {
    assert.equal(by(name).status, 409, `${name}: cannot acquire a Claude/Codex default context`);
  }
  assert.equal(by('restore: no agent').status, 409);
  assert.equal(by('switch: pi').status, 409);
  assert.equal(by('pi: not pi').status, 400);
  assert.deepEqual(by('pi: selected transcript').calls, [['/h/.pi/agent/sessions/one.jsonl', '/h/.pi/agent/sessions']]);
  assert.deepEqual(by('options: tokens').ok, ['--model', 'opus', '--name', 'héllo wörld', 'a"b']);
});
