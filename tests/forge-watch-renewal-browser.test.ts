// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import path from 'node:path';
import {test} from 'node:test';
import {chromium, type Page, type Route} from 'playwright-core';
import {chromiumLaunchOptions} from './helpers/browser-launch.ts';

const chromiumPath = process.env.MESH_CHROMIUM || '';
const skip = !chromiumPath && !process.env.MESH_REQUIRE_BROWSER ? 'set MESH_CHROMIUM to exercise browser renewal' : false;
const staticDir = path.resolve(import.meta.dirname, '../static');
const origin = 'https://mesh.test';
const api = '/api/forge-watch/credentials';
const fixtureToken = 'github_pat_fixture_new';

const customEntry = `
globalThis.MeshUI.start({
  storagePrefix: 'fixture-adapter',
  transport: {
    version: 1, capabilities: {documents: 'unsupported', push: false}, open: async () => {},
    request: async (target) => new Response(JSON.stringify(target === '/api/sessions' ? {mesh: [], external: [], home: '/tmp'} : {})),
    openTerminal: () => { throw new Error('unexpected-terminal'); }, onUnavailable: () => () => {}, dispose: () => {},
  },
});
`;

async function servePage(page: Page, credentials: (route: Route) => Promise<void>, custom = false) {
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    assert.equal(url.origin, origin);
    if (url.pathname === api || url.pathname === api + '/renew') {
      assert.equal(url.search, '');
      return credentials(route);
    }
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
  await page.locator('#btn-forge-watch-credentials').click();
  return page.locator('#dlg-forge-watch-credentials');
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
        return route.fulfill({json: {credentials: [
          {host: 'github.com', revision: 'c'.repeat(64)},
          {...github, revision: namedRevision}, gitlab, {host: 'forge.invalid', revision: 'self-hosted'},
        ]}});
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
    const unnamed = dialog.getByRole('button', {name: 'Replace token · github.com · Default account'});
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
    await page.keyboard.press('Escape');
    await dialog.waitFor({state: 'hidden'});
    assert.equal(await input.inputValue(), '');
    assert.deepEqual(bodies, []);

    await page.locator('#btn-forge-watch-credentials').click();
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
    await dialog.getByRole('button', {name: 'Close', exact: true}).click();
    await page.locator('#btn-forge-watch-credentials').click();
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
    await dialog.getByRole('button', {name: 'Close', exact: true}).click();
    await page.locator('#btn-forge-watch-credentials').click();
    await rotate.waitFor();
    assert.ok(await rotate.isDisabled(), 'closing the panel does not permit a second ambiguous rotation');
    await named.click();
    await input.fill(fixtureToken);
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', {persisted: false})));
    await dialog.waitFor({state: 'hidden'});
    assert.equal(await input.inputValue(), '');
  } finally { await browser.close(); }
});

test('French mobile configuration handles missing routes and hides renewal on custom transports', {skip, timeout: 30_000}, async () => {
  const browser = await chromium.launch(chromiumLaunchOptions(chromiumPath, ['--no-sandbox']));
  try {
    const mobile = await browser.newPage({locale: 'fr-FR', serviceWorkers: 'block', isMobile: true, hasTouch: true, viewport: {width: 390, height: 780}});
    let status = 404;
    await servePage(mobile, route => route.fulfill({status}));
    await mobile.locator('#btn-menu').click();
    await mobile.locator('#btn-mobile-actions').click();
    await mobile.locator('[data-mobile-action="btn-config"]').click();
    const entry = mobile.getByRole('button', {name: 'Identifiants de suivi de forge', exact: true});
    await entry.click();
    const dialog = mobile.getByRole('dialog', {name: 'Identifiants de suivi de forge'});
    await dialog.getByText('Aucun identifiant ne peut être renouvelé ici.').waitFor();
    assert.equal(await dialog.locator('.forge-credential').count(), 0);
    await dialog.getByRole('button', {name: 'Fermer', exact: true}).click();
    status = 500;
    await entry.click();
    await dialog.getByText('Impossible de charger les identifiants de suivi de forge.').waitFor();

    const custom = await browser.newPage({locale: 'en-US', serviceWorkers: 'block'});
    await servePage(custom, async () => assert.fail('custom transport reached owner renewal'), true);
    await custom.locator('#btn-config').click();
    await custom.locator('#dlg-config').waitFor();
    assert.ok(await custom.locator('#btn-forge-watch-credentials').isHidden());
    await custom.locator('#btn-forge-watch-credentials').evaluate(element => (element as HTMLButtonElement).click());
    assert.ok(await custom.locator('#dlg-forge-watch-credentials').isHidden());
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
      return route.fulfill({json: {credentials: [{host: 'gitlab.com', revision: 'a'.repeat(64)}]}});
    });
    const dialog = await openRenewal(page);
    const status = dialog.locator('#forge-watch-credentials-status');
    const failure = 'Could not load forge watch credentials.';
    await dialog.getByRole('button', {name: /Rotate token/}).click();
    await dialog.getByText(failure, {exact: false}).waitFor();
    assert.equal(await status.innerText(), 'Credential renewed. ' + failure);
    await dialog.getByRole('button', {name: 'Close', exact: true}).click();
    await page.locator('#btn-forge-watch-credentials').click();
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
        return route.fulfill({json: {credentials: [{...github, revision: githubRevision}, gitlab]}});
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
      await dialog.getByRole('button', {name: 'Close', exact: true}).click();
      await page.locator('#btn-forge-watch-credentials').click();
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
        return route.fulfill({json: {credentials: [{...selected, revision}, other]}});
      }
      const {received, release} = attempts[posts++];
      received.resolve(route.request().postDataJSON().revision);
      await release.promise;
      return route.fulfill({status: 409, json: {error: 'credential_changed'}});
    });
    const dialog = await openRenewal(page);
    const named = dialog.getByRole('button', {name: 'Replace token · github.com · Account work'});
    const defaultAccount = dialog.getByRole('button', {name: 'Replace token · github.com · Default account'});
    const stale = dialog.getByText('This credential changed. Close and reopen the panel to reload it.', {exact: true});
    const submit = async () => {
      await named.click();
      await dialog.getByLabel('New token', {exact: true}).fill(fixtureToken);
      await dialog.getByRole('button', {name: 'Save token', exact: true}).click();
    };
    const reopen = async () => {
      await dialog.getByRole('button', {name: 'Close', exact: true}).click();
      await page.locator('#btn-forge-watch-credentials').click();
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
        return route.fulfill({json: {credentials: [{...selected, revision}, other]}});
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
      await dialog.getByRole('button', {name: 'Close', exact: true}).click();
      await page.locator('#btn-forge-watch-credentials').click();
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
        return route.fulfill({json: {credentials: [credential]}});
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
        return route.fulfill({json: {credentials: [github, gitlab]}});
      }
      const {host} = route.request().postDataJSON();
      const error = host === 'github.com' ? 'gitlab_marker_cleanup_required' : 'github_token_rejected';
      return route.fulfill({status: 503, json: {error}});
    });
    const dialog = await openRenewal(page);
    const replace = dialog.getByRole('button', {name: 'Replace token · github.com · Default account'});
    const rotate = dialog.getByRole('button', {name: 'Rotate token · gitlab.com · Default account'});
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
