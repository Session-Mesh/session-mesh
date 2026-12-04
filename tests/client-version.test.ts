// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The server announces its client version (CV-1): a short hash of the served client files, in every
// /api/sessions reply and in the page itself (GET /), that changes when a client file changes. Driven
// over HTTP on a throwaway server.py started from a copy of the source tree, so that a test can change
// a static file; this is the differential for the later OCaml front server, which must answer the same.
import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import type {ChildProcess} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, before, describe, test} from 'node:test';
import {REPO, removeScratch, runServer, scratchHome, stopServer, type Scratch} from './mesh-server-lib.ts';

// server.py CLIENT_FILES, then every catalog under static/i18n/.
const CLIENT_FILES = ['index.html', 'i18n.js', 'folder-state.js', 'history-state.js', 'session-activity.js',
  'demo-catalog.js', 'pane-actions.js', 'workspace-spec.js', 'terminal-links.js', 'shortcuts.js', 'update-notice.js', 'claude-config-notice.js',
  'sessions-progress.js', 'projects.js', 'project-catalog.js', 'work-view.js', 'flow-view.js', 'flow.css', 'app.js',
  'local-entry.js', 'style.css', 'backend-account-panel.css', 'themes.js', 'themes.css', 'sw.js', 'board.html'];
const CATALOGS = ['i18n/en.json', 'i18n/fr.json', 'i18n/languages.json', 'i18n/server-messages.json'];

const SKIP_TOP = new Set(['.git', 'node_modules', 'ocaml', 'tests', 'site', 'docs', '.venv', '__pycache__']);

let where: Scratch;
let child: ChildProcess;
let source: string;
let cookie: string;

function copySource(destination: string): void {
  fs.mkdirSync(destination);
  for (const entry of fs.readdirSync(REPO)) {
    if (SKIP_TOP.has(entry)) continue;
    fs.cpSync(path.join(REPO, entry), path.join(destination, entry), {
      recursive: true,
      filter: from => path.basename(from) !== '__pycache__' && path.basename(from) !== 'vendor',
    });
  }
  // The vendored libraries are large and not client files: the copy shares them read-only.
  fs.symlinkSync(path.join(REPO, 'static', 'vendor'), path.join(destination, 'static', 'vendor'));
}

async function get(route: string): Promise<Response> {
  return fetch(`http://127.0.0.1:${where.port}${route}`, {headers: {Cookie: cookie}});
}
async function sessionsVersion(): Promise<string> {
  return ((await (await get('/api/sessions')).json()) as {client_version: string}).client_version;
}
async function page(): Promise<string> { return (await get('/')).text(); }

describe('client version', () => {
before(async () => {
  where = await scratchHome('client-version-');
  source = path.join(where.scratch, 'src');
  copySource(source);
  const started = await runServer(where, source);
  assert.ok(started.result.listened, started.result.output);
  child = started.child;
  const token = fs.readFileSync(path.join(where.confDir, 'token'), 'utf8').trim();
  cookie = `mesh_auth=${createHmac('sha256', token).update('session-mesh').digest('hex')}`;
});
after(async () => {
  if (child) await stopServer(child);
  if (where) removeScratch(where.scratch);
});

  test('/api/sessions carries a short client version', async () => {
    assert.match(await sessionsVersion(), /^[0-9a-f]{12}$/);
  });

  test('the page carries the version it was served', async () => {
    const html = await page();
    assert.ok(html.includes(`<meta name="client-version" content="${await sessionsVersion()}">`));
    assert.ok(!html.includes('__CLIENT_VERSION__'));
  });

  test('the page versions the checked-in TypeScript bundle', async () => {
    const html = await page();
    for (const name of ['folder-state', 'session-activity', 'demo-catalog', 'workspace-spec', 'themes'])
      assert.match(html, new RegExp(`<script src="/static/${name}\\.js\\?v=\\d+"></script>`), name);
    assert.match(html, /<link rel="stylesheet" href="\/static\/themes\.css\?v=\d+">/);
  });

  test('the version is stable while no client file changes', async () => {
    assert.equal(await sessionsVersion(), await sessionsVersion());
  });

  // Each step appends to one file of the copy and expects a new version; this covers the colour themes
  // (themes.js, themes.css), the translation runtime and the catalogs along with every other client file.
  for (const name of [...CLIENT_FILES, ...CATALOGS]) {
    test(`the version changes when ${name} changes`, async () => {
      const before = await sessionsVersion();
      const file = path.join(source, 'static', name);
      // JSON catalogs stay valid JSON: whitespace changes the bytes but not the content.
      fs.appendFileSync(file, name.endsWith('.json') ? '\n' : '\n/* deployed */\n');
      assert.notEqual(await sessionsVersion(), before);
    });
  }

  test('the version changes when a language is added', async () => {
    const before = await sessionsVersion();
    fs.writeFileSync(path.join(source, 'static', 'i18n', 'de.json'), '{}\n');
    assert.notEqual(await sessionsVersion(), before);
  });
});
