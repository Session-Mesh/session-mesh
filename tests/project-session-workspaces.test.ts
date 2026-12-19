// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readSessionWorkspaces, workspaceSessionKeys} from '../static/project-session-workspaces.ts';

const row = {id: 'workspace', title: 'Release', projectId: 'native', machineId: 'runner',
  account: 'work', theme: 'default', sizeTakeover: 'manual', logo: 'data:image/png;base64,AAAA'};

test('a session workspace restores browser preferences and its exact last session', () => {
  const identity = {name: 'planning', created: 7.25};
  const saved = readSessionWorkspaces({active: row.id, profiles: [row, row], last: {[row.id]: identity}});
  assert.deepEqual(saved, {active: row.id, profiles: [row], last: {[row.id]: identity}});
});

test('workspace profiles with remote or SVG logo values cannot be restored', () => {
  for (const logo of ['https://example.test/a.png', 'data:image/svg+xml;base64,AAAA', 'data:image/jpeg;base64,' + 'A'.repeat(150_000)]) {
    const saved = readSessionWorkspaces({active: row.id, profiles: [{...row, logo}], last: {}});
    assert.deepEqual(saved, {active: null, profiles: [], last: {}});
  }
});

test('project scope deduplicates direct links and participation by runner and incarnation', () => {
  const same = {name: 'shared', created: 1.25};
  const keys = workspaceSessionKeys({
    complete: true, omitted_fields: [],
    sessions: [same, {...same, machine_id: 'runner'}, {name: 'remote', created: 2, machine_id: 'other'}],
    participations: [
      {id: 'direct', recorded_relation: 'active', target: {kind: 'mesh', ...same}},
      {id: 'latter', recorded_relation: 'saved', target: {kind: 'mesh', name: same.name, created: 3}},
      {id: 'history', recorded_relation: 'historical', target: {kind: 'history', agent: 'codex', conversation_id: 'shared'}},
    ],
  }, 'runner');
  assert.deepEqual([...keys], ['["shared",1.25]', '["shared",3]']);
});

import fs from 'node:fs/promises';
import path from 'node:path';
import {build} from 'esbuild';
import {chromium} from 'playwright-core';
import {chromiumLaunchOptions} from './helpers/browser-launch.ts';

const executable = process.env.MESH_CHROMIUM ?? '';
const root = path.resolve(import.meta.dirname, '..');

test('workspace configuration edits exact links and requires reload after a lost write receipt in Chromium',
  {skip: !executable && !process.env.MESH_REQUIRE_BROWSER, timeout: 30000}, async () => {
    const source = await build({stdin: {contents: `
      export {mountSessionWorkspaces} from './static/project-session-workspaces.ts';
    `, resolveDir: root}, bundle: true, globalName: 'Fixture', format: 'iife', write: false});
    const messages = JSON.parse(await fs.readFile(path.join(root, 'static/i18n/en.json'), 'utf8'));
    const browser = await chromium.launch(chromiumLaunchOptions(executable, ['--no-sandbox']));
    try {
      const page = await browser.newPage({viewport: {width: 390, height: 640}, hasTouch: true});
      page.setDefaultTimeout(5000);
      await page.route('http://127.0.0.1:8080/', route => route.fulfill({
        contentType: 'text/html', body: '<dialog open><section id="workspace-config"></section></dialog>',
      }));
      await page.goto('http://127.0.0.1:8080/');
      await page.addStyleTag({path: path.join(root, 'static/style.css')});
      await page.addScriptTag({content: source.outputFiles[0].text});
      await page.evaluate(messages => {
        const win = window as any;
        const boot = 'a'.repeat(64);
        const projects = [{id: 'p-a', title: 'Release'}, {id: 'p-b', title: 'Support'}];
        const sessions = [{name: 'shared', created: 1.25, label: 'Shared'}, {name: 'exclusive', created: 2, label: 'Exclusive'}];
        const links: Record<string, {name:string; created:number}[]> = {
          'p-a': sessions.map(({name,created}) => ({name,created})), 'p-b': [sessions[0]].map(({name,created}) => ({name,created})),
        };
        const participations: {id:string; recorded_relation:string; role_label:string; target:{kind:string;name:string;created:number}}[] = [];
        let confirmedWrite: {project_id:string;request_id:string} | null = null;
        let revision = 1;
        win.calls = [];
        const request = async (url: string, init?: RequestInit) => {
          if (url === '/api/config') return Response.json({accounts: [{id: 'team-a', label: 'Team A'}, {id: 'team-b', label: 'Team B'}]});
          const request = JSON.parse(String(init?.body));
          win.calls.push(request);
          const base = {kind: 'mesh-project-reply', version: 1, op: request.op, status: 'ok', boot, machine_id: 'runner',
            revision: 'cfg1_' + String(revision).padStart(64, '0')};
          if (request.op === 'project_capabilities') return Response.json({...base, features: ['project-memberships/1']});
          if (request.op === 'project_list') return Response.json({...base, projects, complete: true, total: projects.length});
          if (request.op === 'project_read') {
            if (request.memberships !== true) throw Error('unqualified');
            const rows = links[request.project_id];
            const recorded = request.project_id === 'p-b' ? participations : [];
            const project = {...projects.find(row => row.id === request.project_id),
              folders_total: 0, sources_total: 0, sessions_total: rows.length, participations_total: recorded.length};
            return Response.json({...base, project, membership: {sessions: rows, participations: recorded, complete: true, omitted_fields: []}});
          }
          if (request.op === 'project_settings') {
            if (request.expected_revision !== base.revision) return Response.json({...base, status: 'conflict'});
            for (const {session, linked} of request.patch.session_changes) {
              const rows = links[request.project_id];
              links[request.project_id] = rows.filter(row => row.name !== session.name || row.created !== session.created);
              if (linked) links[request.project_id].push(session);
            }
            if (request.project_id === 'p-a' && win.loseNextReceipt) {
              win.loseNextReceipt = false;
              confirmedWrite = {project_id: request.project_id, request_id: request.request_id};
              revision++;
              participations.push({id:'new-role', recorded_relation:'active', role_label:'reviewer',
                target: {kind:'mesh',name:'shared',created:1.25}});
              revision++;
              throw Error('reply lost');
            }
            return Response.json({...base, revision: 'cfg1_' + String(++revision).padStart(64, '0'),
              project_id: request.project_id, request_id: request.request_id, result: 'updated'});
          }
          if (request.op === 'project_status' && confirmedWrite?.request_id === request.request_id) {
            return Response.json({...base, ...confirmedWrite, intent_state:'confirmed', intent_kind:'settings'});
          }
          throw Error('unexpected request');
        };
        const options = {root: document.getElementById('workspace-config'), request,
          translate: (key:string,args?:Record<string,string>) =>
            (messages[key] || key).replace(/\{(\w+)\}/g, (_:string,name:string) => args?.[name] ?? ''),
          storage: {read: () => JSON.parse(localStorage.getItem('test-workspaces') || 'null'),
            write: (data:unknown) => { localStorage.setItem('test-workspaces', JSON.stringify(data)); return true; }},
          sessions: () => sessions, themes: () => [{id: 'default',label: 'Default'}, {id: 'other',label: 'Dark'}],
          onChange: (_:unknown, state:string) => { win.projectState = state; }};
        win.remount = () => {
          win.controller?.dispose();
          win.controller = win.Fixture.mountSessionWorkspaces(options);
        };
        win.remount();
      }, messages);
      const create = async (project: string, account: string, theme: string, logo: string) => {
        await page.getByRole('button', {name:'Create workspace…'}).click();
        const dialog = page.getByRole('dialog', {name:'Create a workspace'});
        await dialog.getByLabel('Project', {exact:true}).selectOption(project);
        await dialog.getByLabel('Default account for new sessions').selectOption(account);
        await dialog.getByLabel('Colour theme').selectOption(theme);
        await dialog.getByLabel('Logo', {exact:false}).setInputFiles(path.join(root, 'static/icons', logo));
        await dialog.locator('.workspace-logo-preview').waitFor({state:'visible'});
        await dialog.getByRole('button', {name:'Save',exact:true}).click();
        await dialog.waitFor({state:'hidden'});
        await page.waitForFunction(() => (window as any).projectState === 'ready');
      };
      await create('p-a', 'team-a', 'default', 'icon-192.png');
      await create('p-b', 'team-b', 'other', 'icon-512.png');
      const read = () => page.evaluate(() => {
        const controller = (window as any).controller;
        return {active: controller.active(), shared: controller.includes({name:'shared',created:1.25}),
          exclusive: controller.includes({name:'exclusive',created:2})};
      });
      const second = await read();
      assert.deepEqual([second.active.title,second.active.theme,second.active.account,second.shared,second.exclusive],
        ['Support','other','team-b',true,false]);
      await page.getByLabel('Active workspace').selectOption({label:'Release'});
      await page.waitForFunction(() => (window as any).projectState === 'ready');
      const first = await read();
      assert.deepEqual([first.active.title,first.active.theme,first.active.account,first.shared,first.exclusive],
        ['Release','default','team-a',true,true]);
      assert.ok(first.active.logo.startsWith("data:image/png;base64,"));
      assert.ok(second.active.logo.startsWith("data:image/png;base64,"));
      assert.notEqual(first.active.logo, second.active.logo);
      await page.getByRole('button', {name:'Manage project sessions…'}).click();
      const associations = page.getByRole('dialog', {name:'Sessions in Release'});
      await associations.getByLabel('Exclusive').uncheck();
      await associations.getByRole('button', {name:'Save',exact:true}).click();
      await associations.waitFor({state:'hidden'});
      await page.waitForFunction(() => !(window as any).controller.includes({name:'exclusive',created:2}));
      const write = await page.evaluate(() => (window as any).calls.find((request:any) => request.op === 'project_settings'));
      assert.deepEqual(write.patch.session_changes, [{session:{name:'exclusive',created:2},linked:false}]);
      await page.evaluate(() => (window as any).remount());
      await page.waitForFunction(() => (window as any).projectState === 'ready');
      assert.deepEqual(await read(), {...first, exclusive:false});

      await page.evaluate(() => {
        const win = window as any;
        win.calls.length = 0;
        win.loseNextReceipt = true;
        win.controller.editSession({name:'shared', created:1.25, label:'Shared'});
      });
      const sessionProjects = page.getByRole('dialog', {name:'Projects for Shared'});
      await sessionProjects.getByLabel('Release').uncheck();
      await sessionProjects.getByLabel('Support').uncheck();
      await sessionProjects.getByRole('button', {name:'Save',exact:true}).click();
      const reload = sessionProjects.getByRole('button', {name:'Reload associations'});
      await reload.waitFor();
      const mutationCalls = await page.evaluate(() => (window as any).calls
        .filter((request:any) => request.op === 'project_settings' || request.op === 'project_status')
        .map((request:any) => [request.op, request.project_id]));
      assert.deepEqual(mutationCalls, [['project_settings','p-a'], ['project_status','p-a']],
        'a status-only receipt must never authorize the queued unlink in Support');
      await reload.click();
      await sessionProjects.getByLabel('Support').waitFor();
      assert.equal(await sessionProjects.getByLabel('Release').isChecked(), false, 'Release unlink persisted');
      assert.equal(await sessionProjects.getByLabel('Support').isChecked(), true, 'Support association survived');
    } finally { await browser.close(); }
  });
