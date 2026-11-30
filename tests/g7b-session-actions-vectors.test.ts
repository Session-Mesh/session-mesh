// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Differential vectors of ocaml/g7b/session_actions/g7b_switch (server.py's _execute_session_action, _switch_session,
// _switch_request, _switch_target, _prepare_opencode_carry and _carry_fenced_opencode), generated from fixed seeds
// and run through the real server.py by the harness of tests/g7b-vectors-lib.ts. replace_session is an effect here:
// its stub records its arguments and, when the case says so, runs the settings guard and the legacy or native carry
// it was given, as the relaunch library does. Paths under the scratch configuration directory, the transfer's
// temporary runtime and the home folder are written <conf>, <rt> and <home>.
import {describe, test} from 'node:test';
import {CAPS, type Case, check, clone, CTX, listed, mutations, python, rng, skip, UUID} from './g7b-vectors-lib.ts';

const EXTENSION = String.raw`
import os, re, sessionrequests, launchplan, agentmcp
from pathlib import Path

SW_ORIGINAL = {}

def mask(v):
    conf, home = str(server.CONF_DIR), str(Path.home())
    if isinstance(v, str):
        m = re.match(r".*/mesh-opencode-transfer-[^/]+(/.*)?$", v)
        if m:
            return "<rt>" + (m.group(1) or "")
        if v.startswith(conf):
            return "<conf>" + v[len(conf):]
        if v == home:
            return "<home>"
        return v
    if isinstance(v, (list, tuple)):
        return [mask(x) for x in v]
    if isinstance(v, dict):
        return {k: mask(x) for k, x in v.items()}
    return v

def accounts_out(o):
    r = o.get("raise")
    if isinstance(r, dict) and "accounts" in r:
        raise server.AccountsUnavailable(r["accounts"], r.get("code"), r.get("candidates"))
    return out(o)

def install_switch():
    server.AGENT_PRESETS = {k: [k] for k in ("claude", "codex", "pi", "opencode")}
    server.RESUMABLE_AGENT_PRESETS = frozenset(("claude", "codex", "opencode"))
    def stored_options(kind):
        rec("stored_options", kind)
        got = out(stub("stored_options"))
        return tuple(got) if isinstance(got, list) else ()
    server.stored_options = stored_options
    launchplan.agent_type = lambda kind: kind[:-5] if kind.endswith("-yolo") else kind
    def effective_launch(kind, stored, per_launch):
        rec("effective_launch", kind, list(stored))
        got = out(stub("effective_launch"))
        return got if isinstance(got, list) else [kind, *stored]
    server.effective_launch = effective_launch
    def uuid4():
        rec("uuid")
        return UUIDV
    server.uuid = types.SimpleNamespace(uuid4=uuid4)
    def found_in_root(root, data, pattern):
        rec("found_in_root", root, data)
        return out(stub("found_in_root"))
    server._conversation_found_in_root = found_in_root
    async def settings_process_binding(raw, agent):
        rec("settings_process_binding", agent.get("pid"))
        return out(stub("settings_process_binding"))
    server._settings_process_binding = settings_process_binding
    async def settings_program(mode, agent, argv, **settings):
        rec("settings_program", mode, agent, list(argv), settings)
        return out(stub("settings_program"))
    server._session_settings_program = settings_program
    def conversation_found(kind, sid, account):
        rec("conversation_found", kind, sid, account)
        return out(stub("conversation_found"))
    server._conversation_found = conversation_found
    async def replace_session(old_name, old_created, base, cwd, command, agent, known_agent, account=None,
                              switch=None, source=None, settings_guard=None, settings_binding=None):
        sw = None
        if switch is not None:
            sw = {"target": switch[0]}
            if len(switch) > 2:
                sw.update(native=True, source_context=switch[2], target_context=switch[3], request_id=switch[4],
                          operator=switch[5] == "operator")
        rec("replace_session", old_name, old_created, base, cwd, command, agent, known_agent, account, sw,
            settings_binding, settings_guard is not None)
        o = stub("replace_session")
        if settings_guard is not None and o.get("guard"):
            await settings_guard()
        if switch is not None and o.get("carry") and known_agent != "opencode":
            await switch[1]()
            rec("carried")
        phase = server._LEGACY_SWITCH_PHASE.get()
        if phase is not None and o.get("effect"):
            phase["effect_started"] = True
        got = out(o)
        return got if isinstance(got, str) else base
    server.replace_session = replace_session
    server.accounts_projection = lambda: copy.deepcopy(S["case"].get("projection", []))
    server.account_label = lambda account, backend=None: S["case"].get("labels", {}).get(account, account)
    server._ACCOUNTS["file"] = S["case"].get("accounts_file", "ok")
    def switch_binding(binding, source, from_account, account):
        rec("switch_binding")
        if "raise" in stub("switch_binding"):
            raise ValueError("Invalid switch binding")
        return binding
    sessionrequests.Requests._switch_binding = staticmethod(switch_binding)
    def has_conversation(kind, sid, context):
        rec("has_conversation", kind, sid, context.get("id"))
        return out(stub("has_conversation"))
    server._native_switch_has_conversation = has_conversation
    server._carry_env = lambda kind: {"PATH": "/bin"}
    server.work_command = lambda name: "/bin/" + name
    def helper_snapshot(path, **kw):
        # _prepare_opencode_carry's carry takes both snapshots at once (asyncio.gather of two threads): the
        # helper's waits for the binary's, so that the trace and the first failure are those of that order.
        binary = path != "/bin/mesh-platform"
        with SNAP["cond"]:
            if not binary and SNAP["binary"] > SNAP["helper"]:
                pass
            elif not binary and SNAP["binary"] >= 1:
                SNAP["cond"].wait_for(lambda: SNAP["binary"] > SNAP["helper"], timeout=2)
            SNAP["binary" if binary else "helper"] += 1
            SNAP["cond"].notify_all()
            rec("helper_snapshot", path, kw.get("max_bytes"))
            o = stub("helper_snapshot")
        return accounts_out(o)
    server._carry_helper_snapshot = helper_snapshot
    async def accounts_program(*args, timeout=10, env=None, program=None, request=None):
        rec("accounts_program", mask(list(args)), program, timeout, mask(env), mask(request))
        return accounts_out(stub("accounts_program"))
    server._accounts_program = accounts_program
    def legacy_begin(item, raw):
        rec("legacy_begin", item["id"], raw["name"])
        out(stub("legacy_begin"))
        return (None, "dir", "identity", None, None, None)
    server._legacy_switch_begin = legacy_begin
    def legacy_end(lease, *, completed):
        rec("legacy_end", completed)
        out(stub("legacy_end"))
    server._legacy_switch_end = legacy_end
    def profiles_idle(roots):
        rec("profiles_idle", list(roots))
        return out(stub("profiles_idle"))
    accountswitch.opencode_profiles_idle = profiles_idle
    def opencode_resolved(environ):
        rec("opencode_resolved", environ)
        return out(stub("opencode_resolved"))
    agentmcp.opencode_resolved = opencode_resolved
    def opencode_version(path, environ):
        rec("opencode_version", path)
        return out(stub("opencode_version"))
    agentmcp.opencode_version = opencode_version

import threading
SNAP = {"cond": threading.Condition(), "binary": 0, "helper": 0}
UUIDV = "11111111-2222-4333-8444-555555555555"

async def run_switch(c):
    install_switch()
    SNAP.update(binary=0, helper=0)
    server.work_child_env = lambda: {"HOME": str(Path.home())}
    a = c["args"]
    fn = c["fn"]
    isdir = os.path.isdir
    def fake_isdir(p):
        if not isinstance(p, str) or p.startswith(str(Path.home())):   # the scratch folders of a transfer
            return isdir(p)
        rec("isdir", p)
        return not p.startswith("/missing")
    os.path.isdir = fake_isdir
    try:
        if fn == "execute":
            return mask(await server._execute_session_action(a["item"], a.get("nonce")))
        if fn == "switch_request":
            return mask(list(await server._switch_request(a["source"], a["body"])))
        if fn == "switch_target":
            return await server._switch_target(a["name"], a["kind"])
        if fn == "opencode_carry":
            carry = await server._prepare_opencode_carry(a["item"], a["raw"], a["sc"], a["tc"])
            return mask(list(await carry(a["fence"])))
        raise RuntimeError("unknown fn")
    finally:
        os.path.isdir = isdir

RUNNERS["switch"] = run_switch
_base_err = err
def err(exc):
    o = _base_err(exc)
    if isinstance(exc, web.HTTPException) and exc.content_type == "application/json":
        o["json"] = True
    return o
`;

const PI_CAPS = [...CAPS, 'agent_relaunch_pi_v1'];
const REV_A = 'a'.repeat(64);
const REV_C = 'c'.repeat(64);
const agentOf = (o: object = {}) => ({type: 'claude', session_id: UUID, pid: 77, identity_source: 'hook',
  argv: ['claude'], ...o});
/** A listing item, which the stubbed _describe_with_hooks also reads as the description's entry. */
const raw = (o: object = {}, agent: object = {}) => ({name: 'w', id: 'w', created: 10.5, pid: 42, cwd: '/w',
  pty_capabilities: CAPS, meta: {known_agent: 'claude', nonce: 'n'}, agent: agentOf(agent), ...o});
const item = (o: object = {}) => ({id: 'req-1', action: 'restart', source: {id: 'w', created: 10.5, agent: 'claude'},
  preset: 'claude', name: null, model: null, from_account: 'default', account: null, conversation: null,
  effort: null, ...o});
const SC = (o: object = {}) => ({id: 'default', context_revision: 'b'.repeat(64), env: {HOME: '/h'}, process_pid: 77,
  process_start: '123', roots: {config: '/h/.claude', data: '/h/data', history: '/h/hist'}, ...o});
const TC = (o: object = {}) => ({...CTX, process_pid: 1, process_start: '1',
  roots: {config: '/acc/work', data: '/acc/data', history: '/acc/hist'}, ...o});
const binding = (o: object = {}) => ({backend: 'claude', conversation: UUID, agent_pid: 77, agent_start: '123',
  source: {id: 'default', context_revision: 'b'.repeat(64)}, target: {id: 'work', context_revision: REV_A}, ...o});
const SNAP = ['/bin/mesh-platform', [1, 2], 'd1'];
const BIN = ['/opt/opencode', [3, 4], 'd2'];
const CRITICAL = new Set(['exec/restart', 'exec/settings', 'switch/legacy', 'switch/legacy-undone', 'switch/native',
  'switch/pi', 'switch/opencode', 'oc/carry', 'exec/create']);

function cases(): Case[] {
  const r = rng(7401);
  const bases: Case[] = [];
  const exec = (name: string, it: object, host: unknown[], stubs: Record<string, unknown[]>, extra: object = {}) =>
    bases.push({name, fn: 'execute', args: {item: it}, host, stubs, ...extra});
  const restart = {restart_profile_context: [{ok: null}], replace_session: [{ok: 'w'}], forget_killed: [{ok: null}]};
  exec('exec/restart', item({model: 'opus'}), [listed(raw())], clone(restart));
  exec('exec/restart-codex', item({source: {id: 'w', created: 10.5, agent: 'codex'}}),
    [listed(raw({}, {type: 'codex'}))], clone(restart));
  exec('exec/context', item(), [listed(raw())], {...clone(restart),
    restart_profile_context: [{ok: {...CTX, roots: {config: '/acc/work'}}}], found_in_root: [{ok: true}]});
  exec('exec/context-missing', item(), [listed(raw())], {...clone(restart),
    restart_profile_context: [{ok: {...CTX, roots: {config: '/acc/work'}}}], found_in_root: [{ok: false}]});
  exec('exec/context-no-sid', item(), [listed(raw({}, {session_id: null}))], {...clone(restart),
    restart_profile_context: [{ok: {...CTX, roots: {config: '/acc/work'}}}]});
  exec('exec/context-pi', item({source: {id: 'w', created: 10.5, agent: 'pi'}}), [listed(raw({}, {type: 'pi'}))],
    {...clone(restart), restart_profile_context: [{ok: CTX}]});
  exec('exec/replaced', item(), [listed(raw({created: 11}))], {});
  exec('exec/missing-folder', item(), [listed(raw({cwd: '/missing/w'}))], {});
  exec('exec/outside', item(), [listed(raw({cwd: '/outside/w'}))], {});
  exec('exec/other-agent', item(), [listed(raw({}, {type: 'codex'}))], {});
  exec('exec/create', item({action: 'create', _approved_options: ['--x'], model: 'opus'}), [listed(raw())],
    {stored_options: [{ok: []}], effective_launch: [{ok: ['claude', '--x']}], new_session: [{ok: 'w-claude'}]},
    {args: {item: item({action: 'create', _approved_options: ['--x'], model: 'opus'}), nonce: 'n-new'}});
  exec('exec/create-opencode', item({action: 'create', preset: 'opencode', _approved_options: [], name: 'mine'}),
    [listed(raw({cwd: '/w/proj/.'}))], {stored_options: [{ok: []}], effective_launch: [{ok: null}]});
  exec('exec/create-disabled', item({action: 'create', preset: 'gemini', _approved_options: []}), [listed(raw())], {});
  exec('exec/create-no-options', item({action: 'create', _approved_options: ['a', 1]}), [listed(raw())],
    {stored_options: [{ok: []}]});
  const settingsItem = item({action: 'settings', conversation: UUID, model: 'm', effort: 'high',
    source: {id: 'w', created: 10.5, agent: 'codex'}});
  const codexRaw = raw({}, {type: 'codex', argv: ['codex']});
  exec('exec/settings', settingsItem, [listed(codexRaw), listed(codexRaw)], {...clone(restart),
    replace_session: [{ok: 'w', guard: true}], settings_process_binding: [{ok: {agent_pid: 77}}],
    settings_program: [{ok: {argv: ['codex', '-m', 'm']}}]});
  exec('exec/settings-changed', settingsItem, [listed(codexRaw), listed(raw({}, {type: 'codex', pid: 78}))],
    {...clone(restart), replace_session: [{ok: 'w', guard: true}], settings_process_binding: [{ok: {agent_pid: 77}}],
      settings_program: [{ok: {argv: ['codex']}}]});
  exec('exec/settings-bad-argv', settingsItem, [listed(codexRaw)], {...clone(restart),
    settings_process_binding: [{ok: {}}], settings_program: [{ok: {argv: []}}]});
  exec('exec/settings-unbound', settingsItem, [listed(raw({pty_capabilities: ['agent_relaunch_v1']}, {type: 'codex'}))],
    clone(restart));
  exec('exec/settings-guessed', settingsItem, [listed(raw({}, {type: 'codex', identity_source: 'cwd_unique'}))],
    clone(restart));
  exec('exec/settings-claude-outside', item({action: 'settings', conversation: UUID}),
    [listed(raw({cwd: '/outside/w'}))], clone(restart));
  // legacy switch
  const sw = (o: object = {}) => item({action: 'switch_account', from_account: 'default', account: 'work', ...o});
  const legacy = {restart_profile_context: [{ok: null}], conversation_found: [{ok: true}],
    helper_snapshot: [{ok: SNAP}, {ok: SNAP}], accounts_program: [{ok: {version: 1, legacy_only: true}},
      {ok: {carried: {replaced: 0}}}], legacy_begin: [{ok: null}],
    replace_session: [{ok: 'w', carry: true, effect: true}], legacy_end: [{ok: null}], forget_killed: [{ok: null}]};
  exec('switch/legacy', sw(), [listed(raw())], clone(legacy), {defaults: {legacy_check: {ok: null}}});
  exec('switch/legacy-undone', sw(), [listed(raw())], {...clone(legacy),
    replace_session: [{raise: {undone: 'w', code: 'carry_in_progress', message: 'busy'}}]});
  exec('switch/legacy-refused', sw(), [listed(raw())], {...clone(legacy),
    replace_session: [{raise: {http: 409, text: 'no'}}]});
  exec('switch/legacy-late', sw(), [listed(raw())], {...clone(legacy),
    replace_session: [{raise: {http: 503, text: 'late'}, effect: true}]});
  exec('switch/legacy-end-fails', sw(), [listed(raw())], {...clone(legacy), legacy_end: [{raise: 'oserror'}]});
  exec('switch/legacy-bad-carry', sw(), [listed(raw())], {...clone(legacy),
    accounts_program: [{ok: {version: 1, legacy_only: true}}, {ok: {carried: {replaced: -1}}}]});
  exec('switch/legacy-old-helper', sw(), [listed(raw())], {...clone(legacy),
    accounts_program: [{ok: {version: 1, legacy_only: true, more: 1}}]});
  exec('switch/legacy-binding', sw({switch_binding: binding()}), [listed(raw())], clone(legacy));
  exec('switch/legacy-account-changed', sw({from_account: 'home'}), [listed(raw())], clone(legacy));
  exec('switch/guessed', sw(), [listed(raw({}, {identity_source: 'unique_x'}))], clone(legacy));
  exec('switch/not-found', sw(), [listed(raw())], {...clone(legacy), conversation_found: [{ok: false}]});
  // native switches
  const nat = {restart_profile_context: [{ok: null}], switch_binding: [{ok: null}],
    switch_profile_context: [{ok: SC()}, {ok: TC()}], has_conversation: [{ok: true}],
    replace_session: [{ok: 'w', carry: true}], accounts_program: [{ok: {carried: {replaced: 1, recovery_copies: 1}}}],
    forget_killed: [{ok: null}]};
  exec('switch/native', sw({switch_binding: binding()}), [listed(raw())], clone(nat), {native: true});
  exec('switch/native-operator', sw({switch_binding: binding({initiator: 'operator'})}), [listed(raw())], clone(nat),
    {native: true});
  exec('switch/native-moved', sw({switch_binding: binding({agent_pid: 78})}), [listed(raw())], clone(nat), {native: true});
  exec('switch/native-other-conversation', sw({switch_binding: binding({conversation: 'x'.repeat(10)})}),
    [listed(raw())], clone(nat), {native: true});
  exec('switch/native-invalid', sw({switch_binding: binding()}), [listed(raw())], {...clone(nat),
    switch_binding: [{raise: 'value'}]}, {native: true});
  exec('switch/native-default-target', sw({account: 'default', from_account: 'work', switch_binding: binding({
    source: {id: 'work', context_revision: REV_A}, target: {id: 'default', context_revision: 'b'.repeat(64)}})}),
  [listed(raw({meta: {known_agent: 'claude', account: 'work', account_context_revision: REV_A}}))],
  {...clone(nat), switch_profile_context: [{ok: TC({process_pid: 77, process_start: '123'})}, {ok: SC()}]}, {native: true});
  const piRaw = raw({pty_capabilities: PI_CAPS, meta: {known_agent: 'pi', account: 'home', account_context_revision: REV_C}},
    {type: 'pi'});
  const piItem = sw({from_account: 'home', source: {id: 'w', created: 10.5, agent: 'pi'},
    switch_binding: binding({backend: 'pi', source: {id: 'home', context_revision: REV_C}})});
  exec('switch/pi', piItem, [listed(piRaw)], {...clone(nat), helper_snapshot: [{ok: SNAP}, {ok: SNAP}],
    accounts_program: [{ok: {version: 1, revision_bound: true}}, {ok: {carried: {replaced: 0}}}],
    switch_profile_context: [{ok: SC({id: 'home'})}, {ok: TC()}]}, {native: true});
  exec('switch/pi-unbound', piItem, [listed(raw({meta: {known_agent: 'pi'}}, {type: 'pi'}))], clone(nat), {native: true});
  const ocRaw = raw({meta: {known_agent: 'opencode', account: 'home', account_context_revision: REV_C}},
    {type: 'opencode', session_id: 'ses_abc123'});
  const ocItem = sw({from_account: 'home', source: {id: 'w', created: 10.5, agent: 'opencode'},
    switch_binding: binding({backend: 'opencode', conversation: 'ses_abc123', source: {id: 'home', context_revision: REV_C}})});
  const ocPrep = {profiles_idle: [{ok: true}], opencode_resolved: [{ok: ['/opt/opencode', 2]}],
    helper_snapshot: [{ok: BIN}, {ok: SNAP}], opencode_version: [{ok: '2.1.0'}]};
  exec('switch/opencode', ocItem, [listed(ocRaw)], {...clone(nat), ...clone(ocPrep),
    accounts_program: [{ok: {version: 1, revision_bound: true, opencode_versions: ['2.1.0']}}],
    switch_profile_context: [{ok: SC({id: 'home'})}, {ok: TC()}]}, {native: true});
  exec('switch/opencode-version', ocItem, [listed(ocRaw)], {...clone(nat), ...clone(ocPrep),
    accounts_program: [{ok: {version: 1, revision_bound: true, opencode_versions: ['1.0']}}],
    switch_profile_context: [{ok: SC({id: 'home'})}, {ok: TC()}]}, {native: true});
  // the OpenCode transfer, prepared then run under a fence
  const fence = {name: 'w', created: 12.5, creation_receipt: 'rcpt-1', fence_id: 'f'.repeat(64)};
  const lineage = {logical_id: 'e'.repeat(64), epoch: 3};
  bases.push({name: 'oc/carry', fn: 'opencode_carry', args: {item: ocItem, raw: ocRaw,
    sc: SC({id: 'home', conversation: 'ses_abc123'}), tc: TC(), fence}, host: [], stubs: {...clone(ocPrep),
    helper_snapshot: [{ok: BIN}, {ok: SNAP}, {ok: BIN}, {ok: SNAP}], profiles_idle: [{ok: true}, {ok: true}],
    accounts_program: [{ok: {version: 1, revision_bound: true, opencode_versions: ['2.1.0']}}, {ok: lineage},
      {ok: {lineage: {...lineage, source_profile: 'home', target_profile: 'work', parent_native_id: 'ses_abc123',
        native_id: 'ses_new1'}}}]}});
  bases.push({name: 'oc/carry-refused', fn: 'opencode_carry', args: {item: ocItem, raw: ocRaw,
    sc: SC({id: 'home', conversation: 'ses_abc123'}), tc: TC(), fence}, host: [], stubs: {...clone(ocPrep),
    helper_snapshot: [{ok: BIN}, {ok: SNAP}, {ok: BIN}, {ok: SNAP}], profiles_idle: [{ok: true}, {ok: true}],
    accounts_program: [{ok: {version: 1, revision_bound: true, opencode_versions: ['2.1.0']}}, {ok: lineage},
      {raise: {accounts: 'busy', code: 'transfer_busy'}}]}});
  // the request
  const src = {id: 'w', created: 10.5, agent: 'claude'};
  const req = (name: string, s: object, body: object, host: unknown[], stubs: Record<string, unknown[]>, extra: object = {}) =>
    bases.push({name, fn: 'switch_request', args: {source: s, body}, host, stubs, ...extra});
  const projection = [{id: 'work', label: 'Work', claude: true, codex: false}, {id: 'home', label: 'Home', claude: true, codex: true}];
  const resolveOk = {accounts_program: [{ok: {account: {id: 'work', label: 'Work', backend: 'claude'}}}],
    conversation_found: [{ok: true}], account_environment: [{ok: {}}]};
  req('req/legacy', src, {account: 'Work'}, [listed(raw())], clone(resolveOk), {projection});
  req('req/default', src, {account: 'default'}, [listed(raw({meta: {account: 'work'}}))], {...clone(resolveOk),
    accounts_program: [{ok: {account: {id: 'default', label: 'Default account', backend: 'claude'}}}]}, {projection});
  req('req/same', src, {account: 'work'}, [listed(raw({meta: {account: 'work'}}))], clone(resolveOk), {projection});
  req('req/folder-refused', src, {account: 'work'}, [listed(raw())], {...clone(resolveOk),
    account_environment: [{raise: {http: 400, text: 'bad folder'}}]}, {projection});
  req('req/ambiguous', src, {account: 'w'}, [], {accounts_program: [{raise: {accounts: 'x', code: 'account_ambiguous',
    candidates: [{id: 'w1', label: 'W'}, {id: 'w2', label: 'W'}, 5]}}]}, {projection});
  req('req/no-agent', src, {account: 'home'}, [], {accounts_program: [{raise: {accounts: 'x', code: 'account_no_agent'}}]},
    {projection: [{id: 'home', label: 'Home', claude: false, codex: true}]});
  req('req/no-agent-undeclared', src, {account: 'zz'}, [], {accounts_program: [{raise: {accounts: 'x', code: 'account_no_agent'}}]},
    {projection});
  req('req/unknown', src, {account: 'zz'}, [], {accounts_program: [{raise: {accounts: 'x', code: 'account_unknown'}}]},
    {projection});
  req('req/other-refusal', src, {account: 'zz'}, [], {accounts_program: [{raise: {accounts: 'x'}}]}, {projection});
  req('req/odd-answer', src, {account: 'zz'}, [], {accounts_program: [{ok: {account: {id: 'Bad', label: 'x', backend: 'claude'}}}]},
    {projection});
  req('req/no-file', src, {account: 'work'}, [], {}, {accounts_file: 'absent', projection});
  req('req/no-file-default', src, {account: 'default'}, [listed(raw({meta: {account: 'work'}}))],
    {conversation_found: [{ok: true}], account_environment: [{ok: {}}]}, {accounts_file: 'absent'});
  req('req/refused-file', src, {account: 'work'}, [], {}, {accounts_file: 'refused'});
  req('req/odd-name', src, {account: 'a\u0085b'}, [], {}, {projection});
  req('req/long-name', src, {account: 'é'.repeat(64)}, [], {}, {projection});
  req('req/agent', {...src, agent: 'gemini'}, {account: 'work'}, [], {});
  req('req/unknown-conversation', src, {account: 'work'}, [listed(raw({}, {session_id: null}))], clone(resolveOk), {projection});
  req('req/replaced', src, {account: 'work'}, [listed(raw({created: 1}))], clone(resolveOk), {projection});
  req('req/native', src, {account: 'work'}, [listed(raw())], {...clone(resolveOk),
    switch_profile_context: [{ok: SC()}, {ok: TC()}], has_conversation: [{ok: true}]}, {projection, native: true});
  req('req/native-unbound', src, {account: 'work'}, [listed(raw({meta: {account: 'home'}}))], clone(resolveOk),
    {projection, native: true});
  req('req/native-revision', src, {account: 'work'},
    [listed(raw({meta: {account: 'home', account_context_revision: 'nope'}}))], clone(resolveOk), {projection, native: true});
  req('req/native-pi', {...src, agent: 'pi'}, {account: 'work'}, [listed(piRaw)], {...clone(resolveOk),
    accounts_program: [{ok: {account: {id: 'work', label: 'Work', backend: 'pi'}}}],
    switch_profile_context: [{ok: SC()}, {ok: TC()}], has_conversation: [{ok: false}]},
  {projection: [{id: 'work', label: 'Work', claude: true, codex: false, pi: true}], native: true});
  req('req/opencode-default', {...src, agent: 'opencode'}, {account: 'default'}, [], {}, {native: true});
  return [...bases.flatMap((b) => mutations(b, r, 6, CRITICAL))];
}

describe('g7b session-action vectors (Python server.py vs ocaml/g7b)', {skip}, () => {
  test('switch: the Python\'s traces and outcomes are the committed vectors', () => {
    const c = cases();
    check('switch.json', c, python('switch', c, EXTENSION));
  });
});
