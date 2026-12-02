// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Differential vectors of ocaml/g7b's G7b_new (POST /api/new), G7b_adopt (POST /api/adopt, the resume-when-idle
// watcher and its PENDING store) and G7b_rebind (the restore rebind routes): the cases run through the real
// server.py (tests/g7b-vectors-lib.ts) with the PTY host, the launch catalogue, the process signals, the clock and
// the stores scripted, and the ordered trace of effects and the reply are compared with the committed vectors,
// which `dune runtest ocaml/g7b` replays through the OCaml code. Regenerate with MESH_WRITE_VECTORS=1.
import crypto from 'node:crypto';
import {describe, test} from 'node:test';
import {type Case, check, clone, listed, mutations, python, reached, rng, skip, UUID} from './g7b-vectors-lib.ts';

const EXTENSION = String.raw`
import os as _real_os, pathlib as _pathlib, shlex as _shlex, signal as _signal

class _PathProxy:
    def __getattr__(self, name):
        return getattr(_real_os.path, name)
    @staticmethod
    def isdir(p):
        rec("isdir", p)
        return not str(p).startswith("/missing")
    @staticmethod
    def expanduser(p):
        return "/home/user" + p[1:] if p == "~" or p.startswith("~/") else p

class _OsProxy:
    path = _PathProxy()
    def __getattr__(self, name):
        return getattr(_real_os, name)
    @staticmethod
    def kill(pid, sig):
        rec("terminate", pid)
        assert sig == _signal.SIGTERM
        o = stub("terminate")
        if o.get("raise") == "gone":
            raise ProcessLookupError(3, "No such process")
        out(o)

_previous_install = install_restore

def install_restore():
    _previous_install()
    server.os = _OsProxy()
    _pathlib.Path.home = classmethod(lambda cls: cls("/home/user"))
    server.time.time = lambda: 1_000_000.0 + CLOCK[0]

    def parse_launch_options(kind, value, *, agents=None):
        rec("parse_launch_options", kind, value)
        got = out(stub("parse_launch_options"))
        return tuple(got) if isinstance(got, list) else ()
    server.parse_launch_options = parse_launch_options

    def stored_options(kind):
        rec("stored_options", kind)
        got = out(stub("stored_options"))
        return tuple(got) if isinstance(got, list) else ()
    server.stored_options = stored_options

    def effective_launch(kind, stored, per_launch):
        rec("effective_launch", kind, list(stored), list(per_launch))
        got = out(stub("effective_launch"))
        return list(got) if isinstance(got, list) else [kind, *stored, *per_launch]
    server.effective_launch = effective_launch

    def uuid4():
        rec("new_uuid")
        return out(stub("new_uuid")) or UUID_DEFAULT
    server.uuid = types.SimpleNamespace(uuid4=uuid4)

    async def record_recent_folder(request, cwd):
        rec("record_recent_folder", cwd)
    server._record_recent_folder = record_recent_folder

    def read_stat(pid):
        rec("read_stat", pid)
        return out(stub("read_stat"))
    server.discover.read_stat = read_stat

    base_new = ORIGINAL["stub_new_session"]
    async def new_session(*args, pi_runtime=None, opencode=None, managed_profile=None, **kw):
        rec("new_session_extra", {"pi_runtime": pi_runtime, "opencode": list(opencode) if opencode else None,
                                  "managed_profile": managed_profile})
        return await base_new(*args, pi_runtime=pi_runtime, opencode=opencode, managed_profile=managed_profile, **kw)
    ORIGINAL["stub_new_session"] = new_session

    real_write = server.fsutil.atomic_write
    def atomic_write(path, text, *a, **k):
        if path == server.PENDING_FILE:
            rec("save_pending", json.loads(text))
            return out(stub("save_pending"))
        return real_write(path, text, *a, **k)
    server.fsutil.atomic_write = atomic_write

    def require_owner(request):
        rec("require_owner")
        if stub("require_owner").get("ok") is False:
            raise web.HTTPUnauthorized()
    server._require_owner_cookie = require_owner

    def legacy_rebind_offers():
        rec("legacy_rebind_offers")
        return out(stub("legacy_rebind_offers")) or []
    respawn.legacy_rebind_offers = legacy_rebind_offers

    def found_in_root(root, data, pattern):
        rec("conversation_found_in_root", root, data, list(pattern))
        return bool(out(stub("conversation_found_in_root")))
    server._conversation_found_in_root = found_in_root

    def rebind_offer(expected, entry, account, revision):
        rec("rebind_offer", expected, entry, account, revision)
        o = stub("rebind_offer")
        if o.get("raise") == "lookup":
            raise LookupError("x")
        return out(o)
    respawn.rebind_offer = rebind_offer

UUID_DEFAULT = "11111111-2222-4333-8444-555555555555"

def state():
    return {"pending": {str(k): v for k, v in server.PENDING.items()}, "done": {str(k): v for k, v in server.DONE.items()}}

def prepare(c):
    presets = c.get("presets", {"claude": ["claude"], "codex": ["codex"], "codex-yolo": ["codex", "--yolo"],
                                 "opencode": ["opencode"], "pi": ["pi"], "gemini": ["gemini"]})
    server.AGENT_PRESETS = {k: tuple(v) for k, v in presets.items()}
    server.PRESETS = {"shell": None, **{k: _shlex.join(v) for k, v in presets.items()}}
    server.RESUMABLE_AGENT_PRESETS = frozenset(c.get("resumable", ["claude", "codex", "opencode", "pi"]))
    server.PENDING.clear()
    server.PENDING.update({int(k): v for k, v in c.get("pending", {}).items()})
    server.RESUMING.clear()
    server.RESUMING.update(c.get("resuming_pids", []))
    server.DONE.clear()

async def run_adopt(c):
    prepare(c)
    a = c["args"]
    fn = c["fn"]
    try:
        if fn == "new":
            return await handler(server.api_new, await mk("POST", "/api/new", body_of(a)))
        if fn == "adopt":
            return await handler(server.api_adopt, await mk("POST", "/api/adopt", body_of(a)))
        if fn == "watch_one":
            streak = {int(k): v for k, v in a.get("streak", {}).items()}
            await server._watch_one(a["pid"], a["data"], streak)
            return {**state(), "streak": {str(k): v for k, v in streak.items()}}
        if fn == "watch":
            rounds = [a["rounds"]]
            async def sleep(delay, result=None):
                if delay == 5:
                    if rounds[0] == 0:
                        rec("sleep", delay)
                        raise asyncio.CancelledError()
                    rounds[0] -= 1
                return await fake_sleep(delay, result)
            asyncio.sleep = sleep
            try:
                await server.idle_watcher(None)
            except asyncio.CancelledError:
                pass
            finally:
                asyncio.sleep = fake_sleep
            return state()
        if fn == "load":
            class F:
                def read_text(self):
                    if a["text"] is None:
                        raise OSError("missing")
                    return a["text"]
            server.PENDING_FILE = F()
            server.load_pending()
            return state()
        raise RuntimeError("unknown fn")
    finally:
        if fn in ("new", "adopt"):
            rec("state", state())

async def run_rebind(c):
    a = c["args"]
    if c["fn"] == "offers":
        return await handler(server.api_restore_rebind_offers, await mk("GET", "/api/restore/rebind-offers", ""))
    return await handler(server.api_restore_rebind, await mk("POST", "/api/restore/rebind", body_of(a)))

RUNNERS["adopt"] = run_adopt
RUNNERS["rebind"] = run_rebind
HANDLERS = HANDLERS + ("new", "adopt", "offers", "rebind")
`;

// ------------------------------------------------------------------- POST /api/new

function newCases(): Case[] {
  const r = rng(7311);
  const bases: Case[] = [];
  const add = (name: string, body: unknown, stubs: Record<string, unknown[]> = {}, extra: object = {}) =>
    bases.push({name, fn: 'new', args: {body: typeof body === 'string' ? body : JSON.stringify(body)}, host: [],
      stubs: {parse_launch_options: [{ok: null}], stored_options: [{ok: null}], effective_launch: [{ok: null}],
        new_session: [{ok: null}], ...stubs}, ...extra});
  add('new/shell', {});
  add('new/claude', {cwd: '/w', preset: 'claude'});
  add('new/codex', {cwd: '/w/proj/', preset: 'codex', options: '--x', name: 'my-name', account: 'work'},
    {parse_launch_options: [{ok: ['--x']}], stored_options: [{ok: ['--s']}], new_session: [{ok: 'my-name'}]});
  add('new/codex-yolo', {cwd: '/w', preset: 'codex-yolo'});
  add('new/opencode', {cwd: '/w', preset: 'opencode', account: 'default'});
  add('new/pi', {cwd: '/w', preset: 'pi'});
  add('new/gemini-unresumable', {cwd: '/w', preset: 'gemini'});
  add('new/custom', {cwd: '/w', preset: 'custom', command: '  ls -la \t'});
  add('new/custom-empty', {cwd: '/w', preset: 'custom', command: null});
  add('new/home-sub', {cwd: '~/proj', preset: 'shell'});
  add('new/cwd-number', {cwd: 5});
  add('new/cwd-list', {cwd: [1, 'a', "b'c"]});
  add('new/cwd-dot', {cwd: '/w/./x/.'});
  add('new/missing', {cwd: '/missing/x', preset: 'claude'});
  add('new/outside', {cwd: '/outside/x'});
  add('new/unknown-preset', {cwd: '/w', preset: 'nope'});
  add('new/preset-null', {cwd: '/w', preset: null});
  add('new/preset-list', {cwd: '/w', preset: []});
  add('new/preset-true', {cwd: '/w', preset: true});
  add('new/bad-name', {cwd: '/w', name: 'a b'});
  add('new/spaced-name', {cwd: '/w', name: ' ok '});
  add('new/long-name', {cwd: '/w', name: 'x'.repeat(49)});
  add('new/number-name', {cwd: '/w', name: 12});
  add('new/bad-account', {cwd: '/w', preset: 'claude', account: 'BAD'});
  add('new/number-account', {cwd: '/w', account: 5});
  const ref = {backend: 'codex', id: 'm1', context_revision: 'c'.repeat(64)};
  add('new/managed', {cwd: '/w', preset: 'codex', managed_profile: ref, name: 'm'});
  add('new/managed-bad-ref', {cwd: '/w', preset: 'codex', managed_profile: {...ref, id: 'default'}});
  add('new/managed-extra-key', {cwd: '/w', preset: 'codex', managed_profile: ref, options: '--x'});
  add('new/managed-account', {cwd: '/w', preset: 'codex', managed_profile: ref, account: 'work'});
  add('new/managed-claude', {cwd: '/w', preset: 'claude', managed_profile: ref});
  add('new/managed-null', {cwd: '/w', preset: 'codex', managed_profile: null});
  add('new/not-object', '[1]');
  add('new/options-refused', {cwd: '/w', preset: 'claude', options: 'x\ny'},
    {parse_launch_options: [{raise: {http: 400, text: 'Options must be on one line'}}]});
  add('new/stored-unreadable', {cwd: '/w', preset: 'codex'}, {stored_options: [{raise: {http: 409, text: 'unreadable'}}]});
  add('new/launch-refused', {cwd: '/w', preset: 'codex'}, {effective_launch: [{raise: {http: 400, text: 'Launch refused'}}]});
  add('new/start-refused', {cwd: '/w', preset: 'claude'}, {new_session: [{raise: {http: 409, text: 'Name already taken'}}]});
  add('new/disabled', {cwd: '/w', preset: 'gemini'}, {}, {presets: {claude: ['claude']}});
  // str() of a list: repr escapes a private-use (Co), an unassigned (Cn) and a format (Cf) character
  add('new/cwd-list-unprintable', {cwd: ['\ue000', '\u0378', '\u00e9\u00ad', '\u0661']});
  return bases.flatMap((b) => mutations(b, r, 4, new Set(['new/claude', 'new/codex'])));
}

// ------------------------------------------------------------------- adopt, resume when idle

const agent = (o: object = {}) => ({pid: 11, type: 'claude', session_id: UUID, status: 'idle', ...o});
const ext = (o: object = {}, a: object | null = {}) => ({pid: 10, cwd: '/w', agent: a === null ? null : agent(a), ...o});
const data = (...items: object[]) => ({ok: {mesh: [], external: items}});

function adoptCases(): Case[] {
  const r = rng(7312);
  const bases: Case[] = [];
  const add = (name: string, body: unknown, stubs: Record<string, unknown[]>, host: unknown[] = [], extra: object = {}) =>
    bases.push({name, fn: 'adopt', args: {body: typeof body === 'string' ? body : JSON.stringify(body)}, host,
      stubs, ...extra});
  const resume = {sessions: [data(ext())], terminate: [{ok: null}], read_stat: [{ok: [11, 'S']}, {ok: null}],
    new_session: [{ok: 'w-claude'}]};
  add('adopt/resume', {pid: 10, mode: 'resume'}, clone(resume), [listed()], {pending: {'10': {since: 1, agent_pid: 11}}});
  add('adopt/resume-zombie', {pid: 10, mode: 'resume'}, {...clone(resume), read_stat: [{ok: [11, 'Z', 3]}]}, [listed()]);
  add('adopt/resume-gone', {pid: 10, mode: 'resume'}, {...clone(resume), terminate: [{raise: 'gone'}]}, [listed()]);
  add('adopt/resume-stuck', {pid: 10, mode: 'resume'}, {...clone(resume), read_stat: []}, [listed()],
    {defaults: {read_stat: {ok: [11, 'S']}}});
  add('adopt/resume-host-down', {pid: 10, mode: 'resume'}, clone(resume), [{fail: 'not_sent'}]);
  add('adopt/resume-start-refused', {pid: 10, mode: 'resume'}, {...clone(resume),
    new_session: [{raise: {http: 409, text: 'Name already taken'}}]}, [listed()]);
  add('adopt/resume-start-crash', {pid: 10, mode: 'resume'}, {...clone(resume), new_session: [{raise: 'crash'}]}, [listed()]);
  add('adopt/resume-start-oserror', {pid: 10, mode: 'resume'}, {...clone(resume), new_session: [{raise: 'oserror'}]}, [listed()]);
  add('adopt/resume-start-503', {pid: 10, mode: 'resume'}, {...clone(resume), new_session: [{raise: {http: 503}}]}, [listed()]);
  add('adopt/resume-null-pending', {pid: 10, mode: 'resume'}, clone(resume), [listed()], {pending: {'10': null}});
  add('adopt/resume-missing-folder', {pid: 10, mode: 'resume'}, {sessions: [data(ext({cwd: '/missing/w'}))]});
  add('adopt/resume-outside', {pid: 10, mode: 'resume'}, {sessions: [data(ext({cwd: '/outside/w'}))]});
  add('adopt/resume-home', {pid: 10, mode: 'resume'}, {...clone(resume), sessions: [data(ext({cwd: ''}))]}, [listed()]);
  add('adopt/resume-gemini-home', {pid: 10, mode: 'resume'}, {sessions: [data(ext({cwd: '/home/user'}, {type: 'gemini'}))]});
  add('adopt/resume-copilot', {pid: 10, mode: 'resume'}, {sessions: [data(ext({}, {type: 'copilot'}))]});
  add('adopt/resume-copilot-hooks', {pid: 10, mode: 'resume'}, {...clone(resume),
    sessions: [data(ext({}, {type: 'copilot', identity_source: 'copilot_hooks'}))]}, [listed()]);
  add('adopt/resume-opencode', {pid: 10, mode: 'resume'}, {...clone(resume), sessions: [data(ext({}, {type: 'opencode'}))],
    opencode_command: [{ok: ['opencode --prepared', 'note']}]}, [listed()]);
  add('adopt/resume-pi', {pid: 10, mode: 'resume'}, {...clone(resume), sessions: [data(ext({}, {type: 'pi'}))],
    pi_runtime: [{ok: 'rt'}]}, [listed()]);
  add('adopt/resume-vibe', {pid: 10, mode: 'resume'}, {...clone(resume), sessions: [data(ext({}, {type: 'vibe'}))],
    prepare_vibe: [{ok: ['vibe --h', 'hooks']}]}, [listed()]);
  add('adopt/resume-running', {pid: 10, mode: 'resume'}, clone(resume), [listed()], {resuming_pids: [11]});
  add('adopt/resume-no-agent', {pid: 10, mode: 'resume'}, {sessions: [data(ext({}, null))]});
  add('adopt/when-idle', {pid: 10, mode: 'when-idle'}, {sessions: [data(ext())], save_pending: [{ok: null}]});
  add('adopt/when-idle-again', {pid: 10, mode: 'when-idle'}, {sessions: [data(ext({}, {pid: 12}))]}, [],
    {pending: {'3': {agent_pid: 1}, '10': {since: 1, agent_pid: 11}}});
  add('adopt/when-idle-pi', {pid: 10, mode: 'when-idle'}, {sessions: [data(ext({}, {type: 'pi'}))]});
  add('adopt/when-idle-copilot', {pid: 10, mode: 'when-idle'}, {sessions: [data(ext({}, {type: 'copilot'}))]});
  add('adopt/when-idle-list-type', {pid: 10, mode: 'when-idle'}, {sessions: [data(ext({}, {type: ['claude']}))]});
  add('adopt/when-idle-no-agent', {pid: 10, mode: 'when-idle'}, {sessions: [data(ext({}, null))]});
  add('adopt/cancel', {pid: 10, mode: 'cancel'}, {sessions: [data(ext())]}, [], {pending: {'10': {agent_pid: 11}}});
  add('adopt/unknown-mode', {pid: 10, mode: 'x'}, {sessions: [data(ext())]});
  add('adopt/not-found', {pid: 99, mode: 'resume'}, {sessions: [data(ext())]});
  add('adopt/no-external', {pid: 10, mode: 'resume'}, {sessions: [{ok: {mesh: []}}]});
  for (const pid of ['"10"', 'true', '10.0', 'null', '123456789012345678901234567890'])
    add(`adopt/pid ${pid}`, `{"pid": ${pid}, "mode": "cancel"}`, {sessions: [data(ext())]});
  add('adopt/not-object', '5', {});
  // one poll of the watcher, then its loop
  const one = (name: string, a: object, stubs: Record<string, unknown[]>, host: unknown[] = [], extra: object = {}) =>
    bases.push({name, fn: 'watch_one', args: {pid: 10, data: {mesh: [], external: [ext()]}, streak: {'10': 1}, ...a}, host,
      stubs: {save_pending: [{ok: null}], ...stubs}, pending: {'10': {since: 1, agent_pid: 11}}, ...extra});
  const go = {terminate: [{ok: null}], read_stat: [{ok: null}], new_session: [{ok: 'w-claude'}]};
  one('watch/resume', {}, clone(go), [listed()]);
  one('watch/first-idle', {streak: {}}, {});
  one('watch/busy', {data: {external: [ext({}, {status: 'busy'})]}}, {});
  one('watch/waiting', {data: {external: [ext({}, {status: 'waiting'})]}}, clone(go), [listed()]);
  one('watch/shell', {data: {external: [ext({}, {status: 'shell'})]}}, {});
  one('watch/codex-quiet', {data: {external: [ext({}, {type: 'codex', updated: 100})]}}, clone(go), [listed()]);
  one('watch/codex-recent', {data: {external: [ext({}, {type: 'codex', updated: 999990})]}}, {});
  one('watch/codex-no-update', {data: {external: [ext({}, {type: 'codex'})]}}, {});
  one('watch/codex-bad-update', {data: {external: [ext({}, {type: 'codex', updated: 'x'})]}}, {});
  one('watch/opencode-busy', {data: {external: [ext({}, {type: 'opencode', status: 'busy', updated: 100})]}}, {});
  one('watch/replaced', {data: {external: [ext({}, {pid: 12})]}}, {});
  one('watch/gone', {data: {external: []}}, {});
  one('watch/copilot', {data: {external: [ext({}, {type: 'copilot'})]}}, {});
  one('watch/host-down', {}, clone(go), [{fail: 'not_sent'}]);
  one('watch/stuck', {}, {...clone(go), read_stat: []}, [listed()], {defaults: {read_stat: {ok: [11, 'S']}}});
  one('watch/in-progress', {}, clone(go), [], {resuming_pids: [11]});
  one('watch/cancelled-meanwhile', {}, {}, [], {pending: {}});
  one('watch/null-request', {}, {}, [], {pending: {'10': null}});
  one('watch/bad-request', {}, {}, [], {pending: {'10': 5}});
  const loop = (name: string, rounds: number, stubs: Record<string, unknown[]>, host: unknown[] = [], extra: object = {}) =>
    bases.push({name, fn: 'watch', args: {rounds}, host, stubs: {save_pending: [{ok: null}], ...stubs},
      pending: {'10': {since: 1, agent_pid: 11}, '20': {since: 1, agent_pid: 21}}, ...extra});
  const two = data(ext(), ext({pid: 20}, {pid: 21}));
  loop('loop/two-rounds', 2, {sessions: [clone(two), clone(two)], ...clone(go), new_session: [{ok: 'a'}, {ok: 'b'}],
    read_stat: [{ok: null}, {ok: null}], terminate: [{ok: null}, {ok: null}]}, [listed(), listed()]);
  loop('loop/bad-tab', 2, {sessions: [data(ext({}, {type: undefined}), ext({pid: 20}, {pid: 21})),
    data(ext({}, {type: undefined}), ext({pid: 20}, {pid: 21}))], ...clone(go)}, [listed()]);
  loop('loop/sessions-fail', 1, {sessions: [{raise: {http: 503, text: 'down'}}]});
  loop('loop/empty', 2, {}, [], {pending: {}});
  loop('loop/save-fails', 2, {sessions: [data(ext({}, {type: undefined})), data()], save_pending: [{raise: 'oserror'},
    {raise: 'oserror'}, {raise: 'crash'}]});
  for (const text of ['{"5": {"agent_pid": 6}}', '{"x": 1, "5": 2}', '[1]', 'not json', null,
    '{" 7 ": 1, "+8": 2, "1_0": 3, "-0": 4, "007": 5}', '{"1__0": 1}', '{"5": null}',
    // int() reads every Unicode decimal digit (Arabic-Indic, mathematical bold) and Unicode whitespace
    '{"\u0661\u0662": 1, "\u2003\u0663\u3000": 2, "\ud835\udfd7": 3}', '{"\u0664x": 1}'])
    bases.push({name: `load ${text}`, fn: 'load', args: {text}, host: [], stubs: {}, pending: {'3': {agent_pid: 4}}});
  return bases.flatMap((b) => mutations(b, r, b.fn === 'load' ? 0 : 5, new Set(['adopt/resume', 'watch/resume'])));
}

// ------------------------------------------------------------------- restore rebind

/** Python's json.dumps(v, sort_keys=True, separators=(",", ":"), ensure_ascii=True) for these values. */
function pyDumps(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(pyDumps).join(',')}]`;
  if (v !== null && typeof v === 'object') {
    return `{${Object.keys(v).sort().map((k) => `${pyDumps(k)}:${pyDumps((v as Record<string, unknown>)[k])}`).join(',')}}`;
  }
  if (typeof v === 'string') return JSON.stringify(v).replace(/[\u007f-￿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  return JSON.stringify(v);
}

function rebindCases(): Case[] {
  const r = rng(7313);
  const bases: Case[] = [];
  const entry = (o: object = {}) => ({name: 'w', created: 50.5, cwd: '/w', account: 'old',
    agent: {type: 'claude', session_id: UUID}, org: {label: 'é"\\ x\u007f😀', folder: null, rank: 2}, ...o});
  const expected = {name: 'w', created: 50.5, agent_kind: 'claude', resume_id: UUID, cwd: '/w'};
  const context = {label: 'Work', roots: {config: '/acc/work'}, context_revision: 'a'.repeat(64)};
  const digest = crypto.createHash('sha256').update(pyDumps(entry())).digest('hex');
  const add = (name: string, body: unknown, stubs: Record<string, unknown[]>) =>
    bases.push({name, fn: 'rebind', args: {body: typeof body === 'string' ? body : JSON.stringify(body)}, host: [], stubs});
  const preview = {action: 'preview', expected, account: 'work'};
  const confirm = {...preview, action: 'confirm', offer_digest: digest, context_revision: 'a'.repeat(64)};
  const ok = {lost_entry: [{ok: entry()}], profile_launch_context: [{ok: context}, {ok: context}],
    conversation_found_in_root: [{ok: true}], rebind_offer: [{ok: null}]};
  add('rebind/preview', preview, clone(ok));
  add('rebind/confirm', confirm, clone(ok));
  add('rebind/codex', {...confirm, expected: {...expected, agent_kind: 'codex'}}, clone(ok));
  add('rebind/confirm-other-digest', {...confirm, offer_digest: 'f'.repeat(64)}, clone(ok));
  add('rebind/confirm-lookup', confirm, {...clone(ok), rebind_offer: [{raise: 'lookup'}]});
  add('rebind/confirm-moved', confirm, {...clone(ok), restore_identity: [{ok: null}, {ok: [entry({agent: {session_id: 'x'}}), null]}]});
  add('rebind/owner-refused', preview, {require_owner: [{ok: false}]});
  add('rebind/bad-action', {...preview, action: 'apply'}, {});
  add('rebind/extra-key', {...preview, offer_digest: digest}, {});
  add('rebind/default-account', {...preview, account: 'default'}, {});
  add('rebind/bad-account', {...preview, account: 'BAD'}, {});
  add('rebind/bad-expected', {...preview, expected: 5}, {});
  add('rebind/pi', {...preview, expected: {...expected, agent_kind: 'pi'}}, {});
  add('rebind/no-resume', {...preview, expected: {...expected, resume_id: null}}, {});
  add('rebind/no-kind', {...preview, expected: {name: 'w'}}, {});
  add('rebind/bad-digest', {...confirm, offer_digest: 'F'.repeat(64)}, {});
  add('rebind/bad-revision', {...confirm, context_revision: null}, {});
  add('rebind/no-entry', preview, {lost_entry: [{ok: null}]});
  add('rebind/mismatch', preview, {...clone(ok), offer_mismatch: [{ok: ['cwd']}]});
  add('rebind/no-account', preview, {...clone(ok), lost_entry: [{ok: entry({account: ''})}]});
  add('rebind/bound', preview, {...clone(ok), lost_entry: [{ok: entry({account_context_revision: 'a'.repeat(64)})}]});
  add('rebind/restoring', preview, {...clone(ok), lost_entry: [{ok: entry({restoring: {nonce: 'n'}})}]});
  add('rebind/contested', preview, {...clone(ok), restore_identity: [{ok: [entry(), 'contested']}]});
  add('rebind/other-conversation', preview, {...clone(ok), restore_identity: [{ok: [entry({agent: {session_id: 'x'}}), null]}]});
  // A saved Claude offer: no conversation in the snapshot, the registry resolves one (the offer names the resolved id).
  const stored = entry({agent: {type: 'claude', session_id: null}});
  const resolved = entry();
  add('rebind/registry-identity', preview, {...clone(ok), lost_entry: [{ok: stored}], restore_identity: [{ok: [resolved, null]}]});
  add('rebind/registry-identity-confirm', {...confirm, offer_digest: crypto.createHash('sha256').update(pyDumps(stored)).digest('hex')},
    {...clone(ok), lost_entry: [{ok: stored}], restore_identity: [{ok: [resolved, null]}, {ok: [resolved, null]}]});
  add('rebind/registry-unknown', preview, {...clone(ok), lost_entry: [{ok: stored}], restore_identity: [{ok: [stored, 'unknown']}]});
  add('rebind/no-context', preview, {...clone(ok), profile_launch_context: [{ok: null}]});
  add('rebind/context-no-roots', preview, {...clone(ok), profile_launch_context: [{ok: {label: 'x'}}]});
  add('rebind/not-found', preview, {...clone(ok), conversation_found_in_root: [{ok: false}]});
  add('rebind/not-object', '[]', {});
  bases.push({name: 'offers', fn: 'offers', args: {}, host: [], stubs: {legacy_rebind_offers: [{ok: [{name: 'w'}]}]}});
  bases.push({name: 'offers/owner-refused', fn: 'offers', args: {}, host: [], stubs: {require_owner: [{ok: false}]}});
  return bases.flatMap((b) => mutations(b, r, 5, new Set(['rebind/confirm'])));
}

const SECTIONS: Record<string, () => Case[]> = {adopt: () => [...newCases(), ...adoptCases()], rebind: rebindCases};

describe('g7b new, adopt and rebind vectors (Python server.py vs ocaml/g7b)', {skip}, () => {
  for (const [section, make] of Object.entries(SECTIONS)) {
    test(`${section}: the Python's traces and outcomes are the committed vectors`, () => {
      const [cases, expected] = reached(make(), python(section, make(), EXTENSION));
      check(`${section}.json`, cases, expected);
    });
  }
});
