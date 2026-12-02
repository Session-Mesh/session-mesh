// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// A History corpus under one HOME, every agent the index reads: Claude, Codex (with a state database of
// thread titles), Pi, Gemini (the user's and the one in Mesh's private home), Copilot, Antigravity, Vibe and
// OpenCode (a SQLite store with a 1.x and a 2.x conversation). Every file has a fixed modification time, so two
// builds under the same path give the same index. Used by tests/web-front-history-differential.test.ts.
import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';

export const SID = '0a1b2c3d-1111-2222-3333-444455556666';
export const SID2 = '0a1b2c3d-1111-2222-3333-444455557777';
export const SID_OLD = '0a1b2c3d-1111-2222-3333-444455558888';
export const CODEX_SID = '019a0000-aaaa-bbbb-cccc-ddddeeeeffff';
export const CODEX_SUB = '019a0000-aaaa-bbbb-cccc-000000000001';
export const PI_SID = '5d3a1c52-0c3e-4f7e-9b61-3a7d8c0f1e22';
export const GEM_USER = 'c0ffee00-1111-4222-8333-444455556666';
export const GEM_MESH = 'c0ffee00-1111-4222-8333-777788889999';
export const COPILOT = '6e4b2d63-1d4f-4a8f-8c72-4b8e9d1a2f33';
export const AGY = 'agy-conv-0001-aaaa';
export const VIBE = 'vibe-session-0001';
export const OC_V1 = 'ses_v1root00001';
export const OC_V2 = 'ses_v2aaaaaaaa1';

export const T0 = new Date('2026-10-01T12:00:00Z');
const OLD_MS = 1_759_000_000_000;   // an OpenCode time, long settled

/** Where the agents' data is, under HOME: the variables both servers get. */
export function corpusEnv(home: string): NodeJS.ProcessEnv {
  const at = (...p: string[]): string => path.join(home, ...p);
  return {TZ: 'UTC', XDG_DATA_HOME: at('data'), PI_CODING_AGENT_DIR: at('pi'), COPILOT_HOME: at('.copilot'),
    VIBE_HOME: at('.vibe'), GEMINI_CLI_HOME: home, OPENCODE_DB: at('data', 'opencode', 'opencode.db')};
}

export const jl = (rows: unknown[]): string => rows.map((r) => (typeof r === 'string' ? r : JSON.stringify(r)) + '\n').join('');

export function put(file: string, contents: string | Buffer, when = T0): void {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, contents);
  fs.utimesSync(file, when, when);
}

function sqlite(file: string, sql: string, rows: [string, unknown[]][] = []): void {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  const db = new DatabaseSync(file);
  db.exec(sql);
  for (const [statement, values] of rows) db.prepare(statement).run(...(values as never[]));
  db.close();
  fs.utimesSync(file, T0, T0);
}

function claudeLines(cwd: string): unknown[] {
  return [
    {type: 'user', timestamp: '2026-10-01T10:00:00Z', cwd, gitBranch: 'main', version: '2.0', message: {content: 'hello there, find the needle'}},
    {type: 'assistant', timestamp: '2026-10-01T10:00:05Z', message: {id: 'm1', model: 'claude-x', content: [{type: 'text', text: 'hi'}], usage: {input_tokens: 3, output_tokens: 4}}},
    {type: 'assistant', timestamp: '2026-10-01T10:00:06Z', message: {id: 'm1', model: 'claude-x', content: [{type: 'text', text: 'hi again'}], usage: {input_tokens: 3, output_tokens: 9, cache_read_input_tokens: 2}}},
    {type: 'assistant', timestamp: '2026-10-01T10:00:07Z', message: {id: 'm2', model: '<synthetic>', content: 'plain', usage: {input_tokens: 1, server_tool_use: {web_search_requests: 2, web_fetch_requests: 1}}}},
    {type: 'user', timestamp: '2026-10-01T10:01:00Z', toolUseResult: {x: 1}, message: {content: [{type: 'tool_result'}]}},
    {type: 'user', timestamp: '2026-10-01T10:01:01Z', message: {content: '<command-name>/x</command-name>'}},
    {type: 'user', timestamp: '2026-10-01T10:02:00Z', gitBranch: 'feat', message: {content: [{type: 'text', text: '  second\n prompt ünï  '}, {type: 'image'}]}},
    {type: 'user', isCompactSummary: true, message: {content: 'This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n  Recap body'}},
    {type: 'ai-title', aiTitle: ' A title '},
    {type: 'custom-title', customTitle: ' My name '},
    '{not json',
    {type: 'user', timestamp: 'not a date', message: {content: 'after bad shape'}},
  ];
}

/** The corpus under `home`; `cwd` is the folder the conversations ran in. */
export function buildCorpus(home: string): void {
  const at = (...p: string[]): string => path.join(home, ...p);
  const cwd = at('work');
  fs.mkdirSync(cwd, {recursive: true});
  const project = at('.claude', 'projects', '-x');
  put(path.join(project, `${SID}.jsonl`), jl(claudeLines(cwd)) + '{"type":"user","message":{"content":"unfinished');
  put(path.join(project, SID, 'subagents', 'agent-1.jsonl'), jl([{type: 'user', message: {content: 'sub'}}]));
  put(path.join(project, `${SID2}.jsonl`), jl([{type: 'assistant', message: {id: 'a', content: 'no user prompt'}}]));
  put(path.join(project, `${SID_OLD}.jsonl`), jl([
    {type: 'user', timestamp: '2026-09-01T10:00:00Z', cwd, message: {content: 'an old conversation to delete'}},
    {type: 'assistant', timestamp: '2026-09-01T10:00:01Z', message: {id: 'o1', model: 'claude-x', content: 'gone soon'}},
  ]));
  put(at('.codex', 'sessions', '2026', '10', '01', `rollout-2026-10-01T10-00-00-${CODEX_SID}.jsonl`), jl([
    {type: 'session_meta', timestamp: '2026-10-01T10:00:00Z', payload: {id: CODEX_SID, cwd, cli_version: '0.1', source: 'cli', git: {branch: 'dev'}}},
    {type: 'turn_context', payload: {model: 'gpt-x', cwd}},
    {type: 'event_msg', timestamp: '2026-10-01T10:00:01Z', payload: {type: 'user_message', message: 'codex prompt'}},
    {type: 'response_item', payload: {type: 'message', role: 'assistant', content: [{type: 'output_text', text: 'answer with the needle'}]}},
    {type: 'event_msg', timestamp: '2026-10-01T10:00:09Z', payload: {type: 'agent_message', message: 'answer with the needle'}},
    {type: 'event_msg', payload: {type: 'token_count', info: {total_token_usage: {input_tokens: 10, cached_input_tokens: 4, output_tokens: 6}}}},
  ]));
  put(at('.codex', 'sessions', '2026', '10', '01', `rollout-2026-10-01T10-00-01-${CODEX_SUB}.jsonl`), jl([
    {type: 'session_meta', payload: {id: CODEX_SUB, cwd, source: {subagent: 'x'}}},
    {type: 'event_msg', payload: {type: 'user_message', message: 'sub agent'}},
  ]));
  sqlite(at('.codex', 'state_5.sqlite'), 'CREATE TABLE threads (id, title);', [
    ['INSERT INTO threads VALUES (?,?)', [CODEX_SID, 'A codex   title from its thread']],
  ]);
  put(at('pi', 'sessions', 'a', 'one.jsonl'), jl([
    {type: 'session', version: 3, id: PI_SID, cwd, timestamp: '2026-10-01T09:00:00Z'},
    {type: 'session_info', name: '  Pi   session '},
    {type: 'message', timestamp: '2026-10-01T09:00:01Z', message: {role: 'user', content: [{type: 'text', text: 'pi prompt'}, {type: 'toolCall'}]}},
    {type: 'message', timestamp: '2026-10-01T09:00:02Z', message: {role: 'assistant', model: 'pi-m', content: [{type: 'text', text: 'pi answer'}]}},
  ]));
  put(at('.gemini', 'tmp', 'h1', 'chats', 'session-1.jsonl'), jl([
    {sessionId: GEM_USER, startTime: '2026-10-01T08:00:00Z', lastUpdated: '2026-10-01T08:30:00Z', kind: 'main'},
    {id: 'g1', type: 'user', timestamp: '2026-10-01T08:00:01Z', content: [{text: 'gem prompt'}]},
    {id: 'g2', type: 'gemini', timestamp: '2026-10-01T08:00:02Z', model: 'gem-m', content: 'gem answer', tokens: {input: 10, cached: 3, output: 2, thoughts: 1}},
    {$set: {summary: 'Gem summary', lastUpdated: '2026-10-01T08:31:00Z'}},
  ]));
  put(at('.gemini', 'tmp', 'h1', '.project_root'), `${cwd}\n`);
  put(at('.config', 'session-mesh', 'gemini-home', '.gemini', 'tmp', 'h2', 'chats', 'session-2.jsonl'), jl([
    {sessionId: GEM_MESH, startTime: '2026-10-01T08:10:00Z', directories: [cwd]},
    {id: 'm1', type: 'user', timestamp: '2026-10-01T08:10:01Z', content: 'mesh gemini'},
  ]));
  put(at('.copilot', 'session-state', COPILOT, 'events.jsonl'), jl([
    {id: 'e0', type: 'session.start', timestamp: '2026-10-01T07:00:00Z', data: {sessionId: COPILOT, copilotVersion: '1.2', startTime: '2026-10-01T07:00:00Z', context: {cwd}}},
    {id: 'e1', type: 'session.model_change', data: {newModel: 'cop-m'}},
    {id: 'e2', type: 'user.message', timestamp: '2026-10-01T07:00:02Z', data: {content: 'cop prompt'}},
    {id: 'e3', type: 'assistant.message', timestamp: '2026-10-01T07:00:03Z', data: {content: 'cop answer', outputTokens: 7}},
  ]));
  put(at('.copilot', 'session-state', COPILOT, 'workspace.yaml'), 'id: x\nsummary: "Older"\nname: \'Cop workspace\'\n');
  put(at('.gemini', 'antigravity-cli', 'brain', AGY, '.system_generated', 'logs', 'transcript.jsonl'), jl([
    {type: 'USER_INPUT', created_at: '2026-10-01T06:00:00Z', content: 'agy prompt'},
    {type: 'PLANNER_RESPONSE', created_at: '2026-10-01T06:00:05Z', content: 'agy answer'},
  ]));
  put(at('.gemini', 'antigravity-cli', 'cache', 'last_conversations.json'), JSON.stringify({[cwd]: AGY}));
  const vibe = at('.vibe', 'logs', 'session', 'unified', 's1');
  const digest = 'a'.repeat(64);
  put(path.join(vibe, 'meta.json'), JSON.stringify({session_id: VIBE, title: 'Vibe   title', start_time: '2026-10-01T05:00:00Z', end_time: '2026-10-01T05:30:00Z',
    environment: {working_directory: cwd}, config: {model_name: 'vibe-m'}}));
  put(path.join(vibe, 'generations', '0000000000000001', 'manifest.json'), JSON.stringify({checkpoint: {chunks: [digest]}}));
  put(path.join(vibe, 'chunks', `${digest}.json`), JSON.stringify([{message: {role: 'user', content: 'vibe prompt'}}, {message: {role: 'assistant', content: [{text: 'vibe answer'}]}}]));
  sqlite(at('data', 'opencode', 'opencode.db'), `
    CREATE TABLE session (id TEXT, directory TEXT, title TEXT, version TEXT, time_created, time_updated, parent_id TEXT);
    CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
    CREATE TABLE part (id TEXT, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
    CREATE TABLE session_v2 (id TEXT, directory TEXT, title TEXT, version TEXT, time_created, time_updated);
    CREATE TABLE session_message (id TEXT, session_id TEXT, type TEXT, data TEXT);`, [
    ['INSERT INTO session VALUES (?,?,?,?,?,?,?)', [OC_V1, cwd, 'Fix the build', '1.2.3', OLD_MS, OLD_MS + 5000, null]],
    ['INSERT INTO session VALUES (?,?,?,?,?,?,?)', ['ses_v1child0001', cwd, 'Child session - x', '1', OLD_MS, OLD_MS, OC_V1]],
    ['INSERT INTO message VALUES (?,?,?,?)', ['m1', OC_V1, 1, '{"role":"user"}']],
    ['INSERT INTO message VALUES (?,?,?,?)', ['m2', OC_V1, 2, '{"role":"assistant","modelID":"oc-m","tokens":{"input":5,"output":3,"reasoning":1,"cache":{"read":2,"write":1}}}']],
    ['INSERT INTO part VALUES (?,?,?,?,?)', ['p1', 'm1', OC_V1, 1, '{"type":"text","text":"first part with the Needle"}']],
    ['INSERT INTO part VALUES (?,?,?,?,?)', ['p3', 'm2', OC_V1, 1, '{"type":"text","text":"the opencode answer"}']],
    ['INSERT INTO session_v2 VALUES (?,?,?,?,?,?)', [OC_V2, cwd, 'A v2 conversation', '2.0', OLD_MS, OLD_MS + 9000]],
    ['INSERT INTO session_message VALUES (?,?,?,?)', ['a', OC_V2, 'user', '{"type":"text","text":"v2 prompt"}']],
    ['INSERT INTO session_message VALUES (?,?,?,?)', ['b', OC_V2, 'assistant', '{"content":[{"type":"text","text":"v2 answer"}]}']],
  ]);
}
