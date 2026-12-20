// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {test} from 'node:test';
import {chromium} from 'playwright-core';
import {chromiumLaunchOptions} from './helpers/browser-launch.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const ISSUER = 'https://issuer.example.test';
const BASE = 'https://site.example.test/pr-73/';
const CHROMIUM = process.env.MESH_CHROMIUM ?? '';
const skip = !CHROMIUM && !process.env.MESH_REQUIRE_BROWSER ? 'MESH_CHROMIUM not set' : false;

test('publication takes the approval from an Actions secret, separate from the proposed site variable', () => {
  const workflow = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'site.yml'), 'utf8');
  assert.match(workflow, /MESH_SITE_ACCOUNT_ISSUER: \$\{\{ vars\.MESH_SITE_ACCOUNT_ISSUER \}\}/);
  assert.match(workflow, /MESH_SITE_APPROVED_ACCOUNT_ISSUER: \$\{\{ vars\.MESH_SITE_ACCOUNT_ISSUER && secrets\.MESH_SITE_APPROVED_ACCOUNT_ISSUER \|\| '' \}\}/);
  assert.doesNotMatch(workflow, /vars\.MESH_SITE_APPROVED_ACCOUNT_ISSUER/);
});

function staged(issuer = ISSUER, approved = ISSUER, base = BASE, runnerV1 = false, profile = '', approvedProfile = profile) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'site-public-account-'));
  const output = path.join(scratch, 'site');
  const env = {...process.env, SITE_URL: base, MESH_SITE_ACCOUNT_ISSUER: issuer,
    MESH_SITE_APPROVED_ACCOUNT_ISSUER: approved,
    MESH_SITE_RUNNER_PROFILE: profile, MESH_SITE_APPROVED_RUNNER_PROFILE: approvedProfile,
    MESH_SITE_RUNNER_V1: runnerV1 ? '1' : '', MESH_SITE_APPROVED_RUNNER_V1: runnerV1 ? '1' : ''};
  const run = spawnSync('bash', ['.github/scripts/site-stage.sh', output],
    {cwd: ROOT, env, encoding: 'utf8'});
  return {scratch, output, env, run, remove: () => fs.rmSync(scratch, {recursive: true, force: true})};
}

test('runner document and provider require separate explicit site approval', () => {
  const off = staged();
  try {
    assert.equal(off.run.status, 0, off.run.stderr);
    assert.equal(fs.existsSync(path.join(off.output, 'static/public-runner-config.js')), false);
    for (const page of ['app/index.html', 'app/callback.html'])
      assert.doesNotMatch(fs.readFileSync(path.join(off.output, page), 'utf8'), /mesh-public-runner-app/);
  } finally { off.remove(); }
  const on = staged(ISSUER, ISSUER, BASE, true);
  try {
    assert.equal(on.run.status, 0, on.run.stderr);
    assert.equal(verify(on.output, on.env).status, 0);
    for (const page of ['app/index.html', 'app/callback.html']) {
      const html = fs.readFileSync(path.join(on.output, page), 'utf8');
      assert.match(html, /<meta name="mesh-public-runner-app" content="v1">/);
      assert.ok(html.indexOf('public-runner-config.js') < html.indexOf('public-runner-provider.js'));
      assert.ok(html.indexOf('public-runner-provider.js') < html.indexOf('public-account-entry.js'));
    }
    const denied = {...on.env, MESH_SITE_APPROVED_RUNNER_V1: ''};
    assert.notEqual(verify(on.output, denied).status, 0);
  } finally { on.remove(); }
});

test('only the managed app advertises a standalone launch into its own app directory', () => {
  for (const profile of ['', 'managed-v1']) {
    const site = staged(ISSUER, ISSUER, BASE, true, profile);
    try {
      assert.equal(site.run.status, 0, site.run.stderr);
      const read = (file: string) => fs.readFileSync(path.join(site.output, file), 'utf8');
      for (const asset of ['static/vendor/marked.min.js', 'static/vendor/purify.min.js']) {
        assert.equal(fs.existsSync(path.join(site.output, asset)), !!profile);
        if (profile) assert.equal(read(asset), fs.readFileSync(asset, 'utf8'));
      }
      const file = 'static/managed.webmanifest';
      for (const page of ['app/index.html', 'app/callback.html', 'app/preview/index.html']) {
        assert.equal(read(page).includes('rel="manifest"'), !!profile && page === 'app/index.html');
      }
      assert.equal(fs.existsSync(path.join(site.output, file)), !!profile);
      if (!profile) continue;
      assert.match(read('app/index.html'), /href="\.\.\/static\/managed\.webmanifest"/);
      const manifest = JSON.parse(read(file));
      const url = new URL(file, BASE);
      assert.equal(manifest.display, 'standalone');
      for (const field of ['scope', 'start_url']) {
        assert.equal(new URL(manifest[field], url).href, new URL('app/', BASE).href);
      }
      assert.equal(manifest.icons.length, 3);
      for (const icon of manifest.icons) {
        const src = new URL(icon.src, url);
        assert.ok(src.href.startsWith(new URL('static/icons/', BASE).href));
        assert.ok(fs.existsSync(path.join(site.output, src.pathname.slice(new URL(BASE).pathname.length))));
      }
    } finally { site.remove(); }
  }
});

test('managed runner stage requires an independent profile approval and uses only the issuer host', () => {
  const on = staged(ISSUER + ':9443', ISSUER + ':9443', BASE, true, 'managed-v1');
  try {
    assert.equal(on.run.status, 0, on.run.stderr);
    const config = fs.readFileSync(path.join(on.output, 'static/public-runner-config.js'), 'utf8');
    assert.equal(config, 'window.MESH_PUBLIC_RUNNER_V1_CONFIG = Object.freeze(' + JSON.stringify({
      enabled: true, browserRenewalV1: true, stun: 'stun:issuer.example.test:3478', runnerAttachmentV1: true,
    }) + ');\n');
    assert.notEqual(verify(on.output, {...on.env, MESH_SITE_APPROVED_RUNNER_PROFILE: ''}).status, 0);
    assert.notEqual(verify(on.output, {...on.env, MESH_SITE_APPROVED_RUNNER_V1: ''}).status, 0);
  } finally { on.remove(); }
  for (const [runner, profile, approval] of [
    [false, 'managed-v1', 'managed-v1'], [true, 'unknown', 'unknown'],
    [true, '', 'managed-v1'], [true, 'managed-v1', ''], [true, '', 'unknown'],
  ] as const) {
    const denied = staged(ISSUER, ISSUER, BASE, runner, profile, approval);
    try { assert.notEqual(denied.run.status, 0); } finally { denied.remove(); }
  }
});

function verify(output: string, env: NodeJS.ProcessEnv) {
  return spawnSync(process.execPath, ['.github/scripts/site-csp-check.mjs',
    path.join(ROOT, 'site', 'index.html'), output, path.join(ROOT, 'site')],
  {cwd: ROOT, env, encoding: 'utf8'});
}

test('configured Pages artifact has exact first-party config, callback, CSP and manifest', () => {
  const artifact = staged();
  try {
    assert.equal(artifact.run.status, 0, artifact.run.stderr);
    const configPath = path.join(artifact.output, 'static', 'public-account-config.js');
    const config = fs.readFileSync(configPath, 'utf8');
    assert.equal(config, `window.MESH_PUBLIC_ACCOUNT_AUTH_CONFIG = Object.freeze(${JSON.stringify({
      enabled: true, issuer: ISSUER, clientId: 'mesh-web', redirectUri: `${BASE}app/callback.html`,
    })});\n`);
    const manifest = JSON.parse(fs.readFileSync(path.join(artifact.output, 'app', 'preview', 'manifest.json'), 'utf8'));
    const entry = manifest.files.find((item: {path: string}) => item.path === 'static/public-account-config.js');
    assert.equal(entry?.sha256, crypto.createHash('sha256').update(config).digest('hex'));
    for (const page of ['app/index.html', 'app/callback.html']) {
      const html = fs.readFileSync(path.join(artifact.output, page), 'utf8');
      assert.match(html, /connect-src 'self' https:\/\/issuer\.example\.test;/);
      assert.ok(html.indexOf('public-account-config.js') > 0);
      assert.ok(html.indexOf('public-account-config.js') < html.indexOf('themes.js'));
      if (page === 'app/callback.html') {
        assert.ok(html.indexOf('public-account-callback-bootstrap.js') < html.indexOf('public-account-config.js'));
      }
    }
    const preview = fs.readFileSync(path.join(artifact.output, 'app', 'preview', 'index.html'), 'utf8');
    assert.match(preview, /connect-src 'self';/);
    assert.doesNotMatch(preview, /public-account-config\.js|issuer\.example\.test/);
  } finally { artifact.remove(); }
});

test('publication refuses a proposed issuer alone, mismatched approval and malformed origins', () => {
  for (const [issuer, approved, base] of [
    [ISSUER, '', BASE], [ISSUER, 'https://other.example.test', BASE],
    ['http://issuer.example.test', 'http://issuer.example.test', BASE],
    ['https://issuer.example.test/path', 'https://issuer.example.test/path', BASE],
    ['https://issuer.example.test"x', 'https://issuer.example.test"x', BASE],
    ['https://issuer.example.test;x', 'https://issuer.example.test;x', BASE],
    [ISSUER, ISSUER, 'http://site.example.test/'],
  ]) {
    const artifact = staged(issuer, approved, base);
    try { assert.notEqual(artifact.run.status, 0, `${issuer} / ${approved} / ${base}`); }
    finally { artifact.remove(); }
  }
  const off = staged('', '', BASE);
  try {
    assert.equal(off.run.status, 0, off.run.stderr);
    assert.equal(fs.existsSync(path.join(off.output, 'static', 'public-account-config.js')), false);
    assert.doesNotMatch(fs.readFileSync(path.join(off.output, 'app', 'index.html'), 'utf8'), /public-account-config\.js/);
  } finally { off.remove(); }
});

test('the trusted verifier rejects an approved issuer outside CSP host-source syntax', () => {
  const artifact = staged();
  try {
    assert.equal(artifact.run.status, 0, artifact.run.stderr);
    const result = verify(artifact.output, {...artifact.env,
      MESH_SITE_APPROVED_ACCOUNT_ISSUER: 'https://issuer.example.test"x'});
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /requires a canonical HTTPS issuer/);
  } finally { artifact.remove(); }
});

test('the trusted verifier rejects a tampered config even if its manifest hash is rewritten', () => {
  const artifact = staged();
  try {
    assert.equal(artifact.run.status, 0, artifact.run.stderr);
    const configPath = path.join(artifact.output, 'static', 'public-account-config.js');
    const changed = fs.readFileSync(configPath, 'utf8').replace(ISSUER, 'https://other.example.test');
    fs.writeFileSync(configPath, changed);
    const manifestPath = path.join(artifact.output, 'app', 'preview', 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    manifest.files.find((item: {path: string}) => item.path === 'static/public-account-config.js').sha256 =
      crypto.createHash('sha256').update(changed).digest('hex');
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    const result = verify(artifact.output, artifact.env);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /independently approved issuer/);
  } finally { artifact.remove(); }
});

test('configured full Pages page shows Account and clears callback before app scripts on desktop and phone', {skip}, async () => {
  const artifact = staged();
  assert.equal(artifact.run.status, 0, artifact.run.stderr);
  const prefix = '/pr-73';
  const server = http.createServer((request, response) => {
    const pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
    if (!pathname.startsWith(`${prefix}/`)) { response.writeHead(404).end(); return; }
    const file = path.resolve(artifact.output, `.${pathname.slice(prefix.length)}`);
    if (!file.startsWith(`${artifact.output}${path.sep}`) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      response.writeHead(404).end(); return;
    }
    const type = path.extname(file) === '.js' ? 'text/javascript' : path.extname(file) === '.css' ? 'text/css' : 'text/html';
    response.writeHead(200, {'content-type': type}).end(fs.readFileSync(file));
  });
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const origin = `http://127.0.0.1:${address.port}`;
    browser = await chromium.launch(chromiumLaunchOptions(CHROMIUM, ['--no-sandbox']));
    for (const viewport of [{width: 1440, height: 900}, {width: 390, height: 844}]) {
      const page = await browser.newPage({viewport});
      const violations: string[] = [];
      const escaped: string[] = [];
      page.on('console', message => { if (/content security policy|violates the following/i.test(message.text())) violations.push(message.text()); });
      page.on('request', request => {
        const url = new URL(request.url());
        if (/\/(?:static|assets)\//.test(url.pathname) && !url.pathname.startsWith(`${prefix}/`)) escaped.push(url.pathname);
      });
      try {
        await page.goto(`${origin}${prefix}/app/index.html`, {waitUntil: 'domcontentloaded'});
        if (viewport.width < 600) {
          await page.locator('#btn-menu').click();
          await page.locator('#btn-mobile-actions').click();
          await page.locator('[data-mobile-action="btn-account"]').click();
        } else {
          await page.locator('#btn-account').click();
        }
        assert.equal(await page.locator('.account-remote').evaluate(element => (element as HTMLElement).hidden), false);
        assert.equal(await page.locator('#account-public-sign-in').evaluate(element => (element as HTMLElement).hidden), false);
        await page.route('**/static/themes.js', route => route.fulfill({contentType: 'text/javascript',
          body: `window.MESH_THEMES_SAW_FRAGMENT = location.hash;\n${fs.readFileSync(path.join(artifact.output, 'static', 'themes.js'), 'utf8')}`}));
        await page.goto(`${origin}${prefix}/app/callback.html#code=once&state=nonce&iss=issuer`, {waitUntil: 'domcontentloaded'});
        assert.equal(new URL(page.url()).hash, '');
        assert.equal(await page.evaluate(() => (window as Window & {MESH_THEMES_SAW_FRAGMENT?: string}).MESH_THEMES_SAW_FRAGMENT), '');
        assert.deepEqual(violations, []);
        assert.deepEqual(escaped, []);
      } finally { await page.close(); }
    }
  } finally {
    if (browser) await browser.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
    artifact.remove();
  }
});

for (const profile of ['', 'managed-v1']) test(
  `approved runner artifact boots its real provider before Account on desktop and phone (${profile || 'default'})`,
  {skip}, async () => {
  const artifact = staged(ISSUER, ISSUER, BASE, true, profile);
  assert.equal(artifact.run.status, 0, artifact.run.stderr);
  const prefix = '/pr-73';
  const server = http.createServer((request, response) => {
    const pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
    if (!pathname.startsWith(`${prefix}/`)) { response.writeHead(404).end(); return; }
    const file = path.resolve(artifact.output, `.${pathname.slice(prefix.length)}`);
    if (!file.startsWith(`${artifact.output}${path.sep}`) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      response.writeHead(404).end(); return;
    }
    const type = path.extname(file) === '.js' ? 'text/javascript' : path.extname(file) === '.css' ? 'text/css' : 'text/html';
    response.writeHead(200, {'content-type': type}).end(fs.readFileSync(file));
  });
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    browser = await chromium.launch(chromiumLaunchOptions(CHROMIUM, ['--no-sandbox']));
    for (const width of [1440, 390]) {
      const page = await browser.newPage({viewport: {width, height: 844}, isMobile: width === 390, hasTouch: width === 390});
      try {
        await page.goto(`http://127.0.0.1:${address.port}${prefix}/app/index.html`, {waitUntil: 'domcontentloaded'});
        await page.waitForFunction(() => Boolean((window as any).MESH_PUBLIC_RUNNER_PAIRING_V1?.enabled));
        assert.equal(await page.evaluate(() => (window as any).MESH_PUBLIC_RUNNER_PAIRING_V1.interactiveMesh), true);
        assert.equal(await page.locator('#account-public-sign-in').evaluate(element => (element as HTMLElement).hidden), false);
        assert.deepEqual(await page.evaluate(() => (window as any).MESH_PUBLIC_RUNNER_V1_CONFIG), profile
          ? {enabled: true, browserRenewalV1: true, runnerAttachmentV1: true, stun: 'stun:issuer.example.test:3478'}
          : {enabled: true});
        await page.evaluate(() => {
          (window as any).runnerDialog = (window as any).MESH_PUBLIC_RUNNER_PAIRING_V1.resolve(
            {registrationId: 'reg', runnerId: 'runner'}, 'A'.repeat(43), new AbortController().signal);
        });
        await page.locator('.public-runner-pairing').waitFor({state: 'visible'});
        if (profile) {
          const rendered = await page.evaluate(async () => {
            const reader = (window as any).MeshPaneActions.transportDocuments;
            const outputs = [];
            for (const [ext, body] of [['.md', '# Sample'], ['.html', '<h1>Sample</h1><script>unsafe()</script>'],
              ['.diff', '+ <test>'], ['.patch', '- <old>'], ['.ts', 'const x = 1;']]) {
              const result = await reader.readDocument(async () => new Response(body),
                {kind: 'file', url: '/view/example', ext, inert: false, source: false}, {omitted: 'omitted'});
              outputs.push(result.srcdoc);
            }
            return outputs;
          });
          assert.match(rendered[0], /<h1>Sample<\/h1>/);
          assert.match(rendered[1], /<h1>Sample<\/h1>/);
          assert.doesNotMatch(rendered[1], /unsafe\(\)/);
          assert.match(rendered[2], /class="added">\+ &lt;test&gt;/);
          assert.match(rendered[3], /class="deleted">- &lt;old&gt;/);
          assert.match(rendered[4], /const x = 1;/);
          const dialog = page.locator('.public-runner-pairing');
          const scan = dialog.getByRole('button', {name: 'Scan QR code'});
          const input = dialog.locator('textarea');
          assert.ok(await scan.isVisible());
          await input.fill('partial invitation');
          assert.equal(await scan.isVisible(), false);
          await input.fill('');
          assert.ok(await scan.isVisible());
          assert.equal(await dialog.locator('video').count(), 0);
        }
        await page.locator('.public-runner-pairing button').last().click();
        assert.equal(await page.evaluate(async () => await (window as any).runnerDialog), null);
        if (width === 1440 && !profile) {
          // Exercise the generated pane-actions.js and app.js served by this artifact.
          // A stale bundle aborts the manual pairing dialog after the discovery deadline.
          const manual = await page.evaluate(async () => {
            let attempt: AbortSignal | undefined;
            window.dispatchEvent(new CustomEvent('mesh-login-ready', {detail: {
              readDiscovery: async () => Response.json([{registration_id: 'reg', runner_id: 'runner'}]),
              selectRegistration: async (_runner: unknown, signal: AbortSignal) => {
                attempt = signal;
                await new Promise(resolve => setTimeout(resolve, 11_000));
                return signal.aborted ? 'unavailable' : 'pending';
              },
            }}));
            const host = document.querySelector<HTMLElement>('#account-remote-discovery')!;
            for (let i = 0; i < 50 && !host.querySelector('button[data-runner-select]'); i++)
              await new Promise(resolve => setTimeout(resolve, 20));
            host.querySelector<HTMLButtonElement>('button[data-runner-select]')!.click();
            await new Promise(resolve => setTimeout(resolve, 11_100));
            const result = {aborted: attempt?.aborted,
              status: host.querySelector('[role="status"]')?.textContent};
            window.dispatchEvent(new Event('mesh-login-ended'));
            return result;
          });
          assert.deepEqual(manual, {aborted: false,
            status: 'Waiting for the runner. Reconnecting after a disconnect can take a moment. Check the runner for an approval prompt.'});
        }
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
      } finally { await page.close(); }
    }
  } finally {
    if (browser) await browser.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
    artifact.remove();
  }
});

test('managed app keeps sign-in and runner discovery connected across its staged callback', {skip}, async () => {
  const origin = new URL(BASE).origin;
  const callback = BASE + 'app/callback.html';
  const site = staged(ISSUER, ISSUER, BASE, true, 'managed-v1');
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    assert.equal(site.run.status, 0, site.run.stderr);
    browser = await chromium.launch(chromiumLaunchOptions(CHROMIUM, ['--no-sandbox']));
    for (const width of [1440, 390]) {
      const page: import('playwright-core').Page = await browser.newPage({viewport: {width, height: 844}, isMobile: width === 390, hasTouch: width === 390});
      const requests: string[] = [];
      const urls: string[] = [];
      try {
        await page.route('**/*', async route => {
          const request = route.request();
          const url = new URL(request.url());
          if (url.href.startsWith(BASE)) {
            const relative = url.pathname.slice(new URL(BASE).pathname.length);
            const file = path.resolve(site.output, relative === 'app/' ? 'app/index.html' : relative);
            if (!file.startsWith(site.output + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile())
              return route.fulfill({status: 404});
            return route.fulfill({path: file, headers: {'cache-control': 'no-store', 'referrer-policy': 'no-referrer'}});
          }
          if (url.origin !== ISSUER) return route.abort();
          const headers = {'access-control-allow-origin': origin, 'cache-control': 'no-store'};
          if (request.method() === 'OPTIONS') return route.fulfill({status: 204, headers: {...headers,
            'access-control-allow-methods': 'POST', 'access-control-allow-headers': 'authorization,content-type'}});
          requests.push(request.method() + ' ' + url.pathname);
          if (url.pathname === '/app-auth/authorize') return route.fulfill({contentType: 'text/html', body: '<title>Sign in</title>'});
          if (url.pathname === '/app-auth/token') {
            urls.push(page.url());
            return route.fulfill({headers, json: {access_token: 'memory-only-token', token_type: 'Bearer', expires_in: 300}});
          }
          if (request.headers().authorization !== 'Bearer memory-only-token') return route.abort();
          if (url.pathname === '/coordination/v1/pairing-context')
            return route.fulfill({headers, json: {pairing_account_id: 'A'.repeat(43)}});
          if (url.pathname === '/discovery')
            return route.fulfill({headers, json: [{registration_id: 'reg', runner_id: 'desk'}]});
          return route.abort();
        });
        page.setDefaultTimeout(5000);
        const openAccount = async () => {
          if (width === 390) {
            await page.locator('#btn-menu').tap();
            await page.locator('#btn-mobile-actions').tap();
            await page.locator('[data-mobile-action="btn-account"]').tap();
          } else await page.locator('#btn-account').click();
        };
        await page.goto(BASE + 'app/');
        const signIn = page.locator('#account-public-sign-in');
        if (!await signIn.isVisible()) await openAccount();
        if (width === 390) await signIn.tap();
        else await signIn.click();
        await page.waitForURL(ISSUER + '/app-auth/authorize**', {timeout: 5000});
        const query = new URL(page.url()).searchParams;
        assert.equal(query.get('redirect_uri'), callback);
        assert.equal(query.get('response_mode'), 'fragment');
        const state = query.get('state');
        assert.ok(state);
        await page.goto(callback + '#' + new URLSearchParams({code: 'one-time-code', state, iss: ISSUER}));
        const row = page.locator('#account-remote-discovery button[data-runner-select="reg"][data-runner-id="desk"]');
        await row.waitFor({state: 'attached', timeout: 5000});
        assert.deepEqual(urls, [callback]);
        assert.deepEqual(requests, ['GET /app-auth/authorize', 'POST /app-auth/token', 'POST /discovery']);
        if (!await row.isVisible()) await openAccount();
        if (width === 390) await row.tap();
        else await row.click();
        await page.locator('.public-runner-pairing textarea').waitFor();
        assert.deepEqual(requests.slice(3), ['POST /coordination/v1/pairing-context']);
      } finally { await page.context().close(); }
    }
  } finally {
    await browser?.close();
    site.remove();
  }
});
