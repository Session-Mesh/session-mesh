// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Differential tests of the SQLite reads of the History index (ocaml/history_sqlite) against history.py: an
// OpenCode store (1.x and 2.x schemas, odd rows included) and codex state databases, built the same way under
// two confined temporary HOMEs; the index of each side lists, details and searches them, and the answers must
// be equal. The probe (ocaml/history_sqlite/test/history_sqlite_probe.ml) is in tests/native-probes.txt.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {afterEach, beforeEach, describe, test} from 'node:test';
import {nativeProbe} from './native-probe.ts';

const REPO = path.resolve(import.meta.dirname, '..');
const PROBE = nativeProbe('MESH_HISTORY_SQLITE_PROBE');
const CODEX_SID = '019a0000-aaaa-bbbb-cccc-ddddeeeeffff';

let roots: {py: string; ml: string};
beforeEach(() => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'hist-sqlite-'));
  roots = {py: path.join(base, 'py'), ml: path.join(base, 'ml')};
  for (const r of Object.values(roots)) fs.mkdirSync(r, {recursive: true});
});
afterEach(() => fs.rmSync(path.dirname(roots.py), {recursive: true, force: true}));

function confined(home: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const at = (...p: string[]): string => path.join(home, ...p);
  return {PATH: process.env.PATH, HOME: home, TZ: 'UTC', MESH_CONF_DIR: at('conf'), MESH_CACHE_DIR: at('cache'), XDG_DATA_HOME: at('data'),
    XDG_CONFIG_HOME: at('xdg-config'), XDG_CACHE_HOME: at('xdg-cache'), PI_CODING_AGENT_DIR: at('pi'), COPILOT_HOME: at('.copilot'),
    VIBE_HOME: at('.vibe'), GEMINI_CLI_HOME: home, MESH_HISTORY_DB_DISABLE: '1', ...extra};
}

function python(home: string, code: string, input = '', extra: NodeJS.ProcessEnv = {}): any {
  const script = `import sys, json, os, time, sqlite3; sys.path.insert(0, ${JSON.stringify(REPO)})\nimport history\n${code}`;
  const out = execFileSync(process.env.MESH_PYTHON || 'python3', ['-I', '-c', script],
    {cwd: REPO, env: confined(home, extra), encoding: 'utf8', input, timeout: 120000, maxBuffer: 1 << 28});
  return JSON.parse(out.trim().split('\n').pop()!);
}

function probe(home: string, args: string[], input: unknown = null, extra: NodeJS.ProcessEnv = {}): any {
  const out = execFileSync(PROBE, args, {env: confined(home, extra), encoding: 'utf8', input: JSON.stringify(input), timeout: 120000, maxBuffer: 1 << 28});
  return JSON.parse(out.trim().split('\n').pop()!);
}

function sqlite(file: string, sql: string, rows: [string, unknown[]][] = []): void {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  const db = new DatabaseSync(file);
  db.exec(sql);
  for (const [statement, values] of rows) db.prepare(statement).run(...(values as never[]));
  db.close();
}

const OLD = 1_759_000_000_000;   // ms, long settled

function build(home: string, now: number): void {
  const db = path.join(home, 'data', 'opencode', 'opencode.db');
  sqlite(db, `
    CREATE TABLE session (id TEXT, directory TEXT, title TEXT, version TEXT, time_created, time_updated, parent_id TEXT);
    CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
    CREATE TABLE part (id TEXT, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
    CREATE TABLE session_v2 (id TEXT, directory TEXT, title TEXT, version TEXT, time_created, time_updated);
    CREATE TABLE session_message (id TEXT, session_id TEXT, type TEXT, data TEXT);`, [
    ['INSERT INTO session VALUES (?,?,?,?,?,?,?)', ['ses_v1root00001', path.join(home, 'w'), 'Fix the build', '1.2.3', OLD, OLD + 5000, null]],
    ['INSERT INTO session VALUES (?,?,?,?,?,?,?)', ['ses_v1child0001', path.join(home, 'w'), 'Child session - x', '1', OLD, OLD, 'ses_v1root00001']],
    ['INSERT INTO session VALUES (?,?,?,?,?,?,?)', ['ses_v1textdate1', path.join(home, 'w'), 'New session - 2026', '1', 'yesterday', 'today', null]],
    ['INSERT INTO session VALUES (?,?,?,?,?,?,?)', ['ses_v1open00001', path.join(home, 'w'), 'Still writing', '1', now - 1000, now, null]],
    ['INSERT INTO session VALUES (?,?,?,?,?,?,?)', ['not an id', '/x', 't', '1', OLD, OLD, null]],
    ['INSERT INTO session VALUES (?,?,?,?,?,?,?)', ['ses_both0000001', '/old', 'Old copy', '1', OLD, OLD, null]],
    ['INSERT INTO message VALUES (?,?,?,?)', ['m1', 'ses_v1root00001', 1, '{"role":"user"}']],
    ['INSERT INTO message VALUES (?,?,?,?)', ['m2', 'ses_v1root00001', 2, '{"role":"assistant","modelID":"oc-m","tokens":{"input":5,"output":3,"reasoning":1,"cache":{"read":2,"write":1}}}']],
    ['INSERT INTO message VALUES (?,?,?,?)', ['m3', 'ses_v1root00001', 3, '{"role":"assistant","model":{"modelID":"nested-m"},"tokens":"bad"}']],
    ['INSERT INTO message VALUES (?,?,?,?)', ['m4', 'ses_v1root00001', 4, '[1,2]']],
    ['INSERT INTO message VALUES (?,?,?,?)', ['m5', 'ses_v1open00001', 5, '{"role":"user"}']],
    ['INSERT INTO message VALUES (?,?,?,?)', ['m6', 'ses_v1open00001', 6, '{"role":"assistant"}']],
    ['INSERT INTO part VALUES (?,?,?,?,?)', ['p2', 'm1', 'ses_v1root00001', 2, '{"type":"text","text":"second Needle line"}']],
    ['INSERT INTO part VALUES (?,?,?,?,?)', ['p1', 'm1', 'ses_v1root00001', 1, '{"type":"text","text":"first part"}']],
    ['INSERT INTO part VALUES (?,?,?,?,?)', ['p3', 'm2', 'ses_v1root00001', 1, '{"type":"text","text":"the answer"}']],
    ['INSERT INTO part VALUES (?,?,?,?,?)', ['p4', 'm2', 'ses_v1root00001', 2, '{"type":"tool","text":"no"}']],
    ['INSERT INTO part VALUES (?,?,?,?,?)', ['p5', 'm3', 'ses_v1root00001', 1, 'not json']],
    ['INSERT INTO part VALUES (?,?,?,?,?)', ['p6', 'm5', 'ses_v1open00001', 1, '{"type":"text","text":"open prompt"}']],
    ['INSERT INTO part VALUES (?,?,?,?,?)', ['p7', 'm6', 'ses_v1open00001', 1, '{"type":"text","text":"partial answer"}']],
    ['INSERT INTO session_v2 VALUES (?,?,?,?,?,?)', ['ses_v2aaaaaaaa1', path.join(home, 'v'), 'A v2 conversation', '2.0', OLD, OLD + 9000]],
    ['INSERT INTO session_v2 VALUES (?,?,?,?,?,?)', ['ses_both0000001', path.join(home, 'v'), 'New copy', '2.0', OLD, OLD + 1]],
    ['INSERT INTO session_message VALUES (?,?,?,?)', ['a', 'ses_v2aaaaaaaa1', 'user', '{"type":"text","text":"v2 prompt"}']],
    ['INSERT INTO session_message VALUES (?,?,?,?)', ['b', 'ses_v2aaaaaaaa1', 'assistant', '{"content":[{"type":"text","text":"v2 answer"},{"type":"reasoning","text":"x"},{"text":"untyped"}]}']],
    ['INSERT INTO session_message VALUES (?,?,?,?)', ['c', 'ses_v2aaaaaaaa1', 'assistant', '{"content":"not a list"}']],
  ]);
  const codex = path.join(home, '.codex');
  sqlite(path.join(codex, 'state_5.sqlite'), 'CREATE TABLE threads (id, title);', [
    ['INSERT INTO threads VALUES (?,?)', [CODEX_SID, 'A codex   title from its thread']],
    ['INSERT INTO threads VALUES (?,?)', [7, 'Integer id']],
    ['INSERT INTO threads VALUES (?,?)', ['t0', 0]],
    ['INSERT INTO threads VALUES (?,?)', ['t1', 1.5]],
    ['INSERT INTO threads VALUES (?,?)', ['integer-title', 42n]],
    ['INSERT INTO threads VALUES (?,?)', ['empty-title', '']],
    ['INSERT INTO threads VALUES (?,?)', ['tn', null]],
  ]);
  sqlite(path.join(codex, 'state_6.sqlite'), 'CREATE TABLE other (x);');
  const rollout = path.join(codex, 'sessions', '2026', '10', '01', `rollout-2026-10-01T10-00-00-${CODEX_SID}.jsonl`);
  fs.mkdirSync(path.dirname(rollout), {recursive: true});
  fs.writeFileSync(rollout, [
    {type: 'session_meta', timestamp: '2026-10-01T10:00:00Z', payload: {id: CODEX_SID, cwd: path.join(home, 'w'), cli_version: '0.1', source: 'cli'}},
    {type: 'event_msg', timestamp: '2026-10-01T10:00:01Z', payload: {type: 'user_message', message: 'codex prompt'}},
  ].map(r => JSON.stringify(r) + '\n').join(''));
}

const normalize = (value: unknown, home: string): unknown => JSON.parse(JSON.stringify(value).split(home).join('<HOME>'));

describe('history SQLite reads: OCaml against Python', () => {
  test('the OpenCode conversations and codex titles list and detail the same', () => {
    const now = Date.now();
    for (const home of Object.values(roots)) {
      build(home, now);
      fs.writeFileSync(path.join(home, '.codex', 'state_0.sqlite'), 'not a database');
    }
    const py = python(roots.py, 'history.refresh()\nitems, gone, full = history.listing()\nprint(json.dumps({"items": items, "details": [history.detail(i["agent"], i["id"]) for i in items]}))');
    const ml = probe(roots.ml, ['scan']);
    assert.ok(py.items.filter((i: any) => i.agent === 'opencode').length >= 3, JSON.stringify(py.items.map((i: any) => i.id)));
    assert.equal(py.items.find((i: any) => i.id === CODEX_SID)?.title, 'A codex title from its thread');
    assert.deepEqual(normalize(ml, roots.ml), normalize(py, roots.py));
  });

  test('a rescan after new, rewound and deleted messages agrees', () => {
    const now = Date.now();
    build(roots.py, now);
    build(roots.ml, now);
    const change = (home: string): void => {
      const db = new DatabaseSync(path.join(home, 'data', 'opencode', 'opencode.db'));
      db.exec(`INSERT INTO message VALUES ('m7', 'ses_v1root00001', 7, '{"role":"user"}');
        INSERT INTO part VALUES ('p8', 'm7', 'ses_v1root00001', 1, '{"type":"text","text":"a new prompt"}');
        UPDATE session SET time_updated = ${OLD + 60000} WHERE id = 'ses_v1root00001';
        DELETE FROM session_message WHERE id = 'a';
        UPDATE session_v2 SET time_updated = ${OLD + 70000} WHERE id = 'ses_v2aaaaaaaa1';`);
      db.close();
    };
    const code = 'history.refresh()\nchange()\nhistory.refresh()\nitems, gone, full = history.listing()\nprint(json.dumps({"items": items, "details": [history.detail(i["agent"], i["id"]) for i in items]}))';
    // Python changes the store between its two scans from inside the same process
    const pyChange = `def change():\n    con = sqlite3.connect(${JSON.stringify(path.join(roots.py, 'data', 'opencode', 'opencode.db'))})\n    con.executescript(${JSON.stringify(
      `INSERT INTO message VALUES ('m7', 'ses_v1root00001', 7, '{"role":"user"}');
        INSERT INTO part VALUES ('p8', 'm7', 'ses_v1root00001', 1, '{"type":"text","text":"a new prompt"}');
        UPDATE session SET time_updated = ${OLD + 60000} WHERE id = 'ses_v1root00001';
        DELETE FROM session_message WHERE id = 'a';
        UPDATE session_v2 SET time_updated = ${OLD + 70000} WHERE id = 'ses_v2aaaaaaaa1';`)})\n    con.close()\n`;
    const py = python(roots.py, pyChange + code);
    // OCaml: the first scan leaves its cache (history.json), the second process starts from it
    probe(roots.ml, ['scan']);
    change(roots.ml);
    const ml = probe(roots.ml, ['scan']);
    assert.ok(py.items.some((i: any) => i.last_user === 'a new prompt'));
    assert.deepEqual(normalize(ml, roots.ml), normalize(py, roots.py));
  });

  test('the store search: literal, case-insensitive, indexed conversations only', () => {
    const now = Date.now();
    build(roots.py, now);
    build(roots.ml, now);
    const queries = ['needle', 'NEEDLE LINE', 'v2 answer', 'copy', 'Session', '%', '_', "'", 'nothing here', ''];
    const py = python(roots.py, 'history.refresh()\nqs = json.loads(sys.stdin.read())\nprint(json.dumps([history.search_db(q) for q in qs]))', JSON.stringify(queries));
    const ml = probe(roots.ml, ['search'], queries);
    assert.ok(py[0].length === 1 && py[2].length === 1, JSON.stringify(py));
    assert.deepEqual(ml, py);
  });

  test('codex titles of each state database, as _codex_titles reads them', () => {
    build(roots.py, Date.now());
    const dbs = ['state_5.sqlite', 'state_6.sqlite', 'state_7.sqlite'].map(n => path.join(roots.py, '.codex', n));
    fs.writeFileSync(dbs[2], 'x'.repeat(4096));   // not a database
    const py = python(roots.py, `out = []
for db in json.loads(sys.stdin.read()):
    try:
        con = sqlite3.connect(f"file:{db}?mode=ro", uri=True, timeout=1)
        try:
            rows = con.execute("select id, title from threads where title != ''").fetchall()
        finally:
            con.close()
        out.append([[str(i), str(t)] for i, t in rows if t])
    except sqlite3.Error:
        out.append(None)
print(json.dumps(out))`, JSON.stringify(dbs));
    const ml = probe(roots.py, ['titles'], dbs);
    const titles = new Map<string, string>(py[0]);
    assert.equal(titles.get('integer-title'), '42');
    assert.equal(titles.has('empty-title'), false);
    assert.equal(py[1], null);
    assert.equal(py[2], null);
    assert.deepEqual(ml, py);
  });

  test('an absent store holds nothing and an unreadable one keeps what was indexed', () => {
    for (const home of [roots.py, roots.ml]) build(home, Date.now());
    const code = (home: string): string => `history.refresh()\nopen(${JSON.stringify(path.join(home, 'data', 'opencode', 'opencode.db'))}, "wb").write(b"x" * 4096)\nhistory.refresh()\nitems, gone, full = history.listing()\nprint(json.dumps(sorted(i["id"] for i in items)))`;
    const py = python(roots.py, code(roots.py));
    probe(roots.ml, ['scan']);
    fs.writeFileSync(path.join(roots.ml, 'data', 'opencode', 'opencode.db'), 'x'.repeat(4096));
    const ml = (probe(roots.ml, ['scan']).items as any[]).map(i => i.id).sort();
    assert.ok(py.includes('ses_v1root00001'));
    assert.deepEqual(ml, py);
  });
});
