// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Regression tests for the History review that hold on the native stack: M4 a search through mesh-web keeps
// the literal scan beside the database hits, N3 the scratch server environment drops the variables that move
// agent data. Every fixture is synthetic and lives under a temporary HOME. The M4 test needs the native helper
// (MESH_HISTORY_CMD, or a dune build in ocaml/_build); MESH_REQUIRE_NATIVE_HISTORY=1 makes its absence a failure.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {afterEach, beforeEach, describe, test} from 'node:test';
import {AGENT_DATA_ENV, scratchHome, removeScratch, startMesh} from './mesh-server-lib.ts';

const REPO = path.resolve(import.meta.dirname, '..');
const BUILT = path.join(REPO, 'ocaml', '_build', 'default', 'bin', 'mesh_history_main.exe');
const BIN = process.env.MESH_HISTORY_CMD || (fs.existsSync(BUILT) ? BUILT : '');
const skip = !BIN && !process.env.MESH_REQUIRE_NATIVE_HISTORY ? 'mesh-history is not built' : false;

const SID = '11111111-2222-4333-8444-555555555555';
const SURROGATE_SID = '22222222-2222-4333-8444-555555555555';

let home: string;
let work: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'hist-review-'));
  work = path.join(home, 'work');
  fs.mkdirSync(work, {recursive: true});
});
afterEach(() => fs.rmSync(home, {recursive: true, force: true}));

const jsonl = (file: string, lines: unknown[]): void => {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, lines.map(l => JSON.stringify(l) + '\n').join(''));
};

const claudeFile = (dir: string, sid: string, text: string, extra: unknown[] = []): string => {
  const file = path.join(home, '.claude', 'projects', dir, `${sid}.jsonl`);
  jsonl(file, [
    {type: 'user', cwd: work, timestamp: '2026-11-01T10:00:00Z', message: {role: 'user', content: `${text} question`}},
    {type: 'assistant', timestamp: '2026-11-01T10:00:05Z', message: {role: 'assistant', content: [{type: 'text', text: `${text} answer`}]}},
    ...extra,
  ]);
  const old = (Date.now() - 3600_000) / 1000;
  fs.utimesSync(file, old, old);
  return file;
};

describe('M4: search merges the literal scan into the database hits', {skip}, () => {
  test('ranked hits come first, then what only a substring scan finds (a tool output the index does not hold)', async () => {
    const testHome = home;
    const mesh = await startMesh('hist-m4-', {MESH_HISTORY_CMD: BIN}, where => {
      home = where.home;   // the fixtures go under the throwaway server's HOME
      claudeFile('-tmp-a', SID, 'the café pineapple harvest');
      jsonl(path.join(home, '.claude', 'projects', '-tmp-b', `${SURROGATE_SID}.jsonl`), [
        {type: 'user', cwd: work, timestamp: '2026-11-01T10:00:00Z', message: {role: 'user', content: 'an unrelated question'}},
        {type: 'user', timestamp: '2026-11-01T10:00:02Z', toolUseResult: {stdout: 'x'},
          message: {role: 'user', content: [{type: 'tool_result', tool_use_id: 't', content: 'superpineapplejuice'}]}}]);
      home = testHome;
    });
    try {
      const get = async (q: string): Promise<string[]> => {
        const response = await fetch(`${mesh.base}/api/history/search?q=${encodeURIComponent(q)}`, {headers: {Authorization: `Bearer ${mesh.token()}`}});
        assert.equal(response.status, 200);
        return response.json() as Promise<string[]>;
      };
      await fetch(`${mesh.base}/api/history`, {headers: {Authorization: `Bearer ${mesh.token()}`}});   // starts the first scan
      let live = false;
      for (let attempt = 0; attempt < 100 && !live; attempt += 1) {
        // "cafe" finds "café" only through the database (accents folded): it is how the test knows the database is live
        live = (await get('cafe')).includes(`claude:${SID}`);
        if (!live) await new Promise(resolve => setTimeout(resolve, 100));
      }
      assert.ok(live, 'the database became live');
      assert.deepEqual(await get('pineapple'), [`claude:${SID}`, `claude:${SURROGATE_SID}`]);
      assert.deepEqual(await get('perpineapplejui'), [`claude:${SURROGATE_SID}`], 'a substring: only the literal scan finds it');
    } finally {
      await mesh.stop();
    }
  });
});

describe('N3: the scratch server environment drops the variables that move agent data', () => {
  test('a developer\'s XDG_DATA_HOME, OPENCODE_DB, COPILOT_HOME, VIBE_HOME, GEMINI_CLI_HOME and PI_CODING_AGENT_DIR do not reach the server', async () => {
    const saved = AGENT_DATA_ENV.map(name => [name, process.env[name]] as const);
    for (const name of AGENT_DATA_ENV) process.env[name] = path.join(os.tmpdir(), 'not-the-real-one');
    let where;
    try {
      where = await scratchHome('hist-n3-', {VIBE_HOME: 'explicit-override'});
    } finally {
      for (const [name, value] of saved) {
        if (value === undefined) delete process.env[name]; else process.env[name] = value;
      }
    }
    try {
      for (const name of AGENT_DATA_ENV.filter(n => n !== 'VIBE_HOME')) assert.equal(where.env[name], undefined, name);
      assert.equal(where.env.VIBE_HOME, 'explicit-override', 'a value the test passes itself is kept');
      assert.equal(where.env.HOME, where.home);
    } finally {
      removeScratch(where.scratch);
    }
  });
});
