// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Regression tests for the second History review that hold on the native stack: the message refusing the
// resume of a conversation whose id is only a guess is translated, and the search route of mesh-web answers
// short and multiline queries with an empty list before any backend is asked. Every fixture is synthetic and
// lives under a temporary HOME.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {describe, test} from 'node:test';
import {startMesh} from './mesh-server-lib.ts';

const REPO = path.resolve(import.meta.dirname, '..');
const SID = '11111111-2222-4333-8444-555555555555';

describe('M-B: an id guessed from the folder history is display-only', () => {
  test('that message is translated: a row of server-messages.json and the en and fr catalogues', () => {
    const table = JSON.parse(fs.readFileSync(path.join(REPO, 'static', 'i18n', 'server-messages.json'), 'utf8')) as {pattern: string; key: string}[];
    const text = 'claude may still be running in the mesh: its conversation id is only a guess, check that terminal first';
    const row = table.find(r => new RegExp(r.pattern).test(text));
    assert.equal(row?.key, 'server.agentMaybeRunning');
    for (const lang of ['en', 'fr']) {
      const catalogue = JSON.parse(fs.readFileSync(path.join(REPO, 'static', 'i18n', `${lang}.json`), 'utf8')) as Record<string, string>;
      assert.match(catalogue['server.agentMaybeRunning'] ?? '', /\{agent\}.*\{host\}/, lang);
    }
  });
});

describe('search route: the query guard precedes every backend', () => {
  test('short and multiline queries find nothing, though a longer query finds the conversation', async () => {
    const mesh = await startMesh('hist-guard-', {}, where => {
      const file = path.join(where.home, '.claude', 'projects', '-w', `${SID}.jsonl`);
      fs.mkdirSync(path.dirname(file), {recursive: true});
      fs.writeFileSync(file, `${JSON.stringify({type: 'user', cwd: '/w', timestamp: '2026-11-01T10:00:00Z',
        message: {role: 'user', content: 'hello there, abacus'}})}\n`);
      const old = (Date.now() - 3600_000) / 1000;
      fs.utimesSync(file, old, old);
    });
    try {
      const get = async (q: string): Promise<unknown> => {
        const response = await fetch(`${mesh.base}/api/history/search?q=${encodeURIComponent(q)}`, {headers: {Authorization: `Bearer ${mesh.token()}`}});
        assert.equal(response.status, 200, q);
        return response.json();
      };
      await fetch(`${mesh.base}/api/history`, {headers: {Authorization: `Bearer ${mesh.token()}`}});   // starts the first scan
      let found = false;
      for (let attempt = 0; attempt < 100 && !found; attempt += 1) {
        found = JSON.stringify(await get('hello')).includes(SID);
        if (!found) await new Promise(resolve => setTimeout(resolve, 100));
      }
      assert.ok(found, 'a query of five letters finds the conversation');
      for (const q of ['he', 'hello\nthere', 'hello\rthere', '  ab  ']) assert.deepEqual(await get(q), [], JSON.stringify(q));
    } finally {
      await mesh.stop();
    }
  });
});
