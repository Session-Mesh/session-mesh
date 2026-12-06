// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Gemini CLI's resume command, capability row and hook translation, read from the native port: the launch
// arguments probe (ocaml/launch), mesh-claude-wake (the capability matrix) and mesh-event (the hook relay).
// Options are `gemini --help` of 0.68.0. The settings merge is covered by ocaml/launch_helpers/test.
import assert from 'node:assert/strict';
import {describe, test} from 'node:test';
import {capabilityRow} from './helpers/native-agentcap.ts';
import {catalogue, resumeArgv} from './helpers/native-launch-args.ts';
import {relayed} from './helpers/native-mesh-event.ts';

const SID = '3f1d2c4b-5a6e-4f70-8a9b-0c1d2e3f4a5b';
const resume = (argv: string[]): unknown => resumeArgv('gemini', argv, SID);

describe('Gemini resume', () => {
  test('keeps the session and restriction options, drops pickers, prompt and worktree', () => {
    assert.deepEqual(resume(['gemini']), ['gemini', '--resume', SID]);
    assert.deepEqual(resume(['gemini', '-m', 'gemini-x', '--approval-mode', 'plan', '--sandbox', '--yolo', '-r', 'latest',
      '--session-id', 'abc', '-w', 'tree', '--include-directories', '/a', '/b', '-i', 'first prompt', 'query words']),
    ['gemini', '--resume', SID, '-m', 'gemini-x', '--approval-mode', 'plan', '--sandbox', '--yolo',
      '--include-directories', '/a', '/b']);
  });

  test('refuses rather than drop a restriction it cannot read; subcommands are not conversations', () => {
    assert.match((resume(['gemini', '--unknown', '--policy', '/p']) as {refused: string}).refused, /--policy/);
    assert.deepEqual(resume(['gemini', 'mcp', 'list']), ['gemini', '--resume', SID]);
  });

  test('node entry point and npx package are recognised', () => {
    assert.deepEqual(resume(['node', '/usr/lib/node_modules/@google/gemini-cli/bundle/gemini.js', '--yolo']),
      ['gemini', '--resume', SID, '--yolo']);
    assert.deepEqual(resume(['npx', '-y', '@google/gemini-cli@0.68.0', '--sandbox']), ['gemini', '--resume', SID, '--sandbox']);
  });

  test('capability row and launch vector', () => {
    assert.deepEqual({row: capabilityRow('gemini'), argv: catalogue().gemini},
      {row: {board_mcp: 'supported', history: 'supported', resume: 'supported', structured_output: 'unknown'}, argv: ['gemini']});
  });

  test('hook payloads become Mesh events; unrelated hooks and malformed values do not', async () => {
    const payloads: unknown[] = [{hook_event_name: 'BeforeAgent', session_id: 's1'}, {hook_event_name: 'AfterAgent', session_id: 's1'},
      {hook_event_name: 'Notification', notification_type: 'ToolPermission', session_id: 's1'},
      {hook_event_name: 'Notification', notification_type: 'Other'}, {hook_event_name: 'SessionStart'}, 'text', null,
      {hook_event_name: 'BeforeTool', session_id: 's1'}, {hook_event_name: 'AfterTool', session_id: 's1'}];
    const events = [];
    for (const payload of payloads) {
      const event = await relayed(['gemini'], JSON.stringify(payload));
      events.push(event ? [event.type, (event.detail as {session?: string}).session] : null);
    }
    assert.deepEqual(events, [['working', 's1'], ['done', 's1'], ['waiting_permission', 's1'], null, null, null, null,
      ['working', 's1'], ['working', 's1']]);   // a tool running is a turn running: never finished
  });
});
