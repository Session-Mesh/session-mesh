// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import test from 'node:test';
import {build} from 'esbuild';
import {chromium} from 'playwright-core';
import {chromiumLaunchOptions, READY_TIMEOUT_MS} from './helpers/browser-launch.ts';
import {startMesh} from './mesh-server-lib.ts';

const chrome = process.env.MESH_CHROMIUM ?? '';
const skip = !chrome && !process.env.MESH_REQUIRE_BROWSER ? 'MESH_CHROMIUM not set' : false;

test('dedicated reload notice prevents a second selection while generic follow remains retryable', {skip}, async () => {
  const bundle = await build({stdin: {contents: `
    export {mountRemoteRunnerDiscovery} from './static/remote-runner-discovery.ts';
  `, resolveDir: process.cwd(), sourcefile: 'remote-runner-test.ts', loader: 'ts'},
  bundle: true, write: false, format: 'iife', globalName: 'RemoteRunnerTest', target: 'es2022'});
  const browser = await chromium.launch(chromiumLaunchOptions(chrome, ['--no-sandbox']));
  try {
    for (const width of [1360, 390]) {
      const page = await browser.newPage({viewport: {width, height: 844}});
      await page.goto('data:text/html,<meta charset="utf-8"><div id="dedicated"></div><div id="generic"></div><div id="preflight"></div>');
      await page.addScriptTag({content: bundle.outputFiles[0]!.text});
      const states = await page.evaluate(async () => {
        const api = (window as any).RemoteRunnerTest;
        const runner = {registrationId: 'reg', runnerId: 'runner'};
        const read = async () => Response.json([{registration_id: 'reg', runner_id: 'runner'}]);
        async function scenario(id: string, requiresReload: boolean) {
          const host = document.querySelector<HTMLElement>(`#${id}`)!;
          const panel = api.mountRemoteRunnerDiscovery(host, (key: string) => key, read);
          let calls = 0;
          let attempt: AbortSignal | undefined;
          panel.signedIn(async (_runner: unknown, signal: AbortSignal) => {
            calls++; attempt = signal; return 'pending';
          });
          const button = () => host.querySelector<HTMLButtonElement>('button[data-runner-select]');
          for (let n = 0; n < 100 && !button(); n++) await new Promise(resolve => setTimeout(resolve, 5));
          button()!.click();
          for (let n = 0; n < 100 && !attempt; n++) await new Promise(resolve => setTimeout(resolve, 5));
          for (let n = 0; n < 100 && host.querySelector('[role="status"]')?.textContent !==
            'account.runnerSelectionPending'; n++) await new Promise(resolve => setTimeout(resolve, 5));
          panel.followState(runner, 'connected', attempt);
          panel.followState(runner, 'failed', attempt);
          if (requiresReload) panel.requireReload();
          const failed = {status: host.querySelector('[role="status"]')?.textContent,
            disabled: button()!.disabled};
          host.querySelector<HTMLButtonElement>('button[data-i18n="account.runnerRefresh"]')!.click();
          for (let n = 0; n < 100 && !button(); n++) await new Promise(resolve => setTimeout(resolve, 5));
          const refreshed = {status: host.querySelector('[role="status"]')?.textContent,
            disabled: button()!.disabled};
          button()!.click();
          await new Promise(resolve => setTimeout(resolve, 0));
          const result = {failed, refreshed, calls};
          panel.signedOut();
          return result;
        }
        const dedicated = await scenario('dedicated', true);
        const generic = await scenario('generic', false);
        const preflightHost = document.querySelector<HTMLElement>('#preflight')!;
        const preflight = api.mountRemoteRunnerDiscovery(preflightHost, (key: string) => key, read);
        let preflightCalls = 0;
        preflight.signedIn(Object.assign(async () => {
          preflightCalls++;
          preflight.requireReload();
          return 'unavailable';
        }, {wasClaimed: () => false}));
        const preflightButton = () => preflightHost.querySelector<HTMLButtonElement>('button[data-runner-select]');
        for (let n = 0; n < 100 && !preflightButton(); n++) await new Promise(resolve => setTimeout(resolve, 5));
        preflightButton()!.click();
        await new Promise(resolve => setTimeout(resolve, 0));
        const preflightResult = {status: preflightHost.querySelector('[role="status"]')?.textContent,
          disabled: preflightButton()!.disabled, calls: preflightCalls};
        preflight.signedOut();
        return {dedicated, generic, preflight: preflightResult};
      });
      assert.deepEqual(states, {
        dedicated: {failed: {status: 'account.remoteRetryRequired', disabled: true},
          refreshed: {status: 'account.remoteRetryRequired', disabled: true}, calls: 1},
        generic: {failed: {status: 'account.runnerFollowFailed', disabled: false},
          refreshed: {status: 'account.runnerFollowFailed', disabled: false}, calls: 2},
        preflight: {status: 'account.remoteRetryRequired', disabled: true, calls: 1},
      });
      await page.close();
    }
  } finally {await browser.close();}
});

test('manual pairing has its own deadline while discovery retains the short deadline', {skip}, async () => {
  const bundle = await build({stdin: {contents: `
    export {mountRemoteRunnerDiscovery} from './static/remote-runner-discovery.ts';
  `, resolveDir: process.cwd(), sourcefile: 'remote-runner-test.ts', loader: 'ts'},
  bundle: true, write: false, format: 'iife', globalName: 'RemoteRunnerTest', target: 'es2022'});
  const browser = await chromium.launch(chromiumLaunchOptions(chrome, ['--no-sandbox']));
  try {
    for (const width of [1360, 390]) {
      const page = await browser.newPage({viewport: {width, height: 844}});
      await page.goto('data:text/html,<meta charset="utf-8"><div id="host"></div>');
      await page.addScriptTag({content: bundle.outputFiles[0]!.text});
      const result = await page.evaluate(async () => {
        const api = (window as any).RemoteRunnerTest;
        const host = document.querySelector<HTMLElement>('#host')!;
        let reads = 0;
        const panel = api.mountRemoteRunnerDiscovery(host, (key: string) => key,
          async () => {
            if (++reads === 1) await new Promise(resolve => setTimeout(resolve, 70));
            return Response.json([{registration_id: 'reg', runner_id: 'runner'}]);
          }, 20, 200);
        let selectionSignal: AbortSignal | undefined;
        panel.signedIn(async (_runner: unknown, signal: AbortSignal) => {
          selectionSignal = signal;
          await new Promise(resolve => setTimeout(resolve, 70));
          return signal.aborted ? 'unavailable' : 'pending';
        });
        await new Promise(resolve => setTimeout(resolve, 40));
        const discoveryTimedOut = host.querySelector('[role="status"]')?.textContent === 'account.runnerUnavailable';
        host.querySelector<HTMLButtonElement>('button[data-i18n="account.runnerRefresh"]')!.click();
        for (let i = 0; i < 50 && !host.querySelector('button[data-runner-select]'); i++)
          await new Promise(resolve => setTimeout(resolve, 5));
        host.querySelector<HTMLButtonElement>('button[data-runner-select]')!.click();
        await new Promise(resolve => setTimeout(resolve, 100));
        const result = {discoveryTimedOut, aborted: selectionSignal?.aborted,
          status: host.querySelector('[role="status"]')?.textContent};
        panel.signedOut();
        return result;
      });
      assert.deepEqual(result, {discoveryTimedOut: true, aborted: false,
        status: 'account.runnerSelectionPending'});
      await page.close();
    }
  } finally {await browser.close();}
});

test('timed out QR input releases a reservation only when no selection was claimed', {skip}, async () => {
  const bundle = await build({stdin: {contents: `
    export {mountRemoteRunnerDiscovery} from './static/remote-runner-discovery.ts';
  `, resolveDir: process.cwd(), sourcefile: 'remote-runner-test.ts', loader: 'ts'},
  bundle: true, write: false, format: 'iife', globalName: 'RemoteRunnerTest', target: 'es2022'});
  const browser = await chromium.launch(chromiumLaunchOptions(chrome, ['--no-sandbox']));
  try {
    const page = await browser.newPage();
    await page.goto('data:text/html,<div id="host"></div>');
    await page.addScriptTag({content: bundle.outputFiles[0]!.text});
    const states = await page.evaluate(async () => {
      const host = document.querySelector<HTMLElement>('#host')!;
      const panel = (window as any).RemoteRunnerTest.mountRemoteRunnerDiscovery(host, (key: string) => key,
        async () => Response.json([{registration_id: 'reg', runner_id: 'runner'}]), 100, 25);
      const claimed = new WeakSet<AbortSignal>();
      const select = Object.assign(async (_runner: unknown, signal: AbortSignal) => {
        await new Promise(resolve => setTimeout(resolve, 70));
        return signal.aborted ? 'unavailable' as const : 'pending' as const;
      }, {wasClaimed: (signal: AbortSignal) => claimed.has(signal)});
      panel.signedIn(select);
      const button = () => host.querySelector<HTMLButtonElement>('button[data-runner-select]');
      for (let n = 0; n < 50 && !button(); n++) await new Promise(resolve => setTimeout(resolve, 5));
      button()!.click();
      await new Promise(resolve => setTimeout(resolve, 45));
      const retryable = !button()!.disabled;
      const retryableStatus = host.querySelector('[role="status"]')?.textContent;
      select.wasClaimed = () => true;
      button()!.click();
      await new Promise(resolve => setTimeout(resolve, 45));
      const uncertain = button()!.disabled;
      const uncertainStatus = host.querySelector('[role="status"]')?.textContent;
      panel.signedOut();
      const preflight = Object.assign(async () => 'unavailable' as const,
        {wasClaimed: () => false});
      panel.signedIn(preflight);
      for (let n = 0; n < 50 && !button(); n++) await new Promise(resolve => setTimeout(resolve, 5));
      button()!.click();
      for (let n = 0; n < 50 && host.querySelector('[role="status"]')?.textContent !==
        'account.runnerSelectionRetryable'; n++) await new Promise(resolve => setTimeout(resolve, 5));
      const preflightRetryable = !button()!.disabled;
      const preflightStatus = host.querySelector('[role="status"]')?.textContent;
      panel.signedOut();
      return {retryable, retryableStatus, uncertain, uncertainStatus, preflightRetryable, preflightStatus};
    });
    assert.deepEqual(states, {retryable: true, retryableStatus: 'account.runnerSelectionRetryable',
      uncertain: true, uncertainStatus: 'account.runnerSelectionUncertain',
      preflightRetryable: true, preflightStatus: 'account.runnerSelectionRetryable'});
  } finally { await browser.close(); }
});

test('refresh keeps another runner disabled during follow and retains a settled status', {skip}, async () => {
  const bundle = await build({stdin: {contents: `
    export {mountRemoteRunnerDiscovery} from './static/remote-runner-discovery.ts';
  `, resolveDir: process.cwd(), sourcefile: 'remote-runner-test.ts', loader: 'ts'},
  bundle: true, write: false, format: 'iife', globalName: 'RemoteRunnerTest', target: 'es2022'});
  const browser = await chromium.launch(chromiumLaunchOptions(chrome, ['--no-sandbox']));
  try {
    for (const width of [1360, 390]) for (const outcome of ['connected', 'failed'] as const) {
      const page = await browser.newPage({viewport: {width, height: 844},
        isMobile: width === 390, hasTouch: width === 390});
      await page.goto('data:text/html,<meta charset="utf-8"><div id="host"></div>');
      await page.addScriptTag({content: bundle.outputFiles[0]!.text});
      const result = await page.evaluate(async outcome => {
        const api = (window as typeof window & {RemoteRunnerTest: {mountRemoteRunnerDiscovery: Function}}).RemoteRunnerTest;
        const host = document.querySelector<HTMLElement>('#host')!;
        const runners = [{registrationId: 'reg-a', runnerId: 'runner-a'},
          {registrationId: 'reg-b', runnerId: 'runner-b'}];
        let release!: () => void;
        let calls = 0;
        let attempts = 0;
        let attempt: AbortSignal | undefined;
        const read = async () => {
          calls++;
          if (calls === 3) await new Promise<void>(resolve => { release = resolve; });
          return Response.json(runners.map(runner => ({registration_id: runner.registrationId,
            runner_id: runner.runnerId})));
        };
        const panel = api.mountRemoteRunnerDiscovery(host, (key: string) => key, read);
        panel.signedIn(async (_runner: unknown, signal: AbortSignal) => {
          attempts++; attempt = signal; return 'pending';
        });
        const button = (id: string) => host.querySelector<HTMLButtonElement>(`button[data-runner-select="${id}"]`);
        for (let i = 0; i < 50 && !button('reg-a'); i++) await new Promise(resolve => setTimeout(resolve, 10));
        button('reg-a')!.click();
        for (let i = 0; i < 50 && host.querySelector('[role="status"]')?.textContent !==
          'account.runnerSelectionPending'; i++) await new Promise(resolve => setTimeout(resolve, 10));
        host.querySelector<HTMLButtonElement>('button[data-i18n="account.runnerRefresh"]')!.click();
        for (let i = 0; i < 50 && calls !== 2; i++) await new Promise(resolve => setTimeout(resolve, 10));
        for (let i = 0; i < 50 && !button('reg-b'); i++) await new Promise(resolve => setTimeout(resolve, 10));
        const during = {disabled: button('reg-b')!.disabled};
        button('reg-b')!.click();
        const ignored = attempts === 1;
        host.querySelector<HTMLButtonElement>('button[data-i18n="account.runnerRefresh"]')!.click();
        for (let i = 0; i < 50 && calls !== 3; i++) await new Promise(resolve => setTimeout(resolve, 10));
        panel.followState(runners[0], outcome, attempt);
        release();
        for (let i = 0; i < 50 && !button('reg-b'); i++) await new Promise(resolve => setTimeout(resolve, 10));
        for (let i = 0; i < 50 && host.querySelector('[role="status"]')?.textContent ===
          'account.runnerLoading'; i++) await new Promise(resolve => setTimeout(resolve, 10));
        const after = {status: host.querySelector('[role="status"]')?.textContent,
          enabled: !button('reg-b')!.disabled};
        panel.signedOut();
        return {during, ignored, after};
      }, outcome);
      assert.deepEqual(result, {during: {disabled: true}, ignored: true,
        after: {status: outcome === 'connected' ? 'account.runnerConnected' : 'account.runnerFollowFailed',
          enabled: true}});
      await page.close();
    }
  } finally { await browser.close(); }
});

test('same-runner old connection failure preserves replacement and replacement failure settles on desktop and phone', {skip}, async () => {
  const bundle = await build({stdin: {contents: `
    export {mountRemoteRunnerDiscovery} from './static/remote-runner-discovery.ts';
  `, resolveDir: process.cwd(), sourcefile: 'remote-runner-test.ts', loader: 'ts'},
  bundle: true, write: false, format: 'iife', globalName: 'RemoteRunnerTest', target: 'es2022'});
  const browser = await chromium.launch(chromiumLaunchOptions(chrome, ['--no-sandbox']));
  try {
    for (const width of [1360, 390]) {
      const page = await browser.newPage({viewport: {width, height: 844}, isMobile: width === 390, hasTouch: width === 390});
      await page.goto('data:text/html,<meta charset="utf-8"><div id="host"></div>');
      await page.addScriptTag({content: bundle.outputFiles[0]!.text});
      const result = await page.evaluate(async () => {
        const api = (window as typeof window & {RemoteRunnerTest: {mountRemoteRunnerDiscovery: Function}}).RemoteRunnerTest;
        const host = document.querySelector<HTMLElement>('#host')!;
        const runner = {registrationId: 'reg-1', runnerId: 'runner-1'};
        const panel = api.mountRemoteRunnerDiscovery(host, (key: string) => key,
          async () => Response.json([{registration_id: runner.registrationId, runner_id: runner.runnerId}]));
        const button = async () => {
          for (let i = 0; i < 50; i++) {
            const value = host.querySelector<HTMLButtonElement>('button[data-runner-select]');
            if (value) return value;
            await new Promise(resolve => setTimeout(resolve, 10));
          }
          throw new Error('registration button did not load');
        };
        const attempts: AbortSignal[] = [];
        panel.signedIn(async (_runner: unknown, signal: AbortSignal) => { attempts.push(signal); return 'accepted'; });
        const select = await button();
        select.click();
        for (let i = 0; i < 50 && !host.textContent?.includes('account.runnerRequestSent'); i++)
          await new Promise(resolve => setTimeout(resolve, 10));
        panel.followState(runner, 'connected', attempts[0]);
        select.click();
        for (let i = 0; i < 50 && !host.textContent?.includes('account.runnerRequestSent'); i++)
          await new Promise(resolve => setTimeout(resolve, 10));
        panel.followState(runner, 'failed', attempts[0]);
        const pending = {status: host.querySelector('[role="status"]')?.textContent,
          cancelHidden: host.querySelector<HTMLButtonElement>('button[data-runner-cancel-follow]')!.hidden,
          retryable: !select.disabled};
        panel.followState(runner, 'connected', attempts[1]);
        const connected = host.querySelector('[role="status"]')?.textContent;
        select.click();
        for (let i = 0; i < 50 && !host.textContent?.includes('account.runnerRequestSent'); i++)
          await new Promise(resolve => setTimeout(resolve, 10));
        panel.followState(runner, 'failed', attempts[2]);
        const failed = {status: host.querySelector('[role="status"]')?.textContent,
          cancelHidden: host.querySelector<HTMLButtonElement>('button[data-runner-cancel-follow]')!.hidden,
          retryable: !select.disabled};
        panel.followState(runner, 'connected', attempts[2]);
        const stale = host.querySelector('[role="status"]')?.textContent;
        panel.signedOut();
        return {pending, connected, failed, stale};
      });
      assert.deepEqual(result, {
        pending: {status: 'account.runnerRequestSent', cancelHidden: false, retryable: false},
        connected: 'account.runnerConnected',
        failed: {status: 'account.runnerFollowFailed', cancelHidden: true, retryable: true},
        stale: 'account.runnerFollowFailed',
      });
      await page.close();
    }
  } finally { await browser.close(); }
});

test('stale same-runner follow events cannot clear a newer in-flight selection', {skip}, async () => {
  const bundle = await build({stdin: {contents: `
    export {mountRemoteRunnerDiscovery} from './static/remote-runner-discovery.ts';
  `, resolveDir: process.cwd(), sourcefile: 'remote-runner-test.ts', loader: 'ts'},
  bundle: true, write: false, format: 'iife', globalName: 'RemoteRunnerTest', target: 'es2022'});
  const browser = await chromium.launch(chromiumLaunchOptions(chrome, ['--no-sandbox']));
  try {
    for (const width of [1360, 390]) {
      const page = await browser.newPage({viewport: {width, height: 844},
        isMobile: width === 390, hasTouch: width === 390});
      await page.goto('data:text/html,<meta charset="utf-8"><div id="host"></div>');
      await page.addScriptTag({content: bundle.outputFiles[0]!.text});
      const result = await page.evaluate(async () => {
        const api = (window as typeof window & {RemoteRunnerTest: {mountRemoteRunnerDiscovery: Function}}).RemoteRunnerTest;
        const host = document.querySelector<HTMLElement>('#host')!;
        const runner = {registrationId: 'reg-1', runnerId: 'runner-1'};
        let release!: () => void;
        const barrier = new Promise<void>(resolve => { release = resolve; });
        let calls = 0;
        const attempts: AbortSignal[] = [];
        const panel = api.mountRemoteRunnerDiscovery(host, (key: string) => key,
          async () => Response.json([{registration_id: runner.registrationId, runner_id: runner.runnerId}]), 100);
        panel.signedIn(async (_runner: unknown, signal: AbortSignal) => {
          attempts.push(signal); calls++; if (calls === 1) return 'accepted';
          await barrier; return 'accepted'; });
        const select = async () => {
          for (let i = 0; i < 50; i++) {
            const button = host.querySelector<HTMLButtonElement>('button[data-runner-select]');
            if (button) return button;
            await new Promise(resolve => setTimeout(resolve, 10));
          }
          throw new Error('registration button did not load');
        };
        const button = await select(); button.click();
        for (let i = 0; i < 50 && host.querySelector('[role="status"]')?.textContent !==
          'account.runnerRequestSent'; i++) await new Promise(resolve => setTimeout(resolve, 10));
        panel.followState(runner, 'connected', attempts[0]);
        button.click();
        for (let i = 0; i < 50 && calls !== 2; i++) await new Promise(resolve => setTimeout(resolve, 10));
        panel.followState(runner, 'failed', attempts[0]);
        panel.followState(runner, 'connected', attempts[0]);
        const during = {status: host.querySelector('[role="status"]')?.textContent, disabled: button.disabled};
        for (let i = 0; i < 50 && host.querySelector('[role="status"]')?.textContent !==
          'account.runnerSelectionUncertain'; i++) await new Promise(resolve => setTimeout(resolve, 10));
        button.click(); release();
        await new Promise(resolve => setTimeout(resolve, 10));
        const after = {status: host.querySelector('[role="status"]')?.textContent,
          disabled: button.disabled, calls};
        panel.signedOut();
        return {during, after};
      });
      assert.deepEqual(result, {during: {status: 'account.runnerSelecting', disabled: true},
        after: {status: 'account.runnerSelectionUncertain', disabled: true, calls: 2}});
      await page.close();
    }
  } finally { await browser.close(); }
});

test('stale old-connection events cannot settle an accepted replacement follow', {skip}, async () => {
  const bundle = await build({stdin: {contents: `
    export {mountRemoteRunnerDiscovery} from './static/remote-runner-discovery.ts';
  `, resolveDir: process.cwd(), sourcefile: 'remote-runner-test.ts', loader: 'ts'},
  bundle: true, write: false, format: 'iife', globalName: 'RemoteRunnerTest', target: 'es2022'});
  const browser = await chromium.launch(chromiumLaunchOptions(chrome, ['--no-sandbox']));
  try {
    for (const width of [1360, 390]) {
      const page = await browser.newPage({viewport: {width, height: 844},
        isMobile: width === 390, hasTouch: width === 390});
      await page.goto('data:text/html,<meta charset="utf-8"><div id="host"></div>');
      await page.addScriptTag({content: bundle.outputFiles[0]!.text});
      const result = await page.evaluate(async () => {
        const api = (window as typeof window & {RemoteRunnerTest: {mountRemoteRunnerDiscovery: Function}}).RemoteRunnerTest;
        const host = document.querySelector<HTMLElement>('#host')!;
        const runner = {registrationId: 'reg-1', runnerId: 'runner-1'};
        const attempts: AbortSignal[] = [];
        const panel = api.mountRemoteRunnerDiscovery(host, (key: string) => key,
          async () => Response.json([{registration_id: runner.registrationId, runner_id: runner.runnerId}]));
        panel.signedIn(async (_runner: unknown, signal: AbortSignal) => {
          attempts.push(signal); return 'accepted';
        });
        let button: HTMLButtonElement | null = null;
        for (let i = 0; i < 50; i++) {
          button = host.querySelector<HTMLButtonElement>('button[data-runner-select]');
          if (button) break;
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        if (!button) throw new Error('registration button did not load');
        button.click();
        for (let i = 0; i < 50 && host.querySelector('[role="status"]')?.textContent !==
          'account.runnerRequestSent'; i++) await new Promise(resolve => setTimeout(resolve, 10));
        panel.followState(runner, 'connected', attempts[0]);
        button.click();
        for (let i = 0; i < 50 && attempts.length !== 2; i++) await new Promise(resolve => setTimeout(resolve, 10));
        for (let i = 0; i < 50 && host.querySelector('[role="status"]')?.textContent !==
          'account.runnerRequestSent'; i++) await new Promise(resolve => setTimeout(resolve, 10));
        panel.followState(runner, 'failed', attempts[0]);
        panel.followState(runner, 'connected', attempts[0]);
        const stale = {status: host.querySelector('[role="status"]')?.textContent,
          disabled: button.disabled};
        panel.followState(runner, 'failed', attempts[1]);
        const current = {status: host.querySelector('[role="status"]')?.textContent,
          disabled: button.disabled};
        panel.signedOut();
        return {stale, current};
      });
      assert.deepEqual(result, {stale: {status: 'account.runnerRequestSent', disabled: true},
        current: {status: 'account.runnerFollowFailed', disabled: false}});
      await page.close();
    }
  } finally { await browser.close(); }
});

test('pairing-v1 pending selection can be cancelled without claiming a connection on desktop and phone', {skip}, async () => {
  const bundle = await build({stdin: {contents: `
    export {mountRemoteRunnerDiscovery} from './static/remote-runner-discovery.ts';
  `, resolveDir: process.cwd(), sourcefile: 'remote-runner-test.ts', loader: 'ts'},
  bundle: true, write: false, format: 'iife', globalName: 'RemoteRunnerTest', target: 'es2022'});
  const browser = await chromium.launch(chromiumLaunchOptions(chrome, ['--no-sandbox']));
  try {
    for (const width of [1360, 390]) {
      const page = await browser.newPage({viewport: {width, height: 844},
        isMobile: width === 390, hasTouch: width === 390});
      await page.goto('data:text/html,<meta charset="utf-8"><div id="host"></div>');
      await page.addScriptTag({content: bundle.outputFiles[0]!.text});
      const result = await page.evaluate(async () => {
        const api = (window as typeof window & {RemoteRunnerTest: {mountRemoteRunnerDiscovery: Function}}).RemoteRunnerTest;
        const host = document.querySelector<HTMLElement>('#host')!;
        const runner = {registrationId: 'reg-1', runnerId: 'runner-1'};
        const panel = api.mountRemoteRunnerDiscovery(host, (key: string) => key,
          async () => Response.json([{registration_id: runner.registrationId, runner_id: runner.runnerId}]));
        let attempt: AbortSignal | undefined;
        panel.signedIn(async (_runner: unknown, signal: AbortSignal) => { attempt = signal; return 'pending'; });
        let button: HTMLButtonElement | null = null;
        for (let i = 0; i < 50; i++) {
          button = host.querySelector<HTMLButtonElement>('button[data-runner-select]');
          if (button) break;
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        if (!button) throw new Error('registration button did not load');
        button.click();
        for (let i = 0; i < 50 && host.querySelector('[role="status"]')?.textContent !==
          'account.runnerSelectionPending'; i++) await new Promise(resolve => setTimeout(resolve, 10));
        const state = {status: host.querySelector('[role="status"]')?.textContent,
          cancelHidden: host.querySelector<HTMLButtonElement>('[data-runner-cancel-follow]')!.hidden,
          retryable: !button.disabled};
        host.querySelector<HTMLButtonElement>('[data-runner-cancel-follow]')!.click();
        panel.followState(runner, 'connected', attempt);
        const afterCancel = {aborted: attempt?.aborted,
          status: host.querySelector('[role="status"]')?.textContent,
          retryable: !button.disabled};
        host.querySelector<HTMLButtonElement>('button[data-i18n="account.runnerRefresh"]')!.click();
        for (let i = 0; i < 50 && !host.querySelector<HTMLButtonElement>('button[data-runner-select]'); i++)
          await new Promise(resolve => setTimeout(resolve, 10));
        const afterRefresh = host.querySelector<HTMLButtonElement>('button[data-runner-select]')!;
        const refreshRetryable = !afterRefresh.disabled;
        panel.signedOut();
        return {...state, refreshRetryable, afterCancel};
      });
      assert.deepEqual(result, {status: 'account.runnerSelectionPending', cancelHidden: false,
        retryable: false, refreshRetryable: true,
        afterCancel: {aborted: true, status: 'account.runnerFollowCancelled', retryable: true}});
      await page.close();
    }
  } finally { await browser.close(); }
});

test('pairing-v1 pending selection settles only after adapter follow state on desktop and phone', {skip}, async () => {
  const bundle = await build({stdin: {contents: `
    export {mountRemoteRunnerDiscovery} from './static/remote-runner-discovery.ts';
  `, resolveDir: process.cwd(), sourcefile: 'remote-runner-test.ts', loader: 'ts'},
  bundle: true, write: false, format: 'iife', globalName: 'RemoteRunnerTest', target: 'es2022'});
  const browser = await chromium.launch(chromiumLaunchOptions(chrome, ['--no-sandbox']));
  try {
    for (const width of [1360, 390]) for (const outcome of ['connected', 'failed'] as const) {
      const page = await browser.newPage({viewport: {width, height: 844},
        isMobile: width === 390, hasTouch: width === 390});
      await page.goto('data:text/html,<meta charset="utf-8"><div id="host"></div>');
      await page.addScriptTag({content: bundle.outputFiles[0]!.text});
      const result = await page.evaluate(async outcome => {
        const api = (window as typeof window & {RemoteRunnerTest: {mountRemoteRunnerDiscovery: Function}}).RemoteRunnerTest;
        const host = document.querySelector<HTMLElement>('#host')!;
        const runner = {registrationId: 'reg-1', runnerId: 'runner-1'};
        let attempt: AbortSignal | undefined;
        const panel = api.mountRemoteRunnerDiscovery(host, (key: string) => key,
          async () => Response.json([{registration_id: runner.registrationId, runner_id: runner.runnerId}]));
        panel.signedIn(async (_runner: unknown, signal: AbortSignal) => { attempt = signal; return 'pending'; });
        let button: HTMLButtonElement | null = null;
        for (let i = 0; i < 50; i++) {
          button = host.querySelector<HTMLButtonElement>('button[data-runner-select]');
          if (button) break;
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        if (!button) throw new Error('registration button did not load');
        button.click();
        for (let i = 0; i < 50 && host.querySelector('[role="status"]')?.textContent !==
          'account.runnerSelectionPending'; i++) await new Promise(resolve => setTimeout(resolve, 10));
        const before = {status: host.querySelector('[role="status"]')?.textContent,
          disabled: button.disabled};
        host.querySelector<HTMLButtonElement>('button[data-i18n="account.runnerRefresh"]')!.click();
        for (let i = 0; i < 50 && !host.querySelector<HTMLButtonElement>('button[data-runner-select]'); i++)
          await new Promise(resolve => setTimeout(resolve, 10));
        const refreshedButton = host.querySelector<HTMLButtonElement>('button[data-runner-select]')!;
        const afterRefresh = {status: host.querySelector('[role="status"]')?.textContent,
          disabled: refreshedButton.disabled,
          attemptAborted: attempt?.aborted};
        panel.followState(runner, outcome, attempt);
        const after = {status: host.querySelector('[role="status"]')?.textContent,
          disabled: refreshedButton.disabled,
          cancelHidden: host.querySelector<HTMLButtonElement>('[data-runner-cancel-follow]')!.hidden};
        panel.signedOut();
        return {before, afterRefresh, after};
      }, outcome);
      assert.deepEqual(result, {before: {status: 'account.runnerSelectionPending', disabled: true},
        afterRefresh: {status: 'account.runnerSelectionPending', disabled: true, attemptAborted: false},
        after: {status: outcome === 'connected' ? 'account.runnerConnected' : 'account.runnerFollowFailed',
          disabled: false, cancelHidden: true}});
      await page.close();
    }
  } finally { await browser.close(); }
});

test('a synchronous local adapter failure settles the selected attempt on desktop and phone', {skip}, async () => {
  const bundle = await build({stdin: {contents: `
    export {mountRemoteRunnerDiscovery} from './static/remote-runner-discovery.ts';
    export {createPublicAccountSelection} from './static/public-account-selection.ts';
  `, resolveDir: process.cwd(), sourcefile: 'remote-runner-test.ts', loader: 'ts'},
  bundle: true, write: false, format: 'iife', globalName: 'RemoteRunnerTest', target: 'es2022'});
  const browser = await chromium.launch(chromiumLaunchOptions(chrome, ['--no-sandbox']));
  try {
    for (const width of [1360, 390]) {
      const page = await browser.newPage({viewport: {width, height: 844},
        isMobile: width === 390, hasTouch: width === 390});
      await page.goto('data:text/html,<meta charset="utf-8"><div id="host"></div>');
      await page.addScriptTag({content: bundle.outputFiles[0]!.text});
      const result = await page.evaluate(async () => {
        const api = (window as typeof window & {RemoteRunnerTest: {
          mountRemoteRunnerDiscovery: Function; createPublicAccountSelection: Function}}).RemoteRunnerTest;
        const host = document.querySelector<HTMLElement>('#host')!;
        const runner = {registrationId: 'reg-1', runnerId: 'runner-1'};
        const panel = api.mountRemoteRunnerDiscovery(host, (key: string) => key,
          async () => Response.json([{registration_id: runner.registrationId, runner_id: runner.runnerId}]));
        let linked: AbortSignal | undefined;
        let original: AbortSignal | undefined;
        let calls = 0;
        let claims = 0;
        panel.signedIn(api.createPublicAccountSelection(async () => {
          calls++;
          return Response.json({id: 'A'.repeat(43)}, {status: 201});
        }, async () => ({runner, state: 'local_record_ready',
          claimSelection: () => { claims++; return true; },
          onPending: (_id: string, linkedSignal: AbortSignal, attemptSignal: AbortSignal) => {
            linked = linkedSignal;
            original = attemptSignal;
            panel.followState(runner, 'failed', attemptSignal);
          }})));
        let button: HTMLButtonElement | null = null;
        for (let i = 0; i < 50; i++) {
          button = host.querySelector<HTMLButtonElement>('button[data-runner-select]');
          if (button) break;
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        if (!button) throw new Error('registration button did not load');
        button.click();
        for (let i = 0; i < 50 && host.querySelector('[role="status"]')?.textContent !==
          'account.runnerFollowFailed'; i++) await new Promise(resolve => setTimeout(resolve, 10));
        const state = {status: host.querySelector('[role="status"]')?.textContent,
          retryable: !button.disabled, distinctSignals: linked !== original, calls, claims};
        panel.signedOut();
        return state;
      });
      assert.deepEqual(result, {status: 'account.runnerFollowFailed', retryable: true,
        distinctSignals: true, calls: 1, claims: 1});
      await page.close();
    }
  } finally { await browser.close(); }
});

test('refresh and timeout preserve an in-flight selection reservation on desktop and phone', {skip}, async () => {
  const bundle = await build({stdin: {contents: `
    export {mountRemoteRunnerDiscovery} from './static/remote-runner-discovery.ts';
  `, resolveDir: process.cwd(), sourcefile: 'remote-runner-test.ts', loader: 'ts'},
  bundle: true, write: false, format: 'iife', globalName: 'RemoteRunnerTest', target: 'es2022'});
  const browser = await chromium.launch(chromiumLaunchOptions(chrome, ['--no-sandbox']));
  try {
    for (const width of [1360, 390]) for (const interruption of ['refresh', 'timeout'] as const) {
      const page = await browser.newPage({viewport: {width, height: 844},
        isMobile: width === 390, hasTouch: width === 390});
      await page.goto('data:text/html,<meta charset="utf-8"><div id="host"></div>');
      await page.addScriptTag({content: bundle.outputFiles[0]!.text});
      const result = await page.evaluate(async interruption => {
        const api = (window as typeof window & {RemoteRunnerTest: {mountRemoteRunnerDiscovery: Function}}).RemoteRunnerTest;
        const host = document.querySelector<HTMLElement>('#host')!;
        const runner = {registrationId: 'reg-1', runnerId: 'runner-1'};
        let release!: () => void;
        const barrier = new Promise<void>(resolve => { release = resolve; });
        let calls = 0;
        const panel = api.mountRemoteRunnerDiscovery(host, (key: string) => key,
          async () => Response.json([{registration_id: runner.registrationId, runner_id: runner.runnerId}]), 30);
        panel.signedIn(async () => { calls++; await barrier; return 'pending'; });
        const select = async () => {
          for (let i = 0; i < 50; i++) {
            const button = host.querySelector<HTMLButtonElement>('button[data-runner-select]');
            if (button) return button;
            await new Promise(resolve => setTimeout(resolve, 10));
          }
          throw new Error('registration button did not load');
        };
        (await select()).click();
        for (let i = 0; i < 50 && calls !== 1; i++) await new Promise(resolve => setTimeout(resolve, 10));
        if (interruption === 'refresh')
          host.querySelector<HTMLButtonElement>('button[data-i18n="account.runnerRefresh"]')!.click();
        for (let i = 0; i < 50 && host.querySelector('[role="status"]')?.textContent !==
          'account.runnerSelectionUncertain'; i++) await new Promise(resolve => setTimeout(resolve, 10));
        const button = await select();
        button.click(); release();
        await new Promise(resolve => setTimeout(resolve, 30));
        const state = {calls, disabled: button.disabled,
          status: host.querySelector('[role="status"]')?.textContent};
        panel.signedOut();
        panel.signedIn(async () => { calls++; return 'pending'; });
        (await select()).click();
        for (let i = 0; i < 50 && calls !== 2; i++) await new Promise(resolve => setTimeout(resolve, 10));
        panel.signedOut();
        return {...state, afterSignInCalls: calls};
      }, interruption);
      assert.deepEqual(result, {calls: 1, disabled: true, status: 'account.runnerSelectionUncertain',
        afterSignInCalls: 2});
      await page.close();
    }
  } finally { await browser.close(); }
});

declare const MeshI18n: {loaded: boolean; ready: Promise<unknown>};
declare const meshTransportOpen: boolean;
declare const MeshUI: {selectRunnerSession: (runner: {registrationId: string; runnerId: string},
  sessions: readonly {name: string; created: number}[], signal: AbortSignal) =>
  Promise<{name: string; created: number} | null>};
declare const MeshPaneActions: {mountRemoteRunnerDiscovery: (
  host: HTMLElement, t: (key: string) => string, read: (signal: AbortSignal) => Promise<Response>, timeoutMs: number,
) => {signedIn: (select?: (runner: {registrationId: string; runnerId: string}, signal: AbortSignal) =>
  Promise<'accepted' | 'refused' | 'unavailable' | 'unpaired'>) => void; signedOut: () => void}};

test('remote registration discovery keeps honest states on desktop and phone', {skip}, async () => {
  const mesh = await startMesh('remote-registration-');
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    browser = await chromium.launch(chromiumLaunchOptions(chrome, ['--no-sandbox']));
    for (const width of [1360, 390]) {
      const page = await browser.newPage({locale: 'en-US', viewport: {width, height: 844},
        isMobile: width === 390, hasTouch: width === 390});
      let requests = 0;
      let response: 'ready' | 'denied' | 'invalid' = 'ready';
      let registrations = [{registration_id: 'registration-1', runner_id: 'runner-alpha'}];
      await page.route(mesh.base + '/discovery', async route => {
        requests++;
        assert.equal(route.request().method(), 'POST');
        assert.equal(route.request().headers()['x-id-csrf'], 'test-csrf');
        if (response === 'denied') await route.fulfill({status: 403});
        else if (response === 'invalid') await route.fulfill({json: {invalid: true}});
        else await route.fulfill({json: registrations});
      });
      await page.goto(mesh.base + '/login?token=' + encodeURIComponent(mesh.token()));
      await page.waitForFunction(() => meshTransportOpen && MeshI18n.loaded, undefined,
        {timeout: READY_TIMEOUT_MS});
      if (width === 390) await page.locator('#btn-menu').tap();
      if (width === 390) await page.locator('#btn-account').tap();
      else await page.locator('#btn-account').click();
      const card = page.locator('#account-remote-discovery');
      assert.equal(await card.isHidden(), true);
      assert.equal(requests, 0, 'local mode must not contact the central discovery route');
      await page.evaluate(() => window.dispatchEvent(new CustomEvent('mesh-login-ready',
        {detail: {readDiscovery: (signal: AbortSignal) => fetch('/discovery', {method: 'POST',
          credentials: 'same-origin', cache: 'no-store', redirect: 'error', headers: {'X-ID-CSRF': 'test-csrf'}, signal}),
        selectRegistration: async (runner: {registrationId: string; runnerId: string}, signal: AbortSignal) => {
          if (innerWidth <= 400 && !Reflect.has(window, "__selectedRunner"))
            document.querySelector<HTMLButtonElement>("#account-return")!.click();
          Reflect.set(window, '__selectedRunner', runner);
          Reflect.set(window, '__selectionSignal', signal);
          const chosen = await MeshUI.selectRunnerSession(runner,
            [{name: 'alpha-session', created: 101}, {name: 'beta-session', created: 202},
              {name: 'x'.repeat(128), created: 222},
              {name: 'duplicate-session', created: 303}, {name: 'duplicate-session', created: 404},
              {name: 'same-second', created: 1734000000.1}, {name: 'same-second', created: 1734000000.9},
              ...Array.from({length: 38}, (_, i) => ({name: 'test-' + i, created: 500 + i}))], signal);
          Reflect.set(window, '__selectedSession', chosen);
          return chosen ? 'accepted' as const : 'unavailable' as const;
        }}})));
      await card.getByText('runner-alpha').waitFor({state: 'visible', timeout: 3000}).catch(async error => {
        throw new Error(`${error}; card=${JSON.stringify(await card.innerText())}; requests=${requests}; hidden=${await card.isHidden()}`);
      });
      assert.equal(await page.locator('.account-remote-placeholder:visible').count(), 0);
      assert.match(await card.innerText(), /Connection status is not available yet/);
      assert.equal(await card.getByLabel('Show runner').locator('option').first().textContent(), 'All runners');
      assert.equal(requests, 1);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      await card.getByRole('button', {name: 'Connect runner runner-alpha'}).click();
      const sessionMenu = page.locator('.account-runner-session-menu');
      await sessionMenu.waitFor({state: 'visible', timeout: 3000});
      assert.equal(await sessionMenu.locator('li').count(), 45);
      assert.equal(await page.locator('dialog[open]').count(), 0);
      assert.equal(await page.locator('#side .account-runner-session-menu').count(), 1);
      assert.equal(await sessionMenu.locator('button.item .top .name').count(), 45);
      assert.equal(await sessionMenu.locator('button.item .meta').count(), 4);
      await page.locator('#filter').click();
      await page.locator('#filter').fill('BETA-session');
      assert.equal(await sessionMenu.locator('li:visible').count(), 1);
      await page.locator('#filter').fill('');
      await sessionMenu.locator('summary').click();
      await sessionMenu.getByText('Sessions reported by runner-alpha, registration registration-1').waitFor();
      const longChoice = sessionMenu.getByRole('button', {name: /Select session x{128}, created/});
      assert.equal(await longChoice.evaluate(el => el.scrollWidth <= el.clientWidth), true,
        'a maximum-length session name wraps within the button');
      assert.equal(await sessionMenu.locator('ul').evaluate(el => el.scrollWidth <= el.clientWidth), true);
      const duplicateChoices = sessionMenu.getByRole('button', {name: /Select session duplicate-session, created .* on runner runner-alpha/});
      assert.equal(await duplicateChoices.count(), 2, 'same-name incarnations are both visible');
      assert.notEqual(await duplicateChoices.nth(0).getAttribute('aria-label'), await duplicateChoices.nth(1).getAttribute('aria-label'));
      assert.match(await duplicateChoices.nth(0).innerText(), /Created/);
      const sameSecond = sessionMenu.getByRole('button', {name: /Select session same-second, created .* on runner runner-alpha/});
      assert.equal(await sameSecond.count(), 2);
      const sameSecondLabels = await sameSecond.evaluateAll(buttons => buttons.map(button => button.getAttribute('aria-label')));
      assert.equal(new Set(sameSecondLabels).size, 2, 'fractional timestamps in one displayed second remain distinguishable');
      await sessionMenu.getByRole('button', {name: /Select session beta-session, created .* on runner runner-alpha, registration registration-1/}).click();
      await page.evaluate(() => document.querySelector<HTMLButtonElement>('#btn-account')!.click());

      await card.getByText('Connection requested. Waiting for the runner.').waitFor();
      assert.deepEqual(await page.evaluate(() => Reflect.get(window, '__selectedRunner')),
        {registrationId: 'registration-1', runnerId: 'runner-alpha'});
      assert.deepEqual(await page.evaluate(() => Reflect.get(window, '__selectedSession')),
        {name: 'beta-session', created: 202});
      assert.equal(await card.getByRole('button', {name: 'Connect runner runner-alpha'}).isDisabled(), true);
      const cancelFollow = card.locator('[data-runner-cancel-follow]');
      assert.equal(await cancelFollow.isHidden(), false, await card.innerText());
      assert.equal(await cancelFollow.innerText(), 'Stop waiting for this connection');
      await cancelFollow.click();
      await card.getByText('Browser follow stopped. The runner request was already sent; you can try again.').waitFor();
      assert.equal(await card.getByRole('button', {name: 'Connect runner runner-alpha'}).isDisabled(), false,
        'failed or cancelled follow offers a retry');
      await page.evaluate(() => window.dispatchEvent(new CustomEvent('mesh-runner-follow-state',
        {detail: {runner: {registrationId: 'registration-1', runnerId: 'runner-alpha'}, state: 'failed',
          attemptSignal: Reflect.get(window, '__selectionSignal')}})));
      assert.match(await card.innerText(), /Browser follow stopped/,
        'a cancelled attempt cannot replace the panel with a late failure');
      await card.getByRole('button', {name: 'Connect runner runner-alpha'}).click();
      await sessionMenu.getByRole('button', {name: /Select session beta-session, created .* on runner runner-alpha, registration registration-1/}).click();
      await page.evaluate(() => document.querySelector<HTMLButtonElement>('#btn-account')!.click());
      await card.getByText('Connection requested. Waiting for the runner.').waitFor();
      await page.evaluate(() => window.dispatchEvent(new CustomEvent('mesh-runner-follow-state',
        {detail: {runner: {registrationId: 'registration-1', runnerId: 'runner-alpha'}, state: 'failed',
          attemptSignal: Reflect.get(window, '__selectionSignal')}})));
      await card.getByText('The connection could not be completed. You can try again.').waitFor();
      assert.equal(await card.getByRole('button', {name: 'Connect runner runner-alpha'}).isDisabled(), false);
      assert.equal(await cancelFollow.isHidden(), true);
      await card.getByRole('button', {name: 'Connect runner runner-alpha'}).click();
      await sessionMenu.getByRole('button', {name: /Select session beta-session, created .* on runner runner-alpha, registration registration-1/}).click();
      await page.evaluate(() => document.querySelector<HTMLButtonElement>('#btn-account')!.click());
      await card.getByText('Connection requested. Waiting for the runner.').waitFor();
      await page.evaluate(() => window.dispatchEvent(new CustomEvent('mesh-runner-follow-state',
        {detail: {runner: {registrationId: 'registration-1', runnerId: 'runner-alpha'}, state: 'connected',
          attemptSignal: Reflect.get(window, '__selectionSignal')}})));
      await card.getByText('Connected to this runner. Choose another runner to switch.').waitFor();
      assert.equal(await card.getByRole('button', {name: 'Connect runner runner-alpha'}).isDisabled(), false);
      assert.equal(await cancelFollow.isHidden(), true);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      if (process.env.MESH_REMOTE_SCREENSHOT_DIR) {
        await card.scrollIntoViewIfNeeded();
        await page.screenshot({path: `${process.env.MESH_REMOTE_SCREENSHOT_DIR}/registered-${width}.png`,
          fullPage: true, animations: 'disabled'});
      }
      registrations = [
        {registration_id: 'registration-1', runner_id: 'runner-alpha'},
        {registration_id: 'registration-2', runner_id: 'runner-beta'},
        {registration_id: 'registration-3', runner_id: 'runner-beta'},
      ];
      await card.getByRole('button', {name: 'Refresh registrations'}).click();
      const filter = card.getByLabel('Show runner');
      await filter.waitFor({state: 'visible'});
      await filter.selectOption('runner-beta');
      assert.equal(await card.locator('li:visible').count(), 2);
      assert.equal(await card.locator('li[hidden]').count(), 1);
      const sources = await card.locator('li:visible').evaluateAll(rows =>
        rows.map(row => (row as HTMLElement).dataset.runnerSource));
      assert.equal(new Set(sources).size, 2, 'two registrations of one runner remain distinct');
      assert.deepEqual(await card.locator('li:visible small.account-runner-registration').allTextContents(),
        ['registration-2', 'registration-3']);
      const actionNames = await card.locator('li:visible button[data-runner-select]').evaluateAll(buttons =>
        buttons.map(button => button.getAttribute('aria-label')));
      assert.equal(new Set(actionNames).size, 2, 'duplicate runner labels have distinct actions');
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      if (process.env.MESH_REMOTE_SCREENSHOT_DIR)
        await page.screenshot({path: `${process.env.MESH_REMOTE_SCREENSHOT_DIR}/filtered-${width}.png`,
          fullPage: true, animations: 'disabled'});
      await card.locator('li:visible').last().getByRole('button', {name: 'Connect runner runner-beta'}).click();
      await sessionMenu.getByRole('button', {name: /Select session alpha-session, created .* on runner runner-beta, registration registration-3/}).click();
      await page.evaluate(() => document.querySelector<HTMLButtonElement>('#btn-account')!.click());
      assert.deepEqual(await page.evaluate(() => Reflect.get(window, '__selectedRunner')),
        {registrationId: 'registration-3', runnerId: 'runner-beta'});
      assert.deepEqual(await page.evaluate(() => Reflect.get(window, '__selectedSession')),
        {name: 'alpha-session', created: 101});
      await card.getByRole('button', {name: 'Refresh registrations'}).click();
      await card.locator('li:visible').nth(1).waitFor({state: 'visible'});
      assert.equal(await filter.inputValue(), 'runner-beta', 'refresh preserves a still-valid filter');
      assert.equal(await card.locator('li:visible').count(), 2);
      if (width === 1360) {
        await page.evaluate(() => {
          const runner = {registrationId: 'registration-1', runnerId: 'runner-alpha'};
          Reflect.set(window, '__cancelSessionResult', 'pending');
          void MeshUI.selectRunnerSession(runner, [{name: 'cancel-me', created: 303}],
            new AbortController().signal).then(value => Reflect.set(window, '__cancelSessionResult', value));
        });
        await page.locator('.account-runner-session-menu').getByRole('button', {name: 'Cancel', exact: true}).click();
        await page.evaluate(() => document.querySelector<HTMLButtonElement>('#btn-account')!.click());
        await page.waitForFunction(() => Reflect.get(window, '__cancelSessionResult') === null);
        assert.equal(await page.evaluate(() => Reflect.get(window, '__cancelSessionResult')), null,
          'Cancel returns no session selection');
      }
      response = 'denied';
      await card.getByRole('button', {name: 'Refresh registrations'}).click();
      await card.getByText('Your account session has expired. Sign in again.').waitFor();
      assert.equal(await card.locator('li').count(), 0);
      response = 'invalid';
      await card.getByRole('button', {name: 'Refresh registrations'}).click();
      await card.getByText('Could not load registered runners. Try again.').waitFor();
      await page.evaluate(() => window.dispatchEvent(new Event('mesh-login-ended')));
      assert.equal(await card.isHidden(), true);
      assert.equal(await card.locator('li').count(), 0);
      assert.equal(await page.locator('.account-remote-placeholder:visible').count(), 3);
      await page.evaluate(() => window.dispatchEvent(new CustomEvent('mesh-login-ready',
        {detail: {csrf: ''}})));
      assert.equal(await card.isHidden(), true);
      assert.equal(await page.locator('.account-remote-placeholder:visible').count(), 3);
      if (width === 1360) {
        const translatedState = await page.evaluate(async () => {
          const host = document.createElement('div'); document.body.append(host);
          let catalog = '';
          const read = async () => new Response(JSON.stringify([]), {status: 200});
          const panel = MeshPaneActions.mountRemoteRunnerDiscovery(host, key => catalog ? `${catalog}:${key}` : key,
            read, 1000);
          panel.signedIn();
          for (let attempt = 0; attempt < 20 && host.textContent?.includes('account.runnerLoading'); attempt++) {
            await new Promise(resolve => setTimeout(resolve, 10));
          }
          catalog = 'translated';
          (panel as typeof panel & {retranslate: () => void}).retranslate();
          const text = host.textContent;
          panel.signedOut(); host.remove();
          return text;
        });
        assert.match(translatedState, /translated:account\.runnerRefresh/);
        assert.match(translatedState, /translated:account\.runnerEmpty/);
        const timeoutState = await page.evaluate(async () => {
          const host = document.createElement('div'); document.body.append(host);
          const read = (_signal: AbortSignal) => new Promise<Response>(() => {});
          const panel = MeshPaneActions.mountRemoteRunnerDiscovery(host, key => key, read, 20);
          panel.signedIn();
          await new Promise(resolve => setTimeout(resolve, 80));
          const text = host.textContent;
          panel.signedOut(); host.remove();
          return text;
        });
        assert.match(timeoutState, /account\.runnerUnavailable/);
        assert.doesNotMatch(timeoutState, /account\.runnerLoading/);
        const selectionStates = await page.evaluate(async () => {
          const host = document.createElement('div'); document.body.append(host);
          const read = async () => new Response(JSON.stringify([
            {registration_id: 'registration-1', runner_id: 'runner-alpha'}]), {status: 200});
          const panel = MeshPaneActions.mountRemoteRunnerDiscovery(host, key => key, read, 1000);
          const waitForButton = async () => {
            for (let attempt = 0; attempt < 20 && !host.querySelector('button[data-runner-select]'); attempt++)
              await new Promise(resolve => setTimeout(resolve, 10));
            const button = host.querySelector<HTMLButtonElement>('button[data-runner-select]');
            if (!button) throw new Error('registration button did not load');
            return button;
          };
          panel.signedIn(async () => 'refused');
          const refusedButton = await waitForButton();
          refusedButton.click();
          for (let attempt = 0; attempt < 20 && !host.textContent?.includes('account.runnerSelectionRefused'); attempt++)
            await new Promise(resolve => setTimeout(resolve, 10));
          const refused = {text: host.textContent, retryable: !refusedButton.disabled};
          const attempts: AbortSignal[] = [];
          panel.signedIn(async (_runner, signal) => { attempts.push(signal); return 'accepted'; });
          const connectedButton = await waitForButton();
          connectedButton.click();
          for (let attempt = 0; attempt < 20 && !host.textContent?.includes('account.runnerRequestSent'); attempt++)
            await new Promise(resolve => setTimeout(resolve, 10));
          const runner = {registrationId: 'registration-1', runnerId: 'runner-alpha'};
          panel.followState(runner, 'connected', attempts[0]);
          const connected = host.querySelector('[role="status"]')?.textContent;
          const cancelFollow = host.querySelector<HTMLButtonElement>('button[data-runner-cancel-follow]')!;
          connectedButton.click();
          for (let attempt = 0; attempt < 20 && !host.textContent?.includes('account.runnerRequestSent'); attempt++)
            await new Promise(resolve => setTimeout(resolve, 10));
          panel.followState(runner, 'failed', attempts[1]);
          const replacementFailed = {status: host.querySelector('[role="status"]')?.textContent,
            cancelHidden: cancelFollow.hidden, retryable: !connectedButton.disabled};
          panel.followState(runner, 'failed', attempts[0]);
          const disconnected = host.querySelector('[role="status"]')?.textContent;
          let complete!: (result: 'accepted') => void;
          let signal!: AbortSignal;
          panel.signedIn((_runner, currentSignal) => {
            signal = currentSignal;
            return new Promise(resolve => { complete = resolve; });
          });
          const pendingButton = await waitForButton();
          pendingButton.click();
          panel.signedOut();
          complete('accepted');
          await new Promise(resolve => setTimeout(resolve, 0));
          const cancelled = {aborted: signal.aborted, hidden: host.hidden,
            text: host.querySelector('button[data-i18n="account.runnerRefresh"]')?.textContent,
            status: host.querySelector('[role="status"]')?.textContent};
          host.remove();
          return {refused, connected, disconnected, replacementFailed, cancelled};
        });
        assert.match(selectionStates.refused.text ?? '', /account\.runnerSelectionRefused/);
        assert.equal(selectionStates.refused.retryable, true);
        assert.equal(selectionStates.connected, 'account.runnerConnected');
        assert.equal(selectionStates.disconnected, 'account.runnerFollowFailed');
        assert.deepEqual(selectionStates.replacementFailed,
          {status: 'account.runnerFollowFailed', cancelHidden: true, retryable: true},
          'same-runner replacement failure settles pending UI while preserving the established follow');
        assert.deepEqual(selectionStates.cancelled,
          {aborted: true, hidden: true, text: 'account.runnerRefresh', status: ''});
      }
      await page.close();
    }
  } finally {
    await browser?.close();
    await mesh.stop();
  }
});

test('attachment notice shares inventory and forgets a former account without selecting', {skip}, async () => {
  const browser = await chromium.launch(chromiumLaunchOptions(chrome, ['--no-sandbox']));
  try {
    const page = await browser.newPage({viewport: {width: 390, height: 844}});
    await page.setContent('<section></section>');
    await page.addScriptTag({path: 'static/pane-actions.js'});
    const result = await page.evaluate(async () => {
      const host = document.querySelector('section')!;
      const mount = (window as unknown as {MeshPaneActions: typeof import('../static/remote-runner-discovery.ts')})
        .MeshPaneActions.mountRemoteRunnerDiscovery;
      let inventories = 0, selections = 0;
      const panel = mount(host, key => key, async () => {
        inventories++;
        return Response.json([{registration_id: 'test', runner_id: 'desk'}]);
      });
      const reply = {request_id: 'test', runner_id: 'desk', status: 'attached', expires_at: 1700000000};
      const next = () => new Promise(resolve => setTimeout(resolve, 0));
      panel.signedIn(async () => { selections++; throw Error(); }, {requestId: 'test', read: async () => reply});
      await next();
      for (let i = 0; i < 50 && host.innerText.includes('account.attachment.loading'); i++) await next();
      const registered = host.innerText.includes('account.attachment.registered');
      const first = inventories;
      let release!: () => void;
      let request!: AbortSignal;
      panel.signedIn(undefined, {requestId: 'test', read: (_, signal) => {
        request = signal;
        return new Promise(resolve => { release = () => resolve(reply); });
      }});
      await next();
      panel.signedIn();
      release();
      await next();
      return {registered, first, selections, aborted: request.aborted, stale: host.innerText.includes('account.attachment.')};
    });
    assert.deepEqual(result, {registered: true, first: 1, selections: 0, aborted: true, stale: false});
  } finally { await browser.close(); }
});

test('late registration status cannot replace the fingerprint comparison', {skip}, async () => {
  const browser = await chromium.launch(chromiumLaunchOptions(chrome, ['--no-sandbox']));
  try {
    const page = await browser.newPage();
    await page.setContent('<section id="account-remote-discovery" style="width:204px"></section>');
    await page.addStyleTag({path:'static/style.css'});
    await page.addScriptTag({path:'static/pane-actions.js'});
    await page.evaluate(() => {
      const w = window as any;
      const panel = w.MeshPaneActions.mountRemoteRunnerDiscovery(document.querySelector('section'),
        (key:string) => key, async () => Response.json([]));
      panel.signedIn(undefined, undefined, {
        begin: async () => 'abc', offer: async () => 'request', awaitingReceipt: () => false,
        relay: async () => 'a'.repeat(64),
        read: () => new Promise(resolve => {
          w.finishRead = () => resolve({request_id:'abc',status:'pending_local_confirmation',expires_at:4000000000});
        }),
      });
    });
    const button = (name:string) => page.getByRole('button',{name});
    await button('account.attachment.add').click();
    await button('account.runnerRefresh').click();
    await button('account.attachment.verify').click();
    await page.getByText('account.attachment.compare').waitFor({timeout:3000});
    await page.evaluate(() => (window as any).finishRead());
    assert.equal(await page.getByText('account.attachment.compare').isVisible(), true);
    const confirm = button('account.attachment.confirm');
    assert.equal(await confirm.isEnabled(), true);
    await confirm.evaluate(element => { element.textContent = 'Les empreintes correspondent, inscrire le runner'; });
    assert.equal(await page.locator('#account-remote-discovery').evaluate(el => el.scrollWidth <= el.clientWidth), true);
  } finally { await browser.close(); }
});

test('hosted account signed in before the catalog translates without opening a terminal', {skip}, async () => {
  const mesh = await startMesh('account-catalog-');
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  let release!: () => void;
  const catalog = new Promise<void>(resolve => { release = resolve; });
  try {
    browser = await chromium.launch(chromiumLaunchOptions(chrome, ['--no-sandbox']));
    const page = await browser.newPage({locale: 'en-US'});
    // A hosted page has no local transport to run the terminal startup callbacks.
    await page.route('**/static/local-entry.js*', route =>
      route.fulfill({contentType: 'application/javascript', body: ''}));
    await page.route('**/static/i18n/en.json*', async route => { await catalog; await route.continue(); });
    await page.goto(mesh.base + '/login?token=' + encodeURIComponent(mesh.token()), {waitUntil:'domcontentloaded'});
    await page.evaluate(() => {
      if (MeshI18n.loaded || meshTransportOpen) throw Error('expected delayed catalog and no transport');
      window.dispatchEvent(new CustomEvent('mesh-public-auth-status', {detail: {key: 'account.authSignedInRemote'}}));
      window.dispatchEvent(new CustomEvent('mesh-login-ready', {detail: {
        readDiscovery: async () => new Response('[]'), attachmentAttempt: {},
      }}));
    });
    release();
    await page.evaluate(async () => { await MeshI18n.ready; });
    assert.equal(await page.evaluate(() => meshTransportOpen), false);
    assert.ok((await page.locator('#account-remote-discovery button').allTextContents()).includes('Add a runner'));
    assert.equal(await page.locator('#account-public-auth-status').textContent(), 'Signed in. Select a runner below to connect.');
  } finally { release(); await browser?.close(); await mesh.stop(); }
});

test('unacknowledged confirmation stays read-only until a definitive status arrives', {skip}, async () => {
  const browser = await chromium.launch(chromiumLaunchOptions(chrome, ['--no-sandbox']));
  try {
    const page = await browser.newPage();
    await page.setContent('<section></section>');
    await page.addScriptTag({path:'static/pane-actions.js'});
    await page.evaluate(() => {
      const w = window as any;
      w.reads = w.confirmations = 0;
      const panel = w.MeshPaneActions.mountRemoteRunnerDiscovery(document.querySelector('section'),
        (key:string) => key, async () => Response.json([]));
      panel.signedIn(undefined, undefined, {
        begin: async () => 'abc', offer: async () => 'request', awaitingReceipt: () => false,
        relay: async () => 'a'.repeat(64),
        confirm: async () => { w.confirmations++; throw Error('lost'); },
        read: async () => ({request_id:'abc',expires_at:4000000000,
          status: ++w.reads < 3 ? 'pending_local_confirmation' : 'expired'}),
      });
    });
    const button = (name:string) => page.getByRole('button',{name});
    await button('account.attachment.add').click();
    await button('account.attachment.verify').click();
    await button('account.attachment.confirm').click();
    const notice = page.getByText('account.attachment.unacknowledged');
    await notice.waitFor({timeout:3000});
    await button('account.runnerRefresh').click();
    await notice.waitFor({timeout:3000});
    assert.equal(await page.locator('textarea').count(), 0);
    await button('account.runnerRefresh').click();
    await page.getByText('account.attachment.expired').waitFor({timeout:3000});
    assert.equal(await page.evaluate(() => (window as any).confirmations), 1);
  } finally { await browser.close(); }
});

test('automatic registration refresh preserves a pending runner selection', {skip}, async () => {
  const browser = await chromium.launch(chromiumLaunchOptions(chrome, ['--no-sandbox']));
  try {
    for (const lost of [false, true]) {
      const page = await browser.newPage();
      await page.setContent('<section></section>');
      await page.addScriptTag({path:'static/pane-actions.js'});
      await page.evaluate(lost => {
        const w = window as any;
        const panel = w.MeshPaneActions.mountRemoteRunnerDiscovery(document.querySelector('section'),
          (key:string) => key, async () => Response.json(w.confirmed
            ? [{registration_id:'old',runner_id:'desk'}, {registration_id:'abc',runner_id:'new'}]
            : [{registration_id:'old',runner_id:'desk'}]));
        panel.signedIn((_:unknown, signal:AbortSignal) => new Promise(resolve => {
          w.selectionSignal = signal;
          w.accept = () => resolve('accepted');
        }), undefined, {
          begin: async () => 'abc', offer: async () => 'request', awaitingReceipt: () => false,
          relay: async () => 'a'.repeat(64),
          confirm: async () => { w.confirmed = true; if (lost) throw Error('lost'); },
          read: async () => ({request_id:'abc',status:'attached',runner_id:'new',expires_at:4000000000}),
        });
      }, lost);
      const button = (name:string) => page.getByRole('button',{name});
      await button('account.attachment.add').click();
      await button('account.attachment.verify').click();
      await page.locator('[data-runner-select]').click();
      await button('account.attachment.confirm').click();
      await page.getByText('account.attachment.registered').waitFor({timeout:3000});
      const added = page.locator('[data-runner-select="abc"]');
      assert.equal(await added.isVisible(), true);
      assert.equal(await added.isDisabled(), true);
      assert.equal(await page.getByText('account.runnerSelecting').isVisible(), true);
      assert.equal(await page.evaluate(() => (window as any).selectionSignal.aborted), false);
      await page.evaluate(() => (window as any).accept());
      await page.getByText('account.runnerRequestSent').waitFor({timeout:3000});
      assert.equal(await added.isVisible(), true);
      await page.close();
    }
  } finally { await browser.close(); }
});

test('binding publication needs a second explicit comparison and clears on logout', {skip}, async () => {
  const browser = await chromium.launch(chromiumLaunchOptions(chrome, ['--no-sandbox']));
  try {
    const page = await browser.newPage({viewport:{width:390,height:720}});
    await page.setContent('<section id="account-remote-discovery" style="width:204px"></section>');
    await page.addStyleTag({path:'static/style.css'});
    await page.addScriptTag({path:'static/pane-actions.js'});
    await page.evaluate(() => {
      const w = window as any;
      w.writes = 0;
      const panel = w.panel = w.MeshPaneActions.mountRemoteRunnerDiscovery(document.querySelector('section'),
        (key:string) => key, async () => Response.json([{registration_id:'req',runner_id:'desk'}]));
      panel.signedIn(undefined, undefined, {
        begin:async ()=>'req', offer:async ()=>'offer', awaitingReceipt:()=>false,
        relay:async ()=>'desk', confirm:async ()=>{},
        read:async ()=>({request_id:'req',runner_id:'desk',status:'attached',expires_at:4000000000}),
        prepareBinding(text:string) {
          if (text !== 'signed') throw Error();
          return {fingerprint:'b'.repeat(64), publish:async (fp:string) => {
            if (fp !== 'b'.repeat(64)) throw Error();
            w.writes++; throw Error('lost');
          }, check:async () => { w.checked = true; }};
        },
      });
    });
    const button = (name:string) => page.getByRole('button',{name,exact:true});
    for (const step of ['add','verify','confirm']) await button('account.attachment.'+step).click({timeout:3000});
    await button('account.binding.check').click({timeout:3000});
    await page.getByText('account.binding.invalid').waitFor({timeout:3000});
    await page.getByLabel('account.binding.prompt').fill('signed');
    await button('account.binding.check').click();
    assert.equal(await page.evaluate(() => (window as any).writes),0);
    await button('account.binding.publish').click({timeout:3000});
    await button('account.binding.receipt').click({timeout:3000});
    assert.equal(await page.evaluate(() => (window as any).checked),true);
    await page.getByText('account.binding.done').waitFor({timeout:3000});
    await button('account.runnerRefresh').click();
    assert.equal(await page.evaluate(() => (window as any).writes),1);
    await page.evaluate(() => (window as any).panel.signedOut());
    assert.equal(await page.locator('section').textContent().then(s=>s?.includes('b'.repeat(64))),false);
  } finally {await browser.close();}
});
