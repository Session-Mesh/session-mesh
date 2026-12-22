// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import path from 'node:path';
import {test} from 'node:test';
import {chromium, type Page, type Route} from 'playwright-core';
import {chromiumLaunchOptions} from './helpers/browser-launch.ts';
import {openMobileActions} from './browser-fixtures/mobile-navigation.ts';

const chromiumPath = process.env.MESH_CHROMIUM || '';
const skip = !chromiumPath && !process.env.MESH_REQUIRE_BROWSER ? 'set MESH_CHROMIUM to exercise browser renewal' : false;
const staticDir = path.resolve(import.meta.dirname, '../static');
const origin = 'https://mesh.test';
const api = '/api/forge-watch/credentials';
const config = '/api/forge-watch/configuration';
const forges = '#dlg-config .config-nav-button[data-section-id=forges]';
const panel = '#forge-watch-credentials-panel';
type CredentialFixture = {host: string; account: string | null; revision: string; automaticWatch: boolean;
  gitlab: {available: boolean; active: boolean; expiresAt: string | null; selfRotate: boolean; dueReminder: string | null} | null};
function fixtureConfiguration(credentials: {host: string; account?: string; revision: string}[]) {
  return {hosts: ['github.com', 'gitlab.com'], accounts: credentials.map((row): CredentialFixture => ({...row, account: row.account ?? null,
    automaticWatch: false, gitlab: row.host === 'gitlab.com' ? {available: true, active: true, expiresAt: null, selfRotate: true, dueReminder: null} : null})), defaults: [], projects: []};
}
const fixtureToken = 'github_pat_fixture_new';

const customEntry = `
globalThis.MeshUI.start({
  storagePrefix: 'fixture-adapter',
  transport: {
    version: 1, capabilities: {documents: 'unsupported', push: false}, open: async () => {},
    request: async (target) => new Response(JSON.stringify(target === '/api/sessions' ? {mesh: [], external: [], home: '/tmp'} : {}), {headers: {'Content-Type': 'application/json'}}),
    openTerminal: () => { throw new Error('unexpected-terminal'); }, onUnavailable: () => () => {}, dispose: () => {},
  },
});
`;

async function servePage(page: Page, credentials: (route: Route) => Promise<void>, custom = false) {
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    assert.equal(url.origin, origin);
    if (url.pathname === config || url.pathname === api + '/renew' || url.pathname === api + '/replace' || url.pathname.startsWith('/api/forge-watch/accounts') || url.pathname === '/api/forge-watch/projects/account') {
      assert.equal(url.search, '');
      return credentials(route);
    }
    if (url.pathname === '/api/config') return route.fulfill({json: {}});
    if (url.pathname === '/api/sessions') return route.fulfill({json: {mesh: [], external: [], home: '/tmp'}});
    if (custom && url.pathname === '/static/local-entry.js') {
      return route.fulfill({contentType: 'text/javascript', body: customEntry});
    }
    const filename = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/static\//, '');
    const file = path.resolve(staticDir, filename);
    if (file.startsWith(staticDir + path.sep)) {
      const body = await readFile(file).catch(() => undefined);
      if (body) return route.fulfill({path: file, body});
    }
    return route.fulfill({status: 404});
  });
  await page.goto(origin);
}

async function openRenewal(page: Page) {
  await page.locator('#btn-config').click();
  await page.locator(forges).click();
  return page.locator(panel);
}

test('renews exact hosted credentials and keeps GitHub token input transient', {skip, timeout: 30_000}, async () => {
  const browser = await chromium.launch(chromiumLaunchOptions(chromiumPath, ['--no-sandbox']));
  try {
    const page = await browser.newPage({locale: 'en-US', serviceWorkers: 'block'});
    const github = {host: 'github.com', account: 'work', revision: 'a'.repeat(64)};
    const gitlab = {host: 'gitlab.com', account: 'team', revision: 'b'.repeat(64)};
    let namedRevision = github.revision;
    const bodies: unknown[] = [];
    const consoleText: string[] = [];
    page.on('console', message => consoleText.push(message.text()));
    const reads: string[] = [];
    let rotationArrival: () => void;
    const rotating = new Promise<void>(resolve => { rotationArrival = resolve; });
    let finishRotation: () => void;
    const release = new Promise<void>(resolve => { finishRotation = resolve; });
    await servePage(page, async route => {
      if (route.request().method() === 'GET') {
        reads.push(route.request().url());
        return route.fulfill({json: fixtureConfiguration([
          {host: 'github.com', revision: 'c'.repeat(64)},
          {...github, revision: namedRevision}, gitlab, {host: 'forge.invalid', revision: 'self-hosted'},
        ])});
      }
      assert.equal(route.request().method(), 'POST');
      assert.equal(route.request().headers()['content-type'], 'application/json');
      assert.equal(route.request().headers().origin, origin);
      const body = route.request().postDataJSON();
      bodies.push(body);
      if (body.host === 'gitlab.com') {
        rotationArrival!();
        await release;
        return route.abort();
      }
      if (!body.account) return route.fulfill({status: 422, json: {error: 'github_token_rejected', message: fixtureToken}});
      if (body.revision !== namedRevision) return route.fulfill({status: 409, json: {error: 'credential_changed'}});
      namedRevision = 'd'.repeat(64);
      return route.fulfill({json: {ok: true}});
    });

    assert.deepEqual(reads, []);
    const dialog = await openRenewal(page);
    const named = dialog.getByRole('button', {name: 'Replace token · github.com · Account work'});
    const unnamed = dialog.getByRole('button', {name: 'Replace token · github.com · Implicit account'});
    const input = dialog.getByLabel('New token', {exact: true});
    await named.click();
    assert.equal(await dialog.getByRole('heading', {name: /forge.invalid/}).count(), 0);
    const create = dialog.getByRole('link', {name: 'Create a GitHub token'});
    const link = new URL((await create.getAttribute('href'))!);
    assert.equal(link.origin, 'https://github.com');
    assert.equal(link.pathname, '/settings/personal-access-tokens/new');
    assert.equal(link.searchParams.get('expires_in'), '90');
    assert.equal(link.searchParams.get('pull_requests'), 'read');
    assert.equal(link.searchParams.get('actions'), 'read');
    assert.equal(await create.getAttribute('rel'), 'noopener noreferrer');
    assert.equal(await create.getAttribute('target'), '_blank');
    assert.equal(await input.getAttribute('type'), 'password');

    await input.fill(fixtureToken);
    await unnamed.click();
    assert.equal(await input.inputValue(), '');
    await input.fill(fixtureToken);
    const closedInput = await input.elementHandle();
    await page.keyboard.press('Escape');
    await dialog.waitFor({state: 'hidden'});
    assert.equal(await closedInput!.evaluate(node => (node as HTMLInputElement).value), '');
    assert.deepEqual(bodies, []);

    await openRenewal(page);
    await named.click();
    await input.fill(fixtureToken);
    assert.ok(!(await page.content()).includes(fixtureToken));
    await dialog.getByRole('button', {name: 'Save token', exact: true}).click();
    await dialog.getByText('Credential renewed.', {exact: true}).waitFor();
    assert.deepEqual(bodies, [{...github, token: fixtureToken}]);
    assert.equal(reads.length, 3, 'successful renewal refreshes the revision');
    assert.equal(await input.inputValue(), '');
    assert.ok(!(await page.content()).includes(fixtureToken));
    const storage = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage, document.cookie, location.href]));
    assert.ok(!storage.includes(fixtureToken));
    assert.ok(consoleText.every(message => !message.includes(fixtureToken)));

    await unnamed.click();
    await input.fill(fixtureToken);
    await dialog.getByRole('button', {name: 'Save token', exact: true}).click();
    await dialog.getByText('GitHub rejected the new token.', {exact: true}).waitFor();
    const defaultRenewal = {host: 'github.com', revision: 'c'.repeat(64), token: fixtureToken};
    assert.deepEqual(bodies, [{...github, token: fixtureToken}, defaultRenewal]);
    assert.ok(!(await page.content()).includes(fixtureToken));

    namedRevision = 'e'.repeat(64);
    await named.click();
    await input.fill(fixtureToken);
    await dialog.getByRole('button', {name: 'Save token', exact: true}).click();
    const stale = dialog.getByText('This credential changed. Close and reopen the panel to reload it.', {exact: true});
    await stale.waitFor();
    assert.ok(await named.isDisabled(), 'a rejected revision cannot be submitted again');
    assert.ok(await unnamed.isEnabled(), 'other accounts remain available');
    assert.deepEqual(bodies.at(-1), {...github, revision: 'd'.repeat(64), token: fixtureToken});
    await page.locator('#dlg-config button[data-close-dialog]').click();
    await openRenewal(page);
    await named.waitFor();
    assert.equal(await stale.count(), 0);
    assert.equal(await dialog.getByText('Credential renewed.', {exact: true}).count(), 0);
    await named.click();
    await input.fill(fixtureToken);
    await dialog.getByRole('button', {name: 'Save token', exact: true}).click();
    await dialog.getByText('Credential renewed.', {exact: true}).waitFor();
    assert.deepEqual(bodies.at(-1), {...github, revision: 'e'.repeat(64), token: fixtureToken});

    const rotate = dialog.getByRole('button', {name: 'Rotate token · gitlab.com · Account team'});
    assert.match(await dialog.locator('#' + await rotate.getAttribute('aria-describedby')).innerText(), /revokes.*immediately.*other tool.*90 days/);
    await rotate.click();
    await rotating;
    assert.ok(await rotate.isDisabled());
    await rotate.evaluate(element => (element as HTMLButtonElement).click());
    finishRotation!();
    await dialog.getByText(/token may already be revoked/).waitFor();
    assert.ok(await rotate.isDisabled());
    assert.equal(bodies.length, 5);
    assert.deepEqual(bodies.at(-1), gitlab);
    await page.locator('#dlg-config button[data-close-dialog]').click();
    await openRenewal(page);
    await rotate.waitFor();
    assert.ok(await rotate.isDisabled(), 'closing the panel does not permit a second ambiguous rotation');
    await named.click();
    await input.fill(fixtureToken);
    const suspendedInput = await input.elementHandle();
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', {persisted: false})));
    await dialog.waitFor({state: 'hidden'});
    assert.equal(await suspendedInput!.evaluate(node => (node as HTMLInputElement).value), '');
  } finally { await browser.close(); }
});

test('French mobile configuration handles missing routes and hides renewal on custom transports', {skip, timeout: 30_000}, async () => {
  const browser = await chromium.launch(chromiumLaunchOptions(chromiumPath, ['--no-sandbox']));
  try {
    const mobile = await browser.newPage({locale: 'fr-FR', serviceWorkers: 'block', isMobile: true, hasTouch: true, viewport: {width: 390, height: 780}});
    let status = 404;
    await servePage(mobile, route => route.fulfill({status}));
    await openMobileActions(mobile);
    await mobile.locator('[data-mobile-action="btn-config"]').click();
    const entry = mobile.locator(forges);
    await entry.click();
    const dialog = mobile.locator(panel);
    await dialog.getByText('Impossible de charger les identifiants de suivi de forge.').waitFor();
    assert.equal(await dialog.locator('.forge-credential').count(), 0);
    await mobile.locator('#dlg-config .config-back').click();
    status = 500;
    await entry.click();
    await dialog.getByText('Impossible de charger les identifiants de suivi de forge.').waitFor();

    const custom = await browser.newPage({locale: 'en-US', serviceWorkers: 'block'});
    await servePage(custom, async () => assert.fail('custom transport reached owner renewal'), true);
    await custom.locator('#btn-config').click();
    await custom.locator('#dlg-config').waitFor();
    await custom.locator('#dlg-config .config-shell').waitFor();
    assert.equal(await custom.locator(forges).count(), 0);
    assert.equal(await custom.locator(panel).count(), 0);
  } finally { await browser.close(); }
});

test('a failed refresh preserves confirmed rotation but an initial failure does not imply success', {skip}, async () => {
  const browser = await chromium.launch(chromiumLaunchOptions(chromiumPath, ['--no-sandbox']));
  try {
    const page = await browser.newPage({locale: 'en-US', serviceWorkers: 'block'});
    let rotated = false;
    await servePage(page, async route => {
      if (route.request().method() === 'POST') {
        assert.equal(rotated, false);
        rotated = true;
        return route.fulfill({json: {ok: true}});
      }
      if (rotated) return route.fulfill({status: 503, json: {}});
      return route.fulfill({json: fixtureConfiguration([{host: 'gitlab.com', revision: 'a'.repeat(64)}])});
    });
    const dialog = await openRenewal(page);
    const status = dialog.locator('#forge-watch-credentials-status');
    const failure = 'Could not load forge watch credentials.';
    await dialog.getByRole('button', {name: /Rotate token/}).click();
    await dialog.getByText(failure, {exact: false}).waitFor();
    assert.equal(await status.innerText(), 'Credential renewed. ' + failure);
    await page.locator('#dlg-config button[data-close-dialog]').click();
    await openRenewal(page);
    await dialog.getByText(failure, {exact: true}).waitFor();
    assert.equal(await status.innerText(), failure);
  } finally { await browser.close(); }
});

test('uncertain credential writes keep provider-specific recovery state', {skip, timeout: 30_000}, async () => {
  const browser = await chromium.launch(chromiumLaunchOptions(chromiumPath, ['--no-sandbox']));
  try {
    const page = await browser.newPage({locale: 'en-US', serviceWorkers: 'block'});
    const github = {host: 'github.com', account: 'work', revision: 'a'.repeat(64)};
    const gitlab = {host: 'gitlab.com', account: 'team', revision: 'b'.repeat(64)};
    const bodies: unknown[] = [];
    let githubRevision = github.revision;
    await servePage(page, async route => {
      if (route.request().method() === 'GET') {
        return route.fulfill({json: fixtureConfiguration([{...github, revision: githubRevision}, gitlab])});
      }
      bodies.push(route.request().postDataJSON());
      return route.fulfill({status: 503, json: {error: 'credential_durability_unknown'}});
    });

    const dialog = await openRenewal(page);
    const replace = dialog.getByRole('button', {name: 'Replace token · github.com · Account work'});
    const rotate = dialog.getByRole('button', {name: 'Rotate token · gitlab.com · Account team'});
    const githubWarning = dialog.getByText('The replacement is visible now, but Mesh could not confirm it will survive a restart. Check the configured credential file, then reopen this panel to reload it.', {exact: true});
    const gitlabWarning = dialog.getByText('The replacement is visible now, but Mesh could not confirm it will survive a restart. Check the configured credential file and the recovery marker before rotating again.', {exact: true});
    const reopen = async () => {
      await page.locator('#dlg-config button[data-close-dialog]').click();
      await openRenewal(page);
      await replace.waitFor();
    };
    await replace.click();
    const input = dialog.getByLabel('New token', {exact: true});
    await input.fill(fixtureToken);
    await dialog.getByRole('button', {name: 'Save token', exact: true}).click();
    await githubWarning.waitFor();
    assert.ok(await replace.isDisabled());
    assert.ok(await rotate.isEnabled());

    await rotate.click();
    await gitlabWarning.waitFor();
    assert.ok(await rotate.isDisabled());
    githubRevision = 'c'.repeat(64);
    await reopen();
    assert.ok(await replace.isEnabled(), 'a different GitHub revision can be replaced');
    assert.equal(await githubWarning.count(), 0);
    await gitlabWarning.waitFor();
    assert.ok(await rotate.isDisabled(), 'uncertain GitLab rotation remains blocked after reopening');
    assert.equal(await dialog.getByText('Credential renewed.', {exact: true}).count(), 0);
    assert.deepEqual(bodies, [{...github, token: fixtureToken}, gitlab]);
    assert.ok(!(await page.content()).includes(fixtureToken));
  } finally { await browser.close(); }
});

test('a late rejection blocks only the submitted revision after reopening', {skip, timeout: 30_000}, async () => {
  const browser = await chromium.launch(chromiumLaunchOptions(chromiumPath, ['--no-sandbox']));
  try {
    const page = await browser.newPage({locale: 'en-US', serviceWorkers: 'block'});
    const selected = {host: 'github.com', account: 'work', revision: 'a'.repeat(64)};
    const other = {host: 'github.com', revision: selected.revision};
    let revision = selected.revision, posts = 0;
    const attempts = Array.from({length: 2}, () => ({
      received: Promise.withResolvers<string>(), release: Promise.withResolvers<void>(),
    }));
    await servePage(page, async route => {
      if (route.request().method() === 'GET') {
        return route.fulfill({json: fixtureConfiguration([{...selected, revision}, other])});
      }
      const {received, release} = attempts[posts++];
      received.resolve(route.request().postDataJSON().revision);
      await release.promise;
      return route.fulfill({status: 409, json: {error: 'credential_changed'}});
    });
    const dialog = await openRenewal(page);
    const named = dialog.getByRole('button', {name: 'Replace token · github.com · Account work'});
    const defaultAccount = dialog.getByRole('button', {name: 'Replace token · github.com · Implicit account'});
    const stale = dialog.getByText('This credential changed. Close and reopen the panel to reload it.', {exact: true});
    const submit = async () => {
      await named.click();
      await dialog.getByLabel('New token', {exact: true}).fill(fixtureToken);
      await dialog.getByRole('button', {name: 'Save token', exact: true}).click();
    };
    const reopen = async () => {
      await page.locator('#dlg-config button[data-close-dialog]').click();
      await openRenewal(page);
      await named.waitFor();
    };

    await submit();
    assert.equal(await attempts[0].received.promise, selected.revision);
    await reopen();
    attempts[0].release.resolve();
    await stale.waitFor();
    assert.ok(await named.isDisabled());
    assert.ok(await defaultAccount.isEnabled(), 'the same revision on another account remains usable');
    await reopen();
    await stale.waitFor();
    assert.ok(await named.isDisabled(), 'the rejected revision stays disabled in subsequent views');
    assert.equal(posts, 1);

    const next = 'b'.repeat(64);
    revision = next;
    await reopen();
    assert.ok(await named.isEnabled());
    assert.equal(await stale.count(), 0);
    await submit();
    assert.equal(await attempts[1].received.promise, next);
    revision = 'c'.repeat(64);
    await reopen();
    assert.ok(await named.isDisabled(), 'the pending request still protects the fresh listing');
    attempts[1].release.resolve();
    await named.and(page.locator('button:enabled')).waitFor();
    assert.equal(await stale.count(), 0, 'a late rejection does not invalidate a newer revision');
    assert.equal(posts, 2);
  } finally { await browser.close(); }
});

test('a shared GitLab token can be corrected while failed marker cleanup blocks another rotation', {skip, timeout: 30_000}, async () => {
  const browser = await chromium.launch(chromiumLaunchOptions(chromiumPath, ['--no-sandbox']));
  try {
    const page = await browser.newPage({locale: 'en-US', serviceWorkers: 'block'});
    const selected = {host: 'gitlab.com', account: 'work', revision: 'a'.repeat(64)};
    const other = {host: 'gitlab.com', account: 'team', revision: 'b'.repeat(64)};
    const bodies: unknown[] = [];
    let revision = selected.revision;
    await servePage(page, async route => {
      if (route.request().method() === 'GET') {
        return route.fulfill({json: fixtureConfiguration([{...selected, revision}, other])});
      }
      const body = route.request().postDataJSON();
      bodies.push(body);
      if (body.revision === selected.revision) {
        return route.fulfill({status: 409, json: {error: 'gitlab_shared_credential'}});
      }
      revision = 'd'.repeat(64);
      return route.fulfill({status: 503, json: {error: 'gitlab_marker_cleanup_required'}});
    });
    const dialog = await openRenewal(page);
    const rotation = dialog.getByRole('button', {name: 'Rotate token · gitlab.com · Account work'});
    const otherRotation = dialog.getByRole('button', {name: 'Rotate token · gitlab.com · Account team'});
    const shared = dialog.getByText('Another configured account uses this GitLab token. Configure a separate token for each account, then reopen this panel before rotating.', {exact: true});
    const cleanup = dialog.getByText('The replacement is installed. Check and clear the GitLab recovery marker, then reload this page before attempting another rotation.', {exact: true});
    const reopen = async () => {
      await page.locator('#dlg-config button[data-close-dialog]').click();
      await openRenewal(page);
      await rotation.waitFor();
    };

    await rotation.click();
    await shared.waitFor();
    assert.ok(await rotation.isEnabled(), 'shared tokens do not set a persistent recovery lock');
    assert.ok(await otherRotation.isEnabled());
    const separate = 'c'.repeat(64);
    revision = separate;
    await reopen();
    assert.equal(await shared.count(), 0);
    await rotation.click();
    await cleanup.waitFor();
    assert.ok(await rotation.isDisabled());
    assert.ok(await otherRotation.isEnabled());
    await reopen();
    await cleanup.waitFor();
    assert.ok(await rotation.isDisabled(), 'marker cleanup gates even a newly listed revision');
    assert.ok(await otherRotation.isEnabled());
    assert.deepEqual(bodies, [selected, {...selected, revision: separate}]);
  } finally { await browser.close(); }
});

test('a reload after GitLab marker unlink requires an explicit rotation of the new revision', {skip, timeout: 30_000}, async () => {
  const browser = await chromium.launch(chromiumLaunchOptions(chromiumPath, ['--no-sandbox']));
  try {
    const page = await browser.newPage({locale: 'en-US', serviceWorkers: 'block'});
    const original = {host: 'gitlab.com', account: 'work', revision: 'a'.repeat(64)};
    const installed = {...original, revision: 'b'.repeat(64)};
    const renewed = {...original, revision: 'c'.repeat(64)};
    const requests: {method: string; credential: unknown}[] = [];
    let credential = original;
    await servePage(page, async route => {
      const method = route.request().method();
      if (method === 'GET') {
        requests.push({method, credential});
        return route.fulfill({json: fixtureConfiguration([credential])});
      }
      assert.equal(method, 'POST');
      const body = route.request().postDataJSON();
      assert.deepEqual(body, credential);
      requests.push({method, credential: body});
      if (credential === original) {
        // The token is installed and unlink succeeded. Only the cleanup directory sync failed.
        credential = installed;
        return route.fulfill({status: 503, json: {error: 'gitlab_marker_cleanup_required'}});
      }
      assert.equal(credential, installed, 'only one explicit retry is expected');
      credential = renewed;
      return route.fulfill({json: {ok: true}});
    });

    const dialog = await openRenewal(page);
    const rotate = dialog.getByRole('button', {name: 'Rotate token · gitlab.com · Account work'});
    await rotate.click();
    await dialog.getByText(/^The replacement is installed\./).waitFor();
    assert.ok(await rotate.isDisabled(), 'the same document still blocks another rotation');
    assert.deepEqual(requests, [{method: 'GET', credential: original}, {method: 'POST', credential: original}]);

    await page.reload();
    await openRenewal(page);
    await rotate.and(page.locator('button:enabled')).waitFor();
    assert.deepEqual(requests.slice(2), [{method: 'GET', credential: installed}]);

    await rotate.click();
    await dialog.getByText('Credential renewed.', {exact: true}).waitFor();
    assert.deepEqual(requests.slice(2), [
      {method: 'GET', credential: installed}, {method: 'POST', credential: installed},
      {method: 'GET', credential: renewed},
    ]);
  } finally { await browser.close(); }
});

test('provider-specific errors are read only for their own forge', {skip, timeout: 30_000}, async () => {
  const browser = await chromium.launch(chromiumLaunchOptions(chromiumPath, ['--no-sandbox']));
  try {
    const page = await browser.newPage({locale: 'en-US', serviceWorkers: 'block'});
    const github = {host: 'github.com', revision: 'a'.repeat(64)};
    const gitlab = {host: 'gitlab.com', revision: 'b'.repeat(64)};
    await servePage(page, async route => {
      if (route.request().method() === 'GET') {
        return route.fulfill({json: fixtureConfiguration([github, gitlab])});
      }
      const {host} = route.request().postDataJSON();
      const error = host === 'github.com' ? 'gitlab_marker_cleanup_required' : 'github_token_rejected';
      return route.fulfill({status: 503, json: {error}});
    });
    const dialog = await openRenewal(page);
    const replace = dialog.getByRole('button', {name: 'Replace token · github.com · Implicit account'});
    const rotate = dialog.getByRole('button', {name: 'Rotate token · gitlab.com · Implicit account'});
    await replace.click();
    await dialog.getByLabel('New token', {exact: true}).fill(fixtureToken);
    await dialog.getByRole('button', {name: 'Save token', exact: true}).click();
    await dialog.getByText('Could not confirm renewal.', {exact: true}).waitFor();
    assert.ok(await replace.isEnabled());
    assert.equal(await dialog.getByText(/The replacement is installed/).count(), 0);
    await rotate.click();
    await dialog.getByText(/The old GitLab token may already be revoked/).waitFor();
    assert.ok(await rotate.isDisabled());
    assert.equal(await dialog.getByText('GitHub rejected the new token.', {exact: true}).count(), 0);
  } finally { await browser.close(); }
});

test('configuration manages multiple accounts, defaults, project selection and manual GitLab replacement', {skip, timeout: 30_000}, async () => {
  const browser = await chromium.launch(chromiumLaunchOptions(chromiumPath, ['--no-sandbox']));
  try {
    const page = await browser.newPage({locale: 'en-US', serviceWorkers: 'block', viewport: {width: 1200, height: 900}});
    page.setDefaultTimeout(5000);
    const initial = fixtureConfiguration([
      {host: 'github.com', revision: 'a'.repeat(64)},
      {host: 'github.com', account: 'work', revision: 'b'.repeat(64)},
      {host: 'github.com', account: 'audit', revision: 'c'.repeat(64)},
      {host: 'gitlab.com', account: 'work', revision: 'd'.repeat(64)},
      {host: 'gitlab.com', account: 'team', revision: 'e'.repeat(64)},
    ]);
    const state = {...initial,
      defaults: [{host: 'github.com', account: 'work'}, {host: 'gitlab.com', account: 'team'}],
      projects: [{id: 'p-42', title: 'Project 42', host: 'github.com', selection: {mode: 'inherit'} as {mode: string; account?: string | null}}],
    };
    state.accounts[3]!.gitlab = {available: true, active: true, selfRotate: false, expiresAt: '2027-01-20', dueReminder: '7d'};
    const writes: unknown[] = [];
    const messages: string[] = [];
    page.on('console', message => messages.push(message.text()));
    await servePage(page, async route => {
      if (route.request().method() === 'GET') return route.fulfill({json: state});
      const target = new URL(route.request().url()).pathname;
      const payload = route.request().postDataJSON(); writes.push({target, payload});
      assert.equal(route.request().headers().origin, origin);
      assert.equal(route.request().headers()['content-type'], 'application/json');
      if (target.endsWith('/accounts/default')) state.defaults.find(item => item.host === payload.host)!.account = payload.account;
      else if (target.endsWith('/accounts/policy')) state.accounts.find(item => item.host === payload.host && item.account === payload.account)!.automaticWatch = payload.automatic;
      else if (target.endsWith('/projects/account')) state.projects[0]!.selection = payload.selection;
      else if (target.endsWith('/accounts')) state.accounts.push({host: payload.host, account: payload.account,
        revision: 'f'.repeat(64), automaticWatch: false, gitlab: null});
      else if (target.endsWith('/credentials/replace')) {
        const account = state.accounts.find(item => item.host === payload.host && item.account === payload.account)!;
        account.revision = '1'.repeat(64);
        account.gitlab = {available: true, active: true, expiresAt: '2027-04-20', selfRotate: false, dueReminder: null};
      } else assert.fail(target);
      return route.fulfill({json: {ok: true}});
    });
    const accounts = await openRenewal(page);
    await accounts.getByText('Expires on 2027-01-20 at midnight UTC').waitFor();
    assert.equal(await accounts.locator('.forge-credential').count(), 5);
    assert.equal(await accounts.getByText(/Expiry reminder due: 7 days/).count(), 1);
    const defaults = accounts.getByLabel('Default account for github.com', {exact: true});
    const project = page.getByLabel('Forge account for Project 42');
    assert.equal(await project.locator('option:checked').innerText(), 'Inherit default (Account work)');
    await project.selectOption({label: 'Implicit account'});
    await accounts.getByText('Configuration saved.').waitFor();
    assert.equal(await page.evaluate(() => (document.activeElement as HTMLElement)?.dataset.forgeAction), 'project');
    await defaults.selectOption({label: 'Account audit'});
    await accounts.getByText('Configuration saved.').waitFor();
    assert.equal(await project.locator('option:checked').innerText(), 'Implicit account');
    await project.selectOption('inherit');
    await accounts.getByText('Configuration saved.').waitFor();
    assert.equal(await project.locator('option:checked').innerText(), 'Inherit default (Account audit)');
    const policy = accounts.getByRole('checkbox', {name: 'Follow new watch requests automatically for github.com · Account work'});
    await policy.check();
    await accounts.getByText('Configuration saved.').waitFor();
    assert.ok(await policy.isChecked());

    const replace = accounts.getByRole('button', {name: 'Replace token · gitlab.com · Account work'});
    await replace.click();
    await accounts.getByLabel('New token', {exact: true}).fill(fixtureToken);
    await accounts.getByRole('button', {name: 'Save token', exact: true}).click();
    await accounts.getByText('Expires on 2027-04-20 at midnight UTC').waitFor();
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), await replace.getAttribute('aria-label'));
    assert.equal(await accounts.getByText(/Expiry reminder due/).count(), 0);
    assert.deepEqual(writes.at(-1), {target: api + '/replace', payload: {host: 'gitlab.com', account: 'work', revision: 'd'.repeat(64), token: fixtureToken}});

    await accounts.getByRole('button', {name: 'Add account'}).click();
    await accounts.getByLabel('Forge host', {exact: true}).selectOption('github.com');
    await accounts.getByLabel(/Account alias/).fill('personal');
    await accounts.getByLabel('New token', {exact: true}).fill(fixtureToken);
    await accounts.getByRole('button', {name: 'Save token', exact: true}).click();
    await accounts.getByText('Account added.', {exact: true}).waitFor();
    assert.equal(await accounts.locator('.forge-credential').count(), 6);
    assert.equal(await accounts.getByLabel(/Account alias/).isVisible(), false);
    assert.deepEqual(writes.at(-1), {target: '/api/forge-watch/accounts', payload: {host: 'github.com', account: 'personal', token: fixtureToken}});
    assert.equal(await accounts.getByLabel('New token', {exact: true}).inputValue(), '');
    assert.ok(!(await page.content()).includes(fixtureToken));
    assert.ok(messages.every(message => !message.includes(fixtureToken)));
    for (const width of [390, 320]) {
      await page.setViewportSize({width, height: 780});
      const fits = await page.locator('#dlg-config').evaluate(el => el.scrollWidth <= el.clientWidth && document.documentElement.scrollWidth <= innerWidth);
      assert.ok(fits, `configuration fits at ${width}px`);
      assert.ok((await replace.boundingBox())!.height >= 44);
    }
  } finally { await browser.close(); }
});

test('forge sections and watch policy controls remain compact in English and French', {skip, timeout: 30_000}, async () => {
  const browser = await chromium.launch(chromiumLaunchOptions(chromiumPath, ['--no-sandbox']));
  try {
    const state = fixtureConfiguration([
      {host: 'github.com', revision: 'a'.repeat(64)},
      {host: 'github.com', account: 'work', revision: 'b'.repeat(64)},
      {host: 'gitlab.com', account: 'research', revision: 'c'.repeat(64)},
      {host: 'gitlab.com', account: 'personal', revision: 'd'.repeat(64)},
    ]);
    state.accounts[1]!.automaticWatch = true;
    state.accounts[2]!.gitlab = {available: true, active: true, expiresAt: '2027-01-20', selfRotate: false, dueReminder: '7d'};
    const data = {...state, defaults: [{host: 'github.com', account: 'work'}, {host: 'gitlab.com', account: 'research'}],
      projects: [{id: 'p-42', title: 'Project 42', host: 'github.com', selection: {mode: 'inherit'}},
        {id: 'p-43', title: 'Research and documentation', host: 'gitlab.com', selection: {mode: 'account', account: 'personal'}}]};
    for (const locale of ['en-US', 'fr-FR']) {
      for (const width of [1098, 390]) {
        const mobile = width === 390;
        const page = await browser.newPage({locale, viewport: {width, height: mobile ? 780 : 759},
          isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block'});
        try {
          await servePage(page, route => route.fulfill({json: data}));
          if (mobile) {
            await openMobileActions(page);
            await page.locator('[data-mobile-action="btn-config"]').click();
            await page.locator(forges).click();
          } else await openRenewal(page);
          await page.locator('.forge-credential').last().waitFor();
          await page.locator('.forge-project').last().waitFor();
          const sections = await page.locator('.forge-config').evaluateAll(cards => cards.map(card => {
            const rect = card.getBoundingClientRect();
            return {left: rect.left, width: rect.width, top: rect.top, bottom: rect.bottom};
          }));
          assert.equal(sections.length, 2);
          assert.equal(sections[0]!.left, sections[1]!.left, `${locale} ${width}: sections align`);
          assert.equal(sections[0]!.width, sections[1]!.width, `${locale} ${width}: sections share the full width`);
          assert.ok(sections[1]!.top >= sections[0]!.bottom, `${locale} ${width}: sections stack`);
          const policies = page.locator('.forge-policy');
          assert.equal(await policies.count(), 4);
          for (const policy of await policies.all()) {
            const measured = await policy.evaluate(label => {
              const input = label.querySelector('input')!.getBoundingClientRect();
              const span = label.querySelector('span')!;
              const text = span.getBoundingClientRect();
              const row = label.closest('.forge-credential')!.getBoundingClientRect();
              return {checkboxWidth: input.width, gap: text.left - input.right, textWidth: text.width,
                lines: text.height / parseFloat(getComputedStyle(span).lineHeight), inside: text.right <= row.right};
            });
            assert.equal(measured.checkboxWidth, 18);
            assert.ok(measured.gap >= 0 && measured.gap <= 12, `${locale} ${width}: policy text next to checkbox`);
            assert.ok(measured.textWidth >= 120 && measured.lines <= 4 && measured.inside, `${locale} ${width}: readable policy label`);
          }
          const fits = await page.locator('.forge-credential, .forge-project, .forge-default').evaluateAll(rows =>
            rows.every(row => row.scrollWidth <= row.clientWidth));
          assert.ok(fits, `${locale} ${width}: rows have no horizontal overflow`);
          const rotate = page.locator('.forge-credential-rotate > button');
          const warningPlacement = await rotate.evaluate(button => {
            const warning = document.getElementById(button.getAttribute('aria-describedby')!)!;
            const message = warning.getBoundingClientRect();
            const action = button.getBoundingClientRect();
            return {precedes: Boolean(warning.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING),
              messageTop: message.top, messageBottom: message.bottom, messageRight: message.right,
              actionTop: action.top, actionBottom: action.bottom, actionLeft: action.left};
          });
          assert.ok(warningPlacement.precedes, `${locale} ${width}: rotation warning comes before the action`);
          assert.ok(warningPlacement.messageTop <= warningPlacement.actionTop
            && warningPlacement.messageBottom <= warningPlacement.actionBottom,
          `${locale} ${width}: warning is visible by the time the action is fully visible`);
          if (mobile) assert.ok(warningPlacement.messageBottom <= warningPlacement.actionTop);
          else assert.ok(warningPlacement.messageRight <= warningPlacement.actionLeft);
          const select = page.locator('.forge-project select').first();
          assert.equal(await select.inputValue(), 'inherit');
          assert.ok((await select.boundingBox())!.height >= 44);
          if (process.env.MESH_FORGE_SCREENSHOT_DIR) {
            const dir = process.env.MESH_FORGE_SCREENSHOT_DIR;
            await page.screenshot({path: path.join(dir, `forges-accounts-${locale}-${width}.png`)});
            await page.locator('.forge-project').first().scrollIntoViewIfNeeded();
            await page.screenshot({path: path.join(dir, `forges-projects-${locale}-${width}.png`)});
          }
        } finally { await page.close(); }
      }
    }
  } finally { await browser.close(); }
});

test('a stale manual replacement refreshes GitLab rotation eligibility', {skip, timeout: 15_000}, async () => {
  const browser = await chromium.launch(chromiumLaunchOptions(chromiumPath, ['--no-sandbox']));
  try {
    const page = await browser.newPage({locale: 'en-US', serviceWorkers: 'block'});
    const state = fixtureConfiguration([{host: 'gitlab.com', account: 'work', revision: 'a'.repeat(64)}]);
    state.accounts[0]!.gitlab = {available: true, active: true, expiresAt: null, selfRotate: false, dueReminder: null};
    let posts = 0;
    await servePage(page, async route => {
      if (route.request().method() === 'GET') return route.fulfill({json: state});
      assert.equal(new URL(route.request().url()).pathname, api + '/replace');
      posts += 1;
      state.accounts[0]!.gitlab!.selfRotate = true;
      return route.fulfill({status: 409, json: {error: 'gitlab_rotation_required'}});
    });
    const dialog = await openRenewal(page);
    await dialog.getByRole('button', {name: 'Replace token · gitlab.com · Account work'}).click();
    await dialog.getByLabel('New token', {exact: true}).fill(fixtureToken);
    await dialog.getByRole('button', {name: 'Save token', exact: true}).click();
    await dialog.getByText('This token supports rotation. Use Rotate token to renew it.').waitFor();
    await dialog.getByRole('button', {name: 'Rotate token · gitlab.com · Account work'}).waitFor();
    assert.equal(posts, 1, 'no automatic rotation or manual retry');
    assert.ok(!(await page.content()).includes(fixtureToken));
  } finally { await browser.close(); }
});

test('an empty host can add its implicit account and a missing project override can be cleared', {skip, timeout: 15_000}, async () => {
  const browser = await chromium.launch(chromiumLaunchOptions(chromiumPath, ['--no-sandbox']));
  try {
    const page = await browser.newPage({locale: 'en-US', serviceWorkers: 'block'});
    const state = {...fixtureConfiguration([]), defaults: [{host: 'github.com', account: null}, {host: 'gitlab.com', account: null}],
      projects: [{id: 'p-42', title: 'Project 42', host: 'github.com', selection: {mode: 'account', account: 'missing'}}]};
    const writes: unknown[] = [];
    await servePage(page, async route => {
      if (route.request().method() === 'GET') return route.fulfill({json: state});
      const target = new URL(route.request().url()).pathname;
      const payload = route.request().postDataJSON(); writes.push(payload);
      if (target.endsWith('/projects/account')) state.projects[0]!.selection = payload.selection;
      else if (target.endsWith('/accounts')) state.accounts.push({host: payload.host, account: payload.account,
        revision: 'a'.repeat(64), automaticWatch: false, gitlab: null});
      else assert.fail(target);
      return route.fulfill({json: {ok: true}});
    });
    const accounts = await openRenewal(page);
    await accounts.getByText('No account configured for this host.').first().waitFor();
    const selection = page.getByLabel('Forge account for Project 42');
    assert.equal(await selection.locator('option:checked').innerText(), 'Account missing (unavailable)');
    await selection.selectOption('inherit');
    await accounts.getByText('Configuration saved.').waitFor();
    assert.equal(await selection.locator('option:checked').innerText(), 'Inherit default (Implicit account (unavailable))');
    await accounts.getByRole('button', {name: 'Add account'}).click();
    assert.deepEqual(await accounts.getByLabel('Forge host', {exact: true}).locator('option').allTextContents(), ['github.com', 'gitlab.com']);
    await accounts.getByLabel('New token', {exact: true}).fill(fixtureToken);
    await accounts.getByRole('button', {name: 'Save token', exact: true}).click();
    await accounts.getByText('Account added.', {exact: true}).waitFor();
    assert.deepEqual(writes, [{project_id: 'p-42', host: 'github.com', selection: {mode: 'inherit'}}, {host: 'github.com', account: null, token: fixtureToken}]);
    assert.equal(await selection.locator('option:checked').innerText(), 'Inherit default (Implicit account)');
    assert.equal(await accounts.locator('.forge-credential').count(), 1);
  } finally { await browser.close(); }
});
