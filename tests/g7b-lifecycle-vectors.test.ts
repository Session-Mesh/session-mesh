// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Differential vectors of the OCaml libraries of ocaml/g7b (the session lifecycle of server.py): the cases below
// are generated from fixed seeds, run through the real Python code of server.py with `python3 -I` from a scratch
// directory, and compared with the vectors committed in ocaml/g7b/test/vectors, which `dune runtest ocaml/g7b`
// replays through the OCaml code. Regenerate the committed files with MESH_WRITE_VECTORS=1. The Python interpreter
// is MESH_PYTHON (python3 by default) and must have the aiohttp version pinned in requirements-dev.txt.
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
// The vectors depend on the aiohttp version (its request size limit is `>` from 3.14 on, `>=` before): the
// comparison and the regeneration both require the version pinned in requirements-dev.txt.
const AIOHTTP = /^aiohttp==(\S+)$/m.exec(fs.readFileSync(path.join(REPO, 'requirements-dev.txt'), 'utf8'))?.[1];
const probe = spawnSync(PYTHON, ['-I', '-c', 'import aiohttp; print(aiohttp.__version__)'], {encoding: 'utf8'});
const found = probe.status === 0 ? probe.stdout.trim() : undefined;
const prerequisite = found === undefined ? `${PYTHON} lacks aiohttp (set MESH_PYTHON)`
  : found !== AIOHTTP ? `${PYTHON} has aiohttp ${found}; the vectors need aiohttp ${AIOHTTP} (requirements-dev.txt; set MESH_PYTHON)`
  : undefined;
if (WRITE && prerequisite) throw new Error(`MESH_WRITE_VECTORS=1: ${prerequisite}`);
const skip = prerequisite ?? false;

const DRIVER = String.raw`
import asyncio, contextlib, copy, io, types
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
        return {"status": exc.status, "text": exc.text}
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
             stubs={k: copy.deepcopy(v) for k, v in c.get("stubs", {}).items()}, defaults=c.get("defaults", {}))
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
    o = {"trace": copy.deepcopy(TRACE), key: result}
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
      cwd: scratch, input: serialize({section, cases}), encoding: 'utf8', maxBuffer: 1 << 28,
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

/** A JSON float JavaScript cannot keep apart from the integer: [FLOAT_ONE] is written out as `1.0`. */
const FLOAT_ONE = '__float_1.0__';
const serialize = (v: unknown) => JSON.stringify(v).replaceAll(JSON.stringify(FLOAT_ONE), '1.0');

/** A `sweep-cancel-<effect>` case whose base never reaches that effect tests nothing: it is left out. */
function reached(cases: Case[], expected: any[]): [Case[], any[]] {
  const traces = new Map(cases.map((c, i) => [c.name, expected[i]?.trace as unknown[][] | undefined]));
  const keep = cases.map((c) => {
    const m = /^(.*)\/sweep-cancel-([a-z_]+)$/.exec(c.name);
    if (!m) return true;
    const base = traces.get(m[1]);
    assert.ok(base, `no trace for the base of ${c.name}`);
    return base.some((entry) => entry[0] === m[2]);
  });
  return [cases.filter((_, i) => keep[i]), expected.filter((_, i) => keep[i])];
}

function check(name: string, cases: unknown[], expected: unknown[]) {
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

const SWEEP_LEAVES: unknown[] = [{fail: 'cancelled'}, {fail: 'not_sent'}, {fail: 'unreachable'}, {fail: 'bad_reply'},
  {reply: {ok: false}}];
const CRITICAL = new Set(['replace/plain', 'replace/switch', 'replace/switch-undone', 'inplace/plain', 'inplace/switch',
  'fence/ok/stop', 'fence/refused/stop', 'fence/drain', 'exact/ok', 'exact/marked', 'page/ok', 'page/uncertain',
  'new/claimed-active', 'kill/ok']);

/** Every host request of a critical base case failed in each way, and every effect cancelled, one at a time. */
function sweep(base: Case): Case[] {
  if (!CRITICAL.has(base.name)) return [];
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
function mutations(base: Case, r: Rng, count: number): Case[] {
  const out: Case[] = [base, ...sweep(base)];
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
        const leaves = STUB_LEAVES.filter((l) => !excluded.includes(JSON.stringify(l)));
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
  for (const reply of [proc({version: FLOAT_ONE}), proc({version: true}), proc({complete: 1}), proc({errors: ['x']}),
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

// ------------------------------------------------------------------- new session, kill, organize

const UUID = '0b5e9a3c-4c1e-4f7a-9d2b-1a2b3c4d5e6f';

function sessionCases(): Case[] {
  const r = rng(7302);
  const bases: Case[] = [];
  const free = listed({name: 'other', created: 1, meta: {nonce: 'x'}});
  const launch = (name: string, args: object, stubs: Record<string, unknown[]>, host: unknown[], extra: object = {}) =>
    bases.push({name, fn: 'new_session', args: {base: 'w-proj', cwd: '/w', command: null, agent: null,
      known_agent: null, ...args}, host, stubs: {new_nonce: [{ok: 'n-new'}], ...stubs}, ...extra});
  launch('new/shell', {}, {}, [free, ok()]);
  launch('new/taken', {base: 'other'}, {}, [free, ok()]);
  launch('new/odd-base', {base: ' é a//b-- ', keep: 3}, {}, [free, ok()]);
  launch('new/long', {base: 'x'.repeat(60), keep: 48}, {}, [listed({name: 'x'.repeat(48)}, {name: `${'x'.repeat(46)}-2`}), ok()]);
  launch('new/exact', {base: 'other', exact: true}, {}, [free, ok()]);
  launch('new/outside', {cwd: '/outside/x'}, {}, [free]);
  for (const agent of ['claude', 'codex', 'pi', 'opencode', 'gemini', 'copilot', 'vibe', 'agy']) {
    launch(`new/${agent}`, {command: `${agent} --go`, agent, known_agent: agent},
      {claude_launch_command: [{ok: 'wake claude'}], account_environment: [{ok: {}}]}, [free, ok()]);
  }
  launch('new/gemini-home', {cwd: '/home/user', command: 'gemini', agent: 'gemini', known_agent: 'gemini'}, {}, [free, ok()]);
  launch('new/account', {command: 'codex', agent: 'codex', known_agent: 'codex', account: 'work'},
    {profile_launch_context: [{ok: null}], account_environment: [{ok: {CODEX_HOME: '/acc/work'}}]}, [free, ok()]);
  launch('new/context', {command: 'pi', agent: 'pi', known_agent: 'pi', account: 'work', account_revision: 'a'.repeat(64)},
    {profile_launch_context: [{ok: {...CTX, roots: {history: '/acc/work/pi'}}}, {ok: null}]}, [free, ok()]);
  launch('new/default-context', {command: 'claude --resume x', agent: 'claude', known_agent: 'claude',
    default_context_revision: 'b'.repeat(64)}, {validate_default_restore: [{ok: null}, {ok: null}],
    switch_profile_context: [{ok: DEFAULT_CTX}]}, [free, ok()]);
  launch('new/default-account-conflict', {account: 'work', default_context_revision: 'b'.repeat(64)}, {}, [free]);
  launch('new/managed', {known_agent: 'codex', agent: 'codex', managed_profile: {backend: 'codex', id: 'm1', context_revision: 'c'.repeat(64)}},
    {managed_launch_context: [{ok: {id: 'm1', executable: '/opt/codex x', context_revision: 'c'.repeat(64), env: {CODEX_HOME: '/m'}}},
      {ok: {id: 'm1', executable: '/opt/codex x', context_revision: 'c'.repeat(64), env: {CODEX_HOME: '/m'}}}]}, [free, ok()]);
  launch('new/managed-refused', {known_agent: 'claude', managed_profile: {}}, {}, [free]);
  launch('new/prepared', {command: 'opencode', agent: 'opencode', known_agent: 'opencode', opencode: ['opencode --prepared', 'note'],
    pi_runtime: null}, {}, [free, ok()]);
  launch('new/prepared-context', {command: 'pi', agent: 'pi', known_agent: 'pi', pi_runtime: 'rt', account: 'work'},
    {profile_launch_context: [{ok: CTX}]}, [free, ok()]);
  launch('new/vibe-prepared', {command: 'vibe', agent: 'vibe', known_agent: 'vibe', vibe: ['vibe --h', 'hooks-2']}, {}, [free, ok()]);
  launch('new/standby', {nonce: 'n-standby', keep: 48, agent: 'claude', known_agent: 'claude', account_env: {}}, {},
    [free, {fail: 'not_sent'}], {phase: true, defaults: {legacy_check: {ok: null}}});
  launch('new/standby-conversation', {conversation: ['claude', UUID, 'launch:session_id']}, {}, [free],
    {phase: true, defaults: {legacy_check: {ok: null}}});
  for (const state of ['active', 'held', 'contested', null]) {
    launch(`new/claimed-${state}`, {command: 'claude', agent: 'claude', known_agent: 'claude',
      conversation: ['claude', UUID, 'launch:session_id']}, {claim_identity: [{ok: state}], forget_identity: [{ok: null}]},
    [free, listed({name: 'other', created: 1, meta: {nonce: 'x'}}, {name: 'p', created: 2, meta: {}}), ok()]);
  }
  launch('new/claim-oserror', {command: 'codex', agent: 'codex', known_agent: 'codex', conversation: ['codex', UUID, 'e:1']},
    {claim_identity: [{raise: 'oserror'}], forget_identity: [{raise: 'oserror'}]}, [free, free]);
  launch('new/claim-bad-id', {command: 'codex', agent: 'codex', known_agent: 'codex', conversation: ['codex', 'nope', 'e:1']},
    {}, [free, ok()]);
  launch('new/claim-opencode', {command: 'opencode', agent: 'opencode', known_agent: 'opencode',
    conversation: ['opencode', 'ses_abcdefgh12', 'e:1']}, {claim_identity: [{ok: 'active'}]}, [free, free, {fail: 'bad_reply'}]);
  // kill
  const kill = (name: string, n: string, body: string, host: unknown[], stubs: Record<string, unknown[]> = {}) =>
    bases.push({name, fn: 'kill', args: {name: n, body}, host, stubs: {observe_names: [{ok: null}],
      close_conversation: [{ok: null}], forget_killed: [{ok: null}], ...stubs}});
  const live = listed({name: 'w', created: 10.5}, {name: 'v', created: 3});
  kill('kill/ok', 'w', '{"created": 10.5}', [live, ok()]);
  kill('kill/int', 'v', '{"created": 3.0}', [live, ok()]);
  for (const body of ['', 'x', '[]', '{"created": true}', '{"created": "1"}', '{"created": NaN}', '{"created": 1e400}',
    '{"created": 10.5, "created": 4}', '{}', 'null']) kill(`kill/body ${body}`, 'w', body, [live, ok()]);
  kill('kill/bad-name', 'a b', '{"created": 1}', []);
  // around BODY_MAX (client_max_size): aiohttp answers 413 above it, before any decoding
  const MIB = 1024 * 1024;
  const sized: Case[] = [];   // outside the seeded mutations: the other cases stay as they were
  for (const size of [MIB - 1, MIB, MIB + 1]) {
    sized.push({name: `kill/size ${size}`, fn: 'kill', args: {name: 'w', body: '{"created": 10.5}', pad_to: size},
      host: [live, ok()], stubs: {observe_names: [{ok: null}], close_conversation: [{ok: null}], forget_killed: [{ok: null}]}});
    sized.push({name: `kill/size-bad-name ${size}`, fn: 'kill', args: {name: 'a b', body: '{}', pad_to: size}, host: [], stubs: {}});
    sized.push({name: `org/size ${size}`, fn: 'organize', args: {body: '{"op": "rename", "id": "w", "label": "L"}', pad_to: size},
      host: [live], stubs: {organize_apply: [{ok: {sessions: []}}]}});
  }
  kill('kill/missing', 'w', '{"created": 11}', [live]);
  kill('kill/refused', 'w', '{"created": 10.5}', [live, refused()]);
  kill('kill/old-host', 'w', '{"created": 10.5}', [live, {reply: {error: 'unknown op'}}]);
  kill('kill/close-fails', 'w', '{"created": 10.5}', [live, ok()], {close_conversation: [{raise: 'oserror'}]});
  // organize
  const org = (name: string, body: string, stubs: Record<string, unknown[]>, host: unknown[] = [live]) =>
    bases.push({name, fn: 'organize', args: {body}, host, stubs});
  org('org/rename', '{"op": "rename", "id": "w", "label": "L"}', {organize_apply: [{ok: {sessions: []}}]});
  org('org/refused', '{"op": "nope"}', {organize_apply: [{raise: {http: 400, text: 'unknown op'}}]});
  org('org/folder', '{"op": "folder-rename", "old": " A ", "new": "B"}', {organize_apply: [{ok: {folders: ['B']}}],
    rename_folder: [{ok: null}]});
  org('org/folder-rollback', '{"op": "folder-rename", "old": "A", "new": "B"}', {organize_apply: [{ok: {}}, {ok: {}}],
    rename_folder: [{raise: 'oserror'}]});
  org('org/folder-rollback-fails', '{"op": "folder-rename", "old": "A", "new": "B"}',
    {organize_apply: [{ok: {}}, {raise: {http: 400, text: 'x'}}], rename_folder: [{raise: 'oserror'}]});
  org('org/not-object', '[1]', {});
  // a falsy prepared Pi runtime is discovered again (`pi_runtime or ...`), but still conflicts with a context
  // (`is not None`)
  const plain = (name: string, args: object, stubs: Record<string, unknown[]>, host: unknown[]) =>
    sized.push({name, fn: 'new_session', args: {base: 'w-proj', cwd: '/w', command: null, agent: null, known_agent: null,
      ...args}, host, stubs: {new_nonce: [{ok: 'n-new'}], ...stubs}});
  for (const runtime of [[], '']) {
    plain(`new/pi-runtime-falsy ${JSON.stringify(runtime)}`, {command: 'pi', agent: 'pi', known_agent: 'pi',
      pi_runtime: runtime}, {pi_runtime: [{ok: 'discovered'}]}, [free, ok()]);
    plain(`new/pi-runtime-falsy-context ${JSON.stringify(runtime)}`, {command: 'pi', agent: 'pi', known_agent: 'pi',
      pi_runtime: runtime, account: 'work'}, {profile_launch_context: [{ok: CTX}]}, [free, ok()]);
  }
  // a final refusal of the claimed launch drops its record: that cleanup succeeds, or is cancelled
  for (const forget of [{ok: null}, {raise: 'cancelled'}, {raise: 'oserror'}]) {
    plain(`new/claimed-refused forget ${JSON.stringify(forget)}`, {command: 'claude', agent: 'claude',
      known_agent: 'claude', conversation: ['claude', UUID, 'launch:session_id']},
    {claim_identity: [{ok: 'active'}], forget_identity: [forget]}, [free, free, {reply: {error: 'boom'}}]);
  }
  return [...bases.flatMap((b) => mutations(b, r, 10)), ...sized];
}

// ------------------------------------------------------------------- restore

function restoreCases(): Case[] {
  const r = rng(7303);
  const bases: Case[] = [];
  const org = {label: 'L', folder: 'F', rank: 2};
  const entry = (o: object = {}) => ({name: 'w', created: 50.5, cwd: '/w', org: {...org},
    agent: {type: 'claude', session_id: UUID}, ...o});
  const live = (o: object = {}) => ({name: 'w', created: 70.25, meta: {known_agent: 'claude', nonce: 'n-new'}, ...o});
  const page = (name: string, body: object | string, stubs: Record<string, unknown[]>, host: unknown[], extra: object = {}) =>
    bases.push({name, fn: 'restore', args: {body: typeof body === 'string' ? body : JSON.stringify(body)}, host,
      stubs: {sessions: [{ok: {mesh: [{agent: {session_id: 'other-sid'}}, {agent: null}], external: []}}], ...stubs}, ...extra});
  const one = {lost_entry: [{ok: entry()}], new_session: [{ok: 'w'}], transfer_mail: [{ok: true}], organize_view: [{ok: {folders: ['F']}}],
    organize_apply: [{ok: null}, {ok: null}]};
  page('page/ok', {names: ['w']}, clone(one), [listed(live()), listed(live()), listed(live())]);
  page('page/board-unavailable', {names: ['w']}, {...clone(one), board_ready: [{raise: 'board_storage'}]}, []);
  page('page/board-crash', {names: ['w']}, {...clone(one), board_ready: [{raise: 'crash'}]}, []);
  page('page/shell', {names: ['w']}, {...clone(one), lost_entry: [{ok: entry({agent: null, org: {label: '', folder: null, rank: null}})}]},
    [listed(live({meta: {}})), listed(live())]);
  page('page/not-found-conversation', {names: ['w']}, {...clone(one), restore_identity_on_disk:
    [{ok: [entry({agent: {type: 'codex', session_id: null}}), 'not found']}]}, [listed(live()), listed(live()), listed(live())]);
  page('page/renamed', {names: ['w']}, {...clone(one), new_session: [{ok: 'w-2'}]},
    [listed(live({name: 'w-2'})), listed(live({name: 'w-2'})), listed(live())]);
  page('page/mail-not-exact', {names: ['w']}, clone(one), [listed(live({meta: {known_agent: 'codex'}})), listed(live())]);
  page('page/mail-error', {names: ['w']}, {...clone(one), transfer_mail: [{raise: 'mail'}]}, [listed(live()), listed(live())]);
  page('page/mail-expired', {names: ['w']}, {...clone(one), transfer_mail: [{ok: false}]}, [listed(live()), listed(live())],
    {retention_ended: true});
  page('page/running', {names: ['w']}, clone(one), [], {stubs: {sessions: [{ok: {mesh: [{agent: {session_id: UUID}}], external: []}}],
    lost_entry: [{ok: entry()}]}});
  page('page/resuming', {names: ['w']}, clone(one), [], {resuming: [UUID]});
  page('page/restoring', {names: ['w']}, {...clone(one), lost_entry: [{ok: entry({restoring: null})}]}, []);
  page('page/pi', {names: ['w']}, {...clone(one), lost_entry: [{ok: entry({account: 'work', agent: {type: 'pi', session_id: UUID}})}]}, []);
  page('page/uncertain', {names: ['w', 'v']}, {...clone(one), lost_entry: [{ok: entry()}, {ok: entry({name: 'v', agent: {type: 'claude', session_id: UUID}})}],
    new_session: [{raise: {http: 503, class: 'creation_uncertain', text: 'unknown'}}]}, []);
  page('page/two', {names: ['w', 'v', 'w']}, {...clone(one), lost_entry: [{ok: entry()}, {ok: entry({name: 'v', agent: {type: 'claude', session_id: UUID}})}],
    new_session: [{ok: 'w'}, {ok: 'v'}]}, [listed(live()), listed(live()), listed(live())]);
  page('page/refused', {names: ['w']}, {...clone(one), new_session: [{raise: {http: 409, text: 'no'}}]}, []);
  page('page/bound-shell', {names: ['w']}, {...clone(one), lost_entry: [{ok: entry({agent: {type: 'claude', session_id: null},
    default_context_revision: 'b'.repeat(64)})}], validate_default_restore: [{ok: null}]}, []);
  page('page/account', {names: ['w']}, {...clone(one), lost_entry: [{ok: entry({account: 'work', account_context_revision: 'a'.repeat(64)})}],
    verified_restore_context: [{ok: CTX}]}, [listed(live()), listed(live()), listed(live())]);
  page('page/legacy-account', {names: ['w']}, {...clone(one), lost_entry: [{ok: entry({account: 'work'})}]},
    [listed(live()), listed(live()), listed(live())]);
  for (const body of ['', '[]', '{"names": "w"}', '{"names": ["a b"]}', `{"names": ${JSON.stringify(Array(51).fill('w'))}}`,
    '{"names": [1]}', '{"names": []}']) page(`page/body ${body.slice(0, 20)}`, body, {}, []);
  const sized: Case[] = [];
  for (const size of [1024 * 1024 - 1, 1024 * 1024, 1024 * 1024 + 1]) {
    sized.push({name: `page/size ${size}`, fn: 'restore', args: {body: '{"names": []}', pad_to: size}, host: [], stubs: {}});
  }
  // the guarded path
  const exp = {name: 'w', created: 50.5, agent_kind: 'claude', resume_id: UUID, cwd: '/w'};
  const exact = (name: string, expected: object, stubs: Record<string, unknown[]>, host: unknown[], extra: object = {}) =>
    page(name, {names: [(expected as {name: string}).name], expected}, {new_nonce: [{ok: 'n-new'}], ...stubs}, host, extra);
  const xone = {lost_entry: [{ok: entry()}], new_session: [{ok: 'w'}], transfer_mail: [{ok: true}],
    organize_view: [{ok: {folders: ['F']}}], begin_restoring: [{ok: null}]};
  exact('exact/ok', exp, clone(xone), [listed(), listed(live()), listed(live())]);
  exact('exact/occupied', exp, clone(xone), [listed(live({meta: {}}))]);
  exact('exact/marked', exp, {...clone(xone), lost_entry: [{ok: entry({restoring: {nonce: 'n-old'}})}]},
    [listed(live({meta: {known_agent: 'claude', nonce: 'n-old'}})), listed(live())]);
  exact('exact/marked-bound', exp, {...clone(xone), lost_entry: [{ok: entry({restoring: {nonce: 'n-old', created: 70.25}})}]},
    [listed(live({meta: {known_agent: 'claude', nonce: 'n-old'}})), listed(live())]);
  exact('exact/marked-gone', exp, {...clone(xone), lost_entry: [{ok: entry({restoring: {nonce: 'n-old', created: 1}})}]},
    [listed(live({meta: {known_agent: 'claude', nonce: 'n-old'}}))]);
  exact('exact/marked-malformed', exp, {...clone(xone), lost_entry: [{ok: entry({restoring: {created: 1}})}]}, [listed()]);
  exact('exact/mismatch', exp, {...clone(xone), offer_mismatch: [{ok: ['cwd', 'resume_id']}]}, []);
  exact('exact/resume-mismatch', {...exp, resume_id: null}, clone(xone), []);
  exact('exact/contested', exp, {...clone(xone), restore_identity_on_disk: [{ok: [entry(), 'contested']}]}, []);
  exact('exact/no-conversation', {...exp, resume_id: null}, {...clone(xone), lost_entry: [{ok: entry({agent: {type: 'claude', session_id: null}})}]}, []);
  exact('exact/shell', {...exp, agent_kind: 'shell', resume_id: null}, {...clone(xone), lost_entry: [{ok: entry({agent: null})}]},
    [listed(), listed(live({meta: {nonce: 'n-new'}})), listed(live())]);
  exact('exact/intent-fails', exp, {...clone(xone), begin_restoring: [{raise: 'oserror'}], clear_restoring: [{raise: 'lookup'}]}, [listed()]);
  exact('exact/create-refused', exp, {...clone(xone), new_session: [{raise: {http: 409, text: 'Name already taken'}}]}, [listed()]);
  exact('exact/create-503', exp, {...clone(xone), new_session: [{raise: {http: 503, text: 'pi runtime'}}]}, [listed()]);
  exact('exact/create-uncertain', exp, {...clone(xone), new_session: [{raise: {http: 503, class: 'creation_uncertain', text: 'u'}}]}, [listed()]);
  exact('exact/bound', exp, {...clone(xone), lost_entry: [{ok: entry({account: 'work', account_context_revision: 'a'.repeat(64)})}],
    verified_restore_context: [{ok: CTX}, {raise: {http: 409, text: 'changed'}}]}, [listed()]);
  exact('exact/running', exp, clone(xone), [], {resuming: [UUID]});
  exact('exact/mail-fails', exp, {...clone(xone), transfer_mail: [{raise: 'mail'}]}, [listed(), listed(live())]);
  exact('exact/pi', exp, {...clone(xone), lost_entry: [{ok: entry({account: 'work', agent: {type: 'pi', session_id: UUID}})}]}, []);
  page('exact/bad-body', {names: ['w'], expected: exp, more: 1}, {}, []);
  page('exact/bad-names', {names: ['v'], expected: exp}, {}, []);
  page('exact/bad-expected', {names: ['w'], expected: 5}, {}, []);
  // several requests on one server: an offer held after an unknown outcome, a conversation just restored
  const steps = (name: string, bodies: [object, number][], stubs: Record<string, unknown[]>, host: unknown[], extra: object = {}) =>
    bases.push({name, fn: 'restore', args: {}, steps: bodies.map(([b, advance]) => ({body: JSON.stringify(b), advance})),
      host, stubs: {sessions: [], ...stubs}, ...extra});
  const three = [{ok: entry()}, {ok: entry()}, {ok: entry()}];
  steps('steps/held', [[{names: ['w']}, 0], [{names: ['w']}, 1], [{names: ['w']}, 121]],
    {lost_entry: clone(three), new_session: [{raise: {http: 503, class: 'creation_uncertain', text: 'u'}}, {ok: 'w'}],
      transfer_mail: [{ok: true}], organize_view: [{ok: {folders: []}}]}, [listed(live()), listed(live()), listed(live())]);
  steps('steps/recent', [[{names: ['w']}, 0], [{names: ['v']}, 60], [{names: ['v']}, 61]],
    {lost_entry: [{ok: entry()}, {ok: entry({name: 'v'})}, {ok: entry({name: 'v'})}], new_session: [{ok: 'w'}, {ok: 'v'}],
      transfer_mail: [{ok: true}, {ok: true}], organize_view: [{ok: {folders: []}}, {ok: {folders: []}}]},
    [listed(live()), listed(live()), listed(live()), listed(live({name: 'v'})), listed(live({name: 'v'})), listed(live({name: 'v'}))]);
  steps('steps/exact-after-uncertain', [[{names: ['w']}, 0], [{names: ['w'], expected: exp}, 5], [{names: ['w'], expected: exp}, 200]],
    {lost_entry: clone(three), new_session: [{raise: {http: 503, class: 'creation_uncertain', text: 'u'}}, {ok: 'w'}],
      new_nonce: [{ok: 'n-new'}], begin_restoring: [{ok: null}], transfer_mail: [{ok: true}], organize_view: [{ok: {folders: []}}]},
    [listed(), listed(), listed(live()), listed(live())]);
  // discard
  bases.push({name: 'discard/ok', fn: 'discard', args: {body: JSON.stringify({names: ['w', 'v']})}, host: [],
    stubs: {lost_entry: [{ok: entry()}, {ok: null}], drop_lost: [{ok: null}], board_remove: [{ok: null}]}});
  bases.push({name: 'discard/board-storage', fn: 'discard', args: {body: JSON.stringify({names: ['w', 'v']})}, host: [],
    stubs: {lost_entry: [{ok: entry()}, {ok: entry({name: 'v'})}], drop_lost: [{ok: null}],
      board_remove: [{raise: 'board_storage'}, {raise: 'crash'}]}});
  bases.push({name: 'discard/board-oserror', fn: 'discard', args: {body: JSON.stringify({names: ['w']})}, host: [],
    stubs: {lost_entry: [{ok: entry()}], drop_lost: [{ok: null}], board_remove: [{raise: 'oserror'}]}});
  return [...bases.flatMap((b) => mutations(b, r, 10)), ...sized];
}

// ------------------------------------------------------------------- session actions: the execution boundary

function actionCases(): Case[] {
  const r = rng(7304);
  const bases: Case[] = [];
  const item = (o: object = {}) => ({id: 'req-1', action: 'restart', from_account: 'home',
    source: {id: 'w', created: 10.5, agent: 'claude'}, preset: 'claude', ...o});
  const run = (name: string, stubs: Record<string, unknown[]>, host: unknown[] = []) =>
    bases.push({name, fn: 'run_once', args: {request_id: 'req-1'}, host, stubs: {begin_execution: [{ok: item()}], ...stubs}});
  run('run/ok', {execute: [{ok: {id: 'w'}}]});
  run('run/none', {begin_execution: [{ok: null}], status: [{ok: {state: 'done'}}]});
  const created = {name: 'w-claude', pid: 9, cwd: '/w', created: 20.5, activity: 1, attached: 0, meta: {nonce: 'n-new'}};
  run('run/create', {begin_execution: [{ok: item({action: 'create'})}], new_nonce: [{ok: 'n-new'}],
    execute: [{ok: {id: 'w-claude'}}], flow_record: [{ok: null}]}, [listed(created)]);
  run('run/create-invalid-listing', {begin_execution: [{ok: item({action: 'create'})}], new_nonce: [{ok: 'n-new'}],
    execute: [{ok: {id: 'w-claude'}}]}, [listed({...created, attached: -1})]);
  for (const raise of [{http: 409, text: 'refused'}, {http: 503}, 'crash', 'cancelled', {accounts: 'x', code: 'c'},
    {fence: 'Release outcome uncertain', outcome: {switch_phase: 'not_stopped', target_copy_remains: false, target_copy_uncertain: false}},
    {fence: 'Switch outcome requires inspection'}, {unconfirmed: 'w'},
    {recovery: 'w', code: 'carry_failed', message: 'carry broke.'}, {recovery: 'w', code: null, message: 'x'},
    {recovery: 'w', code: 'conversation_unknown', message: 'x', remains: true},
    {undone: 'w', code: 'carry_in_progress', message: 'busy...'}, {undone: 'w', code: 'carry_restore_failed', message: 'm'},
    {undone: 'w', code: 'account_same', message: 'same'}, {undone: 'w', code: null, message: 'm'},
    {undone: 'w', code: 'conversation_not_found', message: 'm', remains: true}]) {
    run(`run/raise ${JSON.stringify(raise)}`, {execute: [{raise}]});
  }
  for (const [argv, model] of [[['claude', '--model', 'a', 'x'], 'b'], [['c', '-m'], 'b'], [['c', '--model=z', '-m', 'y', 'k'], 'q'],
    [['c'], null], [[], 'm']] as const) {
    bases.push({name: 'model_argv', fn: 'model_argv', args: {argv, model}, host: [], stubs: {}});
  }
  return bases.flatMap((b) => mutations(b, r, b.fn === 'run_once' ? 6 : 0));
}

const SECTIONS: Record<string, () => Case[]> = {relaunch: relaunchCases, session: sessionCases, restore: restoreCases,
  actions: actionCases};

describe('g7b lifecycle vectors (Python server.py vs ocaml/g7b)', {skip}, () => {
  for (const [section, make] of Object.entries(SECTIONS)) {
    test(`${section}: the Python's traces and outcomes are the committed vectors`, () => {
      const [cases, expected] = reached(make(), python(section, make()));
      check(`${section}.json`, cases, expected);
    });
  }
});
