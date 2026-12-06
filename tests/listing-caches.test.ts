// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The conversation names the listing keeps (mesh-history --conversation-names) are written only when they
// changed: an unchanged listing keeps the file, a changed one replaces it.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {describe, test} from 'node:test';

const REPO = path.resolve(import.meta.dirname, '..');

function tempHome(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'listing-caches-'));
}

describe('conversation names are persisted only when changed', () => {
  test('an unchanged listing keeps the file; a changed listing replaces it', () => {
    const home = tempHome();
    try {
      const conf = path.join(home, 'conf');
      const file = path.join(conf, 'conversation-names.json');
      const helper = process.env.MESH_MESH_HISTORY_CMD
        || path.join(REPO, 'ocaml', '_build', 'default', 'bin', 'mesh_history_main.exe');
      const stamp = () => {
        const {ino, mtimeNs} = fs.statSync(file, {bigint: true});
        return {ino, mtimeNs};
      };
      type Entry = {name: string; seen: number; label: string; aliases: string[]};
      const entries = (): Entry[] => JSON.parse(fs.readFileSync(file, 'utf8'));
      const sessions = Array.from({length: 30}, (_, i) => ({
        name: 's' + i,
        created: 100 + i,
        label: 'L' + i,
        agent: {type: 'claude', session_id: 'abcdefgh-' + String(i).padStart(4, '0'), identity_source: 'pid_metadata'},
      }));
      const observe = (now: number) => {
        const request = {version: 1, op: 'observe', sessions, now, project: false};
        const output = execFileSync(helper, ['--conversation-names'], {
          env: {MESH_CONF_DIR: conf},
          input: JSON.stringify(request) + '\n',
          encoding: 'utf8',
          timeout: 120_000,
        });
        assert.deepEqual(JSON.parse(output), {version: 1, result: null});
      };
      const firstSeen = Math.floor(Date.now() / 1000) - 100;
      observe(firstSeen);
      const first = stamp();
      observe(firstSeen + 1);
      assert.deepEqual(stamp(), first);
      const unchanged = entries();
      assert.equal(unchanged.length, sessions.length);
      assert.deepEqual([...new Set(unchanged.map(entry => entry.seen))], [firstSeen],
        'an unchanged entry keeps its time');

      sessions[3].label = 'Renamed';
      observe(firstSeen + 2);
      assert.notEqual(stamp().ino, first.ino);
      const saved = entries();
      const changed = saved.find(entry => entry.name === 's3');
      assert.ok(changed);
      assert.deepEqual([changed.label, changed.aliases, changed.seen], ['Renamed', ['s3', 'L3', 'Renamed'], firstSeen + 2]);
      // As before: once an entry changed in this listing, the entries handled after it are stamped too.
      assert.equal(saved.find(entry => entry.name === 's4')?.seen, firstSeen + 2);
    } finally {
      fs.rmSync(home, {recursive: true, force: true});
    }
  });
});
