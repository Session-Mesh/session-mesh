// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Differential tests of the OCaml History libraries (ocaml/history) against history.py and history_db.py:
// the same transcripts and the same questions go to both, under a confined temporary HOME, and the answers
// must be equal. The probe (ocaml/history/test/history_probe.ml) is listed in tests/native-probes.txt: the CI
// builds it, and a missing probe fails the tests (they are never skipped).
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {afterEach, beforeEach, describe, test} from 'node:test';
import {nativeProbe} from './native-probe.ts';

const REPO = path.resolve(import.meta.dirname, '..');
const PROBE = nativeProbe('MESH_HISTORY_PROBE');

const SID = '0a1b2c3d-1111-2222-3333-444455556666';
const SID2 = '0a1b2c3d-1111-2222-3333-444455557777';
const CODEX_SID = '019a0000-aaaa-bbbb-cccc-ddddeeeeffff';
const CODEX_SUB = '019a0000-aaaa-bbbb-cccc-000000000001';
const PI_SID = '5d3a1c52-0c3e-4f7e-9b61-3a7d8c0f1e22';
const GEM_USER = 'c0ffee00-1111-4222-8333-444455556666';
const GEM_MESH = 'c0ffee00-1111-4222-8333-777788889999';
const COPILOT = '6e4b2d63-1d4f-4a8f-8c72-4b8e9d1a2f33';
const AGY = 'agy-conv-0001-aaaa';
const VIBE = 'vibe-session-0001';

const T0 = new Date('2026-10-01T12:00:00Z');

let roots: {py: string; ml: string};
beforeEach(() => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'hist-diff-'));
  roots = {py: path.join(base, 'py'), ml: path.join(base, 'ml')};
  for (const r of Object.values(roots)) fs.mkdirSync(r, {recursive: true});
});
afterEach(() => fs.rmSync(path.dirname(roots.py), {recursive: true, force: true}));

function confined(home: string, cache = path.join(home, 'cache')): NodeJS.ProcessEnv {
  const at = (...p: string[]): string => path.join(home, ...p);
  return {PATH: process.env.PATH, HOME: home, TZ: 'UTC', MESH_CONF_DIR: at('conf'), MESH_CACHE_DIR: cache, XDG_DATA_HOME: at('data'),
    XDG_CONFIG_HOME: at('xdg-config'), XDG_CACHE_HOME: at('xdg-cache'), PI_CODING_AGENT_DIR: at('pi'), COPILOT_HOME: at('.copilot'),
    VIBE_HOME: at('.vibe'), GEMINI_CLI_HOME: home, OPENCODE_DB: at('data', 'opencode', 'opencode.db'), MESH_HISTORY_DB_DISABLE: '1'};
}

/** Run a Python script against history.py: its last stdout line is JSON. */
function python(home: string, code: string, input = '', cache?: string): any {
  const script = `import sys, json, os, time; sys.path.insert(0, ${JSON.stringify(REPO)})\nimport history, history_db\n${code}`;
  const out = execFileSync(process.env.MESH_PYTHON || 'python3', ['-I', '-c', script],
    {cwd: REPO, env: confined(home, cache), encoding: 'utf8', input, timeout: 120000, maxBuffer: 1 << 28});
  return JSON.parse(out.trim().split('\n').pop()!);
}

// scan, newest and delete use arguments and files only. Sending a JSON value to
// their stdin can race with the probe exiting and make spawnSync report EPIPE.
function probe(home: string, args: string[], input?: unknown, cache?: string): any {
  const out = execFileSync(PROBE, args, {env: confined(home, cache), encoding: 'utf8', input: JSON.stringify(input), timeout: 120000, maxBuffer: 1 << 28});
  return JSON.parse(out.trim().split('\n').pop()!);
}

const jl = (rows: unknown[]): string => rows.map((r) => (typeof r === 'string' ? r : JSON.stringify(r)) + '\n').join('');

function put(file: string, text: string, when = T0): void {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, text);
  fs.utimesSync(file, when, when);
}

function claudeLines(cwd: string): unknown[] {
  return [
    {type: 'user', timestamp: '2026-10-01T10:00:00Z', cwd, gitBranch: 'main', version: '2.0', message: {content: 'hello there'}},
    {type: 'assistant', timestamp: '2026-10-01T10:00:05Z', message: {id: 'm1', model: 'claude-x', content: [{type: 'text', text: 'hi'}], usage: {input_tokens: 3, output_tokens: 4}}},
    {type: 'assistant', timestamp: '2026-10-01T10:00:06Z', message: {id: 'm1', model: 'claude-x', content: [{type: 'text', text: 'hi again'}], usage: {input_tokens: 3, output_tokens: 9, cache_read_input_tokens: 2}}},
    {type: 'assistant', timestamp: '2026-10-01T10:00:07Z', message: {id: 'm2', model: '<synthetic>', content: 'plain', usage: {input_tokens: 1, server_tool_use: {web_search_requests: 2, web_fetch_requests: 1}}}},
    {type: 'user', timestamp: '2026-10-01T10:01:00Z', toolUseResult: {x: 1}, message: {content: [{type: 'tool_result'}]}},
    {type: 'user', timestamp: '2026-10-01T10:01:01Z', message: {content: '<command-name>/x</command-name>'}},
    {type: 'user', timestamp: '2026-10-01T10:01:02Z', isMeta: true, message: {content: 'meta'}},
    {type: 'assistant', isSidechain: true, message: {content: 'side'}},
    {type: 'user', timestamp: '2026-10-01T10:02:00Z', gitBranch: 'feat', message: {content: [{type: 'text', text: '  second\n prompt  '}, {type: 'image'}]}},
    {type: 'user', isCompactSummary: true, message: {content: 'This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n  Recap body'}},
    {type: 'system', subtype: 'away_summary', content: 'while  you were away (disable recaps in /config)'},
    {type: 'ai-title', aiTitle: ' A title '},
    {type: 'custom-title', customTitle: ' My name '},
    {type: 'summary', summary: 'ignored when a title exists'},
    '{not json',
    '[1, 2]',
    {type: 'user', message: []},
    {type: 'user', timestamp: 'not a date', message: {content: 'after bad shape'}},
  ];
}

function build(home: string): void {
  const at = (...p: string[]): string => path.join(home, ...p);
  const cwd = at('work');
  fs.mkdirSync(cwd, {recursive: true});
  put(at('.claude', 'projects', '-x', `${SID}.jsonl`), jl(claudeLines(cwd)) + '{"type":"user","message":{"content":"unfinished');
  put(at('.claude', 'projects', '-x', `${SID}`, 'subagents', 'agent-1.jsonl'), jl([{type: 'user', message: {content: 'sub'}}]));
  put(at('.claude', 'projects', '-x', `${SID2}.jsonl`), jl([{type: 'assistant', message: {id: 'a', content: 'no user prompt'}}]));
  put(at('.claude', 'projects', '-x', '.hidden.jsonl'), jl(claudeLines(cwd)));
  put(at('.codex', 'sessions', '2026', '10', '01', `rollout-2026-10-01T10-00-00-${CODEX_SID}.jsonl`), jl([
    {type: 'session_meta', timestamp: '2026-10-01T10:00:00Z', payload: {id: CODEX_SID, cwd, cli_version: '0.1', source: 'cli', git: {branch: 'dev'}}},
    {type: 'turn_context', payload: {model: 'gpt-x', cwd}},
    {type: 'event_msg', timestamp: '2026-10-01T10:00:01Z', payload: {type: 'user_message', message: 'codex prompt'}},
    {type: 'response_item', payload: {type: 'message', role: 'user', content: [{type: 'input_text', text: 'codex prompt'}]}},
    {type: 'response_item', payload: {type: 'message', role: 'assistant', content: [{type: 'output_text', text: 'answer'}]}},
    {type: 'event_msg', timestamp: '2026-10-01T10:00:09Z', payload: {type: 'agent_message', message: 'answer'}},
    {type: 'event_msg', payload: {type: 'user_message', message: 'codex prompt'}},
    {type: 'event_msg', payload: {type: 'token_count', info: {total_token_usage: {input_tokens: 10, cached_input_tokens: 4, output_tokens: 6}}}},
    {type: 'response_item', payload: {type: 'web_search_call'}},
    {type: 'compacted', payload: {message: 'compact text'}},
  ]));
  put(at('.codex', 'sessions', '2026', '10', '01', `rollout-2026-10-01T10-00-01-${CODEX_SUB}.jsonl`), jl([
    {type: 'session_meta', payload: {id: CODEX_SUB, cwd, source: {subagent: 'x'}}},
    {type: 'event_msg', payload: {type: 'user_message', message: 'sub agent'}},
  ]));
  put(at('pi', 'sessions', 'a', 'one.jsonl'), jl([
    {type: 'session', version: 3, id: PI_SID, cwd, timestamp: '2026-10-01T09:00:00Z'},
    {type: 'session_info', name: '  Pi   session '},
    {type: 'message', timestamp: '2026-10-01T09:00:01Z', message: {role: 'user', content: [{type: 'text', text: 'pi prompt'}, {type: 'toolCall'}]}},
    {type: 'message', timestamp: '2026-10-01T09:00:02Z', message: {role: 'assistant', model: 'pi-m', content: [{type: 'text', text: 'pi answer'}]}},
    {type: 'message', message: {role: 'toolResult', content: 'tool output'}},
  ]));
  put(at('.gemini', 'tmp', 'h1', 'chats', 'session-1.jsonl'), jl([
    {sessionId: GEM_USER, startTime: '2026-10-01T08:00:00Z', lastUpdated: '2026-10-01T08:30:00Z', kind: 'main'},
    {id: 'g1', type: 'user', timestamp: '2026-10-01T08:00:01Z', content: [{text: 'gem prompt'}]},
    {id: 'g2', type: 'gemini', timestamp: '2026-10-01T08:00:02Z', model: 'gem-m', content: 'gem answer', tokens: {input: 10, cached: 3, output: 2, thoughts: 1}},
    {id: 'g2', type: 'gemini', timestamp: '2026-10-01T08:00:03Z', model: 'gem-m', content: 'gem answer (again)', tokens: {input: 12, cached: 3, output: 5, thoughts: 1}},
    {$set: {summary: 'Gem summary', lastUpdated: '2026-10-01T08:31:00Z'}},
    {$rewindTo: 'g1'},
  ]));
  put(at('.gemini', 'tmp', 'h1', '.project_root'), `${cwd}\n`);
  put(at('conf', 'gemini-home', '.gemini', 'tmp', 'h2', 'chats', 'session-2.jsonl'), jl([
    {sessionId: GEM_MESH, startTime: '2026-10-01T08:10:00Z', directories: [cwd]},
    {id: 'm1', type: 'user', timestamp: '2026-10-01T08:10:01Z', content: 'mesh gemini'},
  ]));
  put(at('.copilot', 'session-state', COPILOT, 'events.jsonl'), jl([
    {id: 'e0', type: 'session.start', timestamp: '2026-10-01T07:00:00Z', data: {sessionId: COPILOT, copilotVersion: '1.2', startTime: '2026-10-01T07:00:00Z', context: {cwd}}},
    {id: 'e1', type: 'session.model_change', data: {newModel: 'cop-m'}},
    {id: 'e2', type: 'user.message', timestamp: '2026-10-01T07:00:02Z', data: {content: 'cop prompt'}},
    {id: 'e3', type: 'assistant.message', timestamp: '2026-10-01T07:00:03Z', data: {content: 'cop answer', outputTokens: 7}},
    {id: 'e3', type: 'assistant.message', data: {content: 'dup', outputTokens: 7}},
  ]));
  put(at('.copilot', 'session-state', COPILOT, 'workspace.yaml'), 'id: x\nsummary: "Older"\nname: \'Cop workspace\'\n');
  put(at('.gemini', 'antigravity-cli', 'brain', AGY, '.system_generated', 'logs', 'transcript.jsonl'), jl([
    {type: 'USER_INPUT', created_at: '2026-10-01T06:00:00Z', content: 'agy prompt'},
    {type: 'PLANNER_RESPONSE', created_at: '2026-10-01T06:00:05Z', content: 'agy answer'},
    {type: 'PLANNER_RESPONSE', content: '   '},
  ]));
  put(at('.gemini', 'antigravity-cli', 'cache', 'last_conversations.json'), JSON.stringify({[cwd]: AGY, relative: 'ignored'}));
  const vibe = at('.vibe', 'logs', 'session', 'unified', 's1');
  const digest = 'a'.repeat(64);
  put(path.join(vibe, 'meta.json'), JSON.stringify({session_id: VIBE, title: 'Vibe   title', start_time: '2026-10-01T05:00:00Z', end_time: '2026-10-01T05:30:00Z',
    environment: {working_directory: cwd}, config: {model_name: 'vibe-m'}}));
  put(path.join(vibe, 'generations', '0000000000000001', 'manifest.json'), JSON.stringify({checkpoint: {chunks: [digest, 'zz', 'b'.repeat(64)]}}));
  put(path.join(vibe, 'chunks', `${digest}.json`), JSON.stringify([{message: {role: 'user', content: 'vibe prompt'}}, {message: {role: 'assistant', content: [{text: 'vibe answer'}]}}, {message: {role: 'system', content: 'no'}}]));
}

const normalize = (value: unknown, home: string): unknown => JSON.parse(JSON.stringify(value).split(home).join('<HOME>'));

function scanBoth(): {py: any; ml: any} {
  const py = python(roots.py, 'history.refresh()\nitems, gone, full = history.listing()\nprint(json.dumps({"items": items, "details": [history.detail(i["agent"], i["id"]) for i in items]}))');
  const ml = probe(roots.ml, ['scan']);
  return {py: normalize(py, roots.py), ml: normalize(ml, roots.ml)};
}

describe('history: OCaml against Python', () => {
  test('a scan of every agent lists the same sessions, details included', () => {
    build(roots.py);
    build(roots.ml);
    const {py, ml} = scanBoth();
    assert.ok(py.items.length >= 7, `the fixtures give ${py.items.length} sessions`);
    assert.deepEqual(ml, py);
  });

  test('malformed transcripts do not discard valid sessions from other agents', () => {
    for (const home of Object.values(roots)) {
      build(home);
      const badFiles = [
        ['.claude', 'projects', '-bad', 'bbbbbbbb-0000-4000-8000-000000000001.jsonl'],
        ['.codex', 'sessions', '2026', '10', '02', 'rollout-2026-10-02T10-00-00-bad.jsonl'],
        ['pi', 'sessions', 'bad', 'bad.jsonl'],
        ['.gemini', 'tmp', 'bad', 'chats', 'session-9.jsonl'],
        ['.copilot', 'session-state', '5d3a1c52-0c3e-4f7e-9b61-3a7d8c0f1e22', 'events.jsonl'],
        ['.gemini', 'antigravity-cli', 'brain', 'agybad00-2222', '.system_generated', 'logs', 'transcript.jsonl'],
        ['.vibe', 'logs', 'session', 'unified', 'bad', 'meta.json'],
      ];
      const badContents = Buffer.concat([Buffer.from([0xff, 0xfe, 0xff, 0x0a]), Buffer.from('['.repeat(200_000) + '\n')]);
      for (const names of badFiles) {
        const file = path.join(home, ...names);
        fs.mkdirSync(path.dirname(file), {recursive: true});
        fs.writeFileSync(file, badContents);
      }
    }
    const {py, ml} = scanBoth();
    const ids = new Set(ml.items.map((item: {agent: string; id: string}) => `${item.agent}:${item.id}`));
    for (const expected of [`claude:${SID}`, `codex:${CODEX_SID}`, `pi:${PI_SID}`,
      `gemini:${GEM_USER}`, `copilot:${COPILOT}`, `agy:${AGY}`, `vibe:${VIBE}`]) {
      assert.ok(ids.has(expected), `missing ${expected}`);
    }
    assert.deepEqual(ml, py);
  });

  test('a second scan after appends, a rewrite and a removal reads only what changed and agrees', () => {
    build(roots.py);
    build(roots.ml);
    for (const [home, cache] of [[roots.py, path.join(roots.py, 'cache')], [roots.ml, path.join(roots.ml, 'cache')]] as const) {
      if (home === roots.py) python(home, 'history.refresh()\nprint(1)');
      else probe(home, ['scan']);
      void cache;
      const at = (...p: string[]): string => path.join(home, ...p);
      const later = new Date(T0.getTime() + 60000);
      fs.appendFileSync(at('.claude', 'projects', '-x', `${SID}.jsonl`), '"}}\n' + jl([{type: 'user', timestamp: '2026-10-01T11:00:00Z', message: {content: 'appended prompt'}}]));
      fs.utimesSync(at('.claude', 'projects', '-x', `${SID}.jsonl`), later, later);
      put(at('.gemini', 'antigravity-cli', 'brain', AGY, '.system_generated', 'logs', 'transcript.jsonl'),
        jl([{type: 'USER_INPUT', created_at: '2026-10-01T06:10:00Z', content: 'rewritten agy prompt'}]), later);
      fs.rmSync(at('pi'), {recursive: true});
      put(at('.vibe', 'logs', 'session', 'unified', 's1', 'chunks', `${'b'.repeat(64)}.json`), JSON.stringify([{message: {role: 'user', content: 'second chunk'}}]), later);
    }
    const {py, ml} = scanBoth();
    assert.ok(py.items.some((i: any) => i.last_user === 'appended prompt'));
    assert.ok(!py.items.some((i: any) => i.id === PI_SID));
    assert.deepEqual(ml, py);
  });

  test('each reads the cache the other wrote', () => {
    build(roots.py);
    build(roots.ml);
    const pyCache = path.join(roots.py, 'cache');
    const mlCache = path.join(roots.ml, 'cache');
    python(roots.py, 'history.refresh()\nprint(1)', '', pyCache);
    probe(roots.ml, ['scan'], undefined, mlCache);
    assert.ok(fs.existsSync(path.join(pyCache, 'history.json')) && fs.existsSync(path.join(mlCache, 'history.json')));
    assert.equal(fs.statSync(path.join(mlCache, 'history.json')).mode & 0o777, 0o600);
    const code = 'history.refresh()\nitems, gone, full = history.listing()\nprint(json.dumps(items))';
    const expected = normalize(python(roots.py, code, '', pyCache), roots.py);
    // OCaml starts from the cache Python wrote, Python from the one OCaml wrote: same sessions
    fs.cpSync(pyCache, path.join(roots.ml, 'cache-from-python'), {recursive: true});
    fs.cpSync(mlCache, path.join(roots.py, 'cache-from-ocaml'), {recursive: true});
    const fromPython = normalize(probe(roots.ml, ['scan'], undefined, path.join(roots.ml, 'cache-from-python')).items, roots.ml);
    const fromOcaml = normalize(python(roots.py, code, '', path.join(roots.py, 'cache-from-ocaml')), roots.py);
    assert.deepEqual(fromPython, expected);
    assert.deepEqual(fromOcaml, expected);
  });

  test('search: the command, the indexed ids of a list of hits, and the newest conversation of a folder', () => {
    build(roots.py);
    build(roots.ml);
    const queries = ['needle', 'a b', '', 'a\nb', 'a\rb', '-x', 'ünï'];
    const pyArgv = python(roots.py, `qs = json.loads(sys.stdin.read())\nprint(json.dumps([history.search_argv(q) for q in qs]))`, JSON.stringify(queries));
    const mlArgv = probe(roots.ml, ['argv'], queries);
    assert.deepEqual(normalize(mlArgv, roots.ml), normalize(pyArgv, roots.py));
    const hits = (home: string): string[] => {
      const at = (...p: string[]): string => path.join(home, ...p);
      return [at('.claude', 'projects', '-x', `${SID}.jsonl`), at('.claude', 'projects', '-x', SID, 'subagents', 'agent-1.jsonl'), '/elsewhere.jsonl',
        at('.vibe', 'logs', 'session', 'unified', 's1', 'chunks', `${'a'.repeat(64)}.json`), at('.gemini', 'antigravity-cli', 'brain', AGY, '.system_generated', 'logs', 'transcript_full.jsonl'),
        at('.claude', 'projects', '-x', `${SID}.jsonl`), at('pi', 'sessions', 'a', 'one.jsonl')];
    };
    const pyIds = python(roots.py, 'history.refresh()\nprint(json.dumps(history.search_ids(json.loads(sys.stdin.read()))))', JSON.stringify(hits(roots.py)));
    const mlIds = probe(roots.ml, ['search_ids'], hits(roots.ml));
    assert.deepEqual(mlIds, pyIds);
    assert.ok(pyIds.length >= 3);
    assert.ok(mlIds.includes(`pi:${PI_SID}`));
    for (const [agent, since] of [['claude', '0'], ['codex', '1790000000'], ['codex', '0'], ['gemini', '0'], ['agy', '0'], ['pi', '0']] as const) {
      const cwd = path.join(roots.py, 'work');
      const py = python(roots.py, `history.refresh()\nprint(json.dumps(history.newest_for(${JSON.stringify(agent)}, ${JSON.stringify(cwd)}, ${since})))`);
      const ml = probe(roots.ml, ['newest', agent, path.join(roots.ml, 'work'), since]);
      assert.equal(ml, py, `${agent} since ${since}`);
    }
  });

  test('delete: refuses a recent or unsupported transcript, removes an old one and the claude extras', () => {
    build(roots.py);
    build(roots.ml);
    const old = new Date(Date.now() - 3600_000);
    for (const home of [roots.py, roots.ml]) {
      const at = (...p: string[]): string => path.join(home, ...p);
      fs.utimesSync(at('.claude', 'projects', '-x', `${SID}.jsonl`), old, old);
      fs.mkdirSync(at('.claude', 'file-history', SID), {recursive: true});
      fs.writeFileSync(at('.claude', 'file-history', SID, 'x'), 'x');
      fs.mkdirSync(at('.claude', 'session-env', SID), {recursive: true});
      const fresh = new Date();
      fs.utimesSync(at('.codex', 'sessions', '2026', '10', '01', `rollout-2026-10-01T10-00-00-${CODEX_SID}.jsonl`), fresh, fresh);
    }
    const cases: Array<[string, string]> = [['claude', SID], ['codex', CODEX_SID], ['copilot', COPILOT], ['pi', 'unknown-id-0001'], ['claude', SID]];
    for (const [agent, sid] of cases) {
      const code = `history.refresh()
try:
    history.delete(${JSON.stringify(agent)}, ${JSON.stringify(sid)}); r = "ok"
except LookupError: r = "lookup"
except history.Unsupported: r = "unsupported"
except history.Busy: r = "busy"
items, gone, full = history.listing()
print(json.dumps({"result": r, "items": items}))`;
      const py = normalize(python(roots.py, code), roots.py);
      const ml = normalize(probe(roots.ml, ['delete', agent, sid]), roots.ml);
      assert.deepEqual(ml, py, `${agent} ${sid}`);
    }
    for (const home of [roots.py, roots.ml]) {
      const at = (...p: string[]): string => path.join(home, ...p);
      assert.ok(!fs.existsSync(at('.claude', 'projects', '-x', `${SID}.jsonl`)));
      assert.ok(!fs.existsSync(at('.claude', 'projects', '-x', SID)));
      assert.ok(!fs.existsSync(at('.claude', 'file-history', SID)));
      assert.ok(!fs.existsSync(at('.claude', 'session-env', SID)));
      assert.ok(fs.existsSync(at('.codex', 'sessions', '2026', '10', '01', `rollout-2026-10-01T10-00-00-${CODEX_SID}.jsonl`)));
    }
  });

  test('a cache whose totals Python stored as floats is read back, and a cache under missing parents is created', () => {
    const home = roots.py;
    const at = (...p: string[]): string => path.join(home, ...p);
    const file = at('.claude', 'projects', '-x', `${SID}.jsonl`);
    const rows = claudeLines(at('work'));
    rows[1] = {type: 'assistant', timestamp: '2026-10-01T10:00:05Z', message: {id: 'f1', model: 'claude-x', content: [{type: 'text', text: 'hi'}], usage: {input_tokens: 3.0, output_tokens: 4.0}}};
    // 3.0 is written as 3 by JSON.stringify: write the float by hand
    put(file, jl(rows).replace('"input_tokens":3,', '"input_tokens":3.0,'));
    const pyCache = path.join(home, 'a', 'b', 'cache-py');
    const mlCache = path.join(home, 'c', 'd', 'cache-ml');
    const code = 'history.refresh()\nitems, gone, full = history.listing()\nprint(json.dumps(items))';
    python(home, code, '', pyCache);
    assert.ok(fs.existsSync(path.join(pyCache, 'history.json')), 'Python creates the missing parents');
    fs.mkdirSync(mlCache, {recursive: true});
    fs.copyFileSync(path.join(pyCache, 'history.json'), path.join(mlCache, 'history.json'));
    assert.match(fs.readFileSync(path.join(pyCache, 'history.json'), 'utf8'), /"tin": 7\.0/, 'Python stores the total as a float');
    // the transcript grows: both resume from the cached offset and totals
    const later = new Date(T0.getTime() + 60000);
    fs.appendFileSync(file, jl([{type: 'assistant', timestamp: '2026-10-01T10:03:00Z', message: {id: 'f2', content: 'more', usage: {input_tokens: 5, output_tokens: 1}}}]));
    fs.utimesSync(file, later, later);
    const expected = normalize(python(home, code, '', pyCache), home);
    const got = normalize(probe(home, ['scan'], undefined, mlCache).items, home);
    assert.deepEqual(got, expected);
    assert.equal(expected[0].tin, 12);
    // a cache directory under parents that do not exist yet is created, private
    const nested = path.join(home, 'x', 'y', 'z', 'cache');
    probe(home, ['scan'], undefined, nested);
    assert.ok(fs.existsSync(path.join(nested, 'history.json')));
    assert.equal(fs.statSync(nested).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(nested, 'history.json')).mode & 0o777, 0o600);
  });

  test('delete leaves a regular file or a link standing where a Claude session folder would be', () => {
    build(roots.py);
    build(roots.ml);
    const old = new Date(Date.now() - 3600_000);
    for (const home of [roots.py, roots.ml]) {
      const at = (...p: string[]): string => path.join(home, ...p);
      fs.utimesSync(at('.claude', 'projects', '-x', `${SID}.jsonl`), old, old);
      fs.rmSync(at('.claude', 'projects', '-x', SID), {recursive: true});
      fs.writeFileSync(at('.claude', 'projects', '-x', SID), 'a file, not a folder');
      fs.mkdirSync(at('.claude', 'file-history'), {recursive: true});
      fs.writeFileSync(at('.claude', 'file-history', SID), 'a file');
      fs.mkdirSync(at('keep'), {recursive: true});
      fs.mkdirSync(at('.claude', 'session-env'), {recursive: true});
      fs.symlinkSync(at('keep'), at('.claude', 'session-env', SID));
    }
    const code = `history.refresh()
history.delete("claude", ${JSON.stringify(SID)})
print(1)`;
    python(roots.py, code);
    probe(roots.ml, ['delete', 'claude', SID]);
    for (const home of [roots.py, roots.ml]) {
      const at = (...p: string[]): string => path.join(home, ...p);
      assert.ok(!fs.existsSync(at('.claude', 'projects', '-x', `${SID}.jsonl`)));
      assert.equal(fs.readFileSync(at('.claude', 'projects', '-x', SID), 'utf8'), 'a file, not a folder');
      assert.equal(fs.readFileSync(at('.claude', 'file-history', SID), 'utf8'), 'a file');
      assert.ok(fs.lstatSync(at('.claude', 'session-env', SID)).isSymbolicLink());
      assert.ok(fs.existsSync(at('keep')));
    }
  });

  test('a Copilot workspace.yaml that is not UTF-8 gives no title, as in Python', () => {
    for (const home of [roots.py, roots.ml]) {
      const at = (...p: string[]): string => path.join(home, ...p);
      put(at('.copilot', 'session-state', COPILOT, 'events.jsonl'), jl([
        {id: 'e0', type: 'session.start', timestamp: '2026-10-01T07:00:00Z', data: {sessionId: COPILOT, startTime: '2026-10-01T07:00:00Z', context: {cwd: at('work')}}},
        {id: 'e2', type: 'user.message', timestamp: '2026-10-01T07:00:02Z', data: {content: 'cop prompt'}},
      ]));
      fs.writeFileSync(at('.copilot', 'session-state', COPILOT, 'workspace.yaml'), Buffer.concat([Buffer.from('name: Caf'), Buffer.from([0xe9, 0xff]), Buffer.from('\n')]));
    }
    const {py, ml} = scanBoth();
    assert.equal(py.items.length, 1);
    assert.equal(py.items[0].title, '');
    assert.deepEqual(ml, py);
  });

  test('timestamps, clipping, pieces, searchable terms and line splitting agree on a corpus', () => {
    const stamps = ['2026-10-01T10:00:00Z', '2026-10-01T10:00:00.123456Z', '2026-10-01T10:00:00.1234567891+02:00', '2026-10-01 10:00:00', '2026-10-01',
      '2026-10-01T10:00', '2026-10-01T10', '20261001T100000Z', '20261001', '2026-10-01T10:00:00-05:30', '2026-10-01T10:00:00+05:30:15', '2026-02-30T00:00:00Z',
      '2026-13-01', '2026-10-01T25:00:00Z', 'nope', '', '2026-10-01T10:00:00Zjunk', '1970-01-01T00:00:00Z', '0001-01-01T00:00:00Z', '9999-12-31T23:59:59.999999Z',
      '2026-10-01T10:00:00,5Z', '2026-10-01T10:00:00+00:00:01.5', '2026-10-01T10:00:00-05:30:15.25', '2026-10-01T10:00:00+00:00:01.1234567', '2026-10-01X10:00:00Z', '2026-10-01T10:00:00+0200', '2026-10-01T10:00:00+02', '2024-02-29T12:00:00Z', '2026-10-01T10:00:60Z'];
    const py = python(roots.py, `out = []
for s in json.loads(sys.stdin.read()):
    out.append(history._ts(s))
print(json.dumps(out))`, JSON.stringify(stamps));
    assert.deepEqual(probe(roots.ml, ['ts'], stamps), py);
    // CPython 3.12 reads a UTC offset of exactly 0:00:00.000001 as zero (fixed in later releases), so Python is not a
    // reference for it across versions: the value is pinned here instead of compared.
    assert.deepEqual(probe(roots.ml, ['ts'], ['2026-10-01T10:00:00+00:00:00.000001']), [1790848799.999999]);
    const clips: Array<[string, number]> = [['  a   b\t\nc  ', 240], ['x'.repeat(500), 400], ['é'.repeat(30), 10], ['日本語 テキスト', 5], ['a b　c', 100], ['', 3], ['abc', 3], ['abcd', 3], ['😀'.repeat(8), 4]];
    assert.deepEqual(probe(roots.ml, ['clip'], clips), python(roots.py, 'print(json.dumps([history._clip(s, n) for s, n in json.loads(sys.stdin.read())]))', JSON.stringify(clips)));
    const long = `${'word '.repeat(900)}tail`;
    const texts = ['  short  ', long, 'x'.repeat(9000), `${'é'.repeat(2500)} ${'ü'.repeat(2500)}`, `${'a'.repeat(2100)}\n${'b'.repeat(2500)}`, '', '😀'.repeat(4500),
      // multi-megabyte messages: the cut must not rescan the rest of the text
      'x'.repeat(3_000_000), `${'word '.repeat(500_000)}tail`, `${'é'.repeat(3999)} ${'ü'.repeat(1_500_000)}`];
    assert.deepEqual(probe(roots.ml, ['pieces'], texts), python(roots.py, 'print(json.dumps([list(history_db._pieces(t)) for t in json.loads(sys.stdin.read())]))', JSON.stringify(texts)));
    const terms = ['he', 'hel', 'a b', 'ab cd efg', 'x', '', '日本', 'ab ü', 'abc d', '!!!', 'foo_bar', 'é é ééé', '😀😀😀', 'abc 😀', '→→→', 'a→b c', '²³', 'ａｂｃ', '٣٤٥', '\u2160\u2161\u2162', '＿＿＿', '¼½¾', 'ʰʰʰ', '你好 世界', '\u0301\u0301\u0301'];
    assert.deepEqual(probe(roots.ml, ['searchable'], terms), python(roots.py, 'print(json.dumps([history_db._searchable(t) for t in json.loads(sys.stdin.read())]))', JSON.stringify(terms)));
    const lines = ['a\nb', 'a\r\nb\rc', 'a\x0bb\x0cc\x1cd\x1de\x1ef', 'a\u0085b c d', 'trail\n', '\n\n', '', 'x'];
    assert.deepEqual(probe(roots.ml, ['splitlines'], lines), python(roots.py, 'print(json.dumps([t.splitlines() for t in json.loads(sys.stdin.read())]))', JSON.stringify(lines)));
  });

  const FEEDS: Record<string, unknown[]> = {
    claude: [...claudeLines('/w'), {type: 'user', cwd: '/w2', message: {content: 'later cwd ignored'}}, {type: 'assistant', message: {id: 'z', usage: {input_tokens: 'x'}}},
      {type: 'assistant', message: {id: 'q', content: [{type: 'text', text: 5}]}}, {type: 'user', message: {content: '<system-reminder>x'}}, {type: 'user', message: 'str'},
      {type: 'assistant', message: {id: 'r', model: 'm1', usage: {server_tool_use: {web_search_requests: 1}}}}, {type: 'assistant', message: {id: 'r', usage: {output_tokens: 5}}},
      {type: 'system', subtype: 'away_summary', content: '(disable recaps in /config)'}, {type: 'ai-title', aiTitle: ''}, {type: 'user', isCompactSummary: true, message: {content: 'x'.repeat(30000)}}],
    codex: [{type: 'session_meta', payload: {id: 'abc', cwd: '/c', cli_version: '1', git: {branch: 'b'}, source: {k: 1}}}, {type: 'session_meta', payload: {id: 'second'}},
      {type: 'turn_context', payload: {model: 'm', cwd: '/d'}}, {type: 'turn_context', payload: {model: 'm'}}, {type: 'event_msg', payload: {type: 'user_message', message: ' hi '}},
      {type: 'response_item', payload: {type: 'message', role: 'user', content: 'hi'}}, {type: 'response_item', payload: {type: 'message', role: 'user', content: 'hi'}},
      {type: 'response_item', payload: {type: 'message', role: 'system', content: 'hi'}}, {type: 'event_msg', payload: {type: 'agent_message', message: 7}},
      {type: 'event_msg', payload: {type: 'token_count', info: {total_token_usage: {input_tokens: 9, cached_input_tokens: 2, output_tokens: 1}}}}, {type: 'event_msg', payload: {type: 'token_count', info: null}},
      {type: 'compacted', payload: {message: {a: 1}}}, {type: 'response_item', payload: 5}, {type: 'event_msg', payload: []}, {type: 'compacted', payload: 'no'}],
    pi: [{type: 'session', version: 2, id: PI_SID, cwd: '/p'}, {type: 'message', message: {role: 'user', content: 'before the session line'}}, {type: 'session', version: 3, id: PI_SID, cwd: '/p', timestamp: '2026-10-01T09:00:00Z'},
      {type: 'message', message: {role: 'user', content: 'a'}}, {type: 'message', message: {role: 'assistant', content: [], model: 'x'}}, {type: 'message', message: {role: 'assistant', content: 'b', model: 'x'}},
      {type: 'session_info', name: 7}, {type: 'session_info'}, {type: 'message', message: 5}],
    gemini: [{summary: 'x'}, {sessionId: GEM_USER, startTime: '2026-10-01T08:00:00Z', directories: ['/g', '/h']}, {sessionId: 'other-session-id'}, {id: 'a', type: 'user', content: 'p'}, {id: 'a', type: 'user', content: 'p again'},
      {id: 'b', type: 'gemini', model: 'mm', content: [{text: 'r'}, 'raw', 3], tokens: {input: 5, cached: 1, output: 2, thoughts: 1}}, {$set: {summary: 'S'}}, {$set: 5}, {$rewindTo: 'a'}, {type: 'info', content: 'x'},
      {id: 'c', type: 'gemini', content: {x: 1}}, {messages: [], sessionId: GEM_USER}],
    copilot: [{type: 'session.start', data: {sessionId: COPILOT, copilotVersion: 1.5, context: {cwd: '/c'}}}, {type: 'session.start', data: {sessionId: 'another-id-0001'}}, {type: 'session.model_change', data: {newModel: 'm'}},
      {id: '1', type: 'user.message', data: {content: 'u'}}, {id: '1', type: 'user.message', data: {content: 'u'}}, {type: 'assistant.message', data: {content: ' ', outputTokens: 3}}, {id: '2', type: 'assistant.message', data: {outputTokens: true}}],
    agy: [{type: 'USER_INPUT', created_at: '2026-10-01T06:00:00Z', content: 'p'}, {type: 'USER_INPUT', content: ' '}, {type: 'PLANNER_RESPONSE', content: 'r'}, {type: 'PLANNER_RESPONSE', content: 3}, {type: 'OTHER', content: 'x'}],
  };

  for (const [agent, rows] of Object.entries(FEEDS)) {
    test(`the ${agent} reader leaves the same parse state on a corpus of lines (odd shapes included)`, () => {
      const lines = rows.map((r) => JSON.stringify(r));
      const py = python(roots.py, `agent = ${JSON.stringify(agent)}
s = history._new_state(agent)
for raw in json.loads(sys.stdin.read()):
    try:
        history._FEEDS[agent](s, json.loads(raw))
    except history._BAD_LINE:
        pass
print(json.dumps(s))`, JSON.stringify(lines));
      assert.deepEqual(probe(roots.ml, ['feed', agent], lines), py);
    });

    test(`the ${agent} database extractor takes the same chunks from the same lines`, () => {
      const lines = rows.map((r) => JSON.stringify(r));
      const py = python(roots.py, `agent = ${JSON.stringify(agent)}
out = []
for raw in json.loads(sys.stdin.read()):
    try:
        out.append([list(c) for c in history_db._EXTRACTORS[agent](json.loads(raw))])
    except history._BAD_LINE:
        out.append(None)
print(json.dumps(out))`, JSON.stringify(lines));
      assert.deepEqual(probe(roots.ml, ['chunks', agent], lines), py);
    });
  }
});
