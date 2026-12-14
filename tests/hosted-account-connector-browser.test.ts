// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import test from 'node:test';
import {build} from 'esbuild';
import {chromium} from 'playwright-core';
import {chromiumLaunchOptions} from './helpers/browser-launch.ts';
import {startMesh} from './mesh-server-lib.ts';

const chrome = process.env.MESH_CHROMIUM ?? '';
const skip = !chrome && !process.env.MESH_REQUIRE_BROWSER ? 'MESH_CHROMIUM not set' : false;

test('hosted account connector reaches the Account panel on desktop and phone', {skip}, async () => {
  const mesh = await startMesh('hosted-account-');
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    browser = await chromium.launch(chromiumLaunchOptions(chrome, ['--no-sandbox']));
    for (const width of [1360, 390]) {
      const page = await browser.newPage({locale: 'en-US', viewport: {width, height: 844},
        isMobile: width === 390, hasTouch: width === 390});
      const errors: string[] = [];
      page.on('pageerror', error => errors.push(error.message));
      let contextCalls = 0, selections = 0;
      await page.route('**/*', async route => {
        if (route.request().resourceType() !== 'document') return route.continue();
        const response = await route.fetch();
        const html = await response.text();
        assert.match(html, /<\/head>/);
        await route.fulfill({response, body: html.replace('</head>',
          '<meta name="mesh-account-host-module" content="/static/account-host-connector.js"></head>')});
      });
      await page.route(mesh.base + '/session/context', route => {
        contextCalls++;
        assert.equal(route.request().method(), 'POST');
        assert.equal(route.request().headers()['x-id-session-context'], '1');
        assert.equal(route.request().postData(), '{}');
        return route.fulfill({json: {csrf: 'host-csrf'}});
      });
      await page.route(mesh.base + '/discovery', route => {
        assert.equal(route.request().headers()['x-id-csrf'], 'host-csrf');
        return route.fulfill({json: [{registration_id: 'reg-1', runner_id: 'runner-1'}]});
      });
      await page.route(mesh.base + '/coordination/v1/select', route => {
        selections++;
        assert.equal(route.request().headers()['x-id-csrf'], 'host-csrf');
        assert.deepEqual(route.request().postDataJSON(), {registration_id: 'reg-1', runner_id: 'runner-1'});
        return route.fulfill({status: 201, json: {id: 'a'.repeat(43)}});
      });
      await page.goto(mesh.base + '/login?token=' + encodeURIComponent(mesh.token()));
      if (width === 390) await page.locator('#btn-menu').tap();
      if (width === 390) await page.locator('#btn-account').tap();
      else await page.locator('#btn-account').click();
      const card = page.locator('#account-remote-discovery');
      await card.getByText('runner-1').waitFor({state: 'visible', timeout: 5000}).catch(async error => {
        throw new Error(`${error}; debug=${JSON.stringify({url: page.url(), contextCalls,
          marker: await page.locator('meta[name="mesh-account-host-module"]').count(),
          card: await card.innerText(), status: await page.locator('#transport-status').innerText(), errors})}`);
      });
      assert.equal(await page.locator('.account-remote').isHidden(), false,
        'same-origin hosted login must reveal the existing Account card');
      assert.equal(await page.locator('#account-public-auth-status').isHidden(), true,
        'legacy hosted Account must not display public auth status');
      assert.equal(contextCalls, 1);
      assert.notEqual(await page.locator('#transport-status').getAttribute('data-state'), 'connected',
        'session restoration must not claim a connected terminal');
      await card.getByRole('button', {name: 'Connect runner runner-1'}).click();
      await card.getByText('Browser pairing is unavailable. This runner needs an independently provisioned browser certificate.').waitFor();
      assert.equal(selections, 0, 'missing browser pairing refuses before selection');
      if (width === 1360) {
        await Promise.all([page.waitForNavigation(), page.evaluate(() =>
          window.dispatchEvent(new PageTransitionEvent('pageshow', {persisted: true})))]);
        await page.locator('#btn-account').click();
        await card.getByText('runner-1').waitFor({state: 'visible'});
        assert.equal(contextCalls, 2, 'restored page must request a fresh account context');
      }
      await page.evaluate(() => window.dispatchEvent(new Event('mesh-login-ended')));
      assert.equal(await card.isHidden(), true);
      await page.close();
    }
  } finally {
    await browser?.close();
    await mesh.stop();
  }
});

test('a page hidden during context restoration cannot publish a stale Account capability', {skip}, async () => {
  const mesh = await startMesh('hosted-account-hidden-');
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    browser = await chromium.launch(chromiumLaunchOptions(chrome, ['--no-sandbox']));
    const page = await browser.newPage({locale: 'en-US'});
    await page.route('**/*', async route => {
      if (route.request().resourceType() !== 'document') return route.continue();
      const response = await route.fetch();
      await route.fulfill({response, body: (await response.text()).replace('</head>',
        '<meta name="mesh-account-host-module" content="/static/account-host-connector.js"></head>')});
    });
    let releaseFirst = () => {};
    const held = new Promise<void>(resolve => { releaseFirst = resolve; });
    let contexts = 0, discoveries = 0;
    await page.route(mesh.base + '/session/context', async route => {
      contexts++;
      if (contexts === 1) await held;
      try { await route.fulfill({json: {csrf: 'host-csrf'}}); }
      catch { /* The first request may have been aborted by pagehide. */ }
    });
    await page.route(mesh.base + '/discovery', route => {
      discoveries++;
      return route.fulfill({json: [{registration_id: 'reg-1', runner_id: 'runner-1'}]});
    });
    await page.goto(mesh.base + '/login?token=' + encodeURIComponent(mesh.token()));
    await Promise.all([page.waitForRequest(mesh.base + '/session/context'), page.locator('#btn-account').click()]);
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', {persisted: true})));
    releaseFirst();
    await page.locator('#transport-unavailable').waitFor({state: 'visible'});
    assert.equal(discoveries, 0);
    await Promise.all([page.waitForNavigation(), page.evaluate(() =>
      window.dispatchEvent(new PageTransitionEvent('pageshow', {persisted: true})))]);
    await page.locator('#btn-account').click();
    await page.locator('#account-remote-discovery').getByText('runner-1').waitFor({state: 'visible'});
    assert.equal(contexts, 2);
    assert.equal(discoveries, 1);
  } finally {
    await browser?.close();
    await mesh.stop();
  }
});

test('public sign-out does not show the legacy unavailable placeholder next to sign-in', {skip}, async () => {
  const mesh = await startMesh('public-account-state-');
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    browser = await chromium.launch(chromiumLaunchOptions(chrome, ['--no-sandbox']));
    const page = await browser.newPage({locale: 'en-US', viewport: {width: 1360, height: 844}});
    await page.addInitScript(() => {
      (window as Window & {MESH_PUBLIC_ACCOUNT_AUTH_CONFIG?: unknown}).MESH_PUBLIC_ACCOUNT_AUTH_CONFIG = {
        enabled: true, issuer: 'https://identity.example.test', clientId: 'mesh-web',
        redirectUri: 'https://app.example.test/app/callback',
      };
    });
    await page.goto(mesh.base + '/login?token=' + encodeURIComponent(mesh.token()));
    await page.locator('#btn-account').click();
    await page.getByRole('button', {name: 'Sign in to Mesh'}).waitFor({state: 'visible'});
    assert.equal(await page.locator('#account-public-auth-status').isVisible(), true);
    assert.equal(await page.locator('.account-remote-placeholder').first().isHidden(), true);
    await page.evaluate(() => window.dispatchEvent(new Event('mesh-login-ended')));
    assert.equal(await page.getByRole('button', {name: 'Sign in to Mesh'}).isVisible(), true);
    assert.equal(await page.locator('.account-remote-placeholder').first().isHidden(), true,
      'public sign-out and expiry must not reveal legacy unavailable text');
    await page.close();
  } finally {
    await browser?.close();
    await mesh.stop();
  }
});

test('Chrome Account selection sends its independent browser pin before following the runner', {skip}, async () => {
  const bundle = await build({stdin: {contents: `
    export {createHostedAccountConnector} from './static/hosted-account-connector.ts';
  `, resolveDir: process.cwd(), sourcefile: 'hosted-runner-test.ts', loader: 'ts'},
  bundle: true, write: false, format: 'iife', globalName: 'HostedRunnerTest', target: 'es2022'});
  const browser = await chromium.launch(chromiumLaunchOptions(chrome, ['--no-sandbox']));
  try {
    for (const width of [1360, 390]) {
      const page = await browser.newPage({locale: 'en-US', viewport: {width, height: 844},
        isMobile: width === 390, hasTouch: width === 390});
      let browserPin = '', selectionBody: Record<string, unknown> | null = null;
      await page.route('http://account.test/**', async route => {
        const path = new URL(route.request().url()).pathname;
        if (path === '/') return route.fulfill({contentType: 'text/html', body: '<!doctype html><meta charset="utf-8">'});
        if (path === '/session/context') return route.fulfill({json: {csrf: 'host-csrf'}});
        if (path === '/coordination/v1/runner-pin') {
          assert.deepEqual(route.request().postDataJSON(), {runner_id: 'runner-1', registration_id: 'reg-1'});
          assert.equal(route.request().headers()['x-id-csrf'], 'host-csrf');
          return route.fulfill({json: {sha256: 'BB:'.repeat(31) + 'BB'}});
        }
        if (path === '/coordination/v1/select') {
          selectionBody = route.request().postDataJSON() as Record<string, unknown>;
          assert.equal(route.request().headers()['x-id-csrf'], 'host-csrf');
          assert.equal(selectionBody.registration_id, 'reg-1');
          assert.equal(selectionBody.runner_id, 'runner-1');
          assert.match(String(selectionBody.browser_sha256), /^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/);
          return route.fulfill({status: 201, json: {id: 'A'.repeat(43)}});
        }
        if (path === '/coordination/v1/receive') return route.fulfill({status: 503});
        return route.fulfill({status: 404});
      });
      await page.goto('http://account.test/');
      await page.addScriptTag({content: bundle.outputFiles[0]!.text});
      const result = await page.evaluate(async () => {
        const browserCertificate = await RTCPeerConnection.generateCertificate({name: 'ECDSA', namedCurve: 'P-256'});
        const fingerprints = browserCertificate.getFingerprints().filter(row => row.algorithm.toLowerCase() === 'sha-256');
        if (fingerprints.length !== 1) throw new Error('browser_certificate_fingerprint_missing');
        const browserPin = fingerprints[0]!.value.toUpperCase();
        const api = (window as typeof window & {HostedRunnerTest: {createHostedAccountConnector: Function}}).HostedRunnerTest;
        let report!: (state: string) => void;
        const reported = new Promise<string>((resolve, reject) => {
          const timeout = setTimeout(() => reject(new Error('follow_failure_not_reported')), 3000);
          report = state => { clearTimeout(timeout); resolve(state); };
        });
        const connector = api.createHostedAccountConnector(window.fetch.bind(window), async runner => ({
          runner, protocol: 'inventory-v2',
          browserCertificate,
          requestScoped: async () => Response.json({mesh: []}), rtcConfig: {iceServers: []},
        }), () => {}, async (_runner: unknown, sessions: {name: string; created: number}[]) =>
          sessions.find(session => session.name === 'exact-session' && session.created === 123) ?? null,
        (_runner: unknown, state: string) => report(state));
        if (await connector.restore() !== 'ready') throw new Error('account_restore_failed');
        const selected = await connector.selectRegistration({registrationId: 'reg-1', runnerId: 'runner-1'},
          new AbortController().signal);
        const selection = connector.selection();
        const followState = await reported;
        connector.end();
        return {selected, browserPin, selection, followState};
      });
      browserPin = result.browserPin;
      assert.equal(result.selected, 'accepted');
      assert.equal(result.selection.id, 'A'.repeat(43));
      assert.equal(result.followState, 'failed');
      assert.ok(selectionBody, 'the browser performed the selection request');
      assert.equal(selectionBody.browser_sha256, result.browserPin,
        'selection uses the browser certificate fingerprint, not an SDP value');
      await page.close();
    }
  } finally {
    await browser.close();
  }
});

test('a connected runner closing updates Account and terminal availability on desktop and phone', {skip}, async () => {
  const bundle = await build({stdin: {contents: `
    export {createHostedAccountConnector} from './static/hosted-account-connector.ts';
    export {sdpToDescription, descriptionToSdp, candidateToSignal, signalToCandidate} from './static/runner-signaling-v1.ts';
  `, resolveDir: process.cwd(), sourcefile: 'hosted-runner-closure-test.ts', loader: 'ts'},
  bundle: true, write: false, format: 'iife', globalName: 'HostedRunnerTest', target: 'es2022'});
  const browser = await chromium.launch(chromiumLaunchOptions(chrome, ['--no-sandbox']));
  try {
    for (const width of [1360, 390]) {
      const page = await browser.newPage({viewport: {width, height: 844},
        isMobile: width === 390, hasTouch: width === 390});
      try {
        await page.goto('about:blank');
        await page.addScriptTag({content: bundle.outputFiles[0]!.text});
        const result = await page.evaluate(async () => {
          const api = (window as typeof window & {HostedRunnerTest: any}).HostedRunnerTest;
          const runnerCert = await RTCPeerConnection.generateCertificate({name: 'ECDSA', namedCurve: 'P-256'});
          const browserCert = await RTCPeerConnection.generateCertificate({name: 'ECDSA', namedCurve: 'P-256'});
          const runnerPin = runnerCert.getFingerprints().find(row => row.algorithm.toLowerCase() === 'sha-256')!.value;
          const runner = new RTCPeerConnection({iceServers: [], certificates: [runnerCert]});
          const channel = runner.createDataChannel('terminal-output');
          const events: {sequence: number; message: unknown}[] = [], pending: unknown[] = [];
          runner.onicecandidate = event => {
            const message = event.candidate ? api.candidateToSignal(event.candidate.toJSON()) :
              {version: 1, kind: 'end'};
            if (events.length) events.push({sequence: events.length, message});
            else pending.push(message);
          };
          channel.onopen = () => channel.send(JSON.stringify({v: 2, t: 'inventory',
            sessions: [{name: 'exact-session', created: 123}]}));
          channel.onmessage = event => {
            const selection = JSON.parse(String(event.data));
            if (selection.t === 'select' && selection.name === 'exact-session' && selection.created === 123)
              channel.send('{"v":2,"t":"history_end"}');
          };
          const offer = await runner.createOffer();
          await runner.setLocalDescription(offer);
          events.push({sequence: 0, message: api.sdpToDescription('offer', runner.localDescription!.sdp)});
          for (const message of pending) events.push({sequence: events.length, message});
          const fetcher = (async (input: string, init?: RequestInit) => {
            const body = JSON.parse(String(init?.body ?? '{}'));
            if (input === '/session/context') return Response.json({csrf: 'host-csrf'});
            if (input === '/coordination/v1/runner-pin') return Response.json({sha256: runnerPin});
            if (input === '/coordination/v1/select') return Response.json({id: 'A'.repeat(43)}, {status: 201});
            if (input === '/coordination/v1/receive') return Response.json(events.filter(row => row.sequence > body.after));
            if (input === '/coordination/v1/submit') {
              if (body.message.kind === 'description') await runner.setRemoteDescription(api.descriptionToSdp(body.message));
              else if (body.message.kind === 'candidate') await runner.addIceCandidate(api.signalToCandidate(body.message));
              else if (body.message.kind === 'end') await runner.addIceCandidate(null);
              return Response.json({status: 'accepted'});
            }
            return new Response(null, {status: 404});
          }) as typeof fetch;
          const hostEvents: string[] = [], states: string[] = [];
          let connected!: (value: any) => void, failed!: () => void;
          const ready = new Promise<any>(resolve => { connected = resolve; });
          const lost = new Promise<void>(resolve => { failed = resolve; });
          const registration = {registrationId: 'reg', runnerId: 'run'};
          const connector = api.createHostedAccountConnector(fetcher, async () => ({runner: registration,
            protocol: 'inventory-v2', browserCertificate: browserCert,
            requestScoped: async () => Response.json({mesh: []}), rtcConfig: {iceServers: []}}),
          (connection: any) => {
            connection.transport.onUnavailable((reason: string) => hostEvents.push(reason));
            connected(connection);
          }, async (_runner: unknown, sessions: {name: string; created: number}[]) => sessions[0] ?? null,
          (_runner: unknown, state: string) => { states.push(state); if (state === 'failed') failed(); });
          try {
            if (await connector.restore() !== 'ready') throw new Error('restore_failed');
            if (await connector.selectRegistration(registration, new AbortController().signal) !== 'accepted')
              throw new Error('selection_failed');
            const connection = await Promise.race([ready, new Promise((_, reject) =>
              setTimeout(() => reject(new Error('connect_timeout')), 5000))]);
            if (connector.followConnection() !== connection) throw new Error('follow_not_stored');
            channel.close();
            await Promise.race([lost, new Promise((_, reject) =>
              setTimeout(() => reject(new Error('close_timeout')), 5000))]);
            return {states, hostEvents, cleared: connector.followConnection() === null};
          } finally { connector.end(); runner.close(); }
        });
        assert.deepEqual(result.states, ['connected', 'failed']);
        assert.deepEqual(result.hostEvents, ['runner_channel_closed']);
        assert.equal(result.cleared, true);
      } finally { await page.close(); }
    }
  } finally { await browser.close(); }
});
