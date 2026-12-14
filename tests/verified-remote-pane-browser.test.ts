// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>
import assert from 'node:assert/strict';
import test from 'node:test';
import {build} from 'esbuild';
import {chromium} from 'playwright-core';
import {chromiumLaunchOptions} from './helpers/browser-launch.ts';

const chrome = process.env.MESH_CHROMIUM ?? '';
const skip = !chrome && !process.env.MESH_REQUIRE_BROWSER ? 'MESH_CHROMIUM not set' : false;

test('verified remote output pane stays scoped and read-only on desktop and phone', {skip}, async () => {
  const bundle = await build({entryPoints: ['static/verified-remote-pane.ts'], bundle: true, write: false,
    format: 'iife', globalName: 'RemotePane', target: 'es2022'});
  const browser = await chromium.launch(chromiumLaunchOptions(chrome, ['--no-sandbox']));
  try {
    for (const width of [1360, 390]) {
      const page = await browser.newPage({viewport: {width, height: 844}, isMobile: width === 390,
        hasTouch: width === 390});
      try {
        await page.route('http://localhost:3000/', route => route.fulfill({status: 200,
          contentType: 'text/html', body: '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><div id="view"></div>'}));
        await page.goto('http://localhost:3000/');
        await page.addStyleTag({path: 'static/vendor/xterm.css'});
        await page.addStyleTag({path: 'static/style.css'});
        await page.addScriptTag({path: 'static/vendor/xterm.min.js'});
        await page.addScriptTag({content: bundle.outputFiles[0]!.text});
        const result = await page.evaluate(async () => {
          const api = (window as any).RemotePane;
          const host = document.querySelector<HTMLElement>('#view')!;
          const t = (key: string) => ({'account.remoteOutput': 'Remote session',
            'account.remoteReplaying': 'Loading session output…',
            'account.remoteLive': 'Showing live output',
            'account.remoteDisconnected': 'Runner connection closed',
            'account.remoteReadOnly': 'Read-only connection. Messages, files and other session actions are unavailable here.',
            'account.remoteDisconnect': 'Disconnect'} as Record<string, string>)[key] ?? key;
          const pane = api.mountVerifiedRemotePane(host, t);
          const hiddenInitially = host.hidden;
          let closes = 0, terminalRequests = 0;
          const paired = {state: 'pairing_verified', selection: {registrationId: 'reg-a', runnerId: 'runner-a'},
            connection: {session: {name: 'shell', created: 42}, close() { closes++; },
              transport: {openTerminal(spec: any, events: any) {
                terminalRequests++;
                if (spec.name !== 'shell' || spec.created !== 42 || spec.mode !== 'output-only')
                  throw new Error('terminal_scope_invalid');
                queueMicrotask(() => {
                  events.opened();
                  events.frame(new TextEncoder().encode('hello from runner').buffer);
                  events.frame('{"t":"history_end"}');
                });
                return {state: 'open', close() {}};
              }}}};
          let foreignRejected = false;
          try { pane.attach(paired, {registrationId: 'reg-b', runnerId: 'runner-a'}); }
          catch { foreignRejected = true; }
          const realTerminal = (window as any).Terminal;
          let constructorRejected = false, constructorCloses = 0;
          (window as any).Terminal = class { constructor() { throw new Error('terminal_failed'); } };
          try { pane.attach({...paired, connection: {...paired.connection,
            close() { constructorCloses++; }}}, {registrationId: 'reg-a', runnerId: 'runner-a'}); }
          catch { constructorRejected = true; }
          (window as any).Terminal = realTerminal;
          const realObserver = window.ResizeObserver;
          let observerRejected = false, observerCloses = 0, terminalDisposes = 0;
          (window as any).Terminal = class { dispose() { terminalDisposes++; } };
          (window as any).ResizeObserver = class { constructor() { throw new Error('observer_failed'); } };
          try { pane.attach({...paired, connection: {...paired.connection,
            close() { observerCloses++; }}}, {registrationId: 'reg-a', runnerId: 'runner-a'}); }
          catch { observerRejected = true; }
          (window as any).Terminal = realTerminal;
          (window as any).ResizeObserver = realObserver;
          pane.attach(paired, {registrationId: 'reg-a', runnerId: 'runner-a'});
          await new Promise(resolve => setTimeout(resolve, 50));
          const live = host.querySelector('.remote-pane-status')?.textContent;
          const unsupported = host.querySelector('.remote-pane-unsupported')?.textContent;
          const terminal = host.querySelector('.xterm') !== null;
          const overflow = document.documentElement.scrollWidth > document.documentElement.clientWidth;
          (window as any).__remotePaneCloses = () => closes;
          return {hiddenInitially, foreignRejected, constructorRejected, constructorCloses,
            observerRejected, observerCloses, terminalDisposes,
            live, unsupported, terminal, overflow, terminalRequests};
        });
        assert.deepEqual(result, {hiddenInitially: true, foreignRejected: true,
          constructorRejected: true, constructorCloses: 1,
          observerRejected: true, observerCloses: 1, terminalDisposes: 1,
          live: 'Showing live output',
          unsupported: 'Read-only connection. Messages, files and other session actions are unavailable here.',
          terminal: true, overflow: false, terminalRequests: 1});
        await page.locator('#view').screenshot({path: `/tmp/mesh-remote-pane-${width}.png`});
        await page.getByRole('button', {name: 'Disconnect'}).click();
        assert.equal(await page.locator('#view').isHidden(), true);
        assert.equal(await page.evaluate(() => (window as any).__remotePaneCloses()), 1);
      } finally { await page.close(); }
    }
  } finally { await browser.close(); }
});
