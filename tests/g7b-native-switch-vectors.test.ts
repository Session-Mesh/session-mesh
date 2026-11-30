// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Differential vectors of the native account switch of ocaml/g7b/relaunch (server.py's relaunch_in_place and
// _relaunch_in_place with a native switch, through replace_session): the real Python runs end to end, the fence
// saved, acquired and released, every check before the bound stop, the carry, the target revalidated and started
// (OpenCode: the composer's report verified, its lineage epoch saved), or the source resumed. The PTY host and every
// other effect are scripted (tests/g7b-vectors-lib.ts); the vectors are ocaml/g7b/test/vectors/native.json.
import {describe, test} from 'node:test';
import {type Case, check, clone, listed, mutations, ok, python, rawNumber, reached, refused, rng, skip, source, UUID} from './g7b-vectors-lib.ts';

const EXTENSION = String.raw`
def install_native():
    def describe(listed, *a, **k):
        rec("describe", [i.get("name") for i in listed])
        got = out(stub("describe"))
        return got if isinstance(got, dict) else {"mesh": [], "external": []}
    server._describe_with_hooks = describe

    def proc_start(pid):
        rec("proc_start", pid)
        try:
            return out(stub("proc_start"))
        except BaseException:   # noqa: BLE001  /proc unreadable: 0
            return 0
    server.discover.proc_start = proc_start

    def process_environment(pid, selected, *a, **k):
        rec("process_environment", pid)
        return out(stub("process_environment"))
    accountswitch.process_environment = process_environment

    def read_opencode_route(address, identity):
        rec("read_opencode_route", address, identity)
        got = out(stub("read_opencode_route"))
        return tuple(got) if isinstance(got, list) else got
    accountswitch.read_opencode_route = read_opencode_route

    def peer_matches(identity, observed, shell_pid, env, unset):
        rec("peer_matches", identity, observed, shell_pid)
        return out(stub("peer_matches"))
    accountswitch.opencode_resume_peer_matches = peer_matches

    async def accounts_program(name, *args, request=None, program=None, **kw):
        rec("accounts_program", name, request)
        return out(stub("accounts_program"))
    server._accounts_program = accounts_program

    def atomic_write(path, text, *a, **k):
        rec("write_checkpoint", path.name, json.loads(text))
        return out(stub("write_checkpoint"))
    fsutil.atomic_write = atomic_write

    @contextlib.asynccontextmanager
    async def listener(operation, conversation, verify_peer):
        rec("listener", operation, conversation)
        async def report():
            rec("listener_report")
            got = out(stub("listener_report"))
            for peer in (got if isinstance(got, list) else []):
                try:
                    if await verify_peer(peer):
                        return peer
                except Exception:   # noqa: BLE001  a failed check leaves the report pending
                    pass
            raise asyncio.TimeoutError()
        yield "sock", report()
    accountswitch.opencode_resume_listener = listener

async def run_native(c):
    ORIGINAL.setdefault("relaunch", server._relaunch_in_place)
    server._relaunch_in_place = ORIGINAL["relaunch"]
    a = c["args"]
    source = a["source"]
    sw = a["switch"]
    async def carry(*fence):
        rec("carry", *[dict(f) for f in fence])
        got = out(stub("carry"))
        return tuple(got) if isinstance(got, list) else got
    native = (sw.get("target"), carry, copy.deepcopy(sw["source_context"]), copy.deepcopy(sw["target_context"]),
              sw["request_id"], sw.get("initiator"))
    common = dict(settings_guard=guard_of(a), settings_binding=a.get("settings_binding"))
    if c["fn"] == "replace_session":
        return await server.replace_session(source["name"], source["created"], source["name"], a["cwd"], a["command"],
                                            a.get("agent"), a["known_agent"], a.get("account"), native, source, **common)
    return await server.relaunch_in_place(source, a["cwd"], a["command"], a.get("agent"), a["known_agent"],
                                          a.get("account"), native, **common)

RUNNERS["native"] = run_native
_install_restore_before_native = install_restore
def install_restore():
    _install_restore_before_native()
    install_native()
`;

const SRC = {id: 'home', context_revision: 'c'.repeat(64), env: {CLAUDE_CONFIG_DIR: '/acc/home'}, conversation: UUID,
  process_pid: 77, process_start: '123456', roots: {config: '/acc/home', history: '/acc/home/h'}};
const TGT = {id: 'work', context_revision: 'd'.repeat(64), env: {CLAUDE_CONFIG_DIR: '/acc/work'}, unset: ['OPENCODE_CONFIG_CONTENT', 'X'],
  roots: {config: '/acc/work', history: '/acc/work/h'}};
const OC = 'ses_abc123';
const NEW_OC = 'ses_new456';
const agentOf = (type: string, o: object = {}) => ({type, foreground: true, status: 'idle', session_id: type === 'opencode' ? OC : UUID,
  identity_source: 'hook', pid: 77, started: 123.5, ...o});
const described = (type: string, o: object = {}, entry: object = {}) =>
  ({ok: {mesh: [{id: 'w-claude', created: 100.5, agent: agentOf(type, o), ...entry}], external: []}});
const bound = listed({name: 'w-claude', created: 100.5, creation_receipt: 'rcpt-1'});
const stopOk = ok({created: 200.5});
const proc = {reply: {version: 1, complete: true, errors: [], processes: [{pid: 91, sid: 4242}]}};
const peer = {process_pid: 91, process_start: '555'};
const transfer = {logical_id: 'a'.repeat(64), epoch: 3, from_account: 'home', to_account: 'work', conversation: OC,
  target_revision: 'd'.repeat(64)};

function nativeCases(): Case[] {
  const r = rng(7311);
  const bases: Case[] = [];
  const critical = new Set<string>();
  const add = (name: string, kind: string, host: unknown[], stubs: Record<string, unknown[]>,
    o: {fn?: string, args?: object, sw?: object, critical?: boolean} = {}) => {
    if (o.critical) critical.add(name);
    const src = kind === 'opencode' ? {...SRC, conversation: OC} : SRC;
    bases.push({name, fn: o.fn ?? 'relaunch_in_place', args: {source: source(), cwd: '/w', command: `${kind} --resume x`,
      agent: kind, known_agent: kind, account: 'home',
      switch: {target: 'work', source_context: src, target_context: TGT, request_id: 'req-n', ...(o.sw ?? {})},
      ...(o.args ?? {})}, host, stubs: {new_fence_id: [{ok: 'f'.repeat(64)}], save_fence: [{ok: null}], ...stubs}});
  };
  const pre = (kind: string, extra: Record<string, unknown[]> = {}) => ({
    prepared_launch: [{ok: [`${kind} --resume x --p`, null, null]}], arrangement_of: [{ok: {label: 'L'}}],
    organize_carry: [{ok: null}], describe: [described(kind)],
    switch_profile_context: [{ok: {process_pid: 77, process_start: '123456'}}, {ok: {id: 'work'}}, {ok: {id: 'work'}}, {ok: {id: 'work'}}],
    switch_root_identity: [{ok: [1, 1]}, {ok: [2, 2]}, {ok: [1, 1]}, {ok: [2, 2]}, {ok: [2, 2]}, {ok: [2, 2]}],
    carry: [{ok: null}], claude_clear_socket: [{ok: null}], claude_launch_command: [{ok: 'wake claude'}], ...extra});
  const happy = [bound, ok(), stopOk, ok(), ok()];
  add('native/claude', 'claude', clone(happy), pre('claude'), {critical: true});
  add('native/codex', 'codex', clone(happy), pre('codex'));
  add('native/operator', 'claude', clone(happy), {...pre('claude', {describe: [described('claude'), described('claude')]}),
    proc_start: [{ok: 123.5}]}, {sw: {initiator: 'operator'}});
  add('native/operator-busy', 'claude', [bound, ok(), ok()], {...pre('claude', {describe: [described('claude'),
    described('claude', {status: 'busy'})]}), proc_start: [{ok: 123.5}]}, {sw: {initiator: 'operator'}});
  add('native/pi', 'pi', clone(happy), {...pre('pi'), pi_runtime: [{ok: 'rt-work'}], pi_command: [{ok: 'pi --session /acc/work/h'}]},
    {fn: 'replace_session', critical: true});
  add('native/pi-gone', 'pi', [bound, ok(), stopOk, ok(), ok()], {...pre('pi', {switch_root_identity: [{ok: [1, 1]}, {ok: [2, 2]},
    {ok: [1, 1]}, {ok: [2, 2]}, {ok: [2, 2]}, {ok: [1, 1]}, {ok: [1, 1]}]}), pi_runtime: [{ok: 'rt-work'}],
  resume_argv: [{raise: {http: 409, text: 'no conversation'}}], default_context: [{ok: 'c'.repeat(64)}],
  profile_launch_context: [{ok: null}]}, {fn: 'replace_session'});
  const oc = (extra: Record<string, unknown[]> = {}) => ({...pre('opencode', {describe: [described('opencode')],
    carry: [{ok: [transfer, NEW_OC]}], switch_root_identity: [{ok: [1, 1]}, {ok: [2, 2]}, {ok: [1, 1]}, {ok: [2, 2]},
      {ok: [2, 2]}, {ok: [2, 2]}, {ok: [2, 2]}]}),
  accounts_program: [{ok: {logical_id: 'a'.repeat(64), epoch: 3}}, {ok: {}}],
  process_environment: [{ok: [{MESH_OPENCODE_ROUTE_SOCKET: '/r.sock'}, {process_pid: 77, process_start: '123456'}]}],
  read_opencode_route: [{ok: [OC, 'idle']}], listener_report: [{ok: [peer]}], peer_matches: [{ok: true}],
  write_checkpoint: [{ok: null}], ...extra});
  const ocHost = [bound, ok(), stopOk, ok(), listed({name: 'w-claude', created: 200.5, creation_receipt: 'rcpt-1'}), proc, ok()];
  add('native/opencode', 'opencode', clone(ocHost), oc(), {critical: true});
  add('native/opencode-busy', 'opencode', [bound, ok(), ok()], oc({describe: [described('opencode', {}, {switch_waiting_for: ['q']})]}));
  add('native/opencode-route', 'opencode', [bound, ok(), ok()], oc({read_opencode_route: [{ok: [OC, 'busy']}]}));
  add('native/opencode-unbound', 'opencode', [bound, ok(), ok()], oc({process_environment: [{raise: 'unbound'}]}));
  add('native/opencode-lineage', 'opencode', [bound, ok(), ok()], oc({accounts_program: [{raise: {accounts: 'no', code: 'x'}}]}));
  add('native/opencode-epoch', 'opencode', [bound, ok(), ok()], oc({accounts_program: [{ok: {logical_id: 'A'.repeat(64), epoch: 3}}]}));
  add('native/opencode-peer-refused', 'opencode', [bound, ok(), stopOk, ok(),
    listed({name: 'w-claude', created: 200.5, creation_receipt: 'rcpt-1'}), proc, ok()], oc({peer_matches: [{ok: false}]}));
  add('native/opencode-bad-id', 'opencode', [bound, ok(), stopOk, ok()], oc({carry: [{ok: [transfer, 'nope']}]}));
  add('native/carry-refused', 'claude', [bound, ok(), stopOk, ok(), ok()],
    {...pre('claude', {carry: [{raise: {accounts: 'not there', code: 'conversation_not_found'}}],
      switch_root_identity: [{ok: [1, 1]}, {ok: [2, 2]}, {ok: [1, 1]}, {ok: [2, 2]}, {ok: [1, 1]}, {ok: [1, 1]}]}),
      default_context: [{ok: 'c'.repeat(64)}], profile_launch_context: [{ok: null}]}, {critical: true});
  add('native/carry-uncertain', 'claude', [bound, ok(), stopOk, ok()],
    pre('claude', {carry: [{raise: {accounts: 'broke', code: 'carry_restore_failed'}}]}));
  add('native/roots-changed', 'claude', [bound, ok(), stopOk, ok(), ok()],
    {...pre('claude', {switch_root_identity: [{ok: [1, 1]}, {ok: [2, 2]}, {ok: [9, 9]}, {ok: [1, 1]}, {ok: [1, 1]}]}),
      profile_launch_context: [{ok: null}]});
  add('native/target-changed', 'claude', [bound, ok(), stopOk, ok(), ok()],
    {...pre('claude', {switch_profile_context: [{ok: {process_pid: 77, process_start: '123456'}}, {ok: {}},
      {raise: {http: 409, text: 'changed'}}, {ok: {}}], switch_root_identity: [{ok: [1, 1]}, {ok: [2, 2]}, {ok: [1, 1]},
      {ok: [2, 2]}, {ok: [1, 1]}, {ok: [1, 1]}]}), profile_launch_context: [{ok: null}]});
  add('native/start-context-changed', 'claude', [bound, ok(), stopOk, ok(), ok()],
    {...pre('claude', {switch_root_identity: [{ok: [1, 1]}, {ok: [2, 2]}, {ok: [1, 1]}, {ok: [2, 2]}, {ok: [2, 2]},
      {ok: [3, 3]}, {ok: [1, 1]}, {ok: [1, 1]}]}), profile_launch_context: [{ok: null}]});
  add('native/start-refused', 'claude', [bound, ok(), stopOk, refused()], pre('claude'));
  add('native/no-bound-capability', 'claude', [bound, ok(), ok()], pre('claude'),
    {args: {source: source({pty_capabilities: ['agent_relaunch_v1']})}});
  add('native/conversation-changed', 'claude', [bound, ok(), ok()],
    pre('claude', {describe: [described('claude', {session_id: 'other'})]}));
  add('native/guessed', 'claude', [bound, ok(), ok()],
    pre('claude', {describe: [described('claude', {identity_source: 'unique_cwd'})]}));
  add('native/foreground-changed', 'claude', [bound, ok(), ok()],
    pre('claude', {switch_profile_context: [{ok: {process_pid: 78, process_start: '123456'}}]}));
  add('native/settings-binding', 'claude', [bound, ok(), ok()], pre('claude'), {args: {settings_binding: {agent_pid: 1}}});
  add('native/stop-late', 'claude', [bound, ok(), {fail: 'unreachable'}, listed({name: 'w-claude', created: 101, pid: 4242})],
    pre('claude'));
  add('native/gemini-home', 'gemini', [bound, ok(), ok()], pre('gemini'), {args: {cwd: '/home/user'}});
  add('replace/native-no-in-place', 'claude', [], pre('claude'), {fn: 'replace_session',
    args: {source: source({pty_capabilities: []})}});
  add('replace/native-whole-session', 'claude', [bound, ok(), refused('no_shell'), ok()], pre('claude'), {fn: 'replace_session'});
  add('replace/native-opencode', 'opencode', clone(ocHost), oc(), {fn: 'replace_session'});
  // Python compares an int and a float by exact value: 2^53 + 1 is not the float 2^53, so the bound row is not the source.
  add('native/created-exact', 'claude', [listed({name: 'w-claude', created: rawNumber('9007199254740992.0'),
    creation_receipt: 'rcpt-1'}), ok(), stopOk, ok(), ok()], pre('claude'),
  {args: {source: source({created: rawNumber('9007199254740993')})}});
  return bases.flatMap((b) => mutations(b, r, 12, critical));
}

describe('g7b native switch vectors (Python server.py vs ocaml/g7b)', {skip}, () => {
  test('native: the Python\'s traces and outcomes are the committed vectors', () => {
    const [cases, expected] = reached(nativeCases(), python('native', nativeCases(), EXTENSION));
    check('native.json', cases, expected);
  });
});
