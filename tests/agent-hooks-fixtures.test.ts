// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Agent hook payloads: fixtures captured from a throwaway claude 2.1.288 and codex 0.160.0
// (tests/fixtures/agent-hooks/). These pin the fields the event API relies on. They read the recorded
// payloads only: they do not watch the live agents, so re-capture the fixtures after an upgrade and let
// a changed field fail here.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {describe, test} from 'node:test';

const ROOT = path.join(import.meta.dirname, 'fixtures', 'agent-hooks');

// fixture -> [hook_event_name, fields that must be present]
const CLAUDE: Record<string, [string, string[]]> = {
  'session-start': ['SessionStart', ['session_id', 'cwd', 'source', 'model', 'transcript_path']],
  'session-start-print': ['SessionStart', ['session_id', 'cwd', 'source']],
  'session-end': ['SessionEnd', ['session_id', 'cwd', 'reason']],
  'user-prompt-submit': ['UserPromptSubmit', ['session_id', 'cwd', 'prompt', 'prompt_id', 'permission_mode']],
  'pre-tool-use-bash': ['PreToolUse', ['session_id', 'cwd', 'tool_name', 'tool_input', 'tool_use_id']],
  'pre-tool-use-question': ['PreToolUse', ['session_id', 'tool_name', 'tool_input']],
  'pre-tool-use-in-subagent': ['PreToolUse', ['session_id', 'tool_name', 'agent_id', 'agent_type']],
  'permission-request-bash': ['PermissionRequest', ['session_id', 'cwd', 'tool_name', 'tool_input']],
  'permission-request-question': ['PermissionRequest', ['session_id', 'cwd', 'tool_name', 'tool_input']],
  'post-tool-use-question': ['PostToolUse', ['session_id', 'tool_name', 'tool_input', 'tool_response']],
  'notification-permission': ['Notification', ['session_id', 'cwd', 'message', 'notification_type']],
  'notification-idle': ['Notification', ['session_id', 'cwd', 'message', 'notification_type']],
  'stop': ['Stop', ['session_id', 'cwd', 'last_assistant_message', 'background_tasks', 'stop_hook_active']],
  'stop-background-task': ['Stop', ['session_id', 'background_tasks', 'last_assistant_message']],
  'subagent-start': ['SubagentStart', ['session_id', 'agent_id', 'agent_type']],
  'subagent-stop': ['SubagentStop', ['session_id', 'agent_id', 'agent_type', 'last_assistant_message']],
  'subagent-stop-internal': ['SubagentStop', ['session_id', 'agent_id', 'agent_type']],
  'stop-failure': ['StopFailure', ['session_id', 'cwd', 'error', 'last_assistant_message']],
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Payload = Record<string, any>;

function claude(name: string): Payload {
  return JSON.parse(fs.readFileSync(path.join(ROOT, 'claude', `${name}.json`), 'utf8'));
}

function jsonFiles(dir: string): string[] {
  return fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? jsonFiles(full) : entry.name.endsWith('.json') ? [full] : [];
  });
}

describe('claude event name and fields', () => {
  for (const name of Object.keys(CLAUDE).sort()) {
    test(name, () => {
      const [event, fields] = CLAUDE[name];
      const payload = claude(name);
      assert.equal(payload.hook_event_name, event);
      const missing = fields.filter(field => !(field in payload));
      assert.deepEqual(missing, []);
    });
  }
});

test('every claude fixture is covered', () => {
  const stems = fs.readdirSync(path.join(ROOT, 'claude')).filter(f => f.endsWith('.json')).map(f => f.slice(0, -5));
  assert.deepEqual(stems.sort(), Object.keys(CLAUDE).sort());
});

test('notification subtypes and messages', () => {
  assert.equal(claude('notification-permission').notification_type, 'permission_prompt');
  assert.equal(claude('notification-permission').message, 'Claude needs your permission');
  assert.equal(claude('notification-idle').notification_type, 'idle_prompt');
  assert.equal(claude('notification-idle').message, 'Claude is waiting for your input');
});

test('the question dialog is told apart by tool name, not by notification', () => {
  // AskUserQuestion also raises a permission_prompt Notification: only PermissionRequest.tool_name differs.
  assert.equal(claude('permission-request-question').tool_name, 'AskUserQuestion');
  const questions = claude('permission-request-question').tool_input.questions;
  assert.ok(questions[0].question);
  assert.ok(questions[0].options.map((o: Payload) => o.label).length > 0);
  assert.equal(claude('permission-request-bash').tool_name, 'Bash');
  assert.ok(claude('permission-request-bash').tool_input.command);
});

test('stop reports background work', () => {
  assert.deepEqual(claude('stop').background_tasks, []);
  const tasks = claude('stop-background-task').background_tasks;
  assert.ok(tasks.length > 0);
  for (const key of ['id', 'type', 'status']) assert.ok(key in tasks[0]);
  assert.equal(tasks[0].status, 'running');
});

test('subagent events carry an agent id the main agent events do not', () => {
  assert.ok('agent_id' in claude('pre-tool-use-in-subagent'));
  assert.ok(!('agent_id' in claude('pre-tool-use-bash')));
  assert.ok(!('agent_id' in claude('stop')));
  assert.equal(claude('subagent-stop-internal').agent_type, '');
});

test('stop failure names its error', () => {
  assert.equal(claude('stop-failure').error, 'model_not_found');
});

test('session end reason is present', () => {
  assert.equal(typeof claude('session-end').reason, 'string');
});

describe('codex notify payload', () => {
  for (const name of ['notify-agent-turn-complete-exec', 'notify-agent-turn-complete-tui']) {
    test(name, () => {
      const fx = JSON.parse(fs.readFileSync(path.join(ROOT, 'codex', `${name}.json`), 'utf8'));
      const payload = fx.payload;
      assert.equal(payload.type, 'agent-turn-complete');
      for (const key of ['thread-id', 'turn-id', 'cwd', 'client', 'input-messages', 'last-assistant-message'])
        assert.ok(key in payload, key);
      assert.ok(Array.isArray(payload['input-messages']));
      assert.ok(!('session_id' in payload)); // codex calls it thread-id
    });
  }
});

test('fixtures hold no real paths', () => {
  for (const file of jsonFiles(ROOT)) {
    const text = fs.readFileSync(file, 'utf8');
    // Only the /home/USER template may appear: no real home directory or per-uid temp dir.
    assert.ok(!/\/(?:home|Users)\/(?!USER\b)/.test(text) && !text.includes('claude-1000'), file);
  }
});
