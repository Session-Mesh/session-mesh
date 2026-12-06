// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Regression test for the third History review that concerns the page (static/app.js): m5 liveOf prefers a
// session with a reported id over one whose id was guessed.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import {describe, test} from 'node:test';

const REPO = path.resolve(import.meta.dirname, '..');
const SID = '11111111-2222-4333-8444-555555555555';

describe('m5: liveOf prefers a session whose id was reported over one whose id was guessed', () => {
  test('the first match of the list is not taken when a later one has a reported id', () => {
    const source = fs.readFileSync(path.join(REPO, 'static', 'app.js'), 'utf8');
    const match = /function liveOf\(sid, agent = null\) \{[\s\S]*?\n\}\n/.exec(source);
    assert.ok(match, 'liveOf is in app.js');
    const guessing = {id: 'a', agent: {type: 'claude', session_id: SID, identity_source: 'history_cwd'}};
    const reported = {id: 'b', agent: {type: 'claude', session_id: SID, identity_source: 'claude_hook'}};
    const other = {id: 'c', agent: {type: 'codex', session_id: SID, identity_source: 'codex_process'}};
    const run = (mesh: unknown[], external: unknown[], ...args: unknown[]): string | null => {
      const context = vm.createContext({data: {mesh, external}, args});
      return vm.runInContext(`${match[0]}\n(() => liveOf(...args))()?.id ?? null`, context) as string | null;
    };
    assert.equal(run([guessing, reported], [], SID, 'claude'), 'b');
    assert.equal(run([guessing], [reported], SID, 'claude'), 'b');
    assert.equal(run([guessing], [], SID, 'claude'), 'a', 'a guess alone still shows the conversation as live');
    assert.equal(run([guessing, other], [], SID, 'codex'), 'c');
    assert.equal(run([], [], SID, 'claude'), null);
    assert.equal(run([guessing], [], '', 'claude'), null);
  });
});
