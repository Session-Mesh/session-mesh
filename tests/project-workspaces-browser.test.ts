// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {Desk, launch, PHONE, skip, ui} from './browser-fixtures/batch3-desk.ts';
import {openMobileActions} from './browser-fixtures/mobile-navigation.ts';
import {showSection} from './helpers/config-sections.ts';

declare function refresh(): Promise<unknown>;
declare function startSessionWorkspaces(): Promise<unknown>;

const pixel = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a2hEAAAAASUVORK5CYII=', 'base64');

test('project workspaces persist presentation, scope sessions and link a launch by its exact receipt',
  {skip, timeout: 60_000}, async () => {
    const browser = await launch();
    const fixtureMachine = randomUUID();
    const desk = await Desk.start(browser, ({confDir}) => {
      fs.mkdirSync(confDir, {recursive: true, mode: 0o700});
      fs.writeFileSync(path.join(confDir, 'projects.json'), JSON.stringify({
        kind: 'mesh-project-config', schema_version: 1, machine_id: fixtureMachine, projects: [],
      }), {mode: 0o600, flag: 'wx'});
    }).catch(async error => {
      await browser.close().catch(() => undefined);
      throw error;
    });
    let releaseOtherListing = () => {};
    try {
      const call = async (target: string, value: unknown) => {
        const response = await fetch(desk.base + target, {
          method: 'POST', headers: {'Content-Type': 'application/json', Authorization: 'Bearer ' + desk.mesh.token()},
          body: JSON.stringify(value),
        });
        assert.equal(response.status, 200);
        return response.json();
      };
      const start = async (name: string) => {
        const receipt = await call('/api/new', {name, cwd: desk.mesh.home, preset: 'shell', include_created: true});
        assert.equal(receipt.id, name);
        assert.ok(Number.isFinite(receipt.created), 'creation returns the authoritative incarnation');
        return {name, created: receipt.created};
      };
      const shared = await start('workspace-shared');
      const onlyA = await start('workspace-alpha-only');
      const onlyB = await start('workspace-beta-only');
      const rpc = (value: object) => call('/api/projects/v1', {version: 1, ...value});
      const capability = await rpc({op: 'project_capabilities'});
      assert.ok(capability.features.includes('project-memberships/1'));
      const empty = await rpc({op: 'project_list'});
      assert.equal(empty.status, 'ok');
      assert.equal(empty.machine_id, fixtureMachine, 'the native PTY host uses the unique scratch project registry');
      assert.deepEqual(empty.projects, []);
      let revision = empty.revision;
      const projects: string[] = [];
      for (const [title, sessions] of [
        ['Alpha', [shared, onlyA]], ['Beta', [shared, onlyB]],
      ] as const) {
        const id = randomUUID();
        const created = await rpc({op: 'project_create', boot: capability.boot,
          expected_revision: revision, request_id: id, project: {title}});
        assert.equal(created.status, 'ok');
        const linked = await rpc({op: 'project_settings', boot: capability.boot,
          expected_revision: created.revision, request_id: randomUUID(), project_id: id,
          patch: {session_changes: sessions.map(session => ({session, linked: true}))}});
        assert.equal(linked.status, 'ok', JSON.stringify(linked));
        revision = linked.revision;
        projects.push(id);
      }
      const fixtureConfig = fs.realpathSync(desk.mesh.confDir);
      const fixtureRegistry = path.join(fixtureConfig, 'projects.json');
      assert.equal(fs.realpathSync(fixtureRegistry), fixtureRegistry, 'registry is a file in the absolute fixture configuration directory');
      assert.deepEqual(JSON.parse(fs.readFileSync(fixtureRegistry, 'utf8')).projects.map((row: {id: string}) => row.id), projects);

      const context = await desk.context();
      const page = await context.newPage();
      const workspaceDownloads: string[] = [];
      page.on('request', request => {
        if (new URL(request.url()).pathname === '/static/projects.js') workspaceDownloads.push(request.url());
      });
      const managed = [
        {id: 'p-1111111111111111', label: 'General managed', backend: 'codex', managed: true, enabled: true, context_revision: 'c'.repeat(64)},
        {id: 'p-2222222222222222', label: 'Workspace managed', backend: 'codex', managed: true, enabled: true, context_revision: 'd'.repeat(64)},
      ];
      let launched: {account: string; include_created: boolean} | undefined;
      let launchedReceipt: {id: string; created: number} | undefined;
      let launchCount = 0;
      let delayNewListing = true;
      await page.route('**/api/sessions*', async route => {
        const response = await route.fetch();
        const listing = await response.json();
        if (delayNewListing && Array.isArray(listing.mesh)) {
          listing.mesh = listing.mesh.filter((row: {name: string}) => row.name !== 'workspace-new');
        }
        await route.fulfill({response, json: listing});
      });
      await page.route('**/api/config', async route => {
        const response = await route.fetch();
        const config = await response.json();
        const client_capabilities = {version: 1, clients: [{name: 'codex', activity: {idle_support: 'unavailable'},
          terminal: {newline: 'ordinary', scroll_recovery: null}, history: {support: 'unknown', manual_resume: null},
          presets: ['codex'], account: {profile_policy: {mode: 'configuration', backend: 'codex', label: 'Codex'},
            managed_launch: true}, observation: {notices: []}}]};
        await route.fulfill({response, json: {...config, accounts_available: true, client_capabilities,
          managed_profile_offers: managed, accounts: [
            {id: 'alpha-profile', label: 'Alpha account', codex: true},
            {id: 'beta-profile', label: 'Beta account', codex: true},
          ]}});
      });
      // Keep the real PTY and real start receipt. Only the test's agent/profile is replaced by a shell.
      await page.route('**/api/new', async route => {
        launchCount++;
        launched = route.request().postDataJSON();
        const response = await route.fetch({postData: {name: 'workspace-new', cwd: desk.mesh.home,
          preset: 'shell', include_created: launched?.include_created}});
        launchedReceipt = await response.json();
        await route.fulfill({response, json: launchedReceipt});
      });
      await desk.signIn(page);
      await page.locator('#list [data-id="workspace-shared"]').first().click({button: 'right'});
      assert.deepEqual(workspaceDownloads, [], 'ordinary Sessions boot does not fetch the Projects bundle');
      await page.getByRole('menuitem', {name: ui('workspaces.sessionProjects')}).click();
      const sessionProjects = page.getByRole('dialog', {name: ui('workspaces.sessionTitle', {name: shared.name})});
      await sessionProjects.getByText('Alpha', {exact: true}).waitFor({state: 'visible'});
      assert.equal(workspaceDownloads.length, 1, 'explicit session association action loads the controller');
      await sessionProjects.getByRole('button', {name: ui('common.close')}).click();
      const config = page.locator('#dlg-config');
      const settings = page.locator('#workspace-select');
      const logo = page.locator('.brand img');
      const generalTheme = page.locator('#theme-select');
      await generalTheme.selectOption('nord');
      const openConfig = async () => {
        await page.locator('#btn-config').click();
        await showSection(page, 'workspaces');
        await settings.waitFor({state: 'visible'});
      };
      const closeConfig = () => config.locator('[data-close-dialog]').click();
      const openNew = async () => {
        await page.locator('#btn-new').click();
        const dialog = page.locator('#dlg-new');
        await dialog.locator('label:has([name=preset][value=codex])').click();
        const account = dialog.locator('[name=account]');
        await account.locator('option[value="managed:codex:p-1111111111111111"]').waitFor({state: 'attached'});
        return {dialog, account};
      };
      const general = await openNew();
      await general.account.selectOption('managed:codex:p-1111111111111111');
      await page.keyboard.press('Escape');
      const createWorkspace = async (project: string, account: string, theme: string, size: string) => {
        await openConfig();
        await config.getByRole('button', {name: ui('workspaces.create')}).click();
        const form = page.getByRole('dialog', {name: ui('workspaces.createTitle')});
        await form.getByLabel(ui('workspaces.project'), {exact: true}).selectOption(project);
        await form.getByLabel(ui('workspaces.account'), {exact: true}).selectOption(account);
        await form.getByLabel(ui('workspaces.terminalSize'), {exact: true}).selectOption(size);
        await form.getByLabel(ui('theme.select'), {exact: true}).selectOption(theme);
        await form.locator('input[type=file]').setInputFiles({name: 'logo.png', mimeType: 'image/png', buffer: pixel});
        await form.getByRole('button', {name: ui('common.save'), exact: true}).click();
        await form.waitFor({state: 'hidden'});
        await closeConfig();
      };
      const expectScope = async (title: string, theme: string, included: string, excluded: string) => {
        await page.waitForFunction(({title, theme}) => document.querySelector('.brand')?.textContent?.trim() === title
          && document.documentElement.dataset.theme === theme, {title, theme});
        await page.locator(`#list [data-id="${included}"]`).first().waitFor({state: 'visible'});
        await page.locator('#list [data-id="workspace-shared"]').first().waitFor({state: 'visible'});
        assert.equal(await page.locator(`#list [data-id="${excluded}"]`).count(), 0);
        assert.match((await logo.getAttribute('src')) ?? '', /^data:image\/png;base64,/);
      };
      await createWorkspace(projects[0]!, 'alpha-profile', 'light', 'manual');
      await expectScope('Alpha', 'light', onlyA.name, onlyB.name);
      const alpha = await openNew();
      assert.equal(await alpha.account.inputValue(), 'alpha-profile', 'general managed selection does not override workspace default');
      await alpha.account.selectOption('managed:codex:p-2222222222222222');
      await page.keyboard.press('Escape');
      await openConfig();
      await settings.selectOption({label: ui('workspaces.all')});
      await closeConfig();
      const resumedGeneral = await openNew();
      assert.equal(await resumedGeneral.account.inputValue(), 'managed:codex:p-1111111111111111',
        'managed profile chosen inside a workspace does not replace the general choice');
      await page.keyboard.press('Escape');
      await openConfig();
      await settings.selectOption({label: 'Alpha'});
      await closeConfig();
      await page.locator(`#list [data-id="${onlyA.name}"]`).first().click();
      await createWorkspace(projects[1]!, 'beta-profile', 'solarized-dark', 'auto');
      await expectScope('Beta', 'solarized-dark', onlyB.name, onlyA.name);
      await page.locator(`#list [data-id="${onlyB.name}"]`).first().click();
      await openConfig();
      const sizeChoice = (mode: string) => config.locator(`input[name="size-takeover"][value="${mode}"]`);
      await settings.selectOption({label: 'Alpha'});
      await showSection(page, 'terminal');
      assert.equal(await sizeChoice('manual').isChecked(), true, 'Terminal reflects Alpha after a workspace switch within Configuration');
      assert.equal(await sizeChoice('auto').isChecked(), false);
      await sizeChoice('auto').check();
      await sizeChoice('manual').check();
      await showSection(page, 'workspaces');
      await settings.selectOption({label: 'Beta'});
      await showSection(page, 'terminal');
      assert.equal(await sizeChoice('auto').isChecked(), true, 'Terminal reflects Beta without closing Configuration');
      assert.equal(await sizeChoice('manual').isChecked(), false);
      await closeConfig();
      const selectWorkspace = async (label: string) => {
        await openConfig();
        await settings.selectOption({label});
        await closeConfig();
      };
      await selectWorkspace('Alpha');
      await expectScope('Alpha', 'light', onlyA.name, onlyB.name);
      await page.waitForFunction(() => document.querySelector('.pane.active .p-full-name')?.textContent === 'workspace-alpha-only');
      await page.reload();
      await expectScope('Alpha', 'light', onlyA.name, onlyB.name);
      await selectWorkspace('Beta');
      await expectScope('Beta', 'solarized-dark', onlyB.name, onlyA.name);

      await page.locator('#btn-new').click();
      const newDialog = page.locator('#dlg-new');
      await newDialog.locator('label:has([name=preset][value=codex])').click();
      await page.waitForFunction(() => document.querySelector<HTMLSelectElement>('#form-new [name=account]')?.value === 'beta-profile');
      await newDialog.locator('button[value=ok]').click();
      await newDialog.waitFor({state: 'hidden'});
      assert.equal(await page.locator('#list [data-id="workspace-new"]').count(), 0, 'first listing omits the successful start');
      delayNewListing = false;
      await page.evaluate(() => refresh());
      await page.locator('#list [data-id="workspace-new"]').first().waitFor({state: 'visible'});
      await page.waitForFunction(() => document.querySelector('.pane.active .p-full-name')?.textContent === 'workspace-new');
      assert.equal(launchCount, 1);
      assert.equal(launched?.account, 'beta-profile');
      assert.equal(launched?.include_created, true);
      const beta = await rpc({op: 'project_read', project_id: projects[1], memberships: true});
      assert.ok(beta.membership.sessions.some((row: {name: string; created: number}) =>
        row.name === launchedReceipt?.id && row.created === launchedReceipt.created));
      await selectWorkspace(ui('workspaces.all'));
      await page.locator(`#list [data-id="${onlyA.name}"]`).first().waitFor({state: 'visible'});
      assert.equal(await generalTheme.inputValue(), 'nord', 'workspace switches preserve general theme');

      const saved = await page.evaluate(() => Object.entries(localStorage)
        .find(([key]) => key.endsWith('.projectWorkspaces.v1'))!);
      await generalTheme.selectOption('palette');
      const palette = page.locator('#dlg-palette');
      await palette.waitFor({state: 'visible'});
      await palette.locator('#palette-text').fill('{"--bg":"#234567"}');
      await palette.locator('#palette-apply').click();
      const baselinePalette = await page.evaluate(() => localStorage.getItem('mesh.palette'));
      assert.match(baselinePalette ?? '', /#234567/);
      const otherTab = await context.newPage();
      const otherListing = new Promise<void>(resolve => { releaseOtherListing = resolve; });
      await otherTab.route('**/api/sessions*', async route => {
        await otherListing;
        await route.continue();
      });
      await desk.signIn(otherTab);
      await otherTab.locator('#btn-config').click();
      await showSection(otherTab, 'workspaces');
      await otherTab.locator('#workspace-select').selectOption({label: 'Beta'});
      await page.waitForFunction(() => document.documentElement.dataset.theme === 'solarized-dark',
        undefined, {polling: 50});
      await palette.locator('#palette-text').fill('{"--bg":"#345678"}');
      await palette.locator('#palette-apply').click();
      await palette.locator('#palette-reset').click();
      assert.equal(await page.evaluate(() => localStorage.getItem('mesh.palette')), baselinePalette,
        'a general palette dialog left open during a cross-tab switch cannot change the general palette');
      await otherTab.locator('#dlg-config [data-close-dialog]').click();
      await otherTab.locator('#list [data-id="workspace-shared"]').first().click();
      await otherTab.waitForFunction(() => document.querySelector('.pane.active .p-full-name')?.textContent === 'workspace-shared');
      const readSaved = (tab = page) => tab.evaluate(key => localStorage.getItem(key), saved[0]);
      const beforeObservation = JSON.parse(await readSaved(otherTab) ?? '{}');
      assert.equal(beforeObservation.last?.[beforeObservation.active]?.name, 'workspace-new',
        'a provisional selection is pending until its exact incarnation is observed');
      releaseOtherListing();
      await otherTab.waitForFunction(key => {
        const persisted = JSON.parse(localStorage.getItem(key) ?? '{}');
        return persisted.last?.[persisted.active]?.name === 'workspace-shared';
      }, saved[0], {polling: 50});
      const selectedInOtherTab = await readSaved(otherTab);
      const persisted = JSON.parse(selectedInOtherTab ?? '{}');
      assert.deepEqual(persisted.last?.[persisted.active], shared, 'an explicit selection saves the exact session');
      assert.equal(await readSaved(), selectedInOtherTab, 'tabs read the same persisted workspace selection');
      await Promise.all([page.evaluate(() => startSessionWorkspaces()), otherTab.evaluate(() => startSessionWorkspaces())]);
      assert.equal(await readSaved(), selectedInOtherTab, 'tabs with different active panes settle without rewriting their last session on refresh');
      await otherTab.close();
      const touchContext = await desk.context(PHONE);
      const phone = await touchContext.newPage();
      const pending = (id: string, session: {name: string; created: number}) => ({
        id, model: id, preset: 'codex', action: 'create', state: 'pending', source: {id: session.name, created: session.created},
      });
      let requests: ReturnType<typeof pending>[] = [];
      await phone.route('**/api/sessions*', async route => {
        const response = await route.fetch();
        await route.fulfill({response, json: {...await response.json(), sessionRequests: requests}});
      });
      await phone.addInitScript(saved => {
        if (localStorage.getItem(saved[0]) === null) localStorage.setItem(saved[0], saved[1]);
      }, saved);
      await desk.signIn(phone);
      const mobileConfig = phone.locator('#dlg-config');
      const mobileSwitch = async (label: string) => {
        await openMobileActions(phone, true);
        await phone.locator('[data-mobile-action="btn-config"]').tap();
        await showSection(phone, 'workspaces');
        await phone.locator('#workspace-select').selectOption({label});
        await mobileConfig.locator('[data-close-dialog]').tap();
      };
      await mobileSwitch('Alpha');
      await phone.waitForFunction(() => document.querySelector('.pane.active .p-full-name')?.textContent === 'workspace-alpha-only');
      if (await phone.locator('body').evaluate(body => body.classList.contains('drawer'))) {
        await phone.locator('#btn-close-sessions').tap();
      }
      await phone.locator('#line-text').fill('draft for Alpha');
      await phone.bringToFront();
      const consent = phone.locator('#dlg-session-request');
      requests = [pending('beta-request', onlyB)];
      await phone.evaluate(() => refresh());
      await phone.waitForFunction(() => Number(document.getElementById('btn-menu')?.dataset.badge) >= 1);
      assert.equal(await consent.isVisible(), false, 'a request outside Alpha does not interrupt the draft');
      await phone.locator('#btn-menu').tap();
      const pendingButton = phone.locator('#btn-pending-session-requests');
      await pendingButton.tap();
      const queue = phone.locator('#dlg-pending-session-requests');
      const pendingRows = queue.locator('[data-pending-request]');
      await pendingRows.first().tap();
      await consent.waitFor({state: 'visible'});
      assert.match(await consent.innerText(), /beta-request/);
      await consent.locator('[value=later]').tap();
      await pendingButton.tap();
      requests.push(pending('shared-request', shared), pending('shared-request', shared));
      await phone.evaluate(() => refresh());
      await phone.waitForFunction(() => document.querySelectorAll('#dlg-pending-session-requests [data-pending-request]').length === 2);
      assert.equal(await phone.locator(`#list [data-id="${onlyB.name}"]`).count(), 0, 'resuming a request keeps the Alpha list scoped');
      assert.equal(await phone.locator('.pane.active .p-full-name').textContent(), onlyA.name);
      assert.equal(await phone.locator('#line-text').inputValue(), 'draft for Alpha');
      requests = [];
      await phone.evaluate(() => refresh());
      await queue.locator('[value=close]').tap();
      await mobileSwitch('Beta');
      await phone.waitForFunction(() => document.querySelector('.brand')?.textContent?.trim() === 'Beta');
      assert.equal(await phone.locator('.pane.active .p-full-name').textContent(), onlyA.name);
      assert.equal(await phone.locator('#line-text').inputValue(), 'draft for Alpha');
    } finally {
      releaseOtherListing();
      await desk.stop();
      await browser.close();
    }
  });
