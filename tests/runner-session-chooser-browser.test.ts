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
