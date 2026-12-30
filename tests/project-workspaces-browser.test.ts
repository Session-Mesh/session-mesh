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
declare const sessionWorkspaces: {lastSession(): {name:string;created:number}|null; active(): {id:string;title:string}|null};
declare function sizeTakeoverMode(): string;
declare function shouldPromptWorkspaceRequest(source:{id:string,created:number}):boolean;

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
    let releaseWorkspaceImport = () => {};
    let releaseWorkMembership = () => {};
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
      const rpc = (value: object) => call('/api/projects/v1', {version: 1, ...value});
      const capability = await rpc({op: 'project_capabilities'});
      assert.ok(capability.features.includes('project-memberships/1'));
      const empty = await rpc({op: 'project_list'});
      assert.equal(empty.status, 'ok');
      assert.equal(empty.machine_id, fixtureMachine, 'the native PTY host uses the unique scratch project registry');
      assert.deepEqual(empty.projects, []);
      const shared = await start('workspace-shared');
      const onlyA = await start('workspace-alpha-only');
      const onlyB = await start('workspace-beta-only');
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
      let workListing = false;
      await page.route('**/api/sessions*', async route => {
        const response = await route.fetch();
        const listing = await response.json();
        if (delayNewListing && Array.isArray(listing.mesh)) {
          listing.mesh = listing.mesh.filter((row: {name: string}) => row.name !== 'workspace-new');
        }
        if (workListing && Array.isArray(listing.mesh)) {
          for (const row of listing.mesh) {
            if (row.name === shared.name || row.name === onlyB.name) row.agent = {
              type:row.name === shared.name ? 'claude' : 'codex', session_id:'work-conversation',
              identity_source:'pid_metadata', status:'idle', foreground:false,
            };
          }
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
      assert.deepEqual(workspaceDownloads, [], 'ordinary Sessions boot does not fetch the Projects bundle');
      const brand=page.locator('#workspace-menu-button');
      const workspaceMenu=page.getByRole('menu',{name:ui('workspaces.switchMenu')});
      let menuImportRequested!: () => void;
      const menuImport = new Promise<void>(resolve => {menuImportRequested=resolve;});
      const menuImportHeld = new Promise<void>(resolve => {releaseWorkspaceImport=resolve;});
      const menuModule='**/static/projects.js*';
      await page.route(menuModule,async route=>{menuImportRequested();await menuImportHeld;await route.continue();});
      await brand.click();
      await menuImport;
      const filter=page.locator('#filter');
      await filter.click();
      releaseWorkspaceImport();
      await page.evaluate(()=>startSessionWorkspaces());
      await page.unroute(menuModule);
      assert.equal(await workspaceMenu.isVisible(),false,'a delayed logo menu cannot steal focus after the user leaves the trigger');
      assert.equal(await filter.evaluate(node=>document.activeElement===node),true);
      await brand.click();
      await workspaceMenu.getByRole('menuitemradio',{name:ui('workspaces.all')}).waitFor();
      assert.equal(await workspaceMenu.getByRole('menuitem').last().textContent(),ui('workspaces.createMenu'));
      assert.equal(await brand.getAttribute('aria-expanded'),'true');
      await page.keyboard.press('Escape');
      await workspaceMenu.waitFor({state:'hidden'});
      assert.equal(await brand.evaluate(node=>document.activeElement===node),true);
      assert.equal(await brand.getAttribute('aria-expanded'),'false');
      await page.locator('#list [data-id="workspace-shared"]').first().click({button: 'right'});
      await page.getByRole('menuitem', {name: ui('workspaces.sessionProjects')}).click();
      const sessionProjects = page.getByRole('dialog', {name: ui('workspaces.sessionTitle', {name: shared.name})});
      await sessionProjects.getByText('Alpha', {exact: true}).waitFor({state: 'visible'});
      assert.equal(workspaceDownloads.length, 1, 'brand menu and association editor share the same lazy controller');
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
        // Seed an existing native definition through the same instance API.
        await page.evaluate(async ({project, machineId, title}) => {
          const saved = await (await fetch('/api/workspaces')).json();
          saved.profiles.push({id:project,projectId:project,machineId,title,account:'',theme:'default',sizeTakeover:'auto',logo:''});
          const response = await fetch('/api/workspaces',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(saved)});
          if (!response.ok) throw Error('seed workspace');
          await startSessionWorkspaces();
        }, {project,machineId:fixtureMachine,title:project === projects[0] ? 'Alpha' : 'Beta'});
        await config.getByText(ui('workspaces.shared'), {exact:true}).waitFor();
        await settings.selectOption(project);
        await config.getByRole('button', {name: ui('workspaces.edit')}).click();
        const form = page.getByRole('dialog', {name: ui('workspaces.editTitle')});
        await form.getByLabel(ui('workspaces.project'), {exact: true}).selectOption(`native:${fixtureMachine}:${project}`);
        await form.getByLabel(ui('workspaces.account'), {exact: true}).selectOption(account);
        await form.getByLabel(ui('workspaces.terminalSize'), {exact: true}).selectOption(size);
        await form.getByLabel(ui('theme.select'), {exact: true}).selectOption(theme);
        await form.locator('input[type=file]').setInputFiles(path.join(import.meta.dirname,'../static/icons/icon-192.png'));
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
        await page.waitForFunction(()=>{const img=document.querySelector<HTMLImageElement>('.brand img');return !!img?.naturalWidth;});
        assert.match((await logo.getAttribute('src')) ?? '', /^blob:/);
      };
      await createWorkspace(projects[0]!, 'alpha-profile', 'light', 'manual');
      await expectScope('Alpha', 'light', onlyA.name, onlyB.name);
      await page.locator(`#list [data-id="${onlyA.name}"]`).first().click();
      const tools = page.locator('.pane.active .p-tools');
      await tools.locator('summary').click();
      await tools.getByRole('button', {name: ui('artifacts.projectTitle'), exact: true}).click();
      await page.getByRole('button', {name: ui('artifacts.legacyProjects'), exact: true}).click();
      const directTools = page.locator('dialog.session-project-tools');
      await directTools.getByLabel(ui('artifacts.projectChoose')).selectOption(projects[0]!);
      await directTools.getByText(ui('artifacts.projectAttached'), {exact: true}).waitFor();
      await directTools.getByRole('button', {name: ui('artifacts.projectDetach'), exact: true}).click();
      await directTools.getByText(ui('artifacts.projectNotAttached'), {exact: true}).waitFor();
      await page.locator(`#list [data-id="${onlyA.name}"]`).first().waitFor({state: 'detached'});
      assert.equal(await page.locator('.pane.active .p-full-name').textContent(), onlyA.name);
      await directTools.getByRole('button', {name: ui('artifacts.projectAttach'), exact: true}).click();
      await directTools.getByText(ui('artifacts.projectAttached'), {exact: true}).waitFor();
      await directTools.getByRole('button', {name: ui('common.close'), exact: true}).click();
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
      await page.waitForFunction(() => sizeTakeoverMode() === 'auto');
      await sizeChoice('manual').check();
      await page.waitForFunction(() => sizeTakeoverMode() === 'manual');
      await showSection(page, 'workspaces');
      await settings.selectOption({label: 'Beta'});
      await showSection(page, 'terminal');
      assert.equal(await sizeChoice('auto').isChecked(), true, 'Terminal reflects Beta without closing Configuration');
      assert.equal(await sizeChoice('manual').isChecked(), false);
      await closeConfig();
      const selectWorkspace = async (label: string) => {
        await brand.click();
        await workspaceMenu.getByRole('menuitemradio',{name:label,exact:true}).click();
        await workspaceMenu.waitFor({state:'hidden'});
      };
      await logo.click();
      assert.equal(await workspaceMenu.getByRole('menuitemradio',{name:'Beta',exact:true}).getAttribute('aria-checked'),'true');
      await page.keyboard.press('End');
      assert.equal(await workspaceMenu.getByRole('menuitem',{name:ui('workspaces.createMenu')}).evaluate(node=>document.activeElement===node),true);
      await page.keyboard.press('Escape');
      await selectWorkspace('Alpha');
      await expectScope('Alpha', 'light', onlyA.name, onlyB.name);
      await page.waitForFunction(() => document.querySelector('.pane.active .p-full-name')?.textContent === 'workspace-alpha-only');
      await selectWorkspace(ui('workspaces.all'));
      const generalNotification = await context.newPage();
      await generalNotification.goto(`${desk.base}/?open=${encodeURIComponent(onlyB.name)}`, {waitUntil: 'domcontentloaded'});
      await generalNotification.waitForFunction(name => document.querySelector('.pane.active .p-full-name')?.textContent === name, onlyB.name);
      await generalNotification.evaluate(() => startSessionWorkspaces());
      await selectWorkspace('Alpha');
      assert.equal(await generalNotification.evaluate(() => sessionWorkspaces.active()),null);
      assert.equal(await generalNotification.locator('.pane.active .p-full-name').textContent(), onlyB.name,
        'a later workspace activation from another tab does not retarget this window');
      await generalNotification.close();
      await expectScope('Alpha', 'light', onlyA.name, onlyB.name);
      const projectsModule = '**/static/projects.js*';
      const notificationImport = new Promise<void>(resolve => { releaseWorkspaceImport = resolve; });
      await page.route(projectsModule, async route => {
        await notificationImport;
        await route.continue();
      });
      const notificationDownload = page.waitForRequest(projectsModule);
      await page.goto(`${desk.base}/?open=${encodeURIComponent(onlyB.name)}`, {waitUntil: 'domcontentloaded'});
      await notificationDownload;
      await page.waitForFunction(name => document.querySelector('.pane.active .p-full-name')?.textContent === name, onlyB.name);
      assert.equal(new URL(page.url()).searchParams.has('open'), false, 'boot consumed the notification before the import completed');
      releaseWorkspaceImport();
      await expectScope('Alpha', 'light', onlyA.name, onlyB.name);
      await page.evaluate(() => startSessionWorkspaces());
      assert.equal(await page.locator('.pane.active .p-full-name').textContent(), onlyB.name,
        'workspace initialization does not restore over the explicit notification target');
      await page.unroute(projectsModule);
      // The notification target may also be unknown until the first live listing.
      // A fresh tab with only the workspace preferences exercises that path.
      const workspaceState = await page.evaluate(() => Object.entries(sessionStorage)
        .find(([key]) => key.endsWith('.selectedWorkspace'))!);
      assert.deepEqual(workspaceState, ['mesh.selectedWorkspace', projects[0]]);
      const coldContext = await desk.context();
      await coldContext.addCookies(await context.cookies());
      const coldNotification = await coldContext.newPage();
      await coldNotification.addInitScript(saved => sessionStorage.setItem(saved[0], saved[1]), workspaceState);
      let releaseColdListing = () => {}, releaseColdImport = () => {};
      const coldListing = new Promise<void>(resolve => { releaseColdListing = resolve; });
      const coldImport = new Promise<void>(resolve => { releaseColdImport = resolve; });
      releaseWorkspaceImport = () => { releaseColdListing(); releaseColdImport(); };
      await coldNotification.route('**/api/sessions*', async route => {
        await coldListing;
        await route.continue();
      });
      await coldNotification.route(projectsModule, async route => {
        await coldImport;
        await route.continue();
      });
      const coldDownload = coldNotification.waitForRequest(projectsModule);
      await coldNotification.goto(`${desk.base}/?open=${encodeURIComponent(onlyB.name)}`, {waitUntil: 'domcontentloaded'});
      await coldDownload;
      assert.equal(new URL(coldNotification.url()).searchParams.has('open'), false);
      assert.notEqual(await coldNotification.locator('.pane.active .p-full-name').textContent(), onlyB.name);
      releaseColdListing();
      await coldNotification.waitForFunction(name => document.querySelector('.pane.active .p-full-name')?.textContent === name, onlyB.name);
      releaseColdImport();
      await coldNotification.waitForFunction(() => document.querySelector('.brand')?.textContent?.trim() === 'Alpha');
      await coldNotification.evaluate(() => startSessionWorkspaces());
      assert.equal(await coldNotification.locator('.pane.active .p-full-name').textContent(), onlyB.name,
        'an explicit notification target opened after the first listing takes precedence over workspace restoration');
      await coldNotification.close();
      await page.reload();
      await expectScope('Alpha', 'light', onlyA.name, onlyB.name);
      assert.equal(await page.evaluate(() => sessionWorkspaces.lastSession()), null,'a reload does not restore workspace navigation from storage');
      await selectWorkspace('Beta');
      await expectScope('Beta', 'solarized-dark', onlyB.name, onlyA.name);

      const launchImport = new Promise<void>(resolve => { releaseWorkspaceImport = resolve; });
      let releaseRetryImport = () => {};
      const retryImport = new Promise<void>(resolve => { releaseRetryImport = resolve; });
      let firstImport = true;
      await page.route(projectsModule, async route => {
        if (firstImport) {
          firstImport = false;
          await launchImport;
          await route.abort();
        } else {
          await retryImport;
          await route.continue();
        }
      });
      const launchDownload = page.waitForRequest(projectsModule);
      await page.reload({waitUntil: 'domcontentloaded'});
      await launchDownload;
      await page.locator('#btn-new').click();
      const newDialog = page.locator('#dlg-new');
      assert.equal(await newDialog.isVisible(), false, 'New waits for the saved workspace import');
      releaseWorkspaceImport();
      const retryWorkspace = page.locator('#flash').getByRole('button', {name: ui('workspaces.retry')});
      await retryWorkspace.waitFor({state: 'visible'});
      assert.equal(await newDialog.isVisible(), false, 'a failed workspace import cannot silently open a general launch');
      releaseWorkspaceImport = releaseRetryImport;
      const retryDownload = page.waitForRequest(projectsModule);
      await retryWorkspace.click();
      await retryDownload;
      await page.locator('#btn-new').click();
      assert.equal(await newDialog.isVisible(), false, 'repeated New still waits for the retry import');
      await page.locator('#btn-config').click();
      await config.waitFor({state: 'visible'});
      releaseRetryImport();
      await expectScope('Beta', 'solarized-dark', onlyB.name, onlyA.name);
      assert.equal(await config.isVisible(), true);
      assert.equal(await newDialog.isVisible(), false, 'a completed import does not replace a more recent modal');
      await closeConfig();
      await page.locator('#btn-new').click();
      await newDialog.locator('label:has([name=preset][value=codex])').click();
      await page.waitForFunction(() => document.querySelector<HTMLSelectElement>('#form-new [name=account]')?.value === 'beta-profile');
      await page.unroute(projectsModule);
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

      assert.equal(await page.evaluate(() => sessionStorage.getItem('mesh.selectedWorkspace')), null);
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
      await otherTab.waitForFunction(() => document.documentElement.dataset.theme === 'solarized-dark');
      assert.equal(await page.evaluate(() => sessionWorkspaces.active()),null);
      assert.equal(await page.evaluate(() => localStorage.getItem('mesh.palette')), baselinePalette,
        'the other tab’s workspace selection leaves the general palette alone');
      await page.keyboard.press('Escape');
      await palette.waitFor({state:'hidden'});
      await otherTab.locator('#dlg-config [data-close-dialog]').click();
      await otherTab.locator('#list [data-id="workspace-shared"]').first().click();
      await otherTab.waitForFunction(() => document.querySelector('.pane.active .p-full-name')?.textContent === 'workspace-shared');
      assert.equal(await otherTab.evaluate(() => sessionWorkspaces.lastSession()),null,
        'a provisional selection is pending until its exact incarnation is observed');
      releaseOtherListing();
      await otherTab.waitForFunction(() => sessionWorkspaces.lastSession()?.name === 'workspace-shared');
      assert.deepEqual(await otherTab.evaluate(() => sessionWorkspaces.lastSession()),shared);
      await selectWorkspace('Alpha');
      await expectScope('Alpha','light',onlyA.name,onlyB.name);
      assert.equal(await page.evaluate(() => sizeTakeoverMode()), 'manual');
      assert.equal(await otherTab.evaluate(() => sizeTakeoverMode()), 'auto');
      assert.deepEqual(await Promise.all([page,otherTab].map(tab => tab.evaluate(() => sessionStorage.getItem('mesh.selectedWorkspace')))), projects);
      await selectWorkspace('Beta');
      await page.locator(`#list [data-id="${onlyB.name}"]`).first().click();
      await page.waitForFunction(() => sessionWorkspaces.lastSession()?.name === 'workspace-beta-only');
      for (const tab of [page, otherTab]) {
        for (const label of ['Alpha','Beta']) {
          await tab.locator('#workspace-menu-button').click();
          await tab.getByRole('menuitemradio',{name:label,exact:true}).click();
        }
      }
      await page.waitForFunction(() => document.querySelector('.pane.active .p-full-name')?.textContent === 'workspace-beta-only');
      await otherTab.waitForFunction(() => document.querySelector('.pane.active .p-full-name')?.textContent === 'workspace-shared');
      await selectWorkspace('Alpha');
      await Promise.all([page.reload(),otherTab.reload()]);
      await expectScope('Alpha','light',onlyA.name,onlyB.name);
      await otherTab.waitForFunction(() => sessionWorkspaces?.active()?.title === 'Beta');
      assert.deepEqual(await Promise.all([page,otherTab].map(tab => tab.evaluate(() => sessionStorage.getItem('mesh.selectedWorkspace')))), projects);
      assert.equal(await page.evaluate(() => Object.keys(localStorage).some(k => k.includes('projectWorkspaces') || k.includes('selectedWorkspace'))),false);
      await selectWorkspace(ui('workspaces.all'));
      await otherTab.close();
      const touchContext = await desk.context(PHONE);
      const phone = await touchContext.newPage();
      const pending = (id: string, session: {name: string; created: number}) => ({
        id, model: id, preset: 'codex', action: 'create', state: 'pending', source: {id: session.name, created: session.created},
      });
      let requests: ReturnType<typeof pending>[] = [];
      // This fixture supplies the approval queue through its listing. An empty
      // live projection from the real server would supersede those synthetic rows.
      await phone.routeWebSocket('**/ws/control/events', socket => socket.close());
      await phone.route('**/api/sessions*', async route => {
        const response = await route.fetch();
        await route.fulfill({response, json: {...await response.json(), sessionRequests: requests}});
      });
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
      if (!await phone.locator('body').evaluate(body => body.classList.contains('drawer'))) await phone.locator('#btn-menu').tap();
      await phone.locator(`#list [data-id="${onlyA.name}"]`).first().tap();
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
      if (!await phone.locator('body').evaluate(body=>body.classList.contains('drawer'))) await phone.locator('#btn-menu').tap();
      await phone.locator('#workspace-menu-button').tap();
      await phone.getByRole('menu',{name:ui('workspaces.switchMenu')}).getByRole('menuitemradio',{name:'Beta',exact:true}).tap();
      await phone.waitForFunction(() => document.querySelector('.brand')?.textContent?.trim() === 'Beta');
      assert.equal(await phone.locator('.pane.active .p-full-name').textContent(), onlyA.name);
      assert.equal(await phone.locator('#line-text').inputValue(), 'draft for Alpha');

      // A Work workspace reads the tracker and joins its recorded conversation to the live mesh row.
      await phone.close();
      await page.bringToFront();
      await page.keyboard.press('Escape');
      await palette.waitFor({state:'hidden'});
      let heldMembership: Promise<void> | null = null;
      await page.route('**/api/work/v1', async route => {
        const body = route.request().postDataJSON();
        if (body.op === 'products') return route.fulfill({json:{categories:[{key:'nl',name:'Nomadic Labs',
          products:[{id:'continuous-audit'},{id:'octarizer',parent:'continuous-audit'}]}],truncated:false}});
        if (body.op === 'projects') return route.fulfill({json:{projects:[],total:0,truncated:false}});
        if (body.op === 'sessions-of') {
          if (heldMembership) await heldMembership;
          return route.fulfill({json:{schema:1,command:'sessions-of',
            scope:{kind:'product',id:'octarizer'},sessions:[{name:'work-conversation',agent:'claude'}],total:1,truncated:false}});
        }
        return route.continue();
      });
      workListing = true;
      await page.evaluate(() => refresh());
      await brand.click();
      await workspaceMenu.getByRole('menuitem',{name:ui('workspaces.createMenu')}).click();
      const workForm = page.getByRole('dialog',{name:ui('workspaces.createTitle')});
      await workForm.getByLabel(ui('workspaces.project'),{exact:true}).selectOption('product:octarizer');
      await workForm.getByRole('button',{name:ui('common.save'),exact:true}).click();
      await workForm.waitFor({state:'hidden'});
      assert.equal(await config.isVisible(),true);
      await config.locator('.config-nav-button[data-section-id=workspaces][aria-current=true]').waitFor();
      await closeConfig();
      await page.locator(`#list [data-id="${shared.name}"]`).first().waitFor({state:'visible'});
      assert.equal(await page.locator(`#list [data-id="${onlyA.name}"]`).count(),0,'unassociated native member is outside Work scope');
      assert.equal(await page.locator(`#list [data-id="${onlyB.name}"]`).count(),0,'same conversation ID with wrong agent stays outside Work scope');
      await page.locator(`#list [data-id="${shared.name}"]`).first().click();
      await page.waitForFunction(({name}) => sessionWorkspaces.lastSession()?.name === name, shared);
      assert.deepEqual(await page.evaluate(() => sessionWorkspaces.lastSession()),shared,'Work selection remembers the exact Mesh incarnation');

      // Restrict requests immediately, even while the selected Work scope is loading.
      await selectWorkspace(ui('workspaces.all'));
      heldMembership=new Promise(resolve=>{releaseWorkMembership=resolve;});
      await selectWorkspace('octarizer');
      await page.waitForFunction(()=>document.querySelector('.brand')?.textContent?.trim()==='octarizer');
      assert.equal(await page.evaluate(source=>shouldPromptWorkspaceRequest(source),{id:onlyB.name,created:onlyB.created}),false,
        'a deferred Work membership read cannot leave All sessions request eligibility active');
      releaseWorkMembership();heldMembership=null;

    } finally {
      releaseWorkMembership();
      releaseOtherListing();
      releaseWorkspaceImport();
      await desk.stop();
      await browser.close();
    }
  });
test('shared profiles refresh across clean fronts without losing a selection, draft or open pane',
  {skip, timeout: 45_000}, async () => {
    const browser = await launch();
    const desk = await Desk.start(browser).catch(async error => { await browser.close(); throw error; });
    let release = () => {};
    try {
      await desk.newShell('profile-pane', desk.mesh.home);
      const a = await desk.open();
      const session = await a.evaluate(async () => {
        const {name, created} = (await (await fetch('/api/sessions')).json()).mesh[0];
        return {name, created};
      });
      const logo = 'data:image/png;base64,' + fs.readFileSync(path.join(import.meta.dirname,'../static/icons/icon-192.png')).toString('base64');
      const alpha = {id:'alpha', title:'Alpha', logo:'', account:'profile-a', theme:'light', sizeTakeover:'manual',
        work:{kind:'product',id:'alpha'}, overrides:[{session,linked:true}]};
      const beta = {...alpha,id:'beta',title:'Beta',theme:'default',sizeTakeover:'auto',work:{kind:'product',id:'beta'}};
      const write = async (revision:number, profiles:typeof alpha[]) => {
        const status = await a.evaluate(async payload => (await fetch('/api/workspaces', {
          method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(payload),
        })).status, {revision, profiles});
        assert.equal(status,200);
      };
      await write(0,[alpha,beta]);
      const b = await desk.open();
      b.setDefaultTimeout(7500);
      await b.route('**/api/work/v1', async route => {
        const {op,args} = route.request().postDataJSON();
        if (op === 'products') return route.fulfill({json:{categories:[{key:'zone',name:'Zone',products:[{id:'alpha'},{id:'beta'}]}],truncated:false}});
        if (op === 'projects') return route.fulfill({json:{projects:[],total:0,truncated:false}});
        if (op === 'sessions-of') return route.fulfill({json:{schema:1,command:op,scope:{kind:'product',id:args.product},sessions:[],total:0,truncated:false}});
        await route.continue();
      });
      await b.waitForFunction(() => sessionWorkspaces !== null);
      await b.evaluate(() => startSessionWorkspaces());
      assert.equal(await b.evaluate(() => sessionWorkspaces.active()),null);
      await b.locator('#workspace-menu-button').click();
      await b.getByRole('menuitemradio',{name:'Alpha'}).click();
      assert.deepEqual(await b.evaluate(() => sessionWorkspaces.active()),alpha);
      await b.locator('#list [data-id="profile-pane"]').first().click();
      await b.waitForFunction(() => document.querySelector('.pane.active .p-full-name')?.textContent === 'profile-pane');
      await b.locator('#btn-config').click();
      await showSection(b,'workspaces');
      await b.locator('#workspace-select').selectOption('beta');
      await b.getByRole('button',{name:ui('workspaces.edit'),exact:true}).click();
      const draft = b.getByRole('dialog',{name:ui('workspaces.editTitle')}).getByLabel(ui('workspaces.name'),{exact:true});
      await draft.fill('My unfinished name');
      const old = new Promise<void>(resolve => { release = resolve; });
      let started!: () => void;
      const holding = new Promise<void>(resolve => {started = resolve;});
      await b.route('**/api/workspaces', async route => {
        const response = await route.fetch();
        started();
        await old;
        await route.fulfill({response});
      }, {times:1});
      const delayed = b.evaluate(() => startSessionWorkspaces());
      await holding;
      const renamed = {...alpha, title:'Alpha revised', theme:'solarized-dark', logo};
      await write(1,[renamed,beta]);
      await b.evaluate(() => startSessionWorkspaces());
      release();
      await delayed;
      assert.deepEqual(await b.evaluate(() => sessionWorkspaces.active()),beta);
      assert.equal(await b.locator('#workspace-select option[value=alpha]').textContent(), renamed.title);
      assert.equal(await draft.inputValue(),'My unfinished name');
      await b.keyboard.press('Escape');
      await b.locator('#workspace-select').selectOption('alpha');
      assert.deepEqual(await b.evaluate(() => sessionWorkspaces.active()),renamed);
      assert.equal(await b.evaluate(() => sizeTakeoverMode()), 'manual');
      await b.locator('#dlg-config [data-close-dialog]').click();

      await b.route('**/api/workspaces', route => route.fulfill({status:206, json:{revision:3,profiles:[]}}));
      await b.reload();
      await b.locator('#foot').filter({hasText:ui('workspaces.unavailable')}).waitFor();
      assert.equal(await b.evaluate(() => sessionStorage.getItem('mesh.selectedWorkspace')),'alpha');
      await b.unroute('**/api/workspaces');
      await b.route('**/api/workspaces', route => route.fulfill({status:503}));
      await b.reload();
      await b.locator('#foot').filter({hasText:ui('workspaces.unavailable')}).waitFor();
      assert.equal(await b.evaluate(() => sessionStorage.getItem('mesh.selectedWorkspace')),'alpha');
      const defaults = () => b.evaluate(() => ['mesh.theme','mesh.sizeTakeover','mesh.palette'].map(key => localStorage.getItem(key)));
      const original = await defaults();
      await b.evaluate(() => {
        const theme = document.querySelector<HTMLSelectElement>('#theme-select')!;
        theme.value = 'nord';
        theme.dispatchEvent(new Event('change'));
        const palette = document.querySelector<HTMLTextAreaElement>('#palette-text')!;
        palette.value = '{"--bg":"#234567"}';
        document.querySelector<HTMLButtonElement>('#palette-apply')!.click();
      });
      assert.equal(await b.locator('#theme-select option[value=palette]').count(),0);
      await b.locator('#btn-config').click();
      await showSection(b,'terminal');
      await b.locator('input[name="size-takeover"][value="manual"]').evaluate((input:HTMLInputElement) => {
        input.checked = true;
        input.dispatchEvent(new Event('change',{bubbles:true}));
      });
      assert.deepEqual(await defaults(),original,'unresolved workspace must not change any All sessions preference');
      await b.locator('#dlg-config [data-close-dialog]').click();
      await b.unroute('**/api/workspaces');
      await b.evaluate(() => startSessionWorkspaces());
      assert.equal(await b.evaluate(() => sizeTakeoverMode()), 'manual');
      assert.equal(await b.locator('#theme-select').inputValue(),renamed.theme);
      assert.deepEqual(await b.evaluate(() => sessionWorkspaces.active()),renamed);
      await b.locator('#btn-config').click();
      await showSection(b,'workspaces');
      await b.getByRole('button',{name:ui('workspaces.edit'),exact:true}).click();
      await draft.fill('Still editing');
      await b.route('**/api/workspaces', route => route.fulfill({json:{revision:3}}), {times:1});
      await b.evaluate(() => startSessionWorkspaces());
      assert.deepEqual(await b.evaluate(() => sessionWorkspaces.active()),renamed);
      await b.route('**/api/workspaces', route => route.fulfill({status:206,json:{revision:3,profiles:[]}}), {times:1});
      await b.evaluate(() => startSessionWorkspaces());
      assert.deepEqual(await b.evaluate(() => sessionWorkspaces.active()),renamed);
      await write(2,[beta]);
      await b.evaluate(() => startSessionWorkspaces());
      assert.equal(await b.evaluate(() => sessionStorage.getItem('mesh.selectedWorkspace')),null);
      assert.equal(await b.evaluate(() => sessionWorkspaces.active()),null);
      assert.equal(await b.evaluate(() => sizeTakeoverMode()),'auto');
      assert.equal(await draft.inputValue(),'Still editing');
      assert.equal(await b.locator('.pane.active .p-full-name').textContent(),'profile-pane');
      assert.equal(await b.locator('#flash').textContent(),ui('workspaces.removed'));
      assert.equal(await b.locator('.workspace-dialog [role=status]').textContent(),ui('workspaces.removed'));
    } finally {
      release();
      await desk.stop();
      await browser.close();
    }
  });
