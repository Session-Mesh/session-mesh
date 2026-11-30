// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Differential vectors of the OCaml libraries of ocaml/g7b (the session lifecycle of server.py): the cases below
// are generated from fixed seeds, run through the real Python code of server.py with `python3 -I` from a scratch
// directory, and compared with the vectors committed in ocaml/g7b/test/vectors, which `dune runtest ocaml/g7b`
// replays through the OCaml code. Regenerate the committed files with MESH_WRITE_VECTORS=1. The Python interpreter
// is MESH_PYTHON (python3 by default) and must have the server's dependencies (aiohttp).
//
// Each case scripts the PTY host (one outcome per request: a reply, or a transport failure) and every other effect
// (account contexts, launch preparation, the fence files, the organisation, the clock); the Python driver replaces
// `ptyhost.request` and those functions before anything runs, so no real PTY host, file or process is touched, and
// records the ordered trace of host requests and effects. The vector holds that trace and the outcome.
import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {describe, test} from 'node:test';

const REPO = path.resolve(import.meta.dirname, '..');
const DIR = path.join(REPO, 'ocaml', 'g7b', 'test', 'vectors');
const WRITE = process.env.MESH_WRITE_VECTORS === '1';
const PYTHON = process.env.MESH_PYTHON || 'python3';
const skip = spawnSync(PYTHON, ['-I', '-c', 'import aiohttp'], {encoding: 'utf8'}).status === 0 || WRITE
  ? false : `${PYTHON} lacks aiohttp (set MESH_PYTHON)`;

const DRIVER = String.raw`
import asyncio, contextlib, copy, io, types
import server, ptyhost, sessiontoken, accountswitch, claudewake, organize
from aiohttp import web

TRACE = []
S = {}
CLOCK = [0.0]

def rec(*items):
    TRACE.append(copy.deepcopy(list(items)))

def stub(name):
    q = S["stubs"].get(name)
    if q:
        return q.pop(0)
    return S["defaults"].get(name, {"ok": None})

HTTP = {400: web.HTTPBadRequest, 403: web.HTTPForbidden, 404: web.HTTPNotFound, 409: web.HTTPConflict,
        500: web.HTTPInternalServerError, 503: web.HTTPServiceUnavailable}
CLASSES = {"creation_uncertain": server.CreationUncertain, "host_not_reached": server.HostNotReached,
           "gemini_settings_refused": server.GeminiSettingsRefused}

def exc_of(x):
    if x == "cancelled":
        return asyncio.CancelledError()
    if x == "unbound":
        return accountswitch.UnboundDefault("unbound")
    if x == "oserror":
        return OSError("oserror")
    if x == "crash":
        return ValueError("crash")
    if "http" in x:
        cls = CLASSES.get(x.get("class"), HTTP[x["http"]])
        return cls(text=x["text"]) if x.get("text") is not None else cls()
    if "accounts" in x:
        return server.AccountsUnavailable(x["accounts"], x.get("code"))
    return RuntimeError("unknown")

def out(o):
    if "raise" in o:
        raise exc_of(o["raise"])
    return copy.deepcopy(o.get("ok"))

async def fake_request(req, timeout=None):
    rec("host", req, *([timeout] if timeout is not None else []))
    o = S["host"].pop(0) if S["host"] else {"fail": "unreachable"}
    f = o.get("fail")
    if f == "not_sent":
        raise ptyhost.NotSent("x")
    if f == "bad_reply":
        raise ValueError("bad")
    if f == "unreachable":
        raise OSError("down")
    if f == "cancelled":
        raise asyncio.CancelledError()
    return copy.deepcopy(o.get("reply"))

async def fake_sleep(delay, result=None):
    rec("sleep", delay)
    CLOCK[0] += delay
    return result

def canon(v):
    return json.dumps(v, sort_keys=True, separators=(",", ":"))

def install():
    ptyhost.request = fake_request
    ptyhost.clean_env = lambda extra=None: extra
    asyncio.sleep = fake_sleep
    server.time.monotonic = lambda: CLOCK[0]

    def value(name, default):
        rec(name)
        try:
            return out(stub(name)) or default
        except BaseException:   # noqa: BLE001  a nonce source does not fail
            return default
    sessiontoken.new_nonce = lambda: value("new_nonce", "nonce")
    server.secrets = types.SimpleNamespace(token_hex=lambda n=None: value("new_fence_id", "fence"))

    async def restart_profile_context(source, account, known_agent, switch):
        rec("restart_profile_context", account, known_agent, bool(switch))
        return out(stub("restart_profile_context"))
    server._restart_profile_context = restart_profile_context

    async def profile_launch_context(account, agent, expected_revision=None):
        rec("profile_launch_context", account, agent, expected_revision)
        return out(stub("profile_launch_context"))
    server._profile_launch_context = profile_launch_context

    async def account_environment(account, agent):
        rec("account_environment", account, agent)
        return out(stub("account_environment")) or {}
    server.account_environment = account_environment

    def switch_root_identity(context):
        rec("switch_root_identity", context["id"])
        return out(stub("switch_root_identity"))
    server._switch_root_identity = switch_root_identity

    async def switch_profile_context(account, agent, expected_revision=None, observed_agent=None, source=None):
        rec("switch_profile_context", account, agent, expected_revision)
        return out(stub("switch_profile_context"))
    server._switch_profile_context = switch_profile_context

    def default_context(kind, environ):
        rec("default_context", kind, environ)
        return {"context_revision": out(stub("default_context"))}
    accountswitch.default_context = default_context

    async def prepared_launch(known_agent, command, cwd, context=None):
        rec("prepared_launch", known_agent, command, cwd, context)
        got = out(stub("prepared_launch"))
        if not got:
            return command, None, None
        c, notice, vibe = got
        return c, notice, (server.VibeLaunch(*vibe) if vibe else None)
    server._prepared_launch = prepared_launch

    def launch_command(command, nonce, directory, cwd, env):
        rec("claude_launch_command", command, nonce, cwd, env)
        return out(stub("claude_launch_command")) or ("wake " + command)
    claudewake.launch_command = launch_command

    def clear_socket(directory, nonce):
        rec("claude_clear_socket", nonce)
        return out(stub("claude_clear_socket"))
    claudewake.clear_socket = clear_socket

    server._profile_command = lambda command, context, agent: f"{command} [ctx:{context['id']}]"
    server.with_account = lambda command, env: f"{command} <{canon(env)}>" if env else command
    server._is_home_directory = lambda cwd: cwd == "/home/user"
    server._native_profile_mode = lambda: bool(S["case"].get("native"))

    async def arrangement_of(name, created):
        rec("arrangement_of", name, created)
        try:
            return out(stub("arrangement_of"))
        except Exception:
            return None
    server._arrangement_of = arrangement_of

    def carry(source, target, saved):
        rec("organize_carry", list(source), list(target), saved)
        return out(stub("organize_carry"))
    organize.carry = carry

    async def new_session(base, cwd, command=None, agent=None, known_agent=None, keep=32, pi_runtime=None,
                          notice=None, vibe=None, opencode=None, exact=False, nonce=None, conversation=None,
                          account=None, account_env=None, account_revision=None, default_context_revision=None,
                          fresh=False, standby_phase=None, managed_profile=None):
        rec("new_session", {"base": base, "cwd": cwd, "command": command, "agent": agent, "known_agent": known_agent,
                            "keep": keep, "notice": notice, "vibe": list(vibe) if vibe else None, "exact": exact,
                            "nonce": nonce, "conversation": list(conversation) if conversation else None,
                            "account": account, "account_env": account_env, "account_revision": account_revision,
                            "default_context_revision": default_context_revision, "fresh": fresh,
                            "standby_phase": standby_phase is not None})
        return out(stub("new_session")) or base
    server.new_session = new_session

    def save_fence(request_id, fence):
        rec("save_fence", request_id, fence)
        return out(stub("save_fence"))
    server._save_native_fence = save_fence
    server._forget_native_fence = lambda request_id: rec("forget_fence", request_id)

    def verify_directory(directory, identity):
        rec("legacy_check")
        try:
            out(stub("legacy_check"))
        except Exception as exc:
            raise OSError("changed") from exc
    server._legacy_verify_directory = verify_directory

def err(exc):
    if isinstance(exc, web.HTTPException):
        cls = "http"
        for name, klass in (("host_not_reached", server.HostNotReached), ("host_bad_reply", server.HostBadReply),
                            ("creation_uncertain", server.CreationUncertain),
                            ("gemini_settings_refused", server.GeminiSettingsRefused)):
            if isinstance(exc, klass):
                cls = name
        return {"error": cls, "status": exc.status, "text": exc.text}
    if isinstance(exc, asyncio.CancelledError):
        return {"error": "cancelled"}
    if isinstance(exc, server.WholeSessionOnly):
        return {"error": "whole_session_only", "reason": str(exc)}
    if isinstance(exc, server.AccountsUnavailable):
        return {"error": "accounts_unavailable", "message": str(exc), "code": exc.code}
    if isinstance(exc, server.AccountSwitchUndone):
        return {"error": "switch_undone", "name": exc.name, "code": exc.code, "message": str(exc),
                "target_copy_remains": exc.target_copy_remains, "target_copy_uncertain": exc.target_copy_uncertain}
    if isinstance(exc, server.AccountSwitchRecoveryFailed):
        return {"error": "recovery_failed", "name": exc.name, "code": exc.code, "message": str(exc),
                "target_copy_remains": exc.target_copy_remains, "target_copy_uncertain": exc.target_copy_uncertain}
    if isinstance(exc, server.AccountSwitchTargetStartUnconfirmed):
        return {"error": "target_start_unconfirmed", "name": exc.name}
    if isinstance(exc, server.NativeFenceRecoveryRequired):
        return {"error": "fence_recovery_required", "fence": exc.fence, "message": str(exc),
                "outcome": exc.switch_outcome}
    if isinstance(exc, server.AccountContextChanged):
        return {"error": "account_context_changed"}
    return {"error": "crash"}

def guard_of(args):
    if not args.get("settings_guard"):
        return None
    async def guard():
        rec("settings_guard")
        return out(stub("settings_guard"))
    return guard

def switch_of(args):
    sw = args.get("switch")
    if sw is None:
        return None
    async def carry():
        rec("carry")
        return out(stub("carry"))
    return (sw.get("target"), carry)

ORIGINAL = {}

async def run_relaunch(c):
    ORIGINAL.setdefault("relaunch", server._relaunch_in_place)
    server._relaunch_in_place = ORIGINAL["relaunch"]
    a = c["args"]
    source = a.get("source")
    fn = c["fn"]
    if fn == "stop_agent":
        return await server._stop_agent(source, a["known_agent"], settings_binding=a.get("settings_binding"))
    if fn == "fenced":
        inner = c["inner"]
        async def fake_inner(source, cwd, command, agent, known_agent, account=None, switch=None, *,
                             settings_guard=None, settings_binding=None, fence=None, fence_state=None):
            rec("inner")
            if inner.get("stop"):
                created = await server._stop_agent(source, known_agent, fence_id=fence["fence_id"],
                                                   fence_state=fence_state)
                fence["created"] = created
            return out(inner["then"])
        server._relaunch_in_place = fake_inner
        return await server.relaunch_in_place(source, "/w", "cmd", a["known_agent"], a["known_agent"], None,
                                              (None, None, None, None, a["request_id"]))
    if fn == "relaunch_in_place":
        return await server._relaunch_in_place(source, a["cwd"], a["command"], a.get("agent"), a["known_agent"],
                                               a.get("account"), switch_of(a), settings_guard=guard_of(a),
                                               settings_binding=a.get("settings_binding"))
    if fn in ("replace_with_new_session", "replace_session"):
        common = dict(settings_guard=guard_of(a))
        if fn == "replace_session":
            return await server.replace_session(source["name"], source["created"], source["name"], a["cwd"],
                                                a["command"], a.get("agent"), a["known_agent"], a.get("account"),
                                                switch_of(a), source, settings_binding=a.get("settings_binding"),
                                                **common)
        return await server._replace_with_new_session(source["name"], source["created"], source["name"], a["cwd"],
                                                      a["command"], a.get("agent"), a["known_agent"], a.get("account"),
                                                      switch_of(a), source, **common)
    if fn == "settings_process_binding":
        return await server._settings_process_binding(source, a["agent"])
    raise RuntimeError("unknown fn")

RUNNERS = {"relaunch": run_relaunch}

async def run_case(section, c):
    TRACE.clear()
    CLOCK[0] = 0.0
    S.update(case=c, host=copy.deepcopy(c.get("host", [])),
             stubs={k: copy.deepcopy(v) for k, v in c.get("stubs", {}).items()}, defaults=c.get("defaults", {}))
    phase = None
    token = None
    if c.get("phase"):
        phase = {"effect_started": False, "directory": None, "identity": None}
        token = server._LEGACY_SWITCH_PHASE.set(phase)
    try:
        result = {"ok": await RUNNERS[section](c)}
    except BaseException as exc:   # noqa: BLE001  every outcome is data here
        result = err(exc)
    finally:
        if token is not None:
            server._LEGACY_SWITCH_PHASE.reset(token)
    o = {"trace": copy.deepcopy(TRACE), "result": result}
    if phase is not None:
        o["phase"] = phase["effect_started"]
    return o

def main():
    install()
    results = []
    with contextlib.redirect_stdout(io.StringIO()):
        for c in INPUT["cases"]:
            results.append(asyncio.run(run_case(INPUT["section"], c)))
    print(json.dumps(results))

main()
`;

/** Run the driver with the repository's modules importable, from a fresh scratch directory. */
function python(section: string, cases: unknown[]): any {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'g7b-'));
  try {
    const output = execFileSync(PYTHON, ['-I', '-c', `
import json, os, sys
sys.path.insert(0, ${JSON.stringify(REPO)})
INPUT = json.load(sys.stdin)
${DRIVER}`], {
      cwd: scratch, input: JSON.stringify({section, cases}), encoding: 'utf8', maxBuffer: 1 << 28,
      env: {PATH: process.env.PATH, HOME: scratch, TMPDIR: scratch, MESH_CONF_DIR: path.join(scratch, 'conf'),
        MESH_CACHE_DIR: path.join(scratch, 'cache'), MESH_PORT: '39673'},
    });
    return JSON.parse(output.trim().split('\n').at(-1)!);
  } finally {
    fs.rmSync(scratch, {recursive: true, force: true});
  }
}

function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n: number) => Math.floor(next() * n);
  const pick = <T>(l: readonly T[]): T => l[int(l.length)];
  const chance = (p: number) => next() < p;
  return {int, pick, chance};
}
type Rng = ReturnType<typeof rng>;

function check(name: string, cases: unknown[], expected: unknown[]) {
  const file = path.join(DIR, name);
  const vector = {cases, expected};
  if (WRITE) {
    fs.mkdirSync(DIR, {recursive: true});
    fs.writeFileSync(file, `${JSON.stringify(vector)}\n`);
    return;
  }
  assert.deepStrictEqual(JSON.parse(JSON.stringify(vector)), JSON.parse(fs.readFileSync(file, 'utf8')));
}

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));
type Case = {name: string, fn: string, args: Record<string, unknown>, host: unknown[],
  stubs: Record<string, unknown[]>, defaults?: Record<string, unknown>, [k: string]: unknown};

// ------------------------------------------------------------------- values

const CAPS = ['agent_relaunch_v1', 'agent_relaunch_bound_v1'];
const source = (o: object = {}) => ({name: 'w-claude', created: 100.5, pid: 4242, cwd: '/w', last_input: 99.25,
  pty_capabilities: CAPS, meta: {nonce: 'n-src', known_agent: 'claude', agent: 'claude'}, ...o});
const listed = (...items: object[]) => ({reply: items});
const ok = (o: object = {}) => ({reply: {ok: true, ...o}});
const refused = (reason?: unknown) => ({reply: reason === undefined ? {ok: false} : {ok: false, reason}});

/** Outcomes a host request can have, besides the scripted one. */
const HOST_LEAVES: unknown[] = [
  {fail: 'not_sent'}, {fail: 'bad_reply'}, {fail: 'unreachable'}, {fail: 'cancelled'},
  {reply: {error: 'boom'}}, {reply: {error: 5}}, {reply: {error: ''}}, refused(), refused('no_shell'),
  refused('agent_not_foreground'), refused('stale_incarnation'), refused('agent_starting'), refused('BAD REASON'),
  refused(7), refused('control_pending'), refused('fence_mismatch'), {reply: {ok: 1}}, {reply: {ok: 1.0, x: 1}},
  ok(), ok({created: 300}), ok({created: true}), ok({created: 'x'}), {reply: []}, {reply: null}, {reply: 5},
  {reply: [{name: 'w-claude', created: 101, pid: 4242}]}, {reply: [{name: 'w-claude', created: 100.5, pid: 4242}]},
];
/** Outcomes a stubbed effect can have, besides the scripted one. */
const STUB_LEAVES: unknown[] = [
  {raise: {http: 409, text: 'refused here'}}, {raise: {http: 503, text: 'down here'}}, {raise: {http: 400}},
  {raise: {accounts: 'carry refused', code: 'conversation_not_found'}}, {raise: {accounts: 'carry broke', code: 'carry_restore_failed'}},
  {raise: {accounts: 'no code'}}, {raise: 'cancelled'}, {raise: 'crash'}, {raise: 'oserror'}, {raise: 'unbound'},
  {ok: null}, {ok: {}}, {ok: 'other'},
];

/** The cases a base case gives: itself, then seeded mutations of its host script and of its stubs. */
function mutations(base: Case, r: Rng, count: number): Case[] {
  const out: Case[] = [base];
  const stubNames = Object.keys(base.stubs);
  for (let i = 0; i < count; i++) {
    const c = clone(base);
    c.name = `${base.name}/m${i}`;
    const edits = 1 + r.int(2);
    for (let e = 0; e < edits; e++) {
      if (stubNames.length === 0 || r.chance(0.6)) {
        const at = r.int(c.host.length + 1);
        c.host[at] = clone(r.pick(HOST_LEAVES));
        for (let k = 0; k < c.host.length; k++) if (c.host[k] === undefined) c.host[k] = {fail: 'unreachable'};
      } else {
        const name = r.pick(stubNames);
        const q = c.stubs[name] as unknown[];
        // A context is a non-empty dict or None: a falsy or non-dict context is not a value the resolver returns.
        const leaves = name.endsWith('_context') ? STUB_LEAVES.filter((l) => !['{"ok":{}}', '{"ok":"other"}'].includes(JSON.stringify(l)))
          : STUB_LEAVES;
        q[r.int(q.length + 1)] = clone(r.pick(leaves));
        for (let k = 0; k < q.length; k++) if (q[k] === undefined) q[k] = {ok: null};
      }
    }
    out.push(c);
  }
  return out;
}

// ------------------------------------------------------------------- relaunch

const CTX = {id: 'work', context_revision: 'a'.repeat(64), env: {CLAUDE_CONFIG_DIR: '/acc/work'}};
const DEFAULT_CTX = {id: 'default', context_revision: 'b'.repeat(64), env: {}};

function relaunchCases(): Case[] {
  const r = rng(7301);
  const bases: Case[] = [];
  const stopOk = ok({created: 200.5});
  // _stop_agent alone
  bases.push({name: 'stop/ok', fn: 'stop_agent', args: {source: source(), known_agent: 'claude'}, host: [stopOk], stubs: {}});
  bases.push({name: 'stop/binding', fn: 'stop_agent', args: {source: source(), known_agent: 'codex',
    settings_binding: {agent_pid: 77, agent_incarnation: '123', agent_input_at: 99.25, agent: 'x'}}, host: [stopOk], stubs: {}});
  bases.push({name: 'stop/phase', fn: 'stop_agent', phase: true, args: {source: source(), known_agent: 'claude'},
    host: [refused('no_terminal')], stubs: {legacy_check: [{ok: null}]}});
  bases.push({name: 'stop/late', fn: 'stop_agent', args: {source: source(), known_agent: 'claude'},
    host: [{fail: 'unreachable'}, listed({name: 'w-claude', created: 101, pid: 4242})], stubs: {}});
  // the native-switch fence
  const bound = listed({name: 'w-claude', created: 100.5, creation_receipt: 'rcpt-1'});
  for (const [then, label] of [[{ok: 'w-claude'}, 'ok'], [{raise: {http: 409, text: 'inner refused'}}, 'refused']] as const) {
    for (const stop of [true, false]) {
      bases.push({name: `fence/${label}/${stop ? 'stop' : 'nostop'}`, fn: 'fenced', inner: {stop, then},
        args: {source: source(), known_agent: 'claude', request_id: 'req-1'},
        host: [bound, ok(), ...(stop ? [stopOk] : []), ok()],
        stubs: {new_fence_id: [{ok: 'f'.repeat(64)}], save_fence: [{ok: null}]}});
    }
  }
  bases.push({name: 'fence/drain', fn: 'fenced', inner: {stop: true, then: {ok: 'w-claude'}},
    args: {source: source(), known_agent: 'claude', request_id: 'req-2'},
    host: [bound, ok(), stopOk, refused('control_pending'), refused('control_pending'), ok()],
    stubs: {new_fence_id: [{ok: 'e'.repeat(64)}], save_fence: [{ok: null}]}});
  for (const err of [{raise: {accounts: 'x', code: 'carry_failed'}}, {raise: {http: 503, text: 'gone'}}]) {
    bases.push({name: `fence/inner-${JSON.stringify(err).length}`, fn: 'fenced', inner: {stop: true, then: err},
      args: {source: source(), known_agent: 'claude', request_id: 'req-3'},
      host: [bound, ok(), stopOk, ok()], stubs: {new_fence_id: [{ok: 'd'.repeat(64)}], save_fence: [{ok: null}]}});
  }
  // restart in place, with or without an account context, a guard, a legacy switch
  const inPlace = (name: string, args: object, stubs: Record<string, unknown[]>, host: unknown[], extra: object = {}) =>
    bases.push({name, fn: 'relaunch_in_place', args: {source: source(), cwd: '/w', command: 'claude --resume s1',
      agent: 'claude', known_agent: 'claude', account: null, ...args}, host, stubs, ...extra});
  const prep = {prepared_launch: [{ok: ['claude --resume s1 --x', null, null]}], arrangement_of: [{ok: {label: 'L'}}],
    organize_carry: [{ok: null}], claude_launch_command: [{ok: 'wake claude'}], claude_clear_socket: [{ok: null}],
    restart_profile_context: [{ok: null}], account_environment: [{ok: {}}]};
  inPlace('inplace/plain', {}, clone(prep), [stopOk, ok()]);
  inPlace('inplace/codex', {known_agent: 'codex', agent: 'codex', command: 'codex resume s1'},
    {...clone(prep), prepared_launch: [{ok: ['codex resume s1', 'note', null]}]}, [stopOk, ok()]);
  inPlace('inplace/vibe', {known_agent: 'vibe', agent: 'vibe', command: 'vibe'},
    {...clone(prep), prepared_launch: [{ok: ['vibe --add-dir h', null, ['vibe --add-dir h', 'hooks-1']]}]}, [stopOk, ok()]);
  inPlace('inplace/gemini-home', {known_agent: 'gemini', agent: 'gemini', cwd: '/home/user'}, clone(prep), [stopOk, ok()]);
  inPlace('inplace/context', {account: 'work'}, {...clone(prep), restart_profile_context: [{ok: CTX}],
    switch_root_identity: [{ok: [1, 2]}, {ok: [1, 2]}], profile_launch_context: [{ok: null}],
    switch_profile_context: [{ok: null}]}, [stopOk, ok()]);
  inPlace('inplace/default-context', {}, {...clone(prep), restart_profile_context: [{ok: DEFAULT_CTX}, {ok: DEFAULT_CTX}],
    switch_root_identity: [{ok: [3, 4]}, {ok: [3, 4]}], default_context: [{ok: 'b'.repeat(64)}]}, [stopOk, ok()]);
  inPlace('inplace/guard', {settings_guard: true, settings_binding: {agent_pid: 77, agent_incarnation: '9', agent_input_at: 1}},
    {...clone(prep), settings_guard: [{ok: null}]}, [stopOk, ok()]);
  inPlace('inplace/switch', {account: 'home', switch: {target: 'work'}}, {...clone(prep),
    account_environment: [{ok: {CLAUDE_CONFIG_DIR: '/acc/work'}}, {ok: {CLAUDE_CONFIG_DIR: '/acc/home'}}], carry: [{ok: null}]},
  [stopOk, ok()], {phase: true, defaults: {legacy_check: {ok: null}}});
  inPlace('inplace/switch-undone', {account: 'home', switch: {target: null}}, {...clone(prep),
    account_environment: [{ok: {}}, {ok: {CLAUDE_CONFIG_DIR: '/acc/home'}}],
    carry: [{raise: {accounts: 'not there', code: 'conversation_not_found'}}]}, [stopOk, ok()]);
  // replacement by a new session
  const standby = {name: 'w-claude-2', created: 150.25, pid: 5000, meta: {nonce: 'n-standby'}};
  const old = {name: 'w-claude', created: 100.5, pid: 4242};
  const replace = (name: string, args: object, stubs: Record<string, unknown[]>, host: unknown[], extra: object = {}) =>
    bases.push({name, fn: 'replace_with_new_session', args: {source: source({pty_capabilities: []}), cwd: '/w',
      command: 'claude --resume s1', agent: 'claude', known_agent: 'claude', account: null, ...args}, host, stubs, ...extra});
  const rprep = {...clone(prep), new_nonce: [{ok: 'n-standby'}], new_session: [{ok: 'w-claude-2'}]};
  const happy = [listed(old, standby), listed(old, standby), ok(), listed(old, standby), listed(standby), listed(standby), ok()];
  replace('replace/plain', {}, clone(rprep), clone(happy));
  replace('replace/wait', {}, clone(rprep), [listed(old, standby), listed(old, standby), ok(), listed(old, standby),
    listed(old, standby), listed(standby), listed(standby), ok()]);
  replace('replace/kill-refused', {}, clone(rprep), [listed(old, standby), listed(old, standby), refused(),
    listed(old, standby), ok()]);
  replace('replace/context', {account: 'work'}, {...clone(rprep), restart_profile_context: [{ok: CTX}],
    profile_launch_context: [{ok: null}]}, clone(happy));
  replace('replace/context-refused', {account: 'work'}, {...clone(rprep), restart_profile_context: [{ok: CTX}],
    profile_launch_context: [{raise: {http: 409, text: 'changed'}}]}, [listed(old, standby), listed(old, standby), ok()]);
  replace('replace/switch', {account: 'home', switch: {target: 'work'}}, {...clone(rprep), carry: [{ok: null}],
    account_environment: [{ok: {CLAUDE_CONFIG_DIR: '/acc/work'}}, {ok: {CLAUDE_CONFIG_DIR: '/acc/home'}}]},
  clone(happy), {phase: true, defaults: {legacy_check: {ok: null}}});
  replace('replace/switch-undone', {account: 'home', switch: {target: 'work'}}, {...clone(rprep),
    carry: [{raise: {accounts: 'refused', code: 'account_same'}}], new_session: [{ok: 'w-claude-2'}, {ok: 'w-claude-3'}],
    account_environment: [{ok: {CLAUDE_CONFIG_DIR: '/acc/work'}}, {ok: {CLAUDE_CONFIG_DIR: '/acc/home'}}]},
  [...happy.slice(0, 6), ok(), listed({name: 'w-claude-3', created: 170})], {phase: true, defaults: {legacy_check: {ok: null}}});
  bases.push({name: 'replace_session/in-place', fn: 'replace_session', args: {source: source(), cwd: '/w', command: 'c',
    agent: 'claude', known_agent: 'claude', account: null}, host: [refused('no_shell'), ...clone(happy)], stubs: clone(rprep)});
  bases.push({name: 'replace_session/guard', fn: 'replace_session', args: {source: source(), cwd: '/w', command: 'c',
    agent: 'codex', known_agent: 'codex', account: null, settings_guard: true, settings_binding: {agent_pid: 1}},
  host: [refused('no_shell')], stubs: {...clone(prep), settings_guard: [{ok: null}]}});
  bases.push({name: 'replace_session/pi', fn: 'replace_session', args: {source: source(), cwd: '/w', command: 'pi',
    agent: 'pi', known_agent: 'pi', account: null}, host: clone(happy), stubs: clone(rprep)});
  // the foreground process binding of a settings restart
  const proc = (o: object = {}) => ({reply: {version: 1, complete: true, errors: [],
    processes: [{pid: 77, sid: 4242, incarnation: '123456'}], ...o}});
  for (const agent of [{pid: 77, foreground: true}, {pid: 0, foreground: true}, {pid: true, foreground: true},
    {pid: 77, foreground: 1}, {pid: 77}, null]) {
    bases.push({name: `binding/${JSON.stringify(agent)}`, fn: 'settings_process_binding', args: {source: source(), agent},
      host: [proc()], stubs: {}});
  }
  for (const reply of [proc({version: 1.0}), proc({version: true}), proc({complete: 1}), proc({errors: ['x']}),
    proc({processes: [{pid: 77, sid: 4242, incarnation: '0'}]}), proc({processes: [{pid: 77, sid: 4242, incarnation: '9'.repeat(19)}]}),
    proc({processes: [{pid: 77, sid: 4242, incarnation: '9223372036854775807'}]}), proc({processes: [{pid: 77, sid: 1, incarnation: '1'}]}),
    proc({processes: []})]) {
    bases.push({name: `binding/reply`, fn: 'settings_process_binding', args: {source: source(),
      agent: {pid: 77, foreground: true}}, host: [reply], stubs: {}});
  }
  bases.push({name: 'binding/no-input', fn: 'settings_process_binding', args: {source: source({last_input: null}),
    agent: {pid: 77, foreground: true}}, host: [proc()], stubs: {}});
  return bases.flatMap((b) => mutations(b, r, b.fn === 'settings_process_binding' ? 0 : 14));
}

const SECTIONS: Record<string, () => Case[]> = {relaunch: relaunchCases};

describe('g7b lifecycle vectors (Python server.py vs ocaml/g7b)', {skip}, () => {
  for (const [section, make] of Object.entries(SECTIONS)) {
    test(`${section}: the Python's traces and outcomes are the committed vectors`, () => {
      const cases = make();
      check(`${section}.json`, cases, python(section, cases));
    });
  }
});
