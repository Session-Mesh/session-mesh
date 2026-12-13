// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Exercise the staged app at the nested URL used by site-staging pull-request previews. Absolute
// /static references escape that URL prefix and are refused by this server.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {after, before, test} from 'node:test';
import {chromium, type Browser, type Page} from 'playwright-core';
import {chromiumLaunchOptions} from './helpers/browser-launch.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const CHROMIUM = process.env.MESH_CHROMIUM ?? '';
const skip = !CHROMIUM && !process.env.MESH_REQUIRE_BROWSER ? 'MESH_CHROMIUM not set' : false;
const PREFIX = '/pr-73';
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'site-app-preview-browser-'));
const staged = path.join(scratch, 'site');
const stageScript = path.join(ROOT, '.github', 'scripts', 'site-stage.sh');
const stagedResult = spawnSync('bash', [stageScript, staged], {encoding: 'utf8'});
assert.equal(stagedResult.status, 0, stagedResult.stderr);

let server: http.Server;
let browser: Browser;
let page: Page;
let origin = '';
const cspViolations: string[] = [];
const staticFailures: string[] = [];
const escapedStaticRequests: string[] = [];

function contentType(file: string): string {
  return ({
    '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8',
  } as Record<string, string>)[path.extname(file)] ?? 'application/octet-stream';
}

before(async () => {
  if (skip) return;
  server = http.createServer((request, response) => {
    const pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
    if (!pathname.startsWith(`${PREFIX}/`)) {
      if (/\/(?:static|assets)\//.test(pathname)) escapedStaticRequests.push(pathname);
      response.writeHead(404).end();
      return;
    }
    const file = path.resolve(staged, `.${pathname.slice(PREFIX.length)}`);
    if (!file.startsWith(`${path.resolve(staged)}${path.sep}`) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, {'content-type': contentType(file)}).end(fs.readFileSync(file));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  origin = `http://127.0.0.1:${address.port}`;
  browser = await chromium.launch(chromiumLaunchOptions(CHROMIUM, ['--no-sandbox']));
  page = await browser.newPage();
  page.on('console', (message) => {
    if (/content security policy|violates the following/i.test(message.text())) cspViolations.push(message.text());
  });
  page.on('response', (response) => {
    const pathname = new URL(response.url()).pathname;
    if (pathname.startsWith(`${PREFIX}/static/`) && response.status() >= 400) staticFailures.push(`${pathname}: ${response.status()}`);
  });
  page.on('request', (request) => {
    const pathname = new URL(request.url()).pathname;
    if (/\/(?:static|assets)\//.test(pathname) && !pathname.startsWith(`${PREFIX}/`)) escapedStaticRequests.push(pathname);
  });
});

after(async () => {
  if (browser) await browser.close();
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  fs.rmSync(scratch, {recursive: true, force: true});
});

test('loads the app shell and dynamic modules within the pull-request preview prefix', {skip}, async () => {
  await page.goto(`${origin}${PREFIX}/app/preview/index.html`, {waitUntil: 'domcontentloaded'});
  await page.locator('#btn-sessions').waitFor({state: 'visible', timeout: 15_000});
  assert.match(await page.locator('#app').innerText(), /Sessions/);

  const projects = page.waitForResponse((response) => new URL(response.url()).pathname === `${PREFIX}/static/work-view.js`);
  await page.locator('#btn-projects').click();
  assert.equal((await projects).status(), 200);

  const flow = page.waitForResponse((response) => new URL(response.url()).pathname === `${PREFIX}/static/flow-view.js`);
  await page.locator('#btn-flow').click();
  assert.equal((await flow).status(), 200);

  await page.waitForTimeout(100);
  assert.deepEqual(cspViolations, []);
  assert.deepEqual(staticFailures, []);
  assert.deepEqual(escapedStaticRequests, []);
});

test('the site opens the hosted app and serves its exact callback document on desktop and phone', {skip}, async () => {
  for (const viewport of [{width: 1440, height: 900}, {width: 390, height: 844}]) {
    const visit = await browser.newPage({viewport});
    try {
      await visit.goto(`${origin}${PREFIX}/index.html`, {waitUntil: 'domcontentloaded'});
      await visit.getByRole('link', {name: 'Explore the app preview'}).click();
      await visit.waitForURL(`${origin}${PREFIX}/app/index.html`);
      await visit.locator('#btn-sessions').waitFor({state: 'visible', timeout: 15_000});
      const callback = await visit.goto(`${origin}${PREFIX}/app/callback.html`, {waitUntil: 'domcontentloaded'});
      assert.equal(callback?.status(), 200);
      assert.match(callback?.headers()['content-type'] ?? '', /^text\/html/);
      await visit.locator('#btn-sessions').waitFor({state: 'visible', timeout: 15_000});
    } finally {
      await visit.close();
    }
  }
  assert.deepEqual(cspViolations, []);
  assert.deepEqual(staticFailures, []);
  assert.deepEqual(escapedStaticRequests, []);
});
