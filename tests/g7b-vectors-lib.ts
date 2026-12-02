// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The differential harness of the OCaml libraries of ocaml/g7b (the session lifecycle of server.py), shared by the
// tests/g7b-*-vectors.test.ts files: a Python driver that runs the real server.py with `python3 -I` from a scratch
// directory, the PTY host and every other effect scripted, and records the ordered trace of host requests and
// effects; the seeded mutations of a base case; the comparison with the vectors committed in ocaml/g7b/test/vectors,
// which `dune runtest ocaml/g7b` replays through the OCaml code. A test file adds its section's Python (its stubs and
// its runner, registered in RUNNERS and, for a route handler, HANDLERS) as the extension of `python`.
import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const REPO = path.resolve(import.meta.dirname, '..');
export const DIR = path.join(REPO, 'ocaml', 'g7b', 'test', 'vectors');
export const WRITE = process.env.MESH_WRITE_VECTORS === '1';
export const PYTHON = process.env.MESH_PYTHON || 'python3';
// The vectors depend on the aiohttp version (its request size limit is `>` from 3.14 on, `>=` before): the
// comparison and the regeneration both require the version pinned in requirements-dev.txt.
const AIOHTTP = /^aiohttp==(\S+)$/m.exec(fs.readFileSync(path.join(REPO, 'requirements-dev.txt'), 'utf8'))?.[1];
const probe = spawnSync(PYTHON, ['-I', '-c', 'import aiohttp; print(aiohttp.__version__)'], {encoding: 'utf8'});
const found = probe.status === 0 ? probe.stdout.trim() : undefined;
const prerequisite = found === undefined ? `${PYTHON} lacks aiohttp (set MESH_PYTHON)`
  : found !== AIOHTTP ? `${PYTHON} has aiohttp ${found}; the vectors need aiohttp ${AIOHTTP} (requirements-dev.txt; set MESH_PYTHON)`
  : undefined;
if (WRITE && prerequisite) throw new Error(`MESH_WRITE_VECTORS=1: ${prerequisite}`);
export const skip = prerequisite ?? false;

export const DRIVER = String.raw`
import asyncio, contextlib, copy, io, sys as REAL_SYS, types
import server, ptyhost, sessiontoken, accountswitch, claudewake, organize, respawn, board, opens, fsutil, agentmail
from unittest import mock
from aiohttp import web, streams
from aiohttp.test_utils import make_mocked_request

TRACE = []
S = {}
ORIGINAL = {}
CLOCK = [0.0]

def rec(*items):
    TRACE.append(copy.deepcopy(list(items)))

def stub(name):
    S["consumed"].add(name)
    q = S["stubs"].get(name)
    if q:
        return q.pop(0)
    return S["defaults"].get(name, {"ok": None})

HTTP = {400: web.HTTPBadRequest, 403: web.HTTPForbidden, 404: web.HTTPNotFound, 409: web.HTTPConflict,
        413: lambda text=None: web.HTTPRequestEntityTooLarge(1, 2, text=text),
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
    if x == "board_storage":
        return board.BoardStorageError("Whiteboard storage unavailable")
    if "http" in x:
        cls = CLASSES.get(x.get("class"), HTTP[x["http"]])
        return cls(text=x["text"]) if x.get("text") is not None else cls()
    if "accounts" in x:
        return server.AccountsUnavailable(x["accounts"], x.get("code"))
    if "fence" in x:
        exc = server.NativeFenceRecoveryRequired({"name": "w"}, x["fence"])
        exc.switch_outcome = x.get("outcome")
        return exc
    if "unconfirmed" in x:
        return server.AccountSwitchTargetStartUnconfirmed(x["unconfirmed"])
    failure = server.AccountsUnavailable(x.get("message", ""), x.get("code"))
    if "recovery" in x:
        return server.AccountSwitchRecoveryFailed(x["recovery"], failure, target_copy_remains=x.get("remains", False))
    if "undone" in x:
        return server.AccountSwitchUndone(x["undone"], x.get("code"), x.get("message", ""),
                                          target_copy_remains=x.get("remains", False))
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

class LinuxSys:
    """sys as the modules under test see it: the vectors are those of Linux on every test host (the OCaml replays
    them with the platform "linux"), whatever the platform of the Python that generates or compares them."""
    platform = "linux"
    def __getattr__(self, name):
        return getattr(REAL_SYS, name)

def install():
    import discover
    for module in (server, ptyhost, discover):
        module.sys = LinuxSys()
    server.NATIVE_SWITCH_QUALIFIED = server.OPENCODE_SWITCH_QUALIFIED = True   # sys.platform == "linux" at import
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

    async def default_launch_context(agent):
        rec("default_launch_context", agent)
        return out(stub("default_launch_context"))
    server._default_launch_context = default_launch_context

    async def account_environment(account, agent):
        rec("account_environment", account, agent)
        return out(stub("account_environment")) or {}
    server.account_environment = account_environment

    def switch_root_identity(context):
        rec("switch_root_identity", context["id"])
        return out(stub("switch_root_identity"))
    server._switch_root_identity = switch_root_identity

    async def switch_profile_context(account, agent, expected_revision=None, observed_agent=None, source=None, *, configuration_only=False):
        # the observed agent and the source bind the context to the foreground process: recorded when given
        bound = [] if observed_agent is None and source is None else [
            observed_agent.get("pid") if isinstance(observed_agent, dict) else observed_agent,
            source.get("name") if isinstance(source, dict) else source]
        rec("switch_profile_context", account, agent, expected_revision, *bound)
        return out(stub("switch_profile_context"))
    server._switch_profile_context = switch_profile_context

    def default_context(kind, environ):
        rec("default_context", kind, environ)
        return {"context_revision": out(stub("default_context"))}
    accountswitch.default_context = default_context

    async def prepared_launch(known_agent, command, cwd, context=None):
        rec("prepared_launch", known_agent, command, cwd, context)
        got = out(stub("prepared_launch"))
        if not isinstance(got, list) or len(got) != 3:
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
    ORIGINAL["new_session"] = server.new_session
    ORIGINAL["stub_new_session"] = new_session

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

def install_session():
    server.LAUNCH_SETTINGS = types.SimpleNamespace(allows_cwd=lambda cwd: not cwd.startswith("/outside"))

    def validate_default_restore(agent, revision):
        rec("validate_default_restore", agent, revision)
        return out(stub("validate_default_restore"))
    server._validate_default_restore = validate_default_restore

    async def managed_launch_context(ref):
        rec("managed_launch_context", ref)
        return out(stub("managed_launch_context"))
    server._managed_launch_context = managed_launch_context

    def simple(name, suffix):
        def run(command):
            rec(name, command)
            got = out(stub(name))
            return got if isinstance(got, str) else command + suffix
        return run
    codex = simple("codex_hook_trust", "")
    async def codex_hook_trust(command):
        return codex(command)
    server._prepare_codex_hook_trust = codex_hook_trust
    gemini = simple("gemini_command", " --gem")
    async def gemini_command(command):
        return gemini(command)
    server._gemini_command = gemini_command
    server._copilot_command = simple("copilot_command", " --cop")
    server._profile_environ = lambda context, agent: {"ctx": context["id"]}

    async def pi_runtime(environ=None):
        rec("pi_runtime", (environ or {}).get("ctx"))
        got = out(stub("pi_runtime"))
        return "runtime" if got is None else got
    server._pi_runtime = pi_runtime

    def pi_command(command, runtime, session_dir=None):
        rec("pi_command", command, runtime, session_dir)
        got = out(stub("pi_command"))
        return got if isinstance(got, str) else command + " --pi"
    server._pi_command = pi_command

    async def opencode_command(command, cwd="/", environ=None, *, fresh=False, require_v2=False, profile=None,
                               require_lock=False):
        rec("opencode_command", command, cwd, (environ or {}).get("ctx") if environ else None, fresh)
        got = out(stub("opencode_command"))
        if isinstance(got, list) and len(got) == 2 and isinstance(got[0], str):
            return got[0], got[1] if isinstance(got[1], str) else None
        return command + " --oc", None
    server._opencode_command = opencode_command

    async def prepare_vibe(command, cwd):
        rec("prepare_vibe", command, cwd)
        got = out(stub("prepare_vibe"))
        if isinstance(got, list) and len(got) == 2 and isinstance(got[0], str):
            return server.VibeLaunch(got[0], got[1] if isinstance(got[1], str) else None)
        return server.VibeLaunch(command + " --vibe", None)
    server._prepare_vibe = prepare_vibe

    sessiontoken.issue = lambda name, nonce: f"tok:{name}:{nonce}"
    server._mesh_reach_env = lambda: {"MESH_PORT": "39673"}

    def claim_identity(session, agent, sid, source, evidence, *, live=None, required=False, fill_only=False):
        rec("claim_identity", session, agent, sid, evidence, live)
        return out(stub("claim_identity"))
    respawn.claim_identity = claim_identity

    def forget_identity(session):
        rec("forget_identity", session)
        return out(stub("forget_identity"))
    respawn.forget_identity = forget_identity

    server._describe_with_hooks = lambda listed, *a, **k: {"mesh": listed, "external": []}

    def observe_names(mesh, project=True):
        rec("observe_names", mesh)
        return out(stub("observe_names"))
    server._observe_names = observe_names

    def conversation_optional(op, **kw):
        rec("close_conversation", kw["name"], kw["created"])
        return out(stub("close_conversation"))
    fsutil.conversation_optional = conversation_optional

    def forget_live(name, created=None):
        rec("forget_killed", name, created)
        return out(stub("forget_killed"))
    respawn.forget_live = forget_live
    board.remove = lambda name, created: None
    opens.discard_board_open = lambda *a, **k: None
    opens.discard_demo_scene_open = lambda *a, **k: None

    def organize_apply(op, live):
        rec("organize_apply", op, live)
        o = stub("organize_apply")
        if "raise" in o and isinstance(o["raise"], dict) and o["raise"].get("http") == 400:
            raise ValueError(o["raise"].get("text") or "400: Bad Request")
        return out(o)
    organize.apply = organize_apply
    organize.clean = lambda t: t.strip(" \t\n\r") if isinstance(t, str) else ""

    def rename_folder(old, new):
        rec("rename_folder", old, new)
        return out(stub("rename_folder"))
    respawn.rename_folder = rename_folder

def install_restore():
    async def sessions(organisation_lock=None, **kw):
        rec("sessions")
        return out(stub("sessions")) or {"mesh": [], "external": []}
    server.sessions = sessions

    async def declared_accounts():
        rec("declared_accounts")
        return out(stub("declared_accounts"))
    server.declared_accounts = declared_accounts

    def lost_entry(name):
        rec("lost_entry", name)
        return out(stub("lost_entry"))
    respawn.lost_entry = lost_entry

    def identity(name):
        def run(entry):
            rec(name, entry.get("name"))
            got = out(stub(name))
            if isinstance(got, list) and len(got) == 2:
                return got[0], got[1] if isinstance(got[1], str) else None
            return entry, None
        return run
    respawn.restore_identity = identity("restore_identity")
    server._restore_identity = identity("restore_identity_on_disk")

    def default_root_listable(kind):
        rec("default_root_listable", kind)
        try:
            return bool(out(stub("default_root_listable")))
        except BaseException:   # the helper reports a failure as False
            return False
    server._default_root_listable = default_root_listable

    def by_rank(names):
        rec("by_rank", list(names))
        got = out(stub("by_rank"))
        return [n for n in got if isinstance(n, str)] if isinstance(got, list) else list(names)
    respawn.by_rank = by_rank

    def drop_lost(names, *, required=False):
        rec("drop_lost", list(names), required)
        return out(stub("drop_lost"))
    respawn.drop_lost = drop_lost

    def offer_mismatch(entry, expected):
        rec("offer_mismatch", (entry.get("agent") or {}).get("session_id"))
        got = out(stub("offer_mismatch"))
        return [k for k in got if isinstance(k, str)] if isinstance(got, list) else []
    respawn.offer_mismatch = offer_mismatch

    def parse_expected(raw):
        if isinstance(raw, dict) and isinstance(raw.get("name"), str):
            return raw
        raise ValueError("expected: an object")
    respawn.parse_expected = parse_expected

    def intent(name):
        def run(*args):
            rec(name, *args)
            o = stub(name)
            if o.get("raise") == "lookup":
                raise LookupError("x")
            return out(o)
        return run
    respawn.begin_restoring = intent("begin_restoring")
    respawn.bind_restoring = intent("bind_restoring")
    respawn.clear_restoring = intent("clear_restoring")

    async def verified_restore_context(entry):
        rec("verified_restore_context", entry.get("name"))
        return out(stub("verified_restore_context"))
    server._verified_restore_context = verified_restore_context

    def resume_argv(agent, context=None):
        rec("resume_argv", agent.get("session_id"))
        got = out(stub("resume_argv"))
        if isinstance(got, list):
            return [w for w in got if isinstance(w, str)]
        return [str(agent["type"]), "--resume", str(agent["session_id"])]
    server._resume_argv = resume_argv

    def transfer_incarnation(old, new):
        rec("transfer_mail", old, new)
        o = stub("transfer_mail")
        if o.get("raise") == "mail":
            raise agentmail.MailError("mail")
        return bool(out(o))
    agentmail.transfer_incarnation = transfer_incarnation
    respawn.mail_retention_ended = lambda entry, now=None: bool(S["case"].get("retention_ended"))

    def board_transfer(n, c, n2, c2):
        rec("board_transfer", n, c, n2, c2)
        return out(stub("board_transfer"))
    board.transfer = board_transfer

    def board_revisions(name, items):
        rec("board_ready", name, items[0]["created"])
        return out(stub("board_ready"))
    board.revisions = board_revisions

    def board_remove(n, c):
        rec("board_remove", n, c)
        return out(stub("board_remove"))
    S["board_remove"] = board_remove
    server._purge_board_signal = lambda name: rec("purge_board", name)
    server._purge_board_open = lambda name: None

    def view(live, prune=True, read_at=None):
        rec("organize_view", live)
        got = out(stub("organize_view"))
        return got if isinstance(got, dict) and "folders" in got and got["folders"] is not None else {"folders": []}
    organize.view = view

class Lock:
    """A lock that records its acquisitions and releases in the trace."""
    def __init__(self, name):
        self.name, self.lock = name, asyncio.Lock()
    async def __aenter__(self):
        await self.lock.acquire()
        rec("lock", self.name)
    async def __aexit__(self, *exc):
        rec("unlock", self.name)
        self.lock.release()

async def mk(method, path, body, match_info=None):
    loop = asyncio.get_running_loop()
    payload = streams.StreamReader(mock.Mock(_reading_paused=False), 2**16, loop=loop)
    if body:
        payload.feed_data(body.encode("utf-8"))
    payload.feed_eof()
    app = S.get("app")
    if app is None:
        app = web.Application()
        app["organisation_lock"] = Lock("organisation")
        app["restore_lock"] = Lock("restore")
        app["recent_conversations"] = {}
        S["app"] = app
    return make_mocked_request(method, path, headers={"Host": "h.test"}, payload=payload, app=app,
                               match_info=match_info or {})

async def handler(fn, request):
    try:
        resp = await fn(request)
    except web.HTTPException as exc:
        o = {"status": exc.status, "text": exc.text}
        if exc.content_type == "application/json":   # a refusal whose text is a JSON body
            o["json"] = True
        return o
    except asyncio.CancelledError:
        return {"error": "cancelled"}
    except Exception:   # noqa: BLE001  aiohttp's answer to an unhandled error
        return {"status": 500, "text": "500 Internal Server Error\n\nServer got itself in trouble"}
    return {"status": resp.status, "body": json.loads(resp.text),
            "no_store": resp.headers.get("Cache-Control") == "no-store"}

def body_of(a):
    """args.body, padded with spaces to args.pad_to bytes (bodies around BODY_MAX are not written out)."""
    body = a.get("body") or ""
    return body + " " * max(0, a.get("pad_to", 0) - len(body))

async def run_session(c):
    a = c["args"]
    fn = c["fn"]
    if fn == "new_session":
        vibe = a.get("vibe")
        conv = a.get("conversation")
        opencode = a.get("opencode")
        return await server.new_session(
            a["base"], a["cwd"], a.get("command"), a.get("agent"), a.get("known_agent"), keep=a.get("keep", 32),
            pi_runtime=a.get("pi_runtime"), notice=a.get("notice"),
            vibe=server.VibeLaunch(*vibe) if vibe else None, opencode=tuple(opencode) if opencode else None,
            exact=bool(a.get("exact")), nonce=a.get("nonce"), conversation=tuple(conv) if conv else None,
            account=a.get("account"), account_env=a.get("account_env"), account_revision=a.get("account_revision"),
            default_context_revision=a.get("default_context_revision"), fresh=bool(a.get("fresh")),
            standby_phase=S.get("phase"), managed_profile=a.get("managed_profile"))
    if fn == "kill":
        request = await mk("POST", "/api/kill/" + a["name"], body_of(a), {"name": a["name"]})
        return await handler(server.api_kill, request)
    if fn == "organize":
        request = await mk("POST", "/api/organize", body_of(a))
        return await handler(server.api_organize, request)
    raise RuntimeError("unknown fn")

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

async def run_restore(c):
    a = c["args"]
    board.remove = S["board_remove"]
    server.HIST_RESUMING.clear()
    server.HIST_RESUMING.update(("claude", sid) for sid in c.get("resuming", []))
    server.HELD_OFFERS.clear()
    fn = {"restore": server.api_restore, "discard": server.api_restore_discard}[c["fn"]]
    if "steps" in c:   # several requests on one server: the held offers and recent conversations carry over
        replies = []
        for step in c["steps"]:
            CLOCK[0] += step.get("advance", 0)
            replies.append(await handler(fn, await mk("POST", "/api/restore", step["body"])))
        return replies
    return await handler(fn, await mk("POST", "/api/restore", body_of(a)))

class Requests:
    def begin_execution(self, request_id):
        rec("begin_execution", request_id)
        return out(stub("begin_execution"))
    def status(self, request_id):
        rec("status", request_id)
        return out(stub("status"))
    def finish(self, request_id, *, result=None, error=None, detail=None):
        rec("finish", request_id, {"result": result} if error is None else {"error": error, "detail": detail})
        return {"finished": request_id}

async def run_actions(c):
    a = c["args"]
    if c["fn"] == "model_argv":
        return server._model_argv(a["argv"], a.get("model"))
    if c["fn"] == "switch_undone_text":
        return server._switch_undone_text(a["from_account"], exc_of(a["exc"]))
    async def execute(item, create_nonce=None):
        rec("execute", item.get("id"), create_nonce)
        return out(stub("execute"))
    server._execute_session_action = execute
    async def flow_record(record):
        rec("flow_record", record)
        return out(stub("flow_record"))
    server._flow_record = flow_record
    return await server._run_session_action_once({"session_requests": Requests()}, a["request_id"])

RUNNERS = {"relaunch": run_relaunch, "session": run_session, "restore": run_restore, "actions": run_actions}
HANDLERS = ("kill", "organize", "restore", "discard")

async def run_case(section, c):
    TRACE.clear()
    CLOCK[0] = 0.0
    S.update(case=c, app=None, host=copy.deepcopy(c.get("host", [])),
             stubs={k: copy.deepcopy(v) for k, v in c.get("stubs", {}).items()}, defaults=c.get("defaults", {}),
             consumed=set())
    phase = None
    token = None
    if c.get("phase"):
        phase = {"effect_started": False, "directory": None, "identity": None}
        token = server._LEGACY_SWITCH_PHASE.set(phase)
    S["phase"] = phase
    server.new_session = ORIGINAL["new_session" if section == "session" else "stub_new_session"]
    key = "result"
    try:
        if c["fn"] in HANDLERS:
            key, result = "reply", await RUNNERS[section](c)
        else:
            result = {"ok": await RUNNERS[section](c)}
    except BaseException as exc:   # noqa: BLE001  every outcome is data here
        result = err(exc)
    finally:
        if token is not None:
            server._LEGACY_SWITCH_PHASE.reset(token)
    # the stubs the case read: not part of the vector (reached() takes it out)
    o = {"trace": copy.deepcopy(TRACE), key: result, "consumed": sorted(S["consumed"])}
    if phase is not None:
        o["phase"] = phase["effect_started"]
    return o

def main():
    install()
    install_session()
    install_restore()
    results = []
    with contextlib.redirect_stdout(io.StringIO()):
        for c in INPUT["cases"]:
            results.append(asyncio.run(run_case(INPUT["section"], c)))
    print(json.dumps(results))

`;

/** Run the driver, then `extension` (Python that adds its section's stubs to RUNNERS and HANDLERS), with the
 * repository's modules importable, from a fresh scratch directory. */
export function python(section: string, cases: unknown[], extension = ''): any {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'g7b-'));
  try {
    const output = execFileSync(PYTHON, ['-I', '-c', `
import json, os, sys
sys.path.insert(0, ${JSON.stringify(REPO)})
INPUT = json.load(sys.stdin)
${DRIVER}
${extension}
main()`], {
      cwd: scratch, input: serialize({section, cases}), encoding: 'utf8', maxBuffer: 1 << 28,
      env: {PATH: process.env.PATH, HOME: scratch, TMPDIR: scratch, MESH_CONF_DIR: path.join(scratch, 'conf'),
        MESH_CACHE_DIR: path.join(scratch, 'cache'), MESH_PORT: '39673'},
    });
    return JSON.parse(output.trim().split('\n').at(-1)!);
  } finally {
    fs.rmSync(scratch, {recursive: true, force: true});
  }
}

export function rng(seed: number) {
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
export type Rng = ReturnType<typeof rng>;

/** A JSON float JavaScript cannot keep apart from the integer: [FLOAT_ONE] is written out as `1.0`. */
export const FLOAT_ONE = '__float_1.0__';
/** A JSON number JavaScript cannot hold exactly (an integer beyond 2^53, a float written with its fraction), written
 * out as the given text. Such a number must not come back in a trace or a result: those are read with JSON.parse. */
export const rawNumber = (text: string) => `__number_${text}__`;
const serialize = (v: unknown) => JSON.stringify(v).replaceAll(JSON.stringify(FLOAT_ONE), '1.0')
  .replace(/"__number_(-?[0-9]+(?:\.[0-9]+)?)__"/g, '$1');

/** A `sweep-cancel-<effect>` case whose base never reads that effect's stub tests nothing: it is left out. */
export function reached(cases: Case[], expected: any[]): [Case[], any[]] {
  const consumed = new Map(cases.map((c, i) => [c.name, expected[i]?.consumed as string[] | undefined]));
  const keep = cases.map((c) => {
    const m = /^(.*)\/sweep-cancel-([a-z_]+)$/.exec(c.name);
    if (!m) return true;
    const base = consumed.get(m[1]);
    assert.ok(base, `no stub record for the base of ${c.name}`);
    return base.includes(m[2]);
  });
  const vector = expected.map(({consumed: _, ...o}) => o);
  return [cases.filter((_, i) => keep[i]), vector.filter((_, i) => keep[i])];
}

export function check(name: string, cases: unknown[], expected: unknown[]) {
  const file = path.join(DIR, name);
  const vector = {cases, expected};
  if (WRITE) {
    fs.mkdirSync(DIR, {recursive: true});
    fs.writeFileSync(file, `${serialize(vector)}\n`);
    return;
  }
  const committed = fs.readFileSync(file, 'utf8');
  assert.deepStrictEqual(JSON.parse(serialize(vector)), JSON.parse(committed));
  assert.equal(`${serialize(vector)}\n`, committed);   // the floats written out as 1.0 included
}

export const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));
export type Case = {name: string, fn: string, args: Record<string, unknown>, host: unknown[],
  stubs: Record<string, unknown[]>, defaults?: Record<string, unknown>, [k: string]: unknown};

// ------------------------------------------------------------------- values

export const CAPS = ['agent_relaunch_v1', 'agent_relaunch_bound_v1'];
export const source = (o: object = {}) => ({name: 'w-claude', created: 100.5, pid: 4242, cwd: '/w', last_input: 99.25,
  pty_capabilities: CAPS, meta: {nonce: 'n-src', known_agent: 'claude', agent: 'claude'}, ...o});
export const listed = (...items: object[]) => ({reply: items});
export const ok = (o: object = {}) => ({reply: {ok: true, ...o}});
export const refused = (reason?: unknown) => ({reply: reason === undefined ? {ok: false} : {ok: false, reason}});

/** Outcomes a host request can have, besides the scripted one. */
export const HOST_LEAVES: unknown[] = [
  {fail: 'not_sent'}, {fail: 'bad_reply'}, {fail: 'unreachable'}, {fail: 'cancelled'},
  {reply: {error: 'boom'}}, {reply: {error: 5}}, {reply: {error: ''}}, refused(), refused('no_shell'),
  refused('agent_not_foreground'), refused('stale_incarnation'), refused('agent_starting'), refused('BAD REASON'),
  refused(7), refused('control_pending'), refused('fence_mismatch'), {reply: {ok: 1}}, {reply: {ok: 1.0, x: 1}},
  ok(), ok({created: 300}), ok({created: true}), ok({created: 'x'}), {reply: []}, {reply: null}, {reply: 5},
  {reply: [{name: 'w-claude', created: 101, pid: 4242}]}, {reply: [{name: 'w-claude', created: 100.5, pid: 4242}]},
];
/** Outcomes a stubbed effect can have, besides the scripted one. */
export const STUB_LEAVES: unknown[] = [
  {raise: {http: 409, text: 'refused here'}}, {raise: {http: 503, text: 'down here'}}, {raise: {http: 400}},
  {raise: {accounts: 'carry refused', code: 'conversation_not_found'}}, {raise: {accounts: 'carry broke', code: 'carry_restore_failed'}},
  {raise: {accounts: 'no code'}}, {raise: 'cancelled'}, {raise: 'crash'}, {raise: 'oserror'}, {raise: 'unbound'},
  {ok: null}, {ok: {}}, {ok: 'other'},
];

export const SWEEP_LEAVES: unknown[] = [{fail: 'cancelled'}, {fail: 'not_sent'}, {fail: 'unreachable'}, {fail: 'bad_reply'},
  {reply: {ok: false}}];
export const CRITICAL = new Set(['replace/plain', 'replace/switch', 'replace/switch-undone', 'inplace/plain', 'inplace/switch',
  'fence/ok/stop', 'fence/refused/stop', 'fence/drain', 'exact/ok', 'exact/marked', 'page/ok', 'page/uncertain',
  'new/claimed-active', 'kill/ok']);

/** Every host request of a critical base case failed in each way, and every effect cancelled, one at a time. */
export function sweep(base: Case, critical: ReadonlySet<string> = CRITICAL): Case[] {
  if (!critical.has(base.name)) return [];
  const out: Case[] = [];
  base.host.forEach((_, at) => SWEEP_LEAVES.forEach((leaf, k) => {
    const c = clone(base);
    c.name = `${base.name}/sweep-host${at}-${k}`;
    c.host[at] = clone(leaf);
    out.push(c);
  }));
  for (const name of Object.keys(base.stubs)) {
    const c = clone(base);
    c.name = `${base.name}/sweep-cancel-${name}`;
    (c.stubs[name] as unknown[])[0] = {raise: 'cancelled'};
    out.push(c);
  }
  return out;
}

/** The cases a base case gives: itself, then seeded mutations of its host script and of its stubs. */
export function mutations(base: Case, r: Rng, count: number, critical: ReadonlySet<string> = CRITICAL): Case[] {
  const out: Case[] = [base, ...sweep(base, critical)];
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
        // UnboundDefault (a ValueError) is raised by accountswitch.default_context only.
        const excluded = [...(name.endsWith('_context') ? ['{"ok":{}}', '{"ok":"other"}'] : []),
          ...(['switch_profile_context', 'managed_launch_context'].includes(name) ? ['{"ok":null}'] : []),
          ...(name === 'default_context' ? [] : ['{"raise":"unbound"}'])];
        // The pure default-context constructor only raises UnboundDefault; account-transfer failures
        // cannot originate there (the native interface expresses exactly that error).
        const leaves = STUB_LEAVES.filter((l) => !excluded.includes(JSON.stringify(l))
          && (name !== 'default_context' || !('raise' in l) || l.raise === 'unbound'));
        q[r.int(q.length + 1)] = clone(r.pick(leaves));
        for (let k = 0; k < q.length; k++) if (q[k] === undefined) q[k] = {ok: null};
      }
    }
    out.push(c);
  }
  return out;
}

export const CTX = {id: 'work', context_revision: 'a'.repeat(64), env: {CLAUDE_CONFIG_DIR: '/acc/work'}};
export const DEFAULT_CTX = {id: 'default', context_revision: 'b'.repeat(64), env: {}};
export const UUID = '0b5e9a3c-4c1e-4f7a-9d2b-1a2b3c4d5e6f';
