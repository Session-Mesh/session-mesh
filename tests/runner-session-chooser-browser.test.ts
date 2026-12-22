// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>
import assert from 'node:assert/strict';
import test from 'node:test';
import {build} from 'esbuild';
import {chromium} from 'playwright-core';
import {chromiumLaunchOptions} from './helpers/browser-launch.ts';

const chrome = process.env.MESH_CHROMIUM ?? '';
const skip = !chrome && !process.env.MESH_REQUIRE_BROWSER ? 'MESH_CHROMIUM not set' : false;

test('session chooser exposes a lossless label for same-second incarnations', {skip}, async () => {
  const bundle = await build({stdin: {contents: `
    export {mountRemoteRunnerDiscovery} from './static/remote-runner-discovery.ts';
  `, resolveDir: process.cwd(), sourcefile: 'runner-session-chooser-browser.ts', loader: 'ts'},
  bundle: true, write: false, format: 'iife', globalName: 'SessionChooserTest', target: 'es2022'});
  const browser = await chromium.launch(chromiumLaunchOptions(chrome, ['--no-sandbox']));
  try {
    const page = await browser.newPage({locale: 'en-US'});
    await page.goto('about:blank');
    await page.addScriptTag({content: bundle.outputFiles[0]!.text});
    const choices = await page.evaluate(async () => {
      const api = (window as typeof window & {SessionChooserTest: any}).SessionChooserTest;
      const anchor = document.createElement('div'); anchor.id = 'list'; document.body.append(anchor);
      const host = document.createElement('div'); document.body.append(host);
      let title = 'Choose a session';
      const panel = api.mountRemoteRunnerDiscovery(host, (key: string, params?: Record<string, string>) => {
        const english: Record<string, string> = {
          'account.runnerSessions': title,
          'account.runnerSessionSource': `Sessions reported by ${params?.runner}, registration ${params?.registration}`,
          'account.runnerSessionCancel': 'Cancel',
          'account.runnerSessionEmpty': 'No sessions available',
          'account.runnerSessionCreated': `Created ${params?.created}`,
          'account.runnerSessionSelect': `Select session ${params?.session}, created ${params?.created}, on runner ${params?.runner}, registration ${params?.registration}`,
        };
        return english[key] ?? key;
      }, async () => Response.json([]));
      panel.signedIn();
      const sessions = [{name: 'agent', created: 1734000000.1}, {name: 'agent', created: 1734000000.9}];
      const result = panel.selectRunnerSession({runnerId: 'runner', registrationId: 'registration'},
        sessions, new AbortController().signal);
      await new Promise(resolve => setTimeout(resolve, 0));
      title = 'Choisir une session'; panel.retranslate();
      const heading = document.querySelector('.account-runner-session-menu summary')?.textContent;
      const buttons = [...document.querySelectorAll<HTMLButtonElement>('.account-runner-session-menu button')]
        .filter(button => button.getAttribute('aria-label')?.startsWith('Select session agent'));
      const labels = buttons.map(button => button.getAttribute('aria-label'));
      buttons[1]!.click();
      const selected = await result;
      panel.signedOut(); host.remove();
      return {labels, selected, heading};
    });
    assert.equal(choices.heading, 'Choisir une session');
    assert.equal(choices.labels.length, 2);
    assert.equal(new Set(choices.labels).size, 2);
    assert.deepEqual(choices.selected, {name: 'agent', created: 1734000000.9});
    await page.close();
  } finally { await browser.close(); }
});

test('hosted inventory survives selection until disconnect and opens only the confirmed terminal', {skip}, async () => {
  const bundle = await build({stdin: {contents: `
    export {mountRemoteRunnerDiscovery} from './static/remote-runner-discovery.ts';
    export {watchNetworkHandoff} from './static/browser-runner-follow.ts';
  `, resolveDir: process.cwd(), loader: 'ts'}, bundle: true,
    write: false, format: 'iife', globalName: 'SessionChooserTest', target: 'es2022'});
  const browser = await chromium.launch(chromiumLaunchOptions(chrome, ['--no-sandbox']));
  try {
    for (const scenario of ['first-offline','missed-ice','online-only','wake','restore','wake-logout','retry','offline','offline-logout','logout','busy','mobile','desktop']) {
      const width = scenario === 'desktop' ? 1360 : 390;
      const page = await browser.newPage({viewport: {width, height: 844}, hasTouch: width === 390});
      // Keep the five-second selection budget independent of Chromium round trips
      // during filter and translation checks. Resume before testing network recovery.
      await page.clock.install({time: 1_000_000});
      await page.clock.pauseAt(1_060_000);
      await page.setContent('<body class="public-account-auth-enabled"><section id="host"></section><div id="list"></div></body>');
      await page.addScriptTag({content: bundle.outputFiles[0]!.text});
      await page.evaluate(() => {
        const w = window as any;
        const read = async () => Response.json([{registration_id: 'reg', runner_id: 'run'}]);
        w.opened = []; w.listed = false;
        document.body.insertAdjacentHTML('afterbegin', '<input id="filter">');
        const display = {label: 'Docs', pinned: true, rank: 2, agent: 'cli', folder: 'Notes', project: 'Build', directory: 'src'};
        w.controller = new AbortController();
        const panel = w.SessionChooserTest.mountRemoteRunnerDiscovery(document.querySelector('#host'),
          (key: string) => (w.language ?? '') + key, read, 5000, 5000, {show() {}, finished() {},
            async refresh() { w.listed = true; },
            open(row: unknown) { if (!w.listed) return false; w.opened.push(row); return true; }});
        w.logout = () => panel.signedOut();
        w.translate = () => { w.language = 'fr:'; panel.retranslate(); };
        panel.signedIn(Object.assign(async (runner: unknown, signal: AbortSignal) => {
          w.turn = (w.turn || 0) + 1;
          w.resume = () => panel.resumeRunner(signal);
          w.staleResume = () => panel.resumeRunner(new AbortController().signal);
          w.controller = new AbortController();
          const controller = w.controller;
          signal.addEventListener('abort', () => controller.abort());
          w.ready = (attempt: AbortSignal = signal) => panel.followState(runner, 'connected', attempt);
          w.selected = await panel.selectRunnerSession(runner,
            [{name: 'one', created: 1, display}, {name: 'one', created: w.turn === 4 ? 2 : 1.5, display: {...display, pinned: false, label: 'QA', rank: 1}}], w.controller.signal);
          return 'pending';
        }, {canResumeSwitch: () => !w.busy, beginSwitch: (_signal: AbortSignal, target: unknown) => { w.requested = target; return true; }}));
      });
      await page.locator('button[data-runner-select]').click();
      const rows = page.locator('.account-runner-session-menu li button');
      assert.equal(await rows.first().locator('.name').innerText(), 'Docs');
      assert.equal(await rows.first().locator('.top .tag').textContent(), 'cli');
      assert.equal(await rows.first().locator('.meta:not(.account-runner-session-created)').textContent(), 'one · src');
      const groups = page.locator('.account-runner-session-menu li.group');
      assert.deepEqual(await groups.allTextContents(), ['★ pins.groupLabel (1)', 'Notes (1)']);
      await page.fill('#filter', 'qa');
      assert.equal(await rows.first().isVisible(), false);
      assert.equal(await groups.first().isVisible(), false);
      await page.fill('#filter', '');
      await page.locator('.account-runner-session-menu').evaluate(el => el.dispatchEvent(new CustomEvent('mesh-workspace-view', {detail: 'projects'})));
      assert.deepEqual(await groups.allTextContents(), ['Build (2)']);
      await page.fill('#filter', 'qa');
      assert.deepEqual(await groups.allTextContents(), ['Build (1)']);
      await page.evaluate(() => (window as any).translate());
      assert.equal(await rows.nth(1).getAttribute('aria-label'), 'fr:account.runnerSessionSelect');
      assert.match(await rows.nth(1).getAttribute('title') ?? '', /fr:account.runnerSessionCreated/);
      assert.deepEqual(await groups.allTextContents(), ['Build (1)']);
      assert.equal(await page.locator('.account-runner-session-menu > p:visible').textContent(), 'fr:account.runnerProjectGroups');
      await page.fill('#filter', 'no such project');
      const noMatch = page.locator('.account-runner-session-menu .runner-filter-empty');
      assert.equal(await noMatch.isVisible(), true);
      assert.match(await noMatch.innerText(), /fr:account.runnerSessionNoMatch/);
      assert.equal(await rows.first().isVisible(), false);
      await noMatch.getByRole('button', {name:'fr:account.runnerSessionClearFilter'}).click();
      assert.equal(await page.inputValue('#filter'), '');
      assert.equal(await noMatch.isVisible(), false);
      assert.deepEqual(await groups.allTextContents(), ['Build (2)']);
      assert.equal(await page.evaluate(() => (window as any).turn), 1);
      await page.fill('#filter', 'build');
      assert.deepEqual(await groups.allTextContents(), ['Build (2)']);
      await page.fill('#filter', '');
      await rows.nth(1).click();
      assert.equal(await rows.count(), 2);
      assert.equal(await rows.nth(1).isDisabled(), true);
      assert.deepEqual(await page.evaluate(() => (window as any).selected), {name: 'one', created: 1.5});
      await page.clock.resume();
      await page.evaluate(() => (window as any).ready(new AbortController().signal));
      assert.deepEqual(await page.evaluate(() => (window as any).opened), []);
      await page.evaluate(() => (window as any).ready());
      await page.waitForFunction(() => (window as any).opened.length === 1);
      assert.deepEqual(await page.evaluate(() => (window as any).opened), [{name: 'one', created: 1.5}]);
      assert.equal(await rows.count(), 2);
      await page.evaluate(() => (window as any).staleResume());
      assert.equal(await page.evaluate(() => (window as any).turn), 1);
      if (scenario === 'missed-ice' || scenario === 'online-only') {
        // No peer event reached the page. The tab may stay visible throughout.
        if (scenario === 'online-only') await page.context().setOffline(true);
        await page.evaluate(() => {
          const w = window as any;
          const peer = Object.assign(new EventTarget(), {connectionState: 'connected', iceConnectionState: 'connected'});
          const loss = w.SessionChooserTest.watchNetworkHandoff(peer, w.controller.signal);
          loss.addEventListener('abort', w.resume, {once: true});
          peer.iceConnectionState = 'disconnected';
        });
        if (scenario === 'online-only') {
          await page.evaluate(() => {
            window.addEventListener('online', () => { (window as any).backOnline = true; }, {once: true});
          });
          await page.context().setOffline(false);
          await page.waitForFunction(() => (window as any).backOnline, null, {timeout: 3000});
        } else await page.evaluate(() => {
          window.dispatchEvent(new PageTransitionEvent('pageshow', {persisted: true}));
          document.dispatchEvent(new Event('visibilitychange'));
        });
        await page.clock.fastForward(8001);
        await page.waitForFunction(() => (window as any).turn === 2, null, {timeout: 3000});
        await page.evaluate(() => (window as any).ready());
        await page.waitForFunction(() => (window as any).opened.length === 2, null, {timeout: 3000});
        assert.deepEqual(await page.evaluate(() => (window as any).opened[1]), {name: 'one', created: 1.5});
        await page.clock.fastForward(30_001);
        assert.equal(await page.evaluate(() => (window as any).turn), 2);
        await page.close();
        continue;
      }
      if (['wake','restore','wake-logout'].includes(scenario)) {
        // A suspended phone may have no online event left to deliver.
        await page.evaluate(() => {
          Object.defineProperty(navigator, 'onLine', {configurable: true, value: false});
          const w = window as any;
          w.resume();
          w.controller.abort();
        });
        await page.clock.fastForward(3_600_000);
        await page.evaluate(scenario => {
          if (scenario === 'wake-logout') (window as any).logout();
          Reflect.deleteProperty(navigator, 'onLine');
          Object.defineProperty(document, 'hidden', {configurable: true, value: true});
          document.dispatchEvent(new Event('visibilitychange'));
          Reflect.deleteProperty(document, 'hidden');
        }, scenario);
        assert.equal(await page.evaluate(() => (window as any).turn), 1);
        await page.evaluate(scenario => {
          if (scenario === 'restore') window.dispatchEvent(new PageTransitionEvent('pageshow', {persisted: true}));
          else document.dispatchEvent(new Event('visibilitychange'));
        }, scenario);
        if (scenario !== 'wake-logout') {
          await page.waitForFunction(() => (window as any).turn === 2, null, {timeout: 3000});
          await page.evaluate(() => (window as any).ready());
          await page.waitForFunction(() => (window as any).opened.length === 2, null, {timeout: 3000});
          assert.deepEqual(await page.evaluate(() => (window as any).opened[1]), {name: 'one', created: 1.5});
        }
        await page.evaluate(() => {
          window.dispatchEvent(new Event('online'));
          window.dispatchEvent(new Event('pageshow'));
        });
        await page.clock.fastForward(30_001);
        assert.equal(await page.evaluate(() => (window as any).turn), scenario === 'wake-logout' ? 1 : 2);
        await page.close();
        continue;
      }
      if (scenario === 'first-offline') {
        await page.context().setOffline(true);
        await page.evaluate(() => { const w = window as any; w.resume(); w.controller.abort(); });
        await page.clock.fastForward(45000);
        assert.equal(await page.evaluate(() => (window as any).turn), 1, 'no attempt until online');
        await page.context().setOffline(false);
        await page.waitForFunction(() => (window as any).turn === 2, null, {timeout: 5000});
        await page.evaluate(() => window.dispatchEvent(new Event('online')));
        assert.equal(await page.evaluate(() => (window as any).turn), 2);
        assert.deepEqual(await page.evaluate(() => (window as any).requested), {name:'one',created:1.5});
        await page.close();
        continue;
      }
      await page.evaluate(() => { const resume = (window as any).resume; resume(); resume(); });
      await page.waitForFunction(() => (window as any).turn === 2);
      await page.evaluate(() => (window as any).ready());
      await page.waitForFunction(() => (window as any).opened.length === 2);
      assert.deepEqual(await page.evaluate(() => (window as any).opened[1]), {name: 'one', created: 1.5});
      if (['retry','offline','offline-logout','logout','busy'].includes(scenario)) {
        await page.evaluate(scenario => {
          const w = window as any; w.resume(); w.resume();
          w.controller.abort();
          if (scenario === 'logout') w.logout();
          if (scenario === 'busy') w.busy = true;
        }, scenario);
        assert.equal(await page.evaluate(() => (window as any).turn), 2);
        if (scenario.startsWith('offline')) await page.context().setOffline(true);
        await page.clock.fastForward(30_001);
        if (scenario.startsWith('offline')) {
          await page.clock.fastForward(15_000);
          assert.equal(await page.evaluate(() => (window as any).turn), 2, 'no selection while offline');
          if (scenario === 'offline-logout') await page.evaluate(() => (window as any).logout());
          await page.context().setOffline(false);
          await page.evaluate(() => window.dispatchEvent(new Event('online')));
        }
        if (scenario !== 'retry' && scenario !== 'offline') {
          assert.equal(await page.evaluate(() => (window as any).turn), 2);
          await page.close();
          continue;
        }
        await page.waitForFunction(() => (window as any).turn === 3);
        assert.deepEqual(await page.evaluate(() => (window as any).requested), {name:'one',created:1.5});
        await page.close();
        continue;
      }
      await rows.first().click();
      await page.waitForFunction(() => (window as any).selected?.created === 1, null, {timeout: 3000});
      assert.deepEqual(await page.evaluate(() => (window as any).requested), {name: "one", created: 1});
      await page.evaluate(() => (window as any).ready());
      await page.waitForFunction(() => (window as any).opened.length === 3);
      await page.clock.fastForward(30_001);
      assert.equal(await page.evaluate(() => (window as any).turn), 3);
      await rows.nth(1).click();
      assert.equal(await page.evaluate(() => (window as any).turn), 4);
      assert.equal(await rows.nth(1).isEnabled(), true);
      assert.equal(await page.evaluate(() => (window as any).opened.length), 3);
      await page.evaluate(() => (window as any).controller.abort());
      assert.equal(await rows.count(), 0);
      await page.close();
    }
  } finally { await browser.close(); }
});

test('a failed or cancelled control returns to Account and allows a fresh inventory', {skip}, async () => {
  const bundle = await build({entryPoints: ['static/remote-runner-discovery.ts'], bundle: true,
    write: false, format: 'iife', globalName: 'SessionChooserTest', target: 'es2022'});
  const browser = await chromium.launch(chromiumLaunchOptions(chrome, ['--no-sandbox']));
  try {
    const page = await browser.newPage({viewport: {width: 390, height: 844}, hasTouch: true});
    await page.setContent('<body class="public-account-auth-enabled"><section id="host"></section><div id="list"></div></body>');
    await page.addScriptTag({content: bundle.outputFiles[0]!.text});
    await page.evaluate(() => {
      const w = window as any;
      w.attempts = [];
      w.recoveries = 0;
      const panel = w.SessionChooserTest.mountRemoteRunnerDiscovery(document.querySelector('#host'),
        (key: string) => key, async () => Response.json([{registration_id: 'reg', runner_id: 'run'}]),
        5000, 5000, {show() {}, finished() {}, recover() {w.recoveries++;}, open() {return true;}});
      panel.signedIn(async (runner: unknown, signal: AbortSignal) => {
        w.attempts.push({signal, fail: () => panel.followState(runner, 'failed', signal)});
        void panel.selectRunnerSession(runner, Array.from({length: 44}, (_, i) =>
          ({name: 'agent-' + i, created: i + 1})), signal);
        return 'pending';
      });
    });
    const runner = page.locator('button[data-runner-select]');
    const menu = page.locator('.account-runner-session-menu');
    const rows = menu.locator('li button');
    for (const i of [0, 1, 2]) {
      await runner.tap();
      assert.equal(await rows.count(), 44);
      await rows.nth(43 - i).tap();
      assert.equal(await menu.locator('[role=status]').textContent(), 'account.runnerHistory');
      await page.evaluate(() => window.dispatchEvent(new Event('mesh-runner-awaiting-control')));
      assert.equal(await menu.locator('[role=status]').textContent(), 'account.runnerOpening');
      if (i === 0) await menu.locator('button.btn').tap();
      else await page.evaluate(() => (window as any).attempts.at(-1).fail());
      assert.equal(await menu.count(), 0);
      assert.equal(await runner.isEnabled(), true);
      assert.equal(await page.evaluate(() => (window as any).attempts.at(-1).signal.aborted), true);
    }
    assert.equal(await page.evaluate(() => (window as any).recoveries), 3);
  } finally { await browser.close(); }
});

test('a manual selection that finishes during hint resolution still owns the discovery', {skip}, async () => {
  const bundle = await build({entryPoints: ['static/remote-runner-discovery.ts'], bundle: true,
    write: false, format: 'iife', globalName: 'SessionChooserTest', target: 'es2022'});
  const browser = await chromium.launch(chromiumLaunchOptions(chrome, ['--no-sandbox']));
  try {
    const page = await browser.newPage();
    await page.setContent('<section id="host"></section>');
    await page.addScriptTag({content: bundle.outputFiles[0]!.text});
    for (const manual of [true, false]) {
      const flags = await page.evaluate(async manual => {
        const w = window as any, flags: boolean[] = [];
        const host = document.querySelector('#host')!;
        host.replaceChildren();
        const panel = w.SessionChooserTest.mountRemoteRunnerDiscovery(host, (key: string) => key,
          async () => Response.json([{registration_id:'reg', runner_id:'run'}]));
        let finish!: () => void;
        await new Promise<void>(ready => {
          panel.signedIn(Object.assign(async (_runner: unknown, _signal: AbortSignal, automatic: boolean) => {
            flags.push(automatic);
            return 'unpaired';
          }, {resumeRegistration: (rows: unknown[]) => new Promise(resolve => {
            finish = () => resolve(rows[0]);
            ready();
          })}));
        });
        if (manual) {
          host.querySelector<HTMLButtonElement>('button[data-runner-select]')!.click();
          await new Promise(resolve => setTimeout(resolve, 0));
        }
        finish();
        await new Promise(resolve => setTimeout(resolve, 0));
        panel.signedOut();
        return flags;
      }, manual);
      assert.deepEqual(flags, [!manual]);
    }
  } finally { await browser.close(); }
});
