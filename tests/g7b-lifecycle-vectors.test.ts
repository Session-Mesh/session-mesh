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
import {describe, test} from 'node:test';
import {type Case, check, clone, CTX, DEFAULT_CTX, FLOAT_ONE, listed, mutations, ok, python, reached, refused, rng, skip, source,
  UUID} from './g7b-vectors-lib.ts';

// ------------------------------------------------------------------- relaunch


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
  const boundDefault = {...DEFAULT_CTX, env: {HOME: '/default'}, unset: ['CLAUDE_CONFIG_DIR']};
  const defaultSwitch = {...clone(prep), restart_profile_context: [{ok: boundDefault}, {ok: boundDefault}],
    switch_root_identity: [{ok: [3, 4]}, {ok: [3, 4]}],
    default_launch_context: [{ok: boundDefault}], account_environment: [{ok: {CLAUDE_CONFIG_DIR: '/acc/work'}}]};
  inPlace('inplace/default-to-named', {switch: {target: 'work'}},
    {...clone(defaultSwitch), carry: [{ok: null}]}, [stopOk, ok()]);
  inPlace('inplace/default-to-named-undone', {switch: {target: 'work'}},
    {...clone(defaultSwitch), carry: [{raise: {accounts: 'not there', code: 'conversation_not_found'}}],
      default_context: [{ok: boundDefault.context_revision}]}, [stopOk, ok()]);
  inPlace('inplace/default-to-named-changed', {switch: {target: 'work'}},
    {...clone(defaultSwitch), default_launch_context: [{ok: {...boundDefault, context_revision: 'c'.repeat(64)}}]}, []);
  inPlace('inplace/default-to-named-recovery-root-changed', {switch: {target: 'work'}},
    {...clone(defaultSwitch), carry: [{raise: {accounts: 'not there', code: 'conversation_not_found'}}],
      switch_root_identity: [{ok: [3, 4]}, {ok: [3, 5]}],
      default_context: [{ok: boundDefault.context_revision}]}, [stopOk]);
  inPlace('inplace/named-to-default', {account: 'work', switch: {target: null}},
    {...clone(prep), default_launch_context: [{ok: boundDefault}], carry: [{ok: null}],
      switch_root_identity: [{ok: [3, 4]}, {ok: [3, 4]}], default_context: [{ok: boundDefault.context_revision}]}, [stopOk, ok()]);
  // replacement by a new session
  const standby = {name: 'w-claude-2', created: 150.25, pid: 5000, meta: {nonce: 'n-standby'}};
  const old = {name: 'w-claude', created: 100.5, pid: 4242};
  const replaceCase = (name: string, args: object, stubs: Record<string, unknown[]>, host: unknown[], extra: object = {}): Case =>
    ({name, fn: 'replace_with_new_session', args: {source: source({pty_capabilities: []}), cwd: '/w',
      command: 'claude --resume s1', agent: 'claude', known_agent: 'claude', account: null, ...args}, host, stubs, ...extra});
  const replace = (name: string, args: object, stubs: Record<string, unknown[]>, host: unknown[], extra: object = {}) =>
    bases.push(replaceCase(name, args, stubs, host, extra));
  const rprep = {...clone(prep), new_nonce: [{ok: 'n-standby'}], new_session: [{ok: 'w-claude-2'}]};
  const happy = [listed(old, standby), listed(old, standby), ok(), listed(old, standby), listed(standby), listed(standby), ok()];
  replace('replace/plain', {}, clone(rprep), clone(happy));
  replace('replace/default-context', {}, {...clone(rprep),
    restart_profile_context: [{ok: boundDefault}, {ok: boundDefault}],
    switch_root_identity: [{ok: [3, 4]}, {ok: [3, 4]}], default_context: [{ok: boundDefault.context_revision}]}, clone(happy));
  replace('replace/default-root-changed-after-stop', {}, {...clone(rprep),
    restart_profile_context: [{ok: boundDefault}, {ok: boundDefault}],
    switch_root_identity: [{ok: [3, 4]}, {ok: [3, 5]}], default_context: [{ok: boundDefault.context_revision}]}, clone(happy).slice(0, -1));
  replace('replace/default-to-named', {switch: {target: 'work'}}, {...clone(rprep), ...clone(defaultSwitch),
    carry: [{ok: null}]}, clone(happy));
  for (const changed of [false, true]) replace(`replace/default-to-named-recovery-${changed ? 'changed' : 'same'}`,
    {switch: {target: 'work'}}, {...clone(rprep), ...clone(defaultSwitch),
      carry: [{raise: {accounts: 'refused', code: 'conversation_not_found'}}],
      switch_root_identity: [{ok: [3, 4]}, {ok: [3, changed ? 5 : 4]}],
      new_session: [{ok: 'w-claude-2'}, {ok: 'w-claude-3'}]},
    [...happy.slice(0, 6), ok(), ...(changed ? [] : [listed({name: 'w-claude-3', created: 170})])]);
  replace('replace/wait', {}, clone(rprep), [listed(old, standby), listed(old, standby), ok(), listed(old, standby),
    listed(old, standby), listed(standby), listed(standby), ok()]);
  replace('replace/kill-refused', {}, clone(rprep), [listed(old, standby), listed(old, standby), refused(),
    listed(old, standby), ok()]);
  replace('replace/context', {account: 'work'}, {...clone(rprep), restart_profile_context: [{ok: CTX}],
    profile_launch_context: [{ok: null}], switch_root_identity: [{ok: [1, 2]}, {ok: [1, 2]}],
    switch_profile_context: [{ok: null}]}, clone(happy));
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
  const failedAcquire = (name: string, fail: string): Case => ({name, fn: 'fenced',
    inner: {stop: true, then: {ok: 'w-claude'}}, args: {source: source(), known_agent: 'claude', request_id: 'req-1'},
    host: [bound, {fail}], stubs: {new_fence_id: [{ok: 'f'.repeat(64)}], save_fence: [{ok: null}],
      forget_fence: [{ok: null}]}});
  return [
    ...bases.flatMap((b) => mutations(b, r, b.fn === 'settings_process_binding' ? 0 : 14)),
    replaceCase('replace/standby-creation-refused', {}, {...clone(rprep),
      new_session: [{raise: {http: 503, text: 'spawn failed'}}]}, []),
    failedAcquire('fence/acquire-not-sent', 'not_sent'),
    failedAcquire('fence/acquire-reply-lost', 'unreachable'),
  ];
}

// ------------------------------------------------------------------- new session, kill, organize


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
  // a default conversation known gone (missing from a listable root) restarts as a plain shell; otherwise refused
  const gone = (kind: string) => [{ok: [entry({agent: {type: kind, session_id: null}, default_context_revision: 'b'.repeat(64)}),
    'not found']}];
  for (const kind of ['claude', 'codex']) {
    page(`page/default-gone-${kind}`, {names: ['w']}, {...clone(one), restore_identity_on_disk: gone(kind),
      validate_default_restore: [{ok: null}], default_root_listable: [{ok: true}]},
    [listed(live({meta: {}})), listed(live()), listed(live())]);
  }
  page('page/default-root-unlistable', {names: ['w']}, {...clone(one), restore_identity_on_disk: gone('claude'),
    validate_default_restore: [{ok: null}], default_root_listable: [{ok: false}]}, []);
  page('page/default-identity-changed', {names: ['w']}, {...clone(one), restore_identity_on_disk: gone('codex'),
    validate_default_restore: [{raise: {http: 409, text: 'Default account context changed; resume refused'}}],
    default_root_listable: [{ok: true}]}, []);
  page('page/default-contested', {names: ['w']}, {...clone(one), restore_identity_on_disk:
    [{ok: [entry({agent: {type: 'claude', session_id: null}, default_context_revision: 'b'.repeat(64)}), 'contested']}],
    validate_default_restore: [{ok: null}], default_root_listable: [{ok: true}]}, []);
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
  // the session exists but its completion raised (an unreadable listing): the offer is held, no second shell
  steps('steps/held-after-crash', [[{names: ['w']}, 0], [{names: ['w']}, 1]],
    {lost_entry: [{ok: entry()}, {ok: entry()}], new_session: [{ok: 'w'}, {ok: 'w'}]}, [{reply: [null]}, listed(live())]);
  // the created session is listed without its birth date, or with a null one
  exact('exact/no-birth-date', exp, clone(xone), [listed(), listed({name: 'w', meta: {known_agent: 'claude', nonce: 'n-new'}})]);
  exact('exact/null-birth-date', exp, clone(xone), [listed(), listed(live({created: null})), listed(live({created: null}))]);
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
      if (section === 'relaunch') {
        const outcome = (name: string) => expected[cases.findIndex(c => c.name === name)];
        const started = (name: string) => outcome(name).trace.find((row: any[]) => row[0] === 'host' && row[1].op === 'start_if')[1];
        for (const prefix of ['inplace', 'replace']) {
          const target = started(`${prefix}/default-to-named`);
          assert.match(target.command, /\/acc\/work/);
          assert.doesNotMatch(target.command, /ctx:default/);
          assert.equal(outcome(`${prefix}/default-to-named`).result.ok, prefix === 'inplace' ? 'w-claude' : 'w-claude-2');
        }
        assert.match(started('inplace/default-to-named-undone').command, /ctx:default/);
        assert.equal(started('inplace/default-to-named-undone').meta.account, null);
        const refusedRecovery = outcome('inplace/default-to-named-recovery-root-changed');
        assert.ok(refusedRecovery.result.error, JSON.stringify(refusedRecovery.result));
        assert.ok(!refusedRecovery.trace.some((row: any[]) => row[0] === 'host' && row[1].op === 'start_if'));
        for (const changed of [false, true]) {
          const recovery = outcome(`replace/default-to-named-recovery-${changed ? 'changed' : 'same'}`);
          assert.ok(recovery.result.error, JSON.stringify(recovery.result));
          assert.equal(recovery.trace.filter((row: any[]) => row[0] === 'new_session').length, changed ? 1 : 2);
        }
        assert.match(started('inplace/named-to-default').command, /ctx:default/);
        assert.equal(outcome('inplace/default-to-named-changed').trace.some((row: any[]) => row[0] === 'host'), false);
        const replacement = outcome('replace/default-context');
        assert.equal(replacement.result.ok, 'w-claude-2');
        assert.equal(replacement.trace.find((row: any[]) => row[0] === 'new_session')[1].default_context_revision,
          DEFAULT_CTX.context_revision);
        assert.match(started('replace/default-context').command, /ctx:default/);
        const changed = outcome('replace/default-root-changed-after-stop');
        assert.ok(!changed.trace.some((row: any[]) => row[0] === 'host' && row[1].op === 'start_if'));
        assert.ok(changed.result.error, JSON.stringify(changed.result));
      }
      check(`${section}.json`, cases, expected);
    });
  }
});
