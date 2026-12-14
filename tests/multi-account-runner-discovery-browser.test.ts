// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {build} from 'esbuild';
import {chromium, type BrowserContext, type Page} from 'playwright-core';
import {chromiumLaunchOptions, READY_TIMEOUT_MS} from './helpers/browser-launch.ts';
import {startMesh} from './mesh-server-lib.ts';

const chrome = process.env.MESH_CHROMIUM ?? '';
const skip = !chrome && !process.env.MESH_REQUIRE_BROWSER ? 'MESH_CHROMIUM not set' : false;

// The hosted connector and Account UI run against a local Mesh page, with account-scoped
// context and discovery replies supplied by this test. This covers isolated browser profile
// plumbing and selection-ID forwarding; it does not test server-side account isolation.
type AccountFixture = {
  name: string;
  csrf: string;
  registrationId: string;
  runnerId: string;
  selectionId: string;
};

declare global {
  interface Window { __meshAccountFixture: AccountFixture }
}
declare const MeshI18n: {loaded: boolean};

async function hostedModule(): Promise<string> {
  const result = await build({
    stdin: {resolveDir: process.cwd(), sourcefile: 'multi-account-host-fixture.ts', loader: 'ts', contents: `
      import {createHostedAccountConnector} from './static/hosted-account-connector.ts';
      export async function start({dispatchReady}: {dispatchReady: () => void}) {
        const fixture = (window as any).__meshAccountFixture;
        const browserCertificate = await RTCPeerConnection.generateCertificate({name: 'ECDSA', namedCurve: 'P-256'});
        const connector = createHostedAccountConnector(fetch, async runner => {
          if (runner.registrationId !== fixture.registrationId || runner.runnerId !== fixture.runnerId) return null;
          return {runner, protocol: 'legacy-exact', session: {name: fixture.name + '-session', created: 101},
            browserCertificate, requestScoped: async () => Response.json({mesh: []}), rtcConfig: {iceServers: []}};
        }, () => {}, undefined, (runner, state, attemptSignal) =>
          window.dispatchEvent(new CustomEvent('mesh-runner-follow-state',
            {detail: {runner, state, attemptSignal}})));
        if (await connector.restore() !== 'ready') throw new Error('account_restore_failed');
        window.addEventListener('mesh-login-ended', () => connector.end(), {once: true});
        window.dispatchEvent(new CustomEvent('mesh-login-ready', {detail: {
          readDiscovery: connector.readDiscovery, selectRegistration: connector.selectRegistration,
        }}));
        dispatchReady();
        return connector;
      }
    `},
    bundle: true, write: false, format: 'esm', target: 'es2022',
  });
  return result.outputFiles[0]!.text;
}

async function accountContext(userDataDir: string, meshBase: string, token: string, moduleSource: string,
  fixture: AccountFixture, width: number): Promise<{context: BrowserContext; page: Page; seen: string[];
    localSockets: string[]; selectionBody: Record<string, unknown> | null; followIds: string[]}> {
  const phone = width < 600;
  const context = await chromium.launchPersistentContext(userDataDir, {
    ...chromiumLaunchOptions(chrome, ['--no-sandbox'], {headless: true}), isMobile: phone, hasTouch: phone,
  });
  try {
    const page = context.pages()[0]!;
    await page.setViewportSize({width, height: 844});
    await context.addInitScript(value => { window.__meshAccountFixture = value; }, fixture);

    const seen: string[] = [];
    const localSockets: string[] = [];
    const followIds: string[] = [];
    let selectionBody: Record<string, unknown> | null = null;
    page.on('request', request => {
      const url = new URL(request.url());
      if (url.origin === meshBase && (/^\/api\//.test(url.pathname) || url.pathname === '/ws'))
        seen.push(request.method() + ' ' + url.pathname);
    });
    page.on('websocket', socket => {
      const url = new URL(socket.url());
      if (url.host === new URL(meshBase).host && url.pathname === '/ws') localSockets.push(url.pathname);
    });
    await page.route(meshBase + '/login**', async route => {
      const response = await route.fetch();
      const html = await response.text();
      await route.fulfill({response, body: html.replace('</head>',
        '<meta name="mesh-account-host-module" content="/static/multi-account-host.js"></head>')});
    });
    await page.route(meshBase + '/static/multi-account-host.js', route =>
      route.fulfill({status: 200, contentType: 'text/javascript', body: moduleSource}));
    await page.route(meshBase + '/session/context', route => {
      assert.equal(route.request().method(), 'POST');
      assert.equal(route.request().headers()['x-id-session-context'], '1');
      return route.fulfill({json: {csrf: fixture.csrf}});
    });
    await page.route(meshBase + '/discovery', route => {
      assert.equal(route.request().method(), 'POST');
      assert.equal(route.request().headers()['x-id-csrf'], fixture.csrf);
      return route.fulfill({json: [{registration_id: fixture.registrationId, runner_id: fixture.runnerId}]});
    });
    await page.route(meshBase + '/coordination/v1/runner-pin', route => {
      assert.equal(route.request().headers()['x-id-csrf'], fixture.csrf);
      assert.deepEqual(route.request().postDataJSON(),
        {registration_id: fixture.registrationId, runner_id: fixture.runnerId});
      return route.fulfill({json: {sha256: 'BB:'.repeat(31) + 'BB'}});
    });
    await page.route(meshBase + '/coordination/v1/select', route => {
      assert.equal(route.request().headers()['x-id-csrf'], fixture.csrf);
      selectionBody = route.request().postDataJSON() as Record<string, unknown>;
      assert.equal(selectionBody.registration_id, fixture.registrationId);
      assert.equal(selectionBody.runner_id, fixture.runnerId);
      assert.match(String(selectionBody.browser_sha256), /^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/);
      return route.fulfill({status: 201, json: {id: fixture.selectionId}});
    });
    await page.route(meshBase + '/coordination/v1/receive', route => {
      assert.equal(route.request().headers()['x-id-csrf'], fixture.csrf);
      const body = route.request().postDataJSON() as {id?: string};
      followIds.push(String(body.id));
      return route.fulfill({status: 503});
    });
    await page.goto(meshBase + '/login?token=' + encodeURIComponent(token));
    await page.waitForFunction(() => window.__meshAccountFixture !== undefined && MeshI18n.loaded,
      undefined, {timeout: READY_TIMEOUT_MS});
    if (phone) {
      await page.locator('#btn-menu').tap();
      await page.locator('#btn-account').tap();
    } else {
      await page.locator('#btn-account').click();
    }
    return {context, page, seen, localSockets, get selectionBody() { return selectionBody; }, followIds};
  } catch (error) {
    await context.close().catch(() => {});
    throw error;
  }
}

test('isolated browser profiles render their synthetic hosted runner and forward its exact selection on desktop and phone',
  {skip}, async () => {
    const mesh = await startMesh('multi-account-runner-');
    const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'mesh-account-browser-profiles-'));
    const moduleSource = await hostedModule();
    const fixtures: AccountFixture[] = [
      {name: 'account-a', csrf: 'csrf-account-a', registrationId: 'registration-account-a',
        runnerId: 'runner-account-a', selectionId: 'A'.repeat(43)},
      {name: 'account-b', csrf: 'csrf-account-b', registrationId: 'registration-account-b',
        runnerId: 'runner-account-b', selectionId: 'B'.repeat(43)},
    ];
    const profiles: Array<Awaited<ReturnType<typeof accountContext>>> = [];
    try {
      for (let index = 0; index < fixtures.length; index++) {
        // Account A uses desktop Chrome and account B uses a phone-sized Chrome profile.
        const width = index === 0 ? 1360 : 390;
        profiles.push(await accountContext(path.join(temp, `profile-${index}`), mesh.base, mesh.token(),
          moduleSource, fixtures[index]!, width));
      }
      for (let index = 0; index < profiles.length; index++) {
        const current = profiles[index]!;
        const own = fixtures[index]!;
        const other = fixtures[1 - index]!;
        const card = current.page.locator('#account-remote-discovery');
        await card.getByText(own.runnerId, {exact: true}).waitFor({state: 'visible', timeout: 5000});
        assert.equal(await card.getByText(other.runnerId, {exact: true}).count(), 0,
          'this profile receives a fixture response containing only its assigned runner');
        await card.getByRole('button', {name: `Connect runner ${own.runnerId}`}).click();
        await card.getByText('The connection could not be completed. You can try again.').waitFor({timeout: 5000});
        assert.equal(current.selectionBody?.registration_id, own.registrationId);
        assert.equal(current.selectionBody?.runner_id, own.runnerId);
        assert.deepEqual(current.followIds, [own.selectionId],
          'the selection ID returned for this profile is the exact ID used for runner follow');
        assert.deepEqual(current.seen, [], 'hosted Account must not call local /api/ routes');
        assert.deepEqual(current.localSockets, [], 'hosted Account must not open the local /ws socket');
      }
      for (const profile of profiles) await profile.context.close();
    } finally {
      for (const profile of profiles) await profile.context.close().catch(() => {});
      await mesh.stop();
      await fs.rm(temp, {recursive: true, force: true});
    }
  });
