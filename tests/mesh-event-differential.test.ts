// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The native mesh-event against bin/mesh-event: for every agent's hooks (the committed fixtures and
// generated payloads), malformed input, tokens, ports and stub-server behaviours, both programs must
// leave the same standard output and error, the same exit status (always 0) and send the same
// request (the clock apart: `at` is checked to be a plausible time, then masked).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {after, before, describe, test} from 'node:test';
import {
  cleanEnv, implementations, REPO, run, startStub, type Implementation, type Result, type Seen, type Stub,
} from './helpers/cli-differential.ts';
import {nativeProbe} from './native-probe.ts';

const [PYTHON, NATIVE] = implementations('mesh-event', nativeProbe('MESH_EVENT_CMD')) as [Implementation, Implementation];
const FIXTURES = path.join(REPO, 'tests', 'fixtures', 'agent-hooks');
const TOKEN = 'ms1.alpha.' + '0'.repeat(32) + '.' + '0'.repeat(64);

let stub: Stub;
before(async () => { stub = await startStub(); });
after(async () => {
  await stub.close();
  console.log(`mesh-event: ${compared} invocations compared with the script, 0 differ`);
});
let compared = 0;

type Case = {args: string[]; input?: string | Buffer; env?: NodeJS.ProcessEnv; reply?: Stub['reply']};

type Observed = {result: Pick<Result, 'status' | 'stdout' | 'stderr'>; seen: Seen[]; ms: number};

function mask(seen: Seen[], started: number, ended: number): Seen[] {
  return seen.map(request => {
    const at = /"at":([0-9.eE+-]+)/.exec(request.body);
    if (at) {
      const millis = Number(at[1]) * 1000;
      assert.ok(millis >= started - 5 && millis <= ended + 5, `at ${at[1]} is not now`);
    }
    return {...request, body: request.body.replace(/"at":[0-9.eE+-]+/, '"at":AT')};
  });
}

async function observe(impl: Implementation, one: Case): Promise<Observed> {
  stub.seen.length = 0;
  stub.reply = one.reply ?? {status: 200, body: '{}'};
  const env = cleanEnv({MESH_SESSION_TOKEN: TOKEN, MESH_PORT: String(stub.port), ...one.env});
  for (const key of Object.keys(env)) if (env[key] === undefined) delete env[key];
  const started = Date.now();
  const result = await run(impl, one.args, {env, input: one.input});
  // Python 3.13 and later word the error of an unhashable key differently (debug output only).
  result.stderr = result.stderr.replace(/cannot use '(\w+)' as a dict key \((unhashable type: '\w+')\)/, '$2');
  const ended = Date.now();
  return {result: {status: result.status, stdout: result.stdout, stderr: result.stderr}, seen: mask(stub.seen, started, ended), ms: result.ms};
}

async function same(one: Case, label: string): Promise<Observed> {
  compared++;
  const python = await observe(PYTHON, one);
  const native = await observe(NATIVE, one);
  assert.deepEqual(native.result, python.result, `${label}: output`);
  assert.deepEqual(native.seen, python.seen, `${label}: request`);
  return python;
}

function readJson(file: string): unknown { return JSON.parse(fs.readFileSync(file, 'utf8')); }

describe('mesh-event against the Python script', () => {
  test('every committed Claude and Codex hook fixture', async () => {
    let sent = 0;
    for (const name of fs.readdirSync(path.join(FIXTURES, 'claude'))) {
      const input = fs.readFileSync(path.join(FIXTURES, 'claude', name));
      sent += (await same({args: ['claude'], input}, `claude/${name}`)).seen.length;
    }
    for (const name of fs.readdirSync(path.join(FIXTURES, 'codex'))) {
      const payload = (readJson(path.join(FIXTURES, 'codex', name)) as {payload: unknown}).payload;
      sent += (await same({args: ['codex', JSON.stringify(payload)]}, `codex/${name}`)).seen.length;
    }
    assert.ok(sent >= 8, `only ${sent} events sent`);
  });

  test('the complete posted event excludes private hook text', async () => {
    const claude = await same({args: ['claude'], input: JSON.stringify({
      hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'toolu_privacy',
      tool_input: {command: 'PRIVATE_TOOL_INPUT'},
    })}, 'Claude private tool input');
    const codex = await same({args: ['codex', JSON.stringify({
      type: 'agent-turn-complete', 'thread-id': 'privacy-thread',
      'input-messages': ['PRIVATE_PROMPT'], 'last-assistant-message': 'PRIVATE_REPLY',
    })]}, 'Codex private turn text');
    for (const {seen} of [claude, codex]) {
      assert.equal(seen.length, 1);
      assert.doesNotMatch(seen[0]!.body, /PRIVATE_(TOOL_INPUT|PROMPT|REPLY)/);
    }
  });

  test('the table of each agent, hook by hook', async () => {
    const uuid = '0123abcd-4567-89ab-cdef-0123456789ab';
    const cases: Case[] = [];
    for (const hook of ['UserPromptSubmit', 'PreToolUse', 'PermissionRequest', 'PostToolUse', 'Stop', 'StopFailure', 'Notification', 'x']) {
      for (const tool of [undefined, 'Bash', 'AskUserQuestion']) {
        for (const extra of [{}, {background_tasks: []}, {background_tasks: [1]}, {agent_id: 'a'}, {error: 'boom'}]) {
          cases.push({args: ['claude'], input: JSON.stringify({hook_event_name: hook, tool_name: tool, tool_use_id: 'toolu_1', prompt_id: 'p1',
            session_id: uuid, ...extra})});
        }
      }
    }
    for (const type of ['agent-turn-complete', 'other', 1]) {
      cases.push({args: ['codex', JSON.stringify({type, 'thread-id': 'T', 'turn-id': 'U'})]});
      cases.push({args: ['codex', 'ignored', JSON.stringify({type, 'turn-id': 5})]});
    }
    for (const hook of ['BeforeAgent', 'BeforeTool', 'AfterTool', 'AfterAgent', 'Notification', 'SessionStart', ['x'], {a: 1}, 5, null]) {
      for (const notification_type of [undefined, 'ToolPermission', 'Other']) {
        cases.push({args: ['gemini'], input: JSON.stringify({hook_event_name: hook, notification_type, session_id: 'G1', tool_name: 'run'})});
      }
    }
    for (const hook of ['PreInvocation', 'Stop', 'PreToolCall', 'x']) {
      for (const payload of [{}, {fullyIdle: true}, {fullyIdle: 1}, {terminationReason: 'error'}, {conversationId: 'conv-1234567', fullyIdle: true},
        {conversationId: 'bad id', fullyIdle: true}, {conversationId: 'a'.repeat(65), fullyIdle: true}, {conversationId: 'abcdefg', fullyIdle: true}]) {
        cases.push({args: ['agy', hook], input: JSON.stringify(payload)});
      }
    }
    for (const hook of ['userPromptSubmitted', 'postToolUse', 'postToolUseFailure', 'notification', 'agentStop', 'errorOccurred', 'preToolUse']) {
      for (const payload of [{}, {agentId: 'a'}, {notification_type: 'permission_prompt'}, {notification_type: 'elicitation_dialog'},
        {notification_type: ['x']}, {recoverable: false}, {recoverable: 0}, {timestamp: 1790000000123, sessionId: uuid, toolName: 'edit'},
        {timestamp: true}, {timestamp: 1.5}, {timestamp: -5}, {sessionId: 'nope'}]) {
        cases.push({args: ['copilot', hook], input: JSON.stringify(payload)});
      }
      cases.push({args: ['copilot', hook], input: '{"timestamp": 123456789012345678901234567890}'});
      cases.push({args: ['copilot', hook], input: '{"timestamp": -0, "recoverable": false}'});
    }
    for (const hook of ['notification', 'pre_agent', 'pre_tool', 'post_tool', 'session_start', 'other']) {
      for (const payload of [{}, {parent_session_id: 'p'}, {parent_session_id: ''}, {parent_session_id: 0}, {parent_session_id: []}, {parent_session_id: [0]},
        {parent_session_id: false}, {parent_session_id: null}, {notification_type: 'approval_requested'}, {notification_type: 'question_asked'},
        {notification_type: 'turn_completed'}, {notification_type: 'turn_failed'}, {notification_type: {}}, {session_id: uuid, tool_name: 'x'}]) {
        cases.push({args: ['vibe'], input: JSON.stringify({hook_event_name: hook, ...payload})});
      }
      cases.push({args: ['vibe'], input: `{"hook_event_name": "${hook}", "parent_session_id": 0.0}`});
    }
    for (const [index, one] of cases.entries()) await same(one, `table #${index} ${JSON.stringify(one.args)} ${one.input}`);
  });

  test('bounded text: code points, bytes, ties and identifiers', async () => {
    const long = (symbol: string, n: number) => symbol.repeat(n);
    const claude = (fields: object) => ({args: ['claude'], input: JSON.stringify({hook_event_name: 'PreToolUse', ...fields})});
    const cases: Case[] = [
      claude({tool_name: long('😀', 300), tool_use_id: long('😀', 300)}),
      claude({tool_name: long('é', 300), tool_use_id: long('日', 300)}),
      claude({tool_name: long('日', 300), tool_use_id: long('日', 300)}),
      claude({tool_name: long('a', 300), tool_use_id: long('a', 255)}),
      claude({tool_name: 'x"\\\n\t\u0001\u007f', tool_use_id: long('\u0001', 256)}),
      claude({tool_name: long('"', 256), tool_use_id: long('\n', 256)}),
      {args: ['claude'], input: JSON.stringify({hook_event_name: 'StopFailure', tool_name: long('日', 256), tool_use_id: long('日', 256),
        error: long('日', 256), session_id: '0123abcd-4567-89ab-cdef-0123456789ab', prompt_id: 'p'})},
      {args: ['gemini'], input: JSON.stringify({hook_event_name: 'AfterAgent', session_id: long('😀', 300), tool_name: long('😀', 300)})},
      {args: ['gemini'], input: JSON.stringify({hook_event_name: 'AfterAgent', session_id: '', tool_name: ''})},
      {args: ['copilot', 'agentStop'], input: JSON.stringify({toolName: long('😀', 300)})},
      {args: ['codex', JSON.stringify({type: 'agent-turn-complete', 'thread-id': long('😀', 300), 'turn-id': 't'})]},
    ];
    for (const n of [40, 44, 45, 46, 47, 53, 54, 55, 56, 57, 63, 64, 65]) {
      cases.push({args: ['claude'], input: JSON.stringify({hook_event_name: 'UserPromptSubmit', prompt_id: long('é', n)})});
      cases.push({args: ['claude'], input: JSON.stringify({hook_event_name: 'UserPromptSubmit', prompt_id: long('😀', n)})});
      cases.push({args: ['claude'], input: JSON.stringify({hook_event_name: 'PostToolUse', tool_use_id: 'a'.repeat(n)})});
    }
    for (const [index, one] of cases.entries()) await same(one, `bounded #${index}`);
  });

  test('malformed, hostile and unusual input', async () => {
    const valid = JSON.stringify({hook_event_name: 'UserPromptSubmit', prompt_id: 'p'});
    const nested = (depth: number) => `{"hook_event_name":"UserPromptSubmit","prompt_id":"p","x":${'['.repeat(depth)}${']'.repeat(depth)}}`;
    const inputs: Array<string | Buffer> = [
      '', ' ', 'null', '[]', '"x"', '1', 'true', '{', '{}', valid + 'x', valid + '\n', '\n\t ' + valid, '\f' + valid,
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(valid)]),
      Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(valid, 'utf16le')]),
      Buffer.from(valid, 'utf16le'),
      Buffer.concat([Buffer.from(valid.slice(0, -2)), Buffer.from([0xff]), Buffer.from(valid.slice(-2))]),
      valid.replace('"p"', '"\\ud83d\\ude00"'),
      valid.replace('"p"', '"a\u0001b"'), valid.replace('}', ', "z": NaN}'), valid.replace('}', ', "z": Infinity}'),
      valid.replace('}', ', "z": 1 /* c */}'), valid.replace('{', '{a:1,'), valid.replace('{', '{"hook_event_name": "x", '),
      '{"hook_event_name":"UserPromptSubmit","hook_event_name":"PostToolUse","tool_use_id":"t","prompt_id":"p"}',
      nested(10), nested(100), nested(127), nested(128), nested(129), nested(900),
      valid.replace('}', `, "pad": "${'a'.repeat(1024 * 1024 - valid.length - 20)}"}`),
      valid.replace('}', `, "pad": "${'a'.repeat(1024 * 1024)}"}`),
      Buffer.alloc(2 * 1024 * 1024, 0x20),
    ];
    for (const [index, input] of inputs.entries()) {
      const agents = input.length > 10000 ? [['claude'], ['agy', 'Stop']] : [['claude'], ['agy', 'PreInvocation'], ['agy', 'Stop'], ['gemini'], ['vibe'], ['copilot', 'agentStop']];
      for (const agent of agents) {
        await same({args: agent, input}, `input #${index} ${agent.join(' ')}`);
      }
    }
    for (const argument of ['', ' ', '{', 'null', '[]', '{"type":"agent-turn-complete"}\n', '﻿{"type":"agent-turn-complete"}', '{"type":"agent-turn-complete","a":NaN}',
      '{"type":"agent-turn-complete","type":"x"}']) {
      await same({args: ['codex', argument]}, `codex argument ${JSON.stringify(argument)}`);
    }
  });

  test('command lines it does not know, tokens and environment', async () => {
    const input = JSON.stringify({hook_event_name: 'UserPromptSubmit', prompt_id: 'p'});
    for (const args of [[], ['claude', 'x'], ['gemini', 'x'], ['agy'], ['agy', 'Stop', 'x'], ['copilot'], ['copilot', 'agentStop', 'x'], ['vibe', 'x'],
      ['codex'], ['codex', 'a', 'b', '{"type":"agent-turn-complete"}'], ['nothing'], ['']]) {
      await same({args, input}, `args ${JSON.stringify(args)}`);
    }
    for (const token of [undefined, '', '   ', '\t\n', ' tok ', ' tok ', 'tok\u0085', 'to\nk', 'to\rk', 'to k', 'to\u0001k', 'to\u007fk', 'tök', 'to\u00ffk', '日', 'a'.repeat(500)]) {
      for (const args of [['claude'], ['agy', 'Stop']]) {
        await same({args, input, env: {MESH_SESSION_TOKEN: token}}, `token ${JSON.stringify(token)} ${args.join(' ')}`);
      }
    }
    const port = String(stub.port);
    for (const value of ['', undefined, 'abc', '0', '65536', '-1', '+1', '1_0', '123456', ' 1', '1 ', '１２', '0x10', '7690@x', '1e3', port + '0']) {
      for (const debug of [undefined, '1', '0', 'true']) {
        await same({args: ['claude'], input, env: {MESH_PORT: value, MESH_EVENT_DEBUG: debug}}, `port ${JSON.stringify(value)} debug ${debug}`);
      }
    }
    const unavailable = await same({args: ['claude'], input, env: {MESH_PORT: '1'}}, 'nothing listens');
    assert.deepEqual(unavailable.result, {status: 0, stdout: '', stderr: ''});
    await same({args: ['claude'], input, env: {MESH_PORT: '1', MESH_EVENT_DEBUG: '1'}}, 'nothing listens, debug');
    await same({args: ['gemini'], input: '{', env: {MESH_EVENT_DEBUG: '1'}}, 'debug, no event');
    await same({args: ['gemini'], input: '{"hook_event_name":["x"]}', env: {MESH_EVENT_DEBUG: '1'}}, 'debug, unhashable list');
    await same({args: ['gemini'], input: '{"hook_event_name":{"x":1}}', env: {MESH_EVENT_DEBUG: '1'}}, 'debug, unhashable dict');
    await same({args: ['vibe'], input: '{"hook_event_name":"notification","notification_type":[1]}', env: {MESH_EVENT_DEBUG: '1'}}, 'debug, vibe');
  });

  test('stub-server behaviours: errors, redirections, silence', async () => {
    const input = JSON.stringify({hook_event_name: 'UserPromptSubmit', prompt_id: 'p'});
    const replies: Array<Stub['reply']> = [{status: 200, body: ''}, {status: 401, body: 'no'}, {status: 500, body: 'boom'},
      {status: 302, headers: {location: 'http://127.0.0.1:1/x'}}, {status: 307, headers: {location: '/other'}}, {destroy: true},
      {status: 200, body: 'x'.repeat(2 * 1024 * 1024)}];
    for (const reply of replies) {
      for (const debug of [undefined, '1']) {
        const one = await same({args: ['claude'], input, reply, env: {MESH_EVENT_DEBUG: debug}}, `reply ${JSON.stringify(reply).slice(0, 80)}`);
        assert.equal(one.seen.length, 1);
        assert.equal(one.seen[0]!.method, 'POST');
        assert.equal(one.seen[0]!.url, '/api/event');
        assert.equal(one.seen[0]!.authorization, `MeshSession ${TOKEN}`);
        assert.equal(one.seen[0]!.contentType, 'application/json');
      }
    }
    const slow = {args: ['claude'], input, reply: {status: 200, body: '{}', delayMs: 8000}};
    const python = await observe(PYTHON, slow);
    const native = await observe(NATIVE, slow);
    assert.deepEqual(native.result, python.result);
    for (const one of [python, native]) {
      assert.equal(one.seen.length, 1, 'the stalled server received the event');
      assert.ok(one.ms >= 1500 && one.ms < 6500, `a silent mesh ends the run near 1.9 s, took ${one.ms} ms`);
    }
  });
  // Where the native program deliberately differs (ocaml/README.md, "mesh-event"): it reads input
  // with the shared bounded decoder.
  test('documented differences: a lone surrogate is read as U+FFFD, nesting stops at 990 levels', async () => {
    const lone = await observe(NATIVE, {args: ['claude'], input: '{"hook_event_name":"UserPromptSubmit","prompt_id":"\\ud800"}'});
    assert.equal(lone.seen.length, 1);
    assert.match(lone.seen[0]!.body, /"id":"UserPromptSubmit:\\ufffd"/);
    const deep = await observe(NATIVE, {args: ['claude'],
      input: `{"hook_event_name":"UserPromptSubmit","prompt_id":"p","x":${'['.repeat(1500)}${']'.repeat(1500)}}`});
    assert.equal(deep.seen.length, 0);
    assert.equal(deep.result.status, 0);
  });

});
