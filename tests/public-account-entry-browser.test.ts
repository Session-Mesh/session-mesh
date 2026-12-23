// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import test from 'node:test';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {chromium} from 'playwright-core';
import {chromiumLaunchOptions} from './helpers/browser-launch.ts';
import {fileURLToPath} from 'node:url';

const chrome = process.env.MESH_CHROMIUM ?? '';
const skip = !chrome && !process.env.MESH_REQUIRE_BROWSER ? 'MESH_CHROMIUM not set' : false;

test('paired terminal sign-in renews only the same account and keeps a mobile draft in the opener', {skip}, async () => {
  const {build} = await import('esbuild');
  const source = await readFile(new URL('../static/public-account-entry.ts', import.meta.url), 'utf8');
  const bootstrap = await readFile(new URL('../static/public-account-callback-bootstrap.js', import.meta.url));
  const bundle = await build({stdin: {resolveDir: process.cwd() + '/static', loader: 'ts',
    contents: source + `
      if (location.pathname === '/app/terminal') signedIn({accessToken: 'original', tokenType: 'Bearer', expiresAt: Date.now()+300000});
    `}, bundle: true, write: false, plugins: [{name: 'terminal-fixture', setup(b) {
      b.onLoad({filter: /public-account-paired-selection\.ts$/}, () => ({contents: `
        export function createPublicPairedRunnerSelection(_fetcher, bridge) {
          return async (runner, signal) => {
            await bridge.attachTransport({connection: {verifiedApprovalEnvelope:'fixture', session:{name:'same',created:1}}},
              runner, signal, 'A'.repeat(43));
            bridge.followState(runner, 'connected', signal);
            return 'pending';
          };
        }`}));
      b.onLoad({filter: /public-interactive-mesh\.ts$/}, () => ({contents: `
        export const startVerifiedPublicMesh = (_paired,_runner,_account,_signal,start) => start({});
      `}));
    }}]});
  const browser = await chromium.launch(chromiumLaunchOptions(chrome, ['--no-sandbox']));
  const app = 'https://app.example.test';
  const issuer = 'https://identity.example.test';
  const callbackUri = `${app}/app/callback.html`;
  const csp = `default-src 'none'; script-src 'self'; connect-src 'self' ${issuer}; base-uri 'none'; form-action 'none'; frame-src 'none'; object-src 'none'`;
  const context = await browser.newContext({viewport:{width:390,height:844}, isMobile:true, hasTouch:true});
  const pairingChecks: {authorization: string | undefined; binding: unknown}[] = [];
  let tokenExchanges = 0;
  try {
    await context.addInitScript(config => {
      window.MESH_PUBLIC_ACCOUNT_AUTH_CONFIG = config;
      const fixture = window as Window & {blockPopup?: boolean; disposed?: boolean; sent?: string[];
        login?: {selectRegistration: (runner: {runnerId:string;registrationId:string}, signal: AbortSignal) => Promise<string>;
          readDiscovery: (signal: AbortSignal) => Promise<Response>}};
      const open = window.open.bind(window);
      window.open = (...args) => fixture.blockPopup ? null : open(...args);
      window.MESH_PUBLIC_RUNNER_PAIRING_V1 = {enabled: true, interactiveMesh: true, resolve: async () => null};
      window.MeshUI = {selectRunnerSession: async () => null,
        start: async () => ({canSwitch: () => false, dispose: () => { fixture.disposed = true; }})};
      fixture.sent = [];
      window.addEventListener('keydown', event => {
        if (event.key === 'Enter' && event.target instanceof HTMLTextAreaElement) fixture.sent!.push(event.target.value);
      });
      window.addEventListener('mesh-login-ready', event => { fixture.login = (event as CustomEvent).detail; });
    }, {enabled:true,issuer,clientId:'mesh-web',redirectUri:callbackUri});
    await context.route(`${app}/**`, route => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/entry.js') return route.fulfill({contentType:'text/javascript',body:bundle.outputFiles[0]!.text});
      if (path === '/bootstrap.js') return route.fulfill({contentType:'text/javascript',body:bootstrap});
      return route.fulfill({contentType: 'text/html', headers:{'content-security-policy':csp}, body:`<!doctype html>
        <meta name="mesh-public-runner-app" content="v1">
        ${path === '/app/callback.html' ? '<script src="/bootstrap.js"></script>' : ''}
        <section class="account-remote"><button id="account-public-sign-in" hidden>Sign in</button>
        <button id="account-public-sign-out" hidden>Sign out</button><p id="account-public-auth-status"></p>
        <div id="account-remote-discovery" hidden></div></section><textarea id="draft"></textarea>
        <script type="module" src="/entry.js"></script>`});
    });
    await context.route(`${issuer}/app-auth/authorize**`, route => route.fulfill({contentType: 'text/html', body:'<!doctype html><title>Sign in</title>'}));
    const cors = {'access-control-allow-origin':app, 'access-control-allow-headers':'authorization,content-type',
      'access-control-allow-methods':'POST', 'cache-control':'no-store'};
    await context.route(`${issuer}/app-auth/token`, route => {
      const {code} = route.request().postDataJSON();
      tokenExchanges++;
      return route.fulfill({headers:cors,json:{access_token:code,token_type:'Bearer',expires_in:300}});
    });
    await context.route(`${issuer}/coordination/v1/pairing-context`, route => {
      if (route.request().method() === 'OPTIONS') return route.fulfill({status:204, headers:cors});
      const authorization = route.request().headers().authorization;
      pairingChecks.push({authorization,binding:route.request().postDataJSON()});
      return route.fulfill({headers:cors,json:{pairing_account_id:(authorization === 'Bearer same-account' ? 'A' : 'E').repeat(43)}});
    });
    await context.route(`${issuer}/discovery`, route => {
      if (route.request().method() === 'OPTIONS') return route.fulfill({status:204,headers:cors});
      assert.equal(route.request().headers().authorization, 'Bearer same-account');
      return route.fulfill({headers:cors,json:[]});
    });
    const page = await context.newPage();
    await page.clock.install();
    const terminalUrl = `${app}/app/terminal`;
    const draft = page.locator('#draft');
    const signIn = page.getByRole('button',{name:'Sign in'});
    const status = (key: string) => page.waitForFunction(value => document.querySelector<HTMLElement>('#account-public-auth-status')?.dataset.i18n === value,
      key, {timeout:5000});
    await page.goto(terminalUrl);
    await status('account.authSignedInRemote');
    await page.evaluate(() => (window as any).login.selectRegistration({runnerId:'runner',registrationId:'registration'}, new AbortController().signal));
    await draft.fill('unsent line');
    await page.clock.fastForward(301000);
    await status('account.authTerminalOnly');

    await page.evaluate(() => { (window as any).blockPopup = true; });
    await signIn.click();
    await status('account.authReopenFailed');
    await page.evaluate(() => { (window as any).blockPopup = false; });

    async function openSignIn() {
      const [popup] = await Promise.all([page.waitForEvent('popup'), signIn.click()]);
      await popup.waitForURL(`${issuer}/app-auth/authorize?**`);
      return popup;
    }
    const closed = await openSignIn();
    await closed.close();
    await status('account.authReopenFailed');
    assert.equal(tokenExchanges, 0);

    async function callback(code: string) {
      const popup = await openSignIn();
      const state = new URL(popup.url()).searchParams.get('state');
      assert.ok(state);
      if (code === 'same-account') {
        const unexpected = {type:'mesh-public-account-reauth-callback',
          href:`${callbackUri}#code=unexpected&state=${state}&iss=${encodeURIComponent(issuer)}`};
        await page.evaluate(data => window.dispatchEvent(new MessageEvent('message', {
          origin: window.location.origin, source: window, data,
        })), unexpected);
        await popup.evaluate(({data, origin}) => window.opener.postMessage(data, origin), {data:unexpected, origin:app});
        assert.equal(tokenExchanges, 1);
      }
      await popup.goto(`${callbackUri}#code=${code}&state=${state}&iss=${encodeURIComponent(issuer)}`, {waitUntil:'commit'});
    }
    await callback('other-account');
    await status('account.authReopenFailed');
    assert.equal(await page.evaluate(() => (window as any).login.readDiscovery(new AbortController().signal)
      .then(() => 'available', (error: Error) => error.message)), 'public_account_token_expired');
    await callback('same-account');
    await status('account.authSignedInRemote');
    assert.equal(await page.evaluate(async () => (await (window as any).login.readDiscovery(new AbortController().signal)).status), 200);
    assert.equal(page.url(), terminalUrl);
    assert.equal(await draft.inputValue(), 'unsent line');
    assert.deepEqual(await page.evaluate(() => [(window as any).disposed ?? false, (window as any).sent]), [false,[]]);
    await draft.press('Enter');
    assert.deepEqual(await page.evaluate(() => (window as any).sent), ['unsent line']);
    assert.equal(tokenExchanges, 2);
    assert.deepEqual(pairingChecks, ['other-account','same-account'].map(account => ({authorization:`Bearer ${account}`,
      binding:{registration_id:'registration',runner_id:'runner'}})));
  } finally { await context.close(); await browser.close(); }
});

test('public Account sign-in stays disabled without config and is explicit on desktop and phone', {skip}, async () => {
  const bundle = await readFile(fileURLToPath(new URL('../static/public-account-entry.js', import.meta.url)));
  const server = createServer((request, response) => {
    if (request.url === '/static/public-account-entry.js') {
      response.writeHead(200, {'Content-Type': 'text/javascript', 'Cache-Control': 'no-store'});
      response.end(bundle); return;
    }
    response.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
    response.end(`<!doctype html><meta charset="utf-8">${request.url === '/hosted' ? '<meta name="mesh-account-host-module" content="/static/account-host.js">' : ''}<button id="btn-menu">Menu</button>
      <button id="btn-mobile-actions">Actions</button><button id="btn-account">Account</button>
      <button data-mobile-action="btn-account">Account</button>
      <section class="account-remote"><p class="account-remote-placeholder">Remote account unavailable</p>
      <button id="account-public-sign-in" hidden>Sign in to Mesh</button>
      <button id="account-public-sign-out" hidden>Sign out</button><p id="account-public-auth-status" hidden></p>
      <div id="account-remote-discovery" hidden></div></section>
      <script>window.addEventListener('mesh-public-auth-status',e=>document.querySelector('#account-public-auth-status').textContent=e.detail.key)</script>
      <script type="module" src="/static/public-account-entry.js"></script>`);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    browser = await chromium.launch(chromiumLaunchOptions(chrome, ['--no-sandbox']));
    for (const width of [1360, 390]) {
      const page = await browser.newPage({locale: 'en-US', viewport: {width, height: 844},
        isMobile: width === 390, hasTouch: width === 390});
      await page.goto(base);
      assert.equal(await page.locator('.account-remote').isVisible(), true,
        'the pre-existing Account card remains available without public config');
      assert.equal(await page.locator('#account-public-sign-in').isHidden(), true,
        'no trusted config must keep public sign-in disabled');
      assert.equal(await page.locator('#account-public-auth-status').isHidden(), true,
        'no trusted config must not show public auth status in the legacy Account card');
      await page.addInitScript(() => {
        (window as Window & {MESH_PUBLIC_ACCOUNT_AUTH_CONFIG?: unknown}).MESH_PUBLIC_ACCOUNT_AUTH_CONFIG = {
          enabled: true, issuer: 'https://identity.example.test', clientId: 'mesh-web',
          redirectUri: 'https://app.example.test/app/callback',
        };
      });
      await page.evaluate(() => history.replaceState(null, '', new URL('./#sign-in-expired', location.href).href));
      await page.reload();
      await page.waitForFunction(() => document.querySelector('#account-public-auth-status')?.getAttribute('data-i18n') === 'account.authExpired', null, {timeout: 3000});
      assert.equal(new URL(page.url()).hash, '');
      if (width === 390) {
        await page.locator('#btn-menu').tap();
        await page.locator('#btn-mobile-actions').tap();
        await page.locator('[data-mobile-action="btn-account"]').tap();
      } else await page.locator('#btn-account').click();
      const signIn = page.getByRole('button', {name: 'Sign in to Mesh'});
      await signIn.waitFor({state: 'visible'});
      assert.equal(await page.locator('#account-public-auth-status').isVisible(), true);
      let authorize = '';
      await page.route('https://identity.example.test/app-auth/authorize**', async route => {
        authorize = route.request().url();
        await route.fulfill({contentType: 'text/html', body: '<!doctype html><title>Sign-in test</title>'});
      });
      await Promise.all([page.waitForURL(/identity\.example\.test\/app-auth\/authorize/), signIn.evaluate(button => {
        (button as HTMLButtonElement).click();
        if (!(button as HTMLButtonElement).disabled) throw new Error('redirect still accepts clicks');
        (button as HTMLButtonElement).click();
      })]);
      const url = new URL(authorize);
      assert.equal(url.searchParams.get('client_id'), 'mesh-web');
      assert.equal(url.searchParams.get('redirect_uri'), 'https://app.example.test/app/callback');
      assert.equal(url.searchParams.get('response_type'), 'code');
      assert.equal(url.searchParams.get('response_mode'), 'fragment');
      assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
      assert.match(url.searchParams.get('state') ?? '', /^[A-Za-z0-9_-]{43}$/);
      assert.match(url.searchParams.get('code_challenge') ?? '', /^[A-Za-z0-9_-]{43}$/);
      await page.close();
    }
    const blocked = await browser.newPage({locale: 'en-US'});
    await blocked.addInitScript(() => {
      (window as Window & {MESH_PUBLIC_ACCOUNT_AUTH_CONFIG?: unknown}).MESH_PUBLIC_ACCOUNT_AUTH_CONFIG = {
        enabled: true, issuer: 'https://identity.example.test', clientId: 'mesh-web',
        redirectUri: 'https://app.example.test/app/callback',
      };
      Object.defineProperty(window, 'sessionStorage', {get: () => { throw new DOMException('blocked', 'SecurityError'); }});
    });
    await blocked.goto(`${base}/?code=sensitive&state=sensitive&iss=https%3A%2F%2Fidentity.example.test`);
    await blocked.waitForFunction(() => document.querySelector('#account-public-auth-status')?.textContent === 'account.authFailed');
    assert.equal(new URL(blocked.url()).search, '', 'the failed callback leaves no code in the address bar');
    await blocked.close();
    const hosted = await browser.newPage({locale: 'en-US'});
    await hosted.addInitScript(() => {
      (window as Window & {MESH_PUBLIC_ACCOUNT_AUTH_CONFIG?: unknown}).MESH_PUBLIC_ACCOUNT_AUTH_CONFIG = {
        enabled: true, issuer: 'https://identity.example.test', clientId: 'mesh-web',
        redirectUri: 'https://app.example.test/app/callback',
      };
    });
    await hosted.goto(`${base}/hosted`);
    assert.equal(await hosted.locator('#account-public-sign-in').isHidden(), true,
      'the hosted Account lifecycle cannot be replaced by the public bearer mode');
    assert.equal(await hosted.locator('#account-public-auth-status').isHidden(), true);
    await hosted.close();
    const invalid = await browser.newPage({locale: 'en-US'});
    await invalid.addInitScript(() => {
      (window as Window & {MESH_PUBLIC_ACCOUNT_AUTH_CONFIG?: unknown}).MESH_PUBLIC_ACCOUNT_AUTH_CONFIG = {
        enabled: true, issuer: 'http://identity.example.test', clientId: 'mesh-web',
        redirectUri: 'https://app.example.test/app/callback',
      };
    });
    await invalid.goto(base);
    assert.equal(await invalid.locator('#account-public-auth-status').isHidden(), true,
      'enabled but invalid issuer must not expose sign-in status');
    assert.equal(await invalid.locator('#account-public-sign-in').isHidden(), true,
      'enabled but invalid issuer must not expose sign-in');
    assert.equal(await invalid.locator('.account-remote-placeholder').first().isHidden(), false,
      'invalid opt-in preserves the unavailable placeholder');
    await invalid.close();

    const invalidCallback = await browser.newPage({locale: 'en-US'});
    await invalidCallback.addInitScript(() => {
      (window as Window & {MESH_PUBLIC_ACCOUNT_AUTH_CONFIG?: unknown}).MESH_PUBLIC_ACCOUNT_AUTH_CONFIG = {
        enabled: true, issuer: 'http://identity.example.test', clientId: 'mesh-web',
        redirectUri: 'https://app.example.test/app/callback',
      };
    });
    await invalidCallback.goto(`${base}/?code=sensitive&state=sensitive&iss=https%3A%2F%2Fidentity.example.test`);
    await invalidCallback.waitForFunction(() => document.querySelector('#account-public-auth-status')?.textContent === 'account.authFailed');
    assert.equal(new URL(invalidCallback.url()).search, '', 'invalid config still clears OAuth response values');
    assert.equal(await invalidCallback.locator('#account-public-sign-in').isHidden(), true);
    await invalidCallback.close();
  } finally {
    try { await browser?.close(); }
    finally { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
  }
});

test('staged callback CSP permits only the exact issuer after fragment cleanup on desktop and phone', {skip}, async () => {
  const bundle = await readFile(fileURLToPath(new URL('../static/public-account-entry.js', import.meta.url)));
  const bootstrap = await readFile(fileURLToPath(new URL('../static/public-account-callback-bootstrap.js', import.meta.url)));
  const browser = await chromium.launch(chromiumLaunchOptions(chrome, ['--no-sandbox']));
  const callbackUri = 'https://app.example.test/app/callback.html';
  const allowedIssuer = 'https://identity.example.test';
  const csp = `default-src 'none'; script-src 'self'; connect-src ${allowedIssuer}; base-uri 'none'; form-action 'none'; frame-src 'none'; img-src 'none'; font-src 'none'; object-src 'none'`;
  try {
    for (const width of [1360, 390]) for (const issuer of [allowedIssuer, 'https://other-identity.example.test']) {
      const allowed = issuer === allowedIssuer;
      const context = await browser.newContext({locale: 'en-US', viewport: {width, height: 844},
        isMobile: width === 390, hasTouch: width === 390});
      await context.addInitScript(config => {
        (window as Window & {MESH_PUBLIC_ACCOUNT_AUTH_CONFIG?: unknown}).MESH_PUBLIC_ACCOUNT_AUTH_CONFIG = config;
        window.addEventListener('mesh-login-ready', event => {
          const detail = (event as CustomEvent<{readDiscovery: (signal: AbortSignal) => Promise<Response>}>).detail;
          const testWindow = window as Window & {testReadDiscovery?: (signal: AbortSignal) => Promise<Response>;
            MESH_TEST_LOGIN_DETAIL?: unknown};
          testWindow.testReadDiscovery = detail.readDiscovery;
          testWindow.MESH_TEST_LOGIN_DETAIL = detail;
        });
      }, {enabled: true, issuer, clientId: 'mesh-web', redirectUri: callbackUri});
      const page = await context.newPage();
      const appRequests: string[] = [];
      const tokens: {url: string; body: string; cookie: string | undefined}[] = [];
      const addressesAtExchange: string[] = [];
      await context.addInitScript(enabled => {
        window.MESH_PUBLIC_RUNNER_V1_CONFIG = {enabled: true, runnerAttachmentV1: enabled};
      }, width === 390);
      const cspFailures: string[] = [];
      page.on('console', message => { if (message.text().includes('Content Security Policy')) cspFailures.push(message.text()); });
      await page.route('https://app.example.test/**', async route => {
        appRequests.push(route.request().url());
        if (new URL(route.request().url()).pathname === '/static/public-account-entry.js') {
          await route.fulfill({contentType: 'text/javascript', body: bundle}); return;
        }
        if (new URL(route.request().url()).pathname === '/static/public-account-callback-bootstrap.js') {
          await route.fulfill({contentType: 'text/javascript', body: bootstrap}); return;
        }
        if (new URL(route.request().url()).pathname === '/static/early-observer.js') {
          await route.fulfill({contentType: 'text/javascript', body: 'window.MESH_EARLY_URL = location.href;'}); return;
        }
        assert.equal(new URL(route.request().url()).pathname, '/app/callback.html');
        await route.fulfill({contentType: 'text/html', headers: {
          'Content-Security-Policy': csp, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
        }, body: `<!doctype html><meta charset="utf-8">
          <script src="/static/public-account-callback-bootstrap.js"></script>
          <script src="/static/early-observer.js"></script>
          <section class="account-remote"><button id="account-public-sign-in" hidden>Sign in</button>
          <button id="account-public-sign-out" hidden>Sign out</button>
          <p id="account-public-auth-status" hidden></p></section>
          <script type="module" src="/static/public-account-entry.js"></script>`});
      });
      await page.route(`${issuer}/app-auth/authorize**`, async route => {
        await route.fulfill({contentType: 'text/html', body: '<!doctype html><title>Passkey sign-in</title>'});
      });
      await page.route(`${issuer}/app-auth/token`, async route => {
        addressesAtExchange.push(page.url());
        tokens.push({url: route.request().url(), body: route.request().postData() ?? '',
          cookie: route.request().headers().cookie});
        await route.fulfill({status: 200, contentType: 'application/json', headers: {
          'cache-control': 'no-store', 'access-control-allow-origin': 'https://app.example.test',
        }, body: JSON.stringify({access_token: 'memory-only-token', token_type: 'Bearer', expires_in: 300})});
      });
      await page.goto(callbackUri);
      await Promise.all([page.waitForURL(/\/app-auth\/authorize/), page.locator('#account-public-sign-in').click()]);
      const authorize = new URL(page.url());
      const state = authorize.searchParams.get('state');
      assert.match(state ?? '', /^[A-Za-z0-9_-]{43}$/);
      assert.equal(authorize.searchParams.get('response_mode'), 'fragment');
      await page.goto(`${callbackUri}#code=one-time-code&state=${state}&iss=${encodeURIComponent(issuer)}`);
      await page.waitForFunction(expected => (document.querySelector('#account-public-auth-status') as HTMLElement | null)?.dataset.i18n === expected,
        allowed ? 'account.authSignedIn' : 'account.authFailed');
      assert.equal(page.url(), callbackUri, 'the fragment is removed before exchange finishes');
      assert.equal(await page.evaluate(() => (window as Window & {MESH_EARLY_URL?: string}).MESH_EARLY_URL),
        callbackUri, 'scripts after the bootstrap never see the response fragment');
      assert.ok(appRequests.every(url => !new URL(url).search && !new URL(url).hash),
        'the static host never receives code, state or issuer in its request URL');
      assert.deepEqual(await page.evaluate(() => Object.keys(sessionStorage)), []);
      if (allowed) {
        assert.equal(tokens.length, 1, 'the exact issuer receives one token POST');
        assert.deepEqual(addressesAtExchange, [callbackUri], 'the fragment is cleared before the token POST');
        assert.equal(JSON.parse(tokens[0]!.body).code, 'one-time-code');
        assert.equal(tokens[0]!.cookie, undefined);
        assert.deepEqual(cspFailures, []);
        const selectRegistration = () => page.evaluate(async () => {
          const detail = (window as Window & {MESH_TEST_LOGIN_DETAIL?: {selectRegistration?:
            (runner: {registrationId: string; runnerId: string}, signal: AbortSignal) => Promise<string>}})
            .MESH_TEST_LOGIN_DETAIL;
          return detail?.selectRegistration?.({registrationId: 'reg-1', runnerId: 'runner-1'},
            new AbortController().signal);
        });
        assert.equal(await selectRegistration(), 'unpaired',
          'a callback cannot select without independent local pairing');
        const attachmentCalls: string[] = [];
        await page.route(issuer + '/runner-attachment/v1/**', async route => {
          const headers = {'access-control-allow-origin': 'https://app.example.test',
            'access-control-allow-methods': 'POST', 'access-control-allow-headers': 'authorization,content-type',
            'cache-control': 'no-store'};
          if (route.request().method() === 'OPTIONS') return route.fulfill({status: 204, headers});
          const op = new URL(route.request().url()).pathname.split('/').pop()!;
          attachmentCalls.push(op);
          if (op === 'relay-proof') return route.abort();
          if (op === 'status' && !attachmentCalls.includes('submit'))
            return route.fulfill({headers,json:{request_id:'abc',status:'pending_local_confirmation',expires_at:4000000000}});
          if (op === 'proof-status') return route.fulfill({headers, json:{received:true}});
          if (op === 'confirm') return route.fulfill({headers, json:{request_id:'abc', status:'checking', expires_at:4000000000}});
          if (op === 'submit' || op === 'status') return route.fulfill({headers, json:{request_id:'abc',
            runner_id:'66687aadf862bd776c8fc18b8e9f8e20089714856ee233b3902a591d0d5f2925',
            status:'attached', expires_at:4000000000}});
          await route.fulfill({status: op === 'create' ? 201 : 200, headers,
            json: op === 'offer' ? {request_id:'abc', issuer, challenge:'A'.repeat(43), version:1, expires_at:4000000000}
              : {request_id:'abc', status:'pending_local_confirmation', expires_at:4000000000}});
        });
        await page.route('https://app.example.test/static/pane-actions.js', route =>
          route.fulfill({contentType:'text/javascript', path:'static/pane-actions.js'}));
        await page.addScriptTag({url:'/static/pane-actions.js'});
        await page.evaluate(() => {
          const host = document.body.appendChild(document.createElement('div'));
          host.id = 'registrations';
          const w = window as any;
          const panel = w.MeshPaneActions.mountRemoteRunnerDiscovery(host, (key:string) => key,
            async () => Response.json([]));
          panel.signedIn(undefined, undefined, w.MESH_TEST_LOGIN_DETAIL.attachmentAttempt);
          window.addEventListener('mesh-login-ended', () => panel.signedOut());
        });
        const add = page.getByRole('button', {name:'account.attachment.add'});
        assert.equal(await page.locator('#registrations textarea').count(), 0);
        if (width === 390) {
          await add.tap();
          const offer = page.locator('#registrations textarea[readonly]');
          await offer.waitFor({state:'visible', timeout:3000});
          const field = await offer.elementHandle();
          assert.ok(field);
          assert.equal(JSON.parse(await offer.inputValue()).request_id, 'abc');
          assert.deepEqual(attachmentCalls, ['create','offer']);
          await page.locator('#registrations textarea:not([readonly])').fill(
            JSON.stringify({request_id:'abc',public_key:'A'.repeat(43),signature:'A'.repeat(86)}));
          await page.getByRole('button', {name:'account.attachment.verify'}).tap();
          await page.getByRole('button',{name:'account.attachment.receipt'}).tap();
          assert.equal(await page.locator('#registrations textarea:not([readonly])').isHidden(), true);
          const confirm = page.getByRole('button', {name:'account.attachment.confirm'});
          await confirm.waitFor({timeout:3000});
          assert.deepEqual(attachmentCalls, ['create','offer','relay-proof','proof-status']);
          assert.equal(await page.locator('#registrations code').textContent(),
            '66687aadf862bd776c8fc18b8e9f8e20089714856ee233b3902a591d0d5f2925');
          await page.getByRole('button',{name:'account.runnerRefresh'}).tap();
          await page.waitForFunction(() => document.querySelector('#registrations')?.textContent?.includes('account.attachment.compare'));
          await confirm.tap();
          await page.getByText('account.attachment.inventory_pending').waitFor({timeout:3000});
          assert.equal(await field.evaluate(node => (node as HTMLTextAreaElement).value), '');
          assert.equal(await page.locator('#registrations textarea').count(), 0);
          assert.deepEqual(attachmentCalls, ['create','offer','relay-proof','proof-status','status','confirm','submit','status']);
        } else {
          assert.equal(await add.count(), 0);
          assert.deepEqual(attachmentCalls, []);
        }
        let discoveryCalls = 0;
        await page.route(`${issuer}/discovery`, async route => {
          if (route.request().method() === 'OPTIONS') {
            await route.fulfill({status: 204, headers: {'access-control-allow-origin': 'https://app.example.test',
              'access-control-allow-methods': 'GET', 'access-control-allow-headers': 'authorization'}});
            return;
          }
          discoveryCalls++;
          await route.fulfill({status: discoveryCalls === 1 ? 503 : 401,
            headers: {'access-control-allow-origin': 'https://app.example.test'}});
        });
        const readDiscovery = () => page.evaluate(async () => {
          const current = window as Window & {testReadDiscovery?: (signal: AbortSignal) => Promise<Response>};
          return (await current.testReadDiscovery!(new AbortController().signal)).status;
        });
        assert.equal(await readDiscovery(), 503, 'transient discovery failure keeps sign-in retryable');
        assert.equal(await page.locator('#account-public-sign-in').isHidden(), true);
        assert.equal(await readDiscovery(), 401, 'unauthorized discovery expires the public login');
        await page.waitForFunction(() => (document.querySelector('#account-public-auth-status') as HTMLElement | null)?.dataset.i18n === 'account.authExpired');
        assert.equal(await page.locator('#account-public-sign-in').isVisible(), true);
        assert.equal(await page.locator('#account-public-sign-out').isHidden(), true);
        assert.equal(await page.locator('#registrations textarea').count(), 0);
        assert.equal(await selectRegistration(), 'unavailable',
          'a prior login event cannot select after sign-out');
      } else {
        assert.equal(tokens.length, 0, 'CSP blocks the off-list issuer before a token POST');
        assert.ok(cspFailures.length > 0, 'Chrome reports the CSP refusal');
      }
      await page.reload();
      await page.waitForFunction(() => (document.querySelector('#account-public-auth-status') as HTMLElement | null)?.dataset.i18n === 'account.authSignedOut');
      assert.equal(page.url(), callbackUri, 'reload cannot restore the response fragment');
      assert.equal(tokens.length, allowed ? 1 : 0, 'reload cannot exchange a second token');
      await context.close();
    }
  } finally { await browser.close(); }
});

test('hosted account shows an explicit reload after a failed one-shot connection on desktop and phone',
  {skip}, async () => {
    const html = await readFile(new URL('../static/index.html', import.meta.url), 'utf8');
    const card = html.match(/<section class="account-card account-remote"[^>]*>[\s\S]*?<\/section>/)?.[0];
    assert.ok(card);
    const css = await readFile(new URL('../static/style.css', import.meta.url), 'utf8');
    const en = JSON.parse(await readFile(new URL('../static/i18n/en.json', import.meta.url), 'utf8'));
    const fr = JSON.parse(await readFile(new URL('../static/i18n/fr.json', import.meta.url), 'utf8'));
    const bundle = await readFile(fileURLToPath(new URL('../static/public-account-entry.js', import.meta.url)));
    const bootstrap = await readFile(fileURLToPath(new URL('../static/public-account-callback-bootstrap.js', import.meta.url)));
    const browser = await chromium.launch(chromiumLaunchOptions(chrome, ['--no-sandbox']));
    const callbackUri = 'https://app.example.test/app/callback.html';
    const issuer = 'https://identity.example.test';
    try {
      for (const width of [1360, 390, 320, 393]) {
        const context = await browser.newContext({locale: 'en-US', viewport: {width, height: 844},
          isMobile: width < 600, hasTouch: width < 600});
        const messages = width === 320 || width === 393 ? fr : en;
        await context.addInitScript(({config, messages}) => {
          (window as any).MESH_PUBLIC_ACCOUNT_AUTH_CONFIG = config;
          (window as any).MESH_PUBLIC_RUNNER_PAIRING_V1 = {enabled: true, interactiveMesh: true,
            resolve: async () => { throw new Error('one-shot attempt failed'); }};
          (window as any).MeshUI = {selectRunnerSession: async () => null};
          (window as any).MeshI18n = {t: (key: string) => messages[key] ?? key};
          window.addEventListener('mesh-login-ready', event => { (window as any).MESH_TEST_LOGIN_DETAIL =
            (event as CustomEvent).detail; });
          window.addEventListener('mesh-runner-reload-required', () => {
            (window as any).MESH_TEST_RELOAD_REQUIRED = ((window as any).MESH_TEST_RELOAD_REQUIRED ?? 0) + 1;
          });
        }, {messages, config: {enabled: true, issuer, clientId: 'mesh-web', redirectUri: callbackUri}});
        const page = await context.newPage();
        let selectionPosts = 0;
        await page.route('https://app.example.test/**', async route => {
          const pathname = new URL(route.request().url()).pathname;
          if (pathname === '/static/public-account-entry.js') {
            await route.fulfill({contentType: 'text/javascript', body: bundle}); return;
          }
          if (pathname === '/static/public-account-callback-bootstrap.js') {
            await route.fulfill({contentType: 'text/javascript', body: bootstrap}); return;
          }
          await route.fulfill({contentType: 'text/html', body: `<!doctype html>
            <meta name="mesh-public-runner-app" content="v1">
            <script src="/static/public-account-callback-bootstrap.js"></script>
            <meta name="viewport" content="width=device-width, initial-scale=1">
            <style>${css}</style><main id="account"><div class="account-grid">${card}</div></main>
            <script type="module" src="/static/public-account-entry.js"></script>`});
        });
        await page.route(`${issuer}/app-auth/authorize**`, route => route.fulfill({contentType: 'text/html',
          body: '<!doctype html><title>Passkey sign-in</title>'}));
        await page.route(`${issuer}/app-auth/token`, route => route.fulfill({status: 200,
          contentType: 'application/json', headers: {'cache-control': 'no-store',
            'access-control-allow-origin': 'https://app.example.test'},
          body: JSON.stringify({access_token: 'memory-only-token', token_type: 'Bearer', expires_in: 300})}));
        page.on('request', request => { if (new URL(request.url()).pathname === '/coordination/v1/select')
          selectionPosts++; });
        await page.goto(callbackUri);
        await Promise.all([page.waitForURL(/\/app-auth\/authorize/), page.locator('#account-public-sign-in').click()]);
        const state = new URL(page.url()).searchParams.get('state');
        await page.goto(`${callbackUri}#code=one-time-code&state=${state}&iss=${encodeURIComponent(issuer)}`);
        await page.waitForFunction(() => (document.querySelector('#account-public-auth-status') as HTMLElement | null)
          ?.dataset.i18n === 'account.authSignedInRemote');
        const outcome = await page.evaluate(() => (window as any).MESH_TEST_LOGIN_DETAIL.selectRegistration(
          {registrationId: 'reg', runnerId: 'runner'}, new AbortController().signal));
        assert.equal(outcome, 'unavailable');
        assert.equal(selectionPosts, 0);
        const notice = page.locator('.account-remote-recovery');
        await notice.waitFor();
        assert.equal(await page.evaluate(() => (window as any).MESH_TEST_RELOAD_REQUIRED), 1);
        assert.equal(await notice.getByRole('status').textContent(), messages['account.remoteRetryHelp']);
        assert.notEqual(messages['account.remoteRetryHelp'], messages['account.remoteRetryRequired']);
        const reload = notice.getByRole('button', {name: messages['account.remoteRetryPage'], exact: true});
        await reload.waitFor();
        if (width === 320 || width === 393) {
          const fits = await page.locator('.account-remote').evaluate(card =>
            card.scrollWidth <= card.clientWidth && [...card.querySelectorAll('.account-remote-recovery *')]
              .every(child => child.getBoundingClientRect().right <= card.getBoundingClientRect().right));
          assert.ok(fits, 'French recovery controls fit at ' + width + 'px');
        }
        await reload.click();
        await page.waitForFunction(() => (document.querySelector('#account-public-auth-status') as HTMLElement | null)
          ?.dataset.i18n === 'account.authSignedOut');
        assert.equal(await page.locator('.account-remote-recovery').count(), 0);
        await context.close();
      }
    } finally { await browser.close(); }
  });

test('callback bootstrap clears a fragment even without account configuration', {skip}, async () => {
  const bootstrap = await readFile(fileURLToPath(new URL('../static/public-account-callback-bootstrap.js', import.meta.url)));
  const browser = await chromium.launch(chromiumLaunchOptions(chrome, ['--no-sandbox']));
  try {
    for (const width of [1360, 390]) {
      const page = await browser.newPage({viewport: {width, height: 844},
        isMobile: width === 390, hasTouch: width === 390});
      await page.route('https://app.example.test/**', async route => {
        const path = new URL(route.request().url()).pathname;
        if (path === '/static/public-account-callback-bootstrap.js') {
          await route.fulfill({contentType: 'text/javascript', body: bootstrap}); return;
        }
        if (path === '/static/early-observer.js') {
          await route.fulfill({contentType: 'text/javascript', body: 'window.MESH_EARLY_URL = location.href;'}); return;
        }
        await route.fulfill({contentType: 'text/html', body: `<!doctype html><meta charset="utf-8">
          <script src="/static/public-account-callback-bootstrap.js"></script>
          <script src="/static/early-observer.js"></script>`});
      });
      await page.goto('https://app.example.test/app/callback.html#code=unconfigured');
      assert.equal(page.url(), 'https://app.example.test/app/callback.html');
      assert.equal(await page.evaluate(() => (window as Window & {MESH_EARLY_URL?: string}).MESH_EARLY_URL),
        'https://app.example.test/app/callback.html');
      const first = await page.evaluate(() => (window as Window & {MESH_TAKE_PUBLIC_CALLBACK?: () => string | null})
        .MESH_TAKE_PUBLIC_CALLBACK?.());
      const second = await page.evaluate(() => (window as Window & {MESH_TAKE_PUBLIC_CALLBACK?: () => string | null})
        .MESH_TAKE_PUBLIC_CALLBACK?.());
      assert.equal(first, 'https://app.example.test/app/callback.html#code=unconfigured');
      assert.equal(second, null, 'the captured fragment is one-shot');
      await page.close();
    }
  } finally { await browser.close(); }
});

test('account expiry retires discovery but preserves only an established terminal until logout, transport loss or a late discovery refusal', {skip}, async () => {
  const {build} = await import('esbuild');
  const source = await readFile(new URL('../static/public-account-entry.ts', import.meta.url), 'utf8');
  const bundle = await build({stdin: {resolveDir: process.cwd() + '/static', loader: 'ts',
    contents: source + `
      signedIn({accessToken: 'fixture', tokenType: 'Bearer', expiresAt: Date.now()+300000});
    `}, bundle: true, write: false, plugins: [{name: 'terminal-fixture', setup(b) {
      b.onLoad({filter: /public-account-paired-selection\.ts$/}, () => ({contents: `
        export function createPublicPairedRunnerSelection(fetcher, bridge, lifetime) {
          window.fixtureLifetime = lifetime;
          return async (runner, signal) => {
            await bridge.attachTransport({connection: {}}, runner, signal, 'fixture');
            if (window.delayGrant) {
              // The wall clock advances while the background tab's timer is deferred.
              const late = Date.now() + 301000;
              Date.now = () => late;
            }
            bridge.followState(runner, 'connected', signal);
            return 'pending';
          };
        }`}));
      b.onLoad({filter: /public-interactive-mesh\.ts$/}, () => ({contents: `
        export const startVerifiedPublicMesh = (paired,runner,account,signal,start) => start({});
      `}));
    }}]});
  const browser = await chromium.launch(chromiumLaunchOptions(chrome, ['--no-sandbox']));
  try {
    for (const reason of ['logout', 'loss', 'refusal', 'late-grant']) {
      const page = await browser.newPage();
      await page.clock.install();
      if (reason === 'late-grant') {
        await page.route('https://app.example.test/**', route => route.fulfill({contentType: 'text/html', body: '<body></body>'}));
        await page.goto('https://app.example.test/app/');
      }
      await page.setContent(`<meta name="mesh-public-runner-app" content="v1"><section class="account-remote">
        <button id="account-public-sign-in"></button><button id="account-public-sign-out"></button>
        <p id="account-public-auth-status"></p><div id="account-remote-discovery"></div></section>`);
      await page.evaluate(() => {
        const w = window as any;
        w.MESH_PUBLIC_ACCOUNT_AUTH_CONFIG = {enabled: true, issuer: 'https://identity.example.test',
          clientId: 'mesh-web', redirectUri: 'https://app.example.test/app/callback'};
        window.fetch = () => new Promise<Response>(resolve => {
          w.refuseDiscovery = () => resolve(new Response(null, {status: 401}));
        });
        w.MeshUI = {selectRunnerSession() {}, start: async () => ({dispose() {w.disposed = true;}})};
        w.MESH_PUBLIC_RUNNER_PAIRING_V1 = {enabled: true, interactiveMesh: true};
        window.addEventListener('mesh-login-ready', (event: any) => {w.login = event.detail;});
      });
      await page.addScriptTag({content: bundle.outputFiles[0]!.text});
      if (reason === 'late-grant') {
        await page.evaluate(async () => {
          const w = window as any;
          w.delayGrant = true;
          w.fixtureLifetime.addEventListener('abort', () => {window.name = w.disposed ? 'closed' : 'open';});
          await w.login.selectRegistration({}, new AbortController().signal);
        });
        await page.waitForFunction(() => window.name === 'closed', null, {timeout: 3000});
        await page.close();
        continue;
      }
      await page.evaluate(() => (window as any).login.selectRegistration({}, new AbortController().signal));
      // Only a request begun before the expiry can return a late refusal.
      if (reason === 'refusal') await page.evaluate(() => {
        const w = window as any;
        void w.login.readDiscovery(new AbortController().signal);
        if (!w.refuseDiscovery) throw new Error('discovery was not started');
      });
      await page.clock.fastForward(301000);
      assert.equal(await page.locator("#account-remote-discovery").getAttribute("hidden"), "");
      assert.deepEqual(await page.evaluate(async () => {
        const w = window as any;
        return [document.querySelector('#account-public-auth-status')?.getAttribute('data-i18n'),
          w.fixtureLifetime.aborted, !!w.disposed,
          await w.login.readDiscovery(new AbortController().signal).catch((e: Error) => e.message)];
      }), ['account.authTerminalOnly', false, false, 'public_account_token_expired']);
      await page.evaluate(reason => {
        const w = window as any;
        w.fixtureLifetime.addEventListener('abort', () => {window.name = w.disposed ? 'closed' : 'open';});
        if (reason === 'refusal') w.refuseDiscovery();
        else if (reason === 'loss') window.dispatchEvent(new Event('mesh-runner-ui-unavailable'));
        else document.querySelector<HTMLButtonElement>('#account-public-sign-out')!.click();
      }, reason);
      await page.waitForFunction(() => window.name === 'closed', null, {timeout: 3000});
      await page.close();
    }
  } finally { await browser.close(); }
});

test('after expiry network recovery and explicit switches restore only the requested terminal on the approved runner', {skip}, async () => {
  const {build} = await import('esbuild');
  const source = await readFile(new URL('../static/public-account-entry.ts', import.meta.url), 'utf8');
  const bundle = await build({stdin: {resolveDir: process.cwd() + '/static', loader: 'ts',
    contents: source + `
      window.fixtureLogin = () => signedIn({accessToken: 'fixture', tokenType: 'Bearer', expiresAt: Date.now()+300000});
    `}, bundle: true, write: false, plugins: [{name: 'terminal-fixture', setup(b) {
      b.onLoad({filter: /public-account-paired-selection\.ts$/}, () => ({contents: `
        export function createPublicPairedRunnerSelection(fetcher, bridge) {
          window.fixtureBridge = bridge;
          return Object.assign(async (runner, signal) => {
            let session = {name:'same',created:1.75};
            if (window.inventory) {
              window.attempts++;
              session = await bridge.chooseSession(runner, window.inventory, signal);
              if (!session) return 'refused';
            }
            const connection = {verifiedApprovalEnvelope:'approved',session};
            await bridge.attachTransport({connection}, runner, signal, 'fixture');
            bridge.followState(runner, 'connected', signal);
            window.lose = () => bridge.networkLost(signal);
            window.switchTo = (target, delay) => window.login.selectRegistration.beginSwitch(signal, target, delay);
            return 'pending';
          }, {beginSwitch: () => true});
        }`}));
      b.onLoad({filter: /public-interactive-mesh\.ts$/}, () => ({contents: `
        export const startVerifiedPublicMesh = (paired,runner,account,signal,start) => start({});
      `}));
    }}]});
  const browser = await chromium.launch(chromiumLaunchOptions(chrome, ['--no-sandbox']));
  try {
    const page = await browser.newPage({viewport: {width: 390, height: 844}});
    await page.clock.install();
    const origin = 'https://app.example.test/app/';
    await page.route('**/*', route => route.fulfill({contentType:'text/html', body:`
      <meta name="mesh-public-runner-app" content="v1"><section class="account-remote">
      <button id="account-public-sign-in"></button><button id="account-public-sign-out"></button>
      <p id="account-public-auth-status"></p><div id="account-remote-discovery"></div></section>`}));
    const setup = async (withChooser = false) => {
      await page.goto(origin);
      await page.evaluate(() => {
        const w = window as any;
        w.MESH_PUBLIC_ACCOUNT_AUTH_CONFIG = {enabled: true, issuer: 'https://identity.example.test',
          clientId: 'mesh-web', redirectUri: 'https://app.example.test/app/callback'};
        w.MeshUI = {selectRunnerSession: (_r: unknown, _s: unknown, _signal: unknown, target: unknown) => target,
          resumeRunner: () => w.switchTo({name:'same',created:1.75}, 12000),
          start: async () => ({canSwitch: () => !w.draft && !w.dead, dispose() {},
            canLeaveAfterLoss: () => w.suspended && !w.draft,
            suspendForSwitch() { w.suspended = true; }, async replaceForSwitch() { w.suspended = false; }})};
        w.MESH_PUBLIC_RUNNER_PAIRING_V1 = {enabled: true, interactiveMesh: true,
          resolve: async (_r: unknown, _a: string, _s: unknown, retained: boolean) =>
            retained ? {retainedApproval: 'approved'} : null};
        window.addEventListener('mesh-login-ready', (event: any) => {w.login = event.detail;});
      });
      if (withChooser) {
        const chooser = await build({entryPoints: ['static/remote-runner-discovery.ts'], bundle: true,
          format: 'iife', globalName: 'Chooser', write: false});
        await page.addScriptTag({content: chooser.outputFiles[0]!.text});
        await page.evaluate(() => {
          const w = window as any;
          document.body.classList.add('public-account-auth-enabled');
          document.body.insertAdjacentHTML('beforeend', '<div id="list"></div>');
          w.attempts = 0;
          w.opened = [];
          w.inventory = [{name:'same', created:2}, {name:'same', created:1.75}];
          const panel = w.Chooser.mountRemoteRunnerDiscovery(document.querySelector('#account-remote-discovery'),
            (key: string) => key, async () => Response.json([{registration_id:'reg', runner_id:'run'}]),
            5000, 5000, {show() {}, finished() {}, open(row: unknown) { w.opened.push(row); return true; }});
          w.MeshUI.selectRunnerSession = panel.selectRunnerSession;
          w.MeshUI.resumeRunner = panel.resumeRunner;
          window.addEventListener('mesh-login-ready', (event: any) => panel.signedIn(event.detail.selectRegistration));
          window.addEventListener('mesh-login-ended', () => panel.signedOut());
          window.addEventListener('mesh-runner-follow-state', (event: any) => {
            const {runner, state, attemptSignal} = event.detail;
            panel.followState(runner, state, attemptSignal);
          });
        });
      }
      await page.addScriptTag({content: bundle.outputFiles[0]!.text});
      await page.evaluate(() => (window as any).fixtureLogin());
    };
    await setup();
    await page.evaluate(() => (window as any).login.selectRegistration(
      {runnerId:'run',registrationId:'reg'}, new AbortController().signal));
    await page.clock.fastForward(301000);
    await page.evaluate(() => {
      const w = window as any;
      const hash = crypto.subtle.digest.bind(crypto.subtle);
      crypto.subtle.digest = async (algorithm, bytes) => {
        const result = await hash(algorithm, bytes);
        if (bytes.byteLength === 43) {
          crypto.subtle.digest = hash;
          w.draft = 'unsent';
        }
        return result;
      };
      w.switchTo({name:'same',created:1.75});
    });
    await page.waitForFunction(() => (window as any).draft &&
      !document.querySelector<HTMLButtonElement>('#account-public-sign-in')!.disabled, null, {timeout: 5000});
    assert.equal(page.url(), origin);
    assert.equal(await page.evaluate(() => sessionStorage.getItem('mesh.public-account-auth.pending.v1')), null);
    await page.evaluate(() => {
      const w = window as any;
      w.draft = ''; w.lose(); w.dead = true;
      if (!w.suspended) throw Error('failed peer not released before transport disposal');
    });
    await page.clock.fastForward(11000);
    assert.equal(page.url(), origin);
    await page.clock.fastForward(1100);
    await page.waitForURL('https://identity.example.test/app-auth/authorize?**', {timeout: 5000});
    assert.equal(new URL(page.url()).searchParams.get('code_challenge_method'), 'S256');
    await setup();
    assert.deepEqual(await page.evaluate(async () => {
      const w = window as any, signal = new AbortController().signal;
      const rows = [{runnerId:'run',registrationId:'other'}, {runnerId:'run',registrationId:'reg'}];
      const candidate = w.login.selectRegistration.resumeRegistration(rows);
      const runner = await candidate;
      // A manual selection of the same rendered row must not inherit automatic recovery.
      if (await w.fixtureBridge.resolve(runner, 'fixture', signal)) throw Error('manual retained-only');
      if (await w.fixtureBridge.chooseSession(runner, [{name:'same',created:1.75}], signal))
        throw Error('manual auto-open');
      const trusted = await w.fixtureBridge.resolve(runner, 'fixture', signal, false, true);
      const target = await w.fixtureBridge.chooseSession(runner,
        [{name:'same',created:2},{name:'same',created:1.75}], signal, true);
      return [runner.registrationId, trusted.retainedApproval, target, !!await w.login.selectRegistration.resumeRegistration(rows)];
    }), ['reg','approved',{name:'same',created:1.75},false]);

    // Exercise the real chooser and sign-in lifetime together. The first loss
    // occurs offline, the second during cooldown, and the third offline again.
    await setup(true);
    await page.locator('button[data-runner-select]').click();
    const rows = page.locator('.account-runner-session-menu li button');
    await rows.nth(1).click();
    const checkTerminal = async (count: number) => {
      await page.waitForFunction(n => (window as any).opened.length === n, count, {timeout: 5000});
      assert.deepEqual(await page.evaluate(() => {
        const w = window as any;
        return [w.attempts, w.opened.at(-1), !!w.suspended];
      }), [count, {name:'same', created:1.75}, false]);
      assert.equal(page.url(), origin);
    };
    await checkTerminal(1);
    for (const attempt of [2, 3, 4]) {
      // Android can discard a suspended tab in the middle of an outage.
      await page.waitForFunction(() => sessionStorage.getItem('mesh.public-account.resume.v1') !== null);
      const beforeLoss = await page.evaluate(() => sessionStorage.getItem('mesh.public-account.resume.v1'));
      if (attempt !== 3) await page.context().setOffline(true);
      await page.evaluate(() => { const w = window as any; w.lose(); w.lose(); });
      if (attempt === 3) await page.context().setOffline(true);
      await page.clock.fastForward(attempt === 2 ? 15000 : 45000);
      assert.equal(await page.evaluate(() => (window as any).attempts), attempt - 1);
      assert.equal(await page.locator('#account-public-sign-in').isDisabled(), false,
        'waiting for connectivity must not start another sign-in');
      assert.equal(await page.evaluate(() => sessionStorage.getItem('mesh.public-account.resume.v1')),
        beforeLoss, 'keep the exact terminal hint while offline without extending it');
      // Model a tab waking online with no corresponding network event.
      // The fixture uses an in-page transport, so no network request is needed.
      if (attempt === 3) {
        await page.evaluate(() => {
          Object.defineProperty(navigator, 'onLine', {configurable: true, value: true});
          document.dispatchEvent(new Event('visibilitychange'));
        });
        await checkTerminal(attempt);
        await page.evaluate(() => Reflect.deleteProperty(navigator, 'onLine'));
      }
      await page.context().setOffline(false);
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
      await checkTerminal(attempt);
    }
    // A replacement with the same name must leave the chooser usable.
    await page.context().setOffline(true);
    await page.evaluate(() => { const w = window as any; w.inventory[1] = {name:'same', created:3}; w.lose(); });
    await page.clock.fastForward(45000);
    await page.context().setOffline(false);
    await page.waitForFunction(() => (window as any).attempts === 5, null, {timeout: 5000});
    assert.equal(await rows.nth(1).isEnabled(), true);
    assert.equal(await page.evaluate(() => (window as any).opened.length), 4);
    assert.equal(await page.evaluate(() => sessionStorage.getItem('mesh.public-account.resume.v1')), null,
      'a new selection clears the old terminal hint even when its replacement has the same name');
    await rows.nth(1).click();
    await page.waitForFunction(() => (window as any).opened.length === 5, null, {timeout: 5000});
    assert.deepEqual(await page.evaluate(() => (window as any).opened.at(-1)), {name:'same', created:3});

    // An explicit choice supersedes the old terminal even if the new choice is cancelled.
    await setup();
    await page.evaluate(() => (window as any).login.selectRegistration(
      {runnerId:'run',registrationId:'reg'}, new AbortController().signal));
    await page.evaluate(() => (window as any).lose());
    await page.context().setOffline(true);
    await page.clock.fastForward(301000);
    assert.ok(await page.locator('#account-public-sign-in').isDisabled());
    await page.evaluate(async () => {
      const cancel = new AbortController();
      const pending = (window as any).login.selectRegistration(
        {runnerId:'other', registrationId:'different'}, cancel.signal);
      cancel.abort();
      await pending;
    });
    assert.equal(await page.locator('#account-public-sign-in').isDisabled(), false);
    assert.equal(await page.locator('#account-public-sign-in').isVisible(), true);
    assert.equal(await page.locator('#account-public-auth-status').getAttribute('data-i18n'), 'account.authExpired');
    await page.context().setOffline(false);
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    assert.equal(await page.evaluate(() => sessionStorage.getItem('mesh.public-account.resume.v1')), null);
    assert.equal(page.url(), origin);

    // The suspended page cannot switch through the active transport. Pending
    // work still protects navigation, including a manual sign-in after loss.
    await page.evaluate(() => { const w = window as any; w.dead = true; w.draft = true; });
    await page.locator('#account-public-sign-in').click();
    assert.equal(await page.locator('#account-public-sign-in').isDisabled(), false);
    await page.evaluate(() => { (window as any).draft = false; });
    await page.locator('#account-public-sign-in').click();
    await page.waitForURL('https://identity.example.test/app-auth/authorize?**', {timeout: 5000});

    // A replacement may also arrive after the online wait but before the redirect commits.
    await setup();
    await page.evaluate(() => sessionStorage.removeItem('mesh.public-account-auth.pending.v1')); // Synthetic login skips the callback.
    await page.evaluate(() => (window as any).login.selectRegistration(
      {runnerId:'run',registrationId:'reg'}, new AbortController().signal));
    await page.evaluate(() => (window as any).lose());
    await page.clock.fastForward(295000);
    await page.evaluate(() => {
      const w = window as any;
      const hash = crypto.subtle.digest.bind(crypto.subtle);
      crypto.subtle.digest = async (algorithm, bytes) => {
        const result = await hash(algorithm, bytes);
        if (bytes.byteLength === 43) {
          crypto.subtle.digest = hash;
          w.inventory = [];
          w.newChoice = await w.login.selectRegistration(
            {runnerId:'other', registrationId:'different'}, new AbortController().signal);
        }
        return result;
      };
      w.login.selectRegistration.canResumeSwitch();
    });
    await page.waitForFunction(() => (window as any).newChoice === 'refused', null, {timeout: 5000});
    assert.equal(await page.locator('#account-public-auth-status').getAttribute('data-i18n'), 'account.authSignedInRemote');
    assert.equal(page.url(), origin);
    assert.deepEqual(await page.evaluate(() => [
      sessionStorage.getItem('mesh.public-account.resume.v1') !== null,
      sessionStorage.getItem('mesh.public-account-auth.pending.v1') !== null,
    ]), [false, false]);

    // The device goes offline during the cooldown. The expired access token
    // must not discard the verified terminal before the network comes back.
    await setup();
    await page.evaluate(() => (window as any).login.selectRegistration(
      {runnerId:'run',registrationId:'reg'}, new AbortController().signal));
    assert.equal(await page.evaluate(() => { const w = window as any; w.lose(); return w.suspended; }), true);
    await page.context().setOffline(true);
    await page.clock.fastForward(301000);
    assert.equal(page.url(), origin);
    await page.context().setOffline(false);
    await page.waitForURL('https://identity.example.test/app-auth/authorize?**', {timeout: 5000});
    await setup();
    assert.deepEqual(await page.evaluate(async () => {
      const w = window as any, signal = new AbortController().signal;
      const runner = await w.login.selectRegistration.resumeRegistration([{runnerId:'run',registrationId:'reg'}]);
      return w.fixtureBridge.chooseSession(runner,
        [{name:'same',created:2},{name:'same',created:1.75}], signal, true);
    }), {name:'same',created:1.75});

    // The network may return just before expiry, too late to start a selection.
    await setup();
    await page.evaluate(() => (window as any).login.selectRegistration(
      {runnerId:'run',registrationId:'reg'}, new AbortController().signal));
    await page.evaluate(() => (window as any).lose());
    await page.context().setOffline(true);
    await page.clock.fastForward(295000);
    await page.context().setOffline(false);
    assert.equal(await page.evaluate(() => (window as any).login.selectRegistration.canResumeSwitch()), 'redirecting');
    await page.waitForURL('https://identity.example.test/app-auth/authorize?**', {timeout: 5000});
    await setup();
    assert.equal(await page.evaluate(async () => {
      const w = window as any;
      const runner = await w.login.selectRegistration.resumeRegistration([{runnerId:'run',registrationId:'reg'}]);
      return runner.registrationId;
    }), 'reg');

    // Switch to another row after the bearer expires, without waiting for a network loss.
    await page.evaluate(() => (window as any).login.selectRegistration(
      {runnerId:'run',registrationId:'reg'}, new AbortController().signal));
    await page.clock.fastForward(301000);
    await page.evaluate(() => {
      const w = window as any;
      w.login.selectRegistration.beginSwitch(new AbortController().signal, {name:'same',created:1.75});
      w.switchTo({name:'other',created:3});
      w.switchTo({name:'same',created:1.75});
    });
    await page.waitForURL('https://identity.example.test/app-auth/authorize?**', {timeout: 5000});
    assert.equal(new URL(page.url()).searchParams.get('code_challenge_method'), 'S256');
    await setup();
    assert.deepEqual(await page.evaluate(async () => {
      const w = window as any, signal = new AbortController().signal;
      const runner = await w.login.selectRegistration.resumeRegistration([{runnerId:'run',registrationId:'reg'}]);
      const trusted = await w.fixtureBridge.resolve(runner, 'fixture', signal, false, true);
      const target = await w.fixtureBridge.chooseSession(runner,
        [{name:'same',created:1.75},{name:'other',created:4},{name:'other',created:3}], signal, true);
      return [trusted.retainedApproval, target];
    }), ['approved',{name:'other',created:3}]);
  } finally { await browser.close(); }
});

test('offline reload waits for connectivity before starting one fresh sign-in for a still valid tab', {skip}, async () => {
  const browser = await chromium.launch(chromiumLaunchOptions(chrome, ['--no-sandbox']));
  try {
    const page = await browser.newPage({viewport: {width: 390, height: 844}});
    const origin = 'https://app.example.test/app/';
    await page.route('**/*', route => route.fulfill({contentType: 'text/html', body: `
      <section class="account-remote"><button id="account-public-sign-in"></button>
      <button id="account-public-sign-out"></button><p id="account-public-auth-status"></p></section>`}));
    await page.goto(origin);
    for (const change of ['foreground', 'restore', 'none', 'expired', 'replaced', 'scan', 'logout', 'manual', 'link'] as const) {
      await page.reload();
      await page.evaluate(() => {
        const w = window as any;
        w.MESH_PUBLIC_ACCOUNT_AUTH_CONFIG = {enabled: true, issuer: 'https://identity.example.test',
          clientId: 'mesh-web', redirectUri: 'https://app.example.test/app/callback'};
        w.MESH_PUBLIC_RUNNER_PAIRING_V1 = {enabled: true, interactiveMesh: true, hasScan: () => !!w.scan};
        Object.defineProperty(navigator, 'onLine', {get: () => !!w.online});
        sessionStorage.setItem('mesh.public-account.resume.v1', JSON.stringify({
          runner: 'a'.repeat(64), scope: 'b'.repeat(64), terminal: 'c'.repeat(64), until: Date.now() + 60_000,
        }));
        w.starts = 0;
        // Count requests at the button without navigating to the identity provider.
        document.querySelector('#account-public-sign-in')!.addEventListener('click', event => {
          event.stopImmediatePropagation(); w.starts++;
        });
      });
      await page.addScriptTag({path: 'static/public-account-entry.js'});
      assert.equal(await page.evaluate(() => (window as any).starts), 0);
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
      assert.equal(await page.evaluate(() => (window as any).starts), 0, 'network dropped before event delivery');
      const starts = await page.evaluate(change => {
        const w = window as any;
        if (change === 'expired' || change === 'replaced') {
          const key = 'mesh.public-account.resume.v1';
          const row = JSON.parse(sessionStorage.getItem(key)!);
          if (change === 'expired') row.until = Date.now() - 1;
          else row.terminal = 'd'.repeat(64);
          sessionStorage.setItem(key, JSON.stringify(row));
        }
        if (change === 'link') window.history.replaceState(null, '', '#other');
        if (change === 'scan') w.scan = true;
        if (change === 'logout') document.querySelector<HTMLButtonElement>('#account-public-sign-out')!.click();
        if (change === 'manual') document.querySelector<HTMLButtonElement>('#account-public-sign-in')!.click();
        // A frozen tab can miss the transition to online. Verify the wake
        // signal alone starts recovery and subsequent events do not repeat it.
        w.online = true;
        if (change === 'foreground') {
          Object.defineProperty(document, 'hidden', {configurable: true, value: true});
          document.dispatchEvent(new Event('visibilitychange'));
          Reflect.deleteProperty(document, 'hidden');
          if (w.starts) throw Error('recovered on background transition');
        }
        if (change !== 'none') {
          if (change === 'restore') window.dispatchEvent(new Event('pageshow'));
          else document.dispatchEvent(new Event('visibilitychange'));
          w.atWake = w.starts;
        }
        window.dispatchEvent(new Event('online'));
        window.dispatchEvent(new Event('online'));
        return w.starts;
      }, change);
      const expected = ['none', 'manual', 'foreground', 'restore'].includes(change) ? 1 : 0;
      if (change !== 'none') assert.equal(await page.evaluate(() => (window as any).atWake), expected, change);
      assert.equal(starts, expected, change);
    }
  } finally { await browser.close(); }
});

// A local WebRTC runner and in-memory coordinator exercise the public app from
// signedIn through the real chooser, signed pairing and interactive transport.
// Only the UI shell, session data and the missing ICE notification are fixtures.
test('a visible tab resumes the exact second terminal once when back online without an ICE event', {skip}, async t => {
  // Use the runner's actual projection. Only one of the two shells is attached to Build.
  const {ownerWorkspace} = await import('../backend/readonly-runner/owner-workspace.ts');
  const {mkdtemp, writeFile, rm} = await import('node:fs/promises');
  const dir = await mkdtemp((await import('node:os')).tmpdir() + '/mesh-handoff-');
  t.after(() => rm(dir, {recursive: true, force: true}));
  const sessions = [{name: 'shell', created: 43}, {name: 'shell', created: 42}, {name: 'logs', created: 41}];
  const save = (file: string, value: unknown) => writeFile(dir + '/' + file, JSON.stringify(value));
  const live = [
    {...sessions[0], org: {label: 'Other', folder: 'Archive', rank: 0}, cwd: '/tools/old'},
    {...sessions[1], org: {label: 'Review', folder: 'Today', rank: 2}, cwd: '/tools/src'},
    {...sessions[2], org: {label: 'Monitor', folder: 'Ops', rank: 1}, cwd: '/tools/log'},
  ].map(row => ({...row, agent: {type: 'cli', session_id: String(row.created)}}));
  await save('sessions-snapshot.json', {live});
  await save('pinned-sessions.json', ['42', '41'].map(id => ({agent: 'cli', id})));
  const catalog = (title: string) => save('projects.json', {machine_id: 'here', projects: [
    {title: 'Tools', folders: ['/tools']},
    {title, participations: [{id: 'p', recorded_relation: 'active',
      target: {kind: 'mesh', machine_id: 'here', ...sessions[1]}}]},
  ]});
  const {build} = await import('esbuild');
  const source = await readFile(new URL('../static/public-account-entry.ts', import.meta.url), 'utf8');
  const bundle = await build({stdin: {resolveDir: process.cwd() + '/static', loader: 'ts', contents: source + `
    export const login = () => signedIn({accessToken: 'fixture', tokenType: 'Bearer', expiresAt: Date.now()+300000});
    export {mountRemoteRunnerDiscovery} from './remote-runner-discovery.ts';
    export {createPublicRunnerQrResolver} from './public-runner-provider.ts';
    export {createHostedRunnerCertificateStore} from './hosted-browser-certificate.ts';
    export {candidateToSignal, sdpToDescription, descriptionToSdp, signalToCandidate} from './runner-signaling-v1.ts';
    export {encodeBase64url32, decodeBase64url32, encodeApprovalInput, encodeAttestationInput,
      encodeSignedEnvelope, sha256Bytes, parsePairingReadyFrame} from './local-pairing-v1.ts';
  `}, bundle: true, write: false, format: 'iife', globalName: 'Handoff'});
  const browser = await chromium.launch(chromiumLaunchOptions(chrome, ['--no-sandbox']));
  try {
    for (const width of [390, 1360]) {
      const page = await browser.newPage({viewport: {width, height: 844}, isMobile: width === 390, hasTouch: width === 390});
      await catalog('Build');
      await page.exposeFunction('readWorkspace', () => ownerWorkspace(dir, sessions));
      await page.clock.install();
      await page.route('**/*', route => route.fulfill({contentType:'text/html', body:`
        <meta name="mesh-public-runner-app" content="v1"><section class="account-remote">
        <button id="account-public-sign-in"></button><button id="account-public-sign-out"></button>
        <p id="account-public-auth-status"></p><div id="account-remote-discovery"></div></section><input id="filter"><div id="list"></div>`}));
      await page.goto('https://app.example.test/app/');
      await page.evaluate(() => {
        (window as any).MESH_PUBLIC_ACCOUNT_AUTH_CONFIG = {enabled: true, issuer: 'https://identity.example.test',
          clientId: 'mesh-web', redirectUri: 'https://app.example.test/app/callback'};
      });
      await page.addScriptTag({content: bundle.outputFiles[0]!.text});
      await page.evaluate(async sessions => {
        const w = window as any, api = w.Handoff;
        const trace = w.trace = {selections: 0, selected: [] as string[], opened: [] as string[],
          inputs: [] as string[], acks: [] as number[], retained: [] as boolean[], replacements: 0, iceEvents: 0};
        const account = 'A'.repeat(43), runner = {registrationId: 'reg', runnerId: 'run'};
        const store = api.createHostedRunnerCertificateStore({accountNamespace: account, runner, enabled: true});
        await store.prepare();
        const browserCert = (await store.load()).browserCertificate;
        const keys = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']) as CryptoKeyPair;
        const runnerKey = new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey));
        const pin = (cert: RTCCertificate) => Uint8Array.from(cert.getFingerprints()
          .find(x => x.algorithm === 'sha-256')!.value!.split(':').map(x => parseInt(x, 16)));
        const sign = async (kind: string, input: Uint8Array) => api.encodeSignedEnvelope(kind, input,
          new Uint8Array(await crypto.subtle.sign('Ed25519', keys.privateKey, new Uint8Array(input))));
        const now = Math.floor(Date.now()/1000);
        const approval = api.encodeApprovalInput({runnerPublicKey: runnerKey, account, registration: 'reg', runner: 'run',
          browserFingerprint: pin(browserCert), pairingChallenge: crypto.getRandomValues(new Uint8Array(32)),
          issued: now - 1, expiry: now + 3600});
        if (!await store.saveVerifiedApproval(api.encodeBase64url32(runnerKey), await sign('pairing_approval_v1', approval)))
          throw Error('missing fixture approval');
        // Keep real SDP, DTLS and DataChannels. Capture only the app's peers
        // to model a visible tab that missed an ICE state notification.
        const Peer = RTCPeerConnection;
        const clients: RTCPeerConnection[] = [];
        w.RTCPeerConnection = class extends Peer {
          constructor(config: RTCConfiguration) { super(config); clients.push(this); }
        };
        const offer = async (turn: number) => {
          const algorithm: EcKeyGenParams = {name: 'ECDSA', namedCurve: 'P-256'};
          const cert = await Peer.generateCertificate(algorithm);
          const remote = new Peer({iceServers: [], certificates: [cert]});
          const channel = remote.createDataChannel('terminal-output');
          const events: any[] = [{sequence: 0}];
          remote.onicecandidate = e => events.push({sequence: events.length, message: e.candidate
            ? api.candidateToSignal(e.candidate.toJSON()) : {version: 1, kind: 'end'}});
          await remote.setLocalDescription(await remote.createOffer());
          const desc = api.sdpToDescription('offer', remote.localDescription!.sdp);
          events[0].message = desc;
          let answer: any, ready = false;
          const hash = (message: unknown) => api.sha256Bytes(new TextEncoder().encode(api.descriptionToSdp(message).sdp));
          channel.onopen = async () => {
            const proof = api.encodeAttestationInput({approvalInputSha256: await api.sha256Bytes(approval),
              attemptNonce: api.decodeBase64url32(answer.pairing_v1.attempt_nonce),
              runnerFingerprint: pin(cert), browserFingerprint: pin(browserCert),
              offerSha256: await hash(desc), answerSha256: await hash(answer)});
            channel.send(await sign('pairing_attestation_v1', proof));
          };
          channel.onmessage = async event => {
            const row = JSON.parse(event.data);
            if (!ready) {
              api.parsePairingReadyFrame(event.data, api.decodeBase64url32(answer.pairing_v1.attempt_nonce));
              ready = true;
              // A new inventory can arrive in a different order. The other
              // incarnation still comes first, and pin order follows rank.
              const display = await w.readWorkspace();
              const order = turn === 1 ? [0, 1, 2] : [0, 2, 1];
              channel.send(JSON.stringify({v: 3, t: 'workspace',
                sessions: order.map(i => sessions[i]), display: order.map(i => display[i])}));
            } else if (row.t === 'select') {
              trace.selected.push(row.name + ':' + row.created);
              channel.send('{"v":2,"t":"history_end"}');
            } else if (row.t === 'interactive_request') {
              channel.send(JSON.stringify({v: 3, t: 'interactive_granted', ...sessions[1]}));
            } else if (row.t === 'input') {
              trace.inputs.push(turn + ':' + atob(row.data));
              channel.send(JSON.stringify({v: 3, t: 'input_ack', seq: row.seq, accepted: true}));
            }
          };
          return async (op: string, body: any) => {
            if (op === 'receive') return Response.json(events.filter(row => row.sequence > body.after));
            if (op !== 'submit') throw Error('unexpected operation');
            const message = body.message;
            if (body.sequence === 0) {
              answer = message;
              await remote.setRemoteDescription(api.descriptionToSdp(message));
            } else await remote.addIceCandidate(message.kind === 'end' ? null : api.signalToCandidate(message));
            return Response.json({status: 'accepted'});
          };
        };
        const peers = new Map<string, Awaited<ReturnType<typeof offer>>>();
        w.fetch = async (url: string, init: RequestInit) => {
          const op = new URL(url).pathname.split('/').pop()!;
          if (op === 'discovery') return Response.json([{registration_id: 'reg', runner_id: 'run'}]);
          if (op === 'pairing-context') return Response.json({pairing_account_id: account}, {headers: {'Cache-Control': 'no-store'}});
          if (op === 'select') {
            const turn = ++trace.selections;
            const id = String(turn).repeat(43);
            peers.set(id, await offer(turn));
            return Response.json({id}, {status: 201});
          }
          const body = JSON.parse(String(init.body));
          return peers.get(body.id)!(op, body);
        };
        const resolve = api.createPublicRunnerQrResolver(w, document);
        w.MESH_PUBLIC_RUNNER_PAIRING_V1 = {enabled: true, interactiveMesh: true, resolve(...args: any[]) {
          trace.retained.push(!!args[3]); return resolve(...args);
        }};
        const panel = api.mountRemoteRunnerDiscovery(document.querySelector('#account-remote-discovery'),
          (key: string) => key, (signal: AbortSignal) => w.login.readDiscovery(signal), 10000, 30000,
          {show() {}, finished() {}, open(row: any) { trace.opened.push(row.name + ':' + row.created); return true; }});
        const bind = async ({transport}: any) => {
          await transport.open();
          w.channel = transport.openTerminal({...sessions[1], rows: 24, cols: 80,
            inputAck: {version: 1, created: 42, id: 'fixture'}}, {
            opened() {}, closed() {}, frame(frame: string) {
              const reply = JSON.parse(frame);
              if (reply.t === 'input_ack' && reply.input_ack) trace.acks.push(reply.seq);
            }});
        };
        w.MeshUI = {selectRunnerSession: panel.selectRunnerSession, resumeRunner: panel.resumeRunner,
          async start(options: any) {
            await bind(options);
            return {canSwitch: () => true, suspendForSwitch() {}, dispose() {},
              async replaceForSwitch(next: any) { await bind(next); trace.replacements++; }};
          }};
        window.addEventListener('mesh-login-ready', (event: any) => {
          w.login = event.detail; panel.signedIn(w.login.selectRegistration);
        });
        window.addEventListener('mesh-runner-follow-state', (event: any) => {
          const {runner, state, attemptSignal} = event.detail;
          panel.followState(runner, state, attemptSignal);
        });
        w.disconnect = () => {
          const peer = clients[0]!;
          peer.addEventListener('iceconnectionstatechange', () => trace.iceEvents++);
          Object.defineProperty(peer, 'iceConnectionState', {value: 'disconnected'});
          window.addEventListener('online', () => { w.online = true; }, {once: true});
        };
        api.login();
      }, sessions);
      await page.locator('button[data-runner-select]').click();
      await page.getByText('account.runnerQrContinue', {exact: true}).click();
      const menu = page.locator('.account-runner-session-menu[data-workspace="true"]');
      const labels = menu.locator('li button .name');
      const checkWorkspace = async (project: string) => {
        const rows = menu.locator('li.group:visible, li button:visible .name');
        assert.deepEqual(await rows.allTextContents(), ['★ pins.groupLabel (2)', 'Monitor', 'Review', 'Archive (1)', 'Other']);
        const current = menu.locator('button[aria-current="true"]');
        assert.equal(await current.locator('.name').textContent(), 'Review');
        assert.equal(await current.locator('.meta:not(.account-runner-session-created)').textContent(), 'shell · src');
        // Pins form their own group, but the original folder remains searchable.
        await page.locator('#filter').fill('Today');
        assert.deepEqual(await rows.allTextContents(), ['★ pins.groupLabel (1)', 'Review']);
        await page.locator('#filter').fill('');
        const view = (detail: string) => menu.evaluate((el, detail) =>
          el.dispatchEvent(new CustomEvent('mesh-workspace-view', {detail})), detail);
        await view('projects');
        assert.deepEqual(await rows.allTextContents(), ['Tools (2)', 'Monitor', 'Other', project + ' (1)', 'Review']);
        await view('sessions');
        assert.deepEqual(await labels.allTextContents(), ['Monitor', 'Review', 'Other']);
        assert.equal(await current.locator('.name').textContent(), 'Review');
      };
      await labels.nth(1).click();
      await page.waitForFunction(() => (window as any).trace.opened.length === 1);
      await checkWorkspace('Build');
      await page.evaluate(() => (window as any).channel.send(Uint8Array.of(0, 0, 0, 1, 65)));
      await page.waitForFunction(() => (window as any).trace.acks.length === 1);
      await page.context().setOffline(true);
      assert.equal(await page.evaluate(() => navigator.onLine || document.hidden), false);
      await page.evaluate(() => (window as any).disconnect());
      assert.equal(await page.evaluate(() => (window as any).trace.selections), 1);
      await catalog('Release');
      await page.context().setOffline(false);
      await page.waitForFunction(() => (window as any).online);
      await page.clock.fastForward(8001);
      await page.waitForFunction(() => (window as any).trace.opened.length === 2, null, {timeout: 10000});
      await checkWorkspace('Release');
      await page.evaluate(() => (window as any).channel.send(Uint8Array.of(0, 0, 0, 1, 66)));
      await page.waitForFunction(() => (window as any).trace.acks.length === 2);
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
      await page.clock.fastForward(30001);
      assert.deepEqual(await page.evaluate(() => (window as any).trace), {selections: 2, selected: ['shell:42', 'shell:42'],
        opened: ['shell:42', 'shell:42'], inputs: ['1:A', '2:B'], acks: [1, 1], retained: [false, true], replacements: 1, iceEvents: 0});
      await page.close();
    }
  } finally { await browser.close(); }
});
