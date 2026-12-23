// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readSessionWorkspaces, workspaceSessionKeys, workSessionKeys} from '../static/project-session-workspaces.ts';

const row = {id: 'workspace', title: 'Release', projectId: 'native', machineId: 'runner',
  account: 'work', theme: 'default', sizeTakeover: 'manual', logo: 'data:image/png;base64,AAAA'};

test('only a complete versioned collection is authoritative', () => {
  const valid = {revision: 1, profiles: [row]};
  assert.deepEqual(readSessionWorkspaces(valid), valid);
  for (const bad of [null, {}, {profiles: []}, {revision: 1}, {revision: -1, profiles: []},
    {...valid, profiles: [row, row]}, {...valid, profiles: [row, {}]}, {...valid, profiles: Array(21).fill(row)}])
    assert.equal(readSessionWorkspaces(bad), null);
  for (const logo of ['https://example.test/a.png', 'data:image/svg+xml;base64,AAAA', 'data:image/jpeg;base64,' + 'A'.repeat(150_000)])
    assert.equal(readSessionWorkspaces({revision: 2, profiles: [{...row, logo}]}), null);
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

test('Work references resolve conversations by agent and exact current sessions, with no ambiguous or stale name match', () => {
  const live = [
    {name:'octarizer-shell', created:100, label:'Octarizer', agent:'claude', conversation:'conversation'},
    {name:'same-id-other-agent', created:101, label:'Other', agent:'codex', conversation:'conversation'},
    {name:'reused-name', created:200, label:'Replacement', agent:'claude'},
    {name:'current-name', created:100, label:'Current', agent:'claude'},
    {name:'collision-one', created:100, label:'One', agent:'claude', conversation:'ambiguous'},
    {name:'collision-two', created:101, label:'Two', agent:'claude', conversation:'ambiguous'},
  ];
  const records = {sessions: [
    {name:'conversation', agent:'claude', last:'1970-01-01T00:00:01Z'},
    {name:'reused-name', agent:'claude', last:'1970-01-01T00:00:01Z'},
    {name:'current-name', agent:'claude', last:'1970-01-01T00:02:00Z'},
    {name:'ambiguous', agent:'claude', last:null},
  ], total:4, omitted:0, partial:false};
  const result = workSessionKeys(records, live, []);
  assert.deepEqual([...result.keys], ['["octarizer-shell",100]', '["current-name",100]']);
  assert.equal(result.ambiguous, true);
  const manual = workSessionKeys(records, live, [
    {session:{name:'octarizer-shell',created:100},linked:false},
    {session:{name:'same-id-other-agent',created:101},linked:true},
  ]);
  assert.deepEqual([...manual.keys], ['["current-name",100]', '["same-id-other-agent",101]']);
});

test('Work profiles and exact links round-trip without interpreting native project names', () => {
  const {projectId, machineId, ...preferences} = row;
  const work = {...preferences,id:'work',work:{kind:'product',id:'continuous-audit'},
    overrides:[{session:{name:'planning',created:1},linked:true}]};
  assert.deepEqual(readSessionWorkspaces({revision:3,profiles:[row,work]}),
    {revision:3,profiles:[row,work]});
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
          if (url === '/api/workspaces') {
            win.shared ??= {revision: 0, profiles: []};
            if (init?.body) {
              const next = JSON.parse(String(init.body));
              if (win.pauseConversion && next.profiles.some((p:any) => p.id === 'p-a' && p.work)) {
                win.pauseConversion = false;
                await new Promise(resolve => { win.resumeConversion = resolve; });
              } else if (win.pauseConfirmation) {
                win.pauseConfirmation = false;
                await new Promise(resolve => { win.resumeConfirmation = resolve; });
              }
              if (win.failWrite) return new Response('', {status:503});
              if (next.revision !== win.shared.revision) return new Response('', {status:409});
              win.shared = {...next, revision: next.revision + 1};
            }
            return Response.json(win.shared);
          }
          if (url === '/api/config') return Response.json({accounts: [{id: 'team-a', label: 'Team A'}, {id: 'team-b', label: 'Team B'}]});
          const request = JSON.parse(String(init?.body));
          win.calls.push(request);
          if (url === '/api/work/v1') {
            if (request.op === 'products') return Response.json({categories:[{key:'zone',name:'Zone',products:[{id:'support'}]}],truncated:false});
            if (request.op === 'projects') return Response.json({projects:[],total:0,truncated:false});
            if (request.op === 'sessions-of') return Response.json({schema:1,command:'sessions-of',scope:{kind:'product',id:'support'},sessions:[],total:0,truncated:false});
          }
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
          selection: {read: () => sessionStorage.getItem('test-workspaces'),
            write: (id:string|null) => {if (id) sessionStorage.setItem('test-workspaces',id); else sessionStorage.removeItem('test-workspaces');}},
          sessions: () => sessions, themes: () => [{id: 'default',label: 'Default'}, {id: 'other',label: 'Dark'}],
          onChange: (_:unknown, state:string) => { win.projectState = state; }};
        win.remount = () => {
          win.controller?.dispose();
          win.controller = win.Fixture.mountSessionWorkspaces(options);
        };
        win.remount();
        win.openPeer = async () => {
          win.peer = win.Fixture.mountSessionWorkspaces({...options, root:document.createElement('section'),
            selection:{read:() => 'p-a', write:() => {}}, onChange:() => {}});
          await win.peer.ready;
        };
      }, messages);
      const create = async (project: string, account: string, theme: string, logo: string) => {
        // Legacy profiles are loaded by their exact native IDs and remain editable.
        await page.evaluate(project => {
          const win = window as any;
          win.shared.profiles.push({id:project, projectId:project, machineId:'runner', title:project === 'p-a' ? 'Release' : 'Support',
            account:'', theme:'default', sizeTakeover:'auto', logo:''});
          win.shared.revision++;
          sessionStorage.setItem('test-workspaces', project);
          win.remount();
        }, project);
        await page.getByRole('button', {name:'Edit…',exact:true}).click();
        const dialog = page.getByRole('dialog', {name:'Edit workspace'});
        await dialog.getByLabel('Product or project', {exact:true}).selectOption(`native:runner:${project}`);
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
      const revision = () => page.evaluate(() => (window as any).shared.revision);
      const before = await revision();
      await page.getByRole('button', {name:'Manage project sessions…'}).click();
      const associations = page.getByRole('dialog', {name:'Sessions in Release'});
      await associations.getByLabel('Exclusive').uncheck();
      await associations.getByRole('button', {name:'Save',exact:true}).click();
      await associations.waitFor({state:'hidden'});
      await page.waitForFunction(() => !(window as any).controller.includes({name:'exclusive',created:2}));
      const write = await page.evaluate(() => (window as any).calls.find((request:any) => request.op === 'project_settings'));
      assert.equal(await revision(),before+1,'native membership advances the shared revision');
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
      assert.equal(await revision(),before+2,'a recovered native confirmation also advances the shared revision');
      await reload.click();
      await sessionProjects.getByLabel('Support').waitFor();
      assert.equal(await sessionProjects.getByLabel('Release').isChecked(), false, 'Release unlink persisted');
      assert.equal(await sessionProjects.getByLabel('Support').isChecked(), true, 'Support association survived');
      await sessionProjects.getByRole('button',{name:'Close',exact:true}).click();

      // B has read the native links, but its conversion has not reached the server.
      await page.evaluate(async () => { const w = window as any; await w.openPeer(); w.pauseConversion = true; });
      await page.getByRole('button',{name:'Edit…',exact:true}).click();
      const conversion = page.getByRole('dialog',{name:'Edit workspace'});
      await conversion.getByLabel('Product or project',{exact:true}).selectOption('product:support');
      await conversion.getByLabel('Name',{exact:true}).fill('Release draft');
      const saveConversion = () => conversion.getByRole('button',{name:'Save',exact:true}).click();
      await saveConversion();
      await page.waitForFunction(() => !!(window as any).resumeConversion);
      assert.equal(await page.evaluate(async () => {
        const w = window as any;
        const linked = await w.peer.linkCreated(w.peer.active(), {name:'new-release',created:10.25});
        w.resumeConversion();
        w.resumeConversion = null;
        return linked;
      }),true);
      await conversion.getByText(messages['workspaces.conflict'],{exact:true}).waitFor();
      assert.equal(await conversion.getByLabel('Name',{exact:true}).inputValue(),'Release draft');
      assert.equal((await read()).active.projectId,'p-a');
      assert.equal(await page.evaluate(async () => {
        const w = window as any;
        return w.peer.linkCreated(w.peer.active(),{name:'new-release',created:10.25});
      }),true);
      assert.equal(await revision(),before+4,'an existing exact link still fences concurrent conversions');

      // Retry from a fresh native read. This time the conversion wins after a native
      // write, but before that writer confirms its scope with the shared server.
      await page.evaluate(async () => {
        const w = window as any;
        await w.controller.refresh();
        w.pauseConversion = true;
      });
      await saveConversion();
      await page.waitForFunction(() => !!(window as any).resumeConversion);
      await page.evaluate(() => {
        const w = window as any;
        w.pauseConfirmation = true;
        w.late = w.peer.linkCreated(w.peer.active(), {name:'late-release',created:11});
      });
      await page.waitForFunction(() => !!(window as any).resumeConfirmation);
      await page.evaluate(() => (window as any).resumeConversion());
      await conversion.waitFor({state:'hidden'});
      assert.equal(await page.evaluate(async () => {
        const w = window as any;
        w.resumeConfirmation();
        return w.late;
      }),false,'the obsolete native association is not confirmed or relaunched');
      assert.deepEqual((await read()).active.overrides,[{session:{name:'new-release',created:10.25},linked:true}]);
      await page.getByLabel('Active workspace').selectOption({label:'Support'});
      await page.waitForFunction(() => (window as any).projectState === 'ready');
      await page.getByRole('button',{name:'Edit…',exact:true}).click();
      const migration = page.getByRole('dialog',{name:'Edit workspace'});
      await migration.getByLabel('Product or project',{exact:true}).selectOption('product:support');
      await migration.getByRole('button',{name:'Save',exact:true}).click();
      await migration.waitFor({state:'hidden'});
      await page.waitForFunction(() => (window as any).projectState === 'ready');
      const migrated = await read();
      assert.deepEqual(migrated.active.work,{kind:'product',id:'support'});
      assert.equal(migrated.shared,true,'explicit legacy associations are imported into the selected Work workspace');
      await page.getByLabel('Active workspace').selectOption({label:'All sessions'});
      await page.evaluate(() => (window as any).controller.editSession({name:'shared',created:1.25,label:'Shared'}));
      const workLinks = page.getByRole('dialog',{name:'Projects for Shared'});
      await workLinks.getByRole('button',{name:'Legacy local projects…'}).click();
      await workLinks.getByLabel('Release').waitFor();
      assert.equal(await workLinks.getByLabel('Support').isChecked(),true,
        'the native registry remains accessible from All sessions alongside Work profiles');
    } finally { await browser.close(); }
  });

test('Work workspace selects the Projects tree and filters live sessions without writing tracker events',
  {skip: !executable && !process.env.MESH_REQUIRE_BROWSER, timeout: 30000}, async () => {
    const source = await build({stdin:{contents:`export {mountSessionWorkspaces} from './static/project-session-workspaces.ts';`,
      resolveDir:root}, bundle:true, globalName:'Fixture', format:'iife', write:false});
    const messages = JSON.parse(await fs.readFile(path.join(root, 'static/i18n/en.json'), 'utf8'));
    const browser = await chromium.launch(chromiumLaunchOptions(executable, ['--no-sandbox']));
    try {
      const context = await browser.newContext();
      const page = await context.newPage();
      page.setDefaultTimeout(5000);
      await page.route('http://127.0.0.1:8080/', route => route.fulfill({contentType:'text/html',body:'<section id="workspace-config"></section>'}));
      await page.goto('http://127.0.0.1:8080/');
      await page.addScriptTag({content:source.outputFiles[0].text});
      await page.evaluate(messages => {
        const win = window as any;
        const names = ['octez','octez-manager','bounty','continuous-audit','cabal','harnesses','garden','findex','checkins','nl-general','claudoc'];
        const products = [...names.map(id => ({id})),{id:'octarizer',parent:'continuous-audit'}];
        const projects = [{id:'P-01',product:'findex',title:'Daemon à webhooks + intégration de findex'},
          {id:'P-02',product:'findex',title:'MCP findings : interrogation des findings via MCP distant'}];
        win.sessions = [{name:'octarizer-actual',created:1,label:'Actual',agent:'claude',conversation:'conversation-a'},
          {name:'inferred',created:1.5,label:'Another session',agent:'claude',conversation:'conversation-b'},
          {name:'similar-title',created:2,label:'Octarizer',agent:'codex',conversation:'conversation-a'}];
        win.calls = [];
        win.workStatus = 'ready';
        const request = async (url:string, init:RequestInit) => {
          if (url === '/api/workspaces') {
            win.shared ??= {revision: 0, profiles: []};
            if (init?.body) {
              const next = JSON.parse(String(init.body));
              if (win.failWrite) return new Response('', {status:503});
              if (win.provisional) return Response.json({...next, revision:next.revision+1}, {status:202});
              if (next.revision !== win.shared.revision) return new Response('', {status:409});
              win.shared = {...next, revision: next.revision + 1};
            }
            return Response.json(win.shared);
          }
          if (url === '/api/config') return Response.json({accounts:[]});
          if (url !== '/api/work/v1') throw Error('native registry must not be used by new Work profiles');
          const body = JSON.parse(String(init.body)); win.calls.push(body);
          if (body.op === 'products') return Response.json({categories:[{key:'nl',name:'Nomadic Labs',products}],truncated:false});
          if (body.op === 'projects') return Response.json({projects,total:projects.length,truncated:false});
          if (body.op === 'sessions-of') {
            if (win.workStatus === 'unavailable') return new Response('',{status:503});
            const kind = body.args.product ? 'product' : 'project';
            return Response.json({schema:1,command:'sessions-of',scope:{kind,id:body.args[kind]},
              sessions:[{name:'conversation-a',agent:'claude'},{name:'conversation-b',agent:'claude'}],total:win.workStatus === 'partial' ? 3 : 2,
              truncated:win.workStatus === 'partial'});
          }
          throw Error('unexpected write');
        };
        const options = {root:document.getElementById('workspace-config'), request,
          translate:(key:string,args?:Record<string,string>) => (messages[key] || key).replace(/\{(\w+)\}/g, (_:string,name:string) => args?.[name] ?? ''),
          selection: {read: () => sessionStorage.getItem('work-test'),
            write: (id:string|null) => {if (id) sessionStorage.setItem('work-test',id); else sessionStorage.removeItem('work-test');}},
          sessions:() => win.sessions, themes:() => [{id:'default',label:'Default'}],
          onChange:(_:unknown,state:string) => {win.projectState=state;}};
        win.remount = () => {win.controller?.dispose();win.controller=win.Fixture.mountSessionWorkspaces(options);};
        win.remount();
      }, messages);
      await page.getByRole('button',{name:'Create workspace…'}).click();
      const dialog=page.getByRole('dialog',{name:'Create a workspace'});
      const picker=dialog.getByLabel('Product or project',{exact:true});
      await picker.locator('option').first().waitFor({state:'attached'});
      const labels=await picker.locator('option').allTextContents();
      for (const part of ['octez','octez-manager','bounty','continuous-audit','cabal','harnesses','garden','findex','checkins','nl-general','claudoc',
        'Daemon à webhooks + intégration de findex','MCP findings : interrogation des findings via MCP distant']) {
        assert.ok(labels.some(label => label.includes(part)),part);
      }
      assert.ok(labels.some(label => label === 'Nomadic Labs / continuous-audit / octarizer'));
      assert.ok(labels.every(label => !label.includes('Alpha') && !label.includes('Beta')));
      await picker.selectOption('product:octarizer');
      await dialog.getByRole('button',{name:'Save',exact:true}).click();
      await dialog.waitFor({state:'hidden'});
      await page.waitForFunction(() => (window as any).projectState === 'ready');
      const scope = await page.evaluate(() => (window as any).controller.active().work);
      assert.deepEqual(scope,{kind:'product',id:'octarizer'});
      const includes = (name:string,created:number) => page.evaluate(({name,created}) => (window as any).controller.includes({name,created}),{name,created});
      assert.equal(await includes('octarizer-actual',1),true);
      assert.equal(await includes('similar-title',2),false);
      await page.getByRole('button',{name:'Manage workspace sessions…'}).click();
      const management=page.getByRole('dialog',{name:'Sessions in octarizer'});
      await management.getByLabel('Actual').uncheck();
      await management.getByRole('button',{name:'Save',exact:true}).click();
      await management.waitFor({state:'hidden'});
      assert.equal(await includes('octarizer-actual',1),false);
      await page.getByRole('button',{name:'Manage workspace sessions…'}).click();
      await management.getByLabel('Actual').check();
      await management.getByRole('button',{name:'Save',exact:true}).click();
      await management.waitFor({state:'hidden'});
      assert.equal(await includes('octarizer-actual',1),true);
      await page.evaluate(() => {
        const w=window as any;
        w.sessions.push({name:'new-live',created:3,label:'New'});
        return w.controller.linkCreated(w.controller.active(),{name:'new-live',created:3});
      });
      assert.equal(await includes('new-live',3),true);
      assert.equal(await includes('new-live',4),false);
      await page.evaluate(() => {const w=window as any; w.workStatus='partial';return w.controller.refresh();});
      await page.waitForFunction(() => (window as any).projectState === 'partial');
      await page.evaluate(() => {const w=window as any;w.workStatus='unavailable';return w.controller.refresh();});
      await page.waitForFunction(() => (window as any).projectState === 'unavailable');
      assert.equal(await includes('octarizer-actual',1),true,'explicit link remains available when Work is unavailable');
      assert.equal(await includes('inferred',1.5),false,'unavailable Work data cannot assert inferred links');
      assert.equal(await includes('new-live',3),true);
      await page.evaluate(() => {const w=window as any;w.workStatus='ready';w.remount();});
      await page.waitForFunction(() => (window as any).projectState === 'ready');
      assert.equal(await includes('new-live',3),true);
      await page.getByRole('button',{name:'Create workspace…'}).click();
      await picker.selectOption('project:P-02');
      await dialog.getByRole('button',{name:'Save',exact:true}).click();
      await dialog.waitFor({state:'hidden'});
      await page.waitForFunction(() => (window as any).projectState === 'ready');
      assert.deepEqual(await page.evaluate(() => (window as any).controller.active().work),{kind:'project',id:'P-02'});
      assert.equal(await includes('octarizer-actual',1),true);
      assert.equal(await includes('new-live',3),false);

      // A stale form in this tab must retain an exact link written from a second tab.
      await page.getByRole('button',{name:'Edit…',exact:true}).click();
      const edit=page.getByRole('dialog',{name:'Edit workspace'});
      await edit.getByLabel('Name',{exact:true}).fill('MCP workspace');
      await page.evaluate(() => { (window as any).provisional = true; });
      await edit.getByRole('button',{name:'Save',exact:true}).click();
      await edit.getByText(messages['workspaces.saveError'],{exact:true}).waitFor();
      assert.equal(await edit.getByLabel('Name',{exact:true}).inputValue(),'MCP workspace');
      assert.notEqual(await page.evaluate(() => (window as any).controller.active().title),'MCP workspace');
      await page.evaluate(() => { (window as any).provisional = false; });
      await page.evaluate(() => {
        const w = window as any;
        w.shared.profiles.find((row:any) => row.id === w.controller.active().id).overrides.push({session:{name:'late',created:9},linked:true});
        w.shared.revision++;
        w.failWrite = true;
      });
      await edit.getByRole('button',{name:'Save',exact:true}).click();
      await edit.getByText(messages['workspaces.saveError'],{exact:true}).waitFor();
      assert.equal(await edit.getByLabel('Name',{exact:true}).inputValue(), 'MCP workspace');
      await page.evaluate(() => { (window as any).failWrite = false; });
      await edit.getByRole('button',{name:'Save',exact:true}).click();
      await edit.waitFor({state:'hidden'});
      assert.equal(await includes('late',9),true,'stale presentation edit preserved the other tab’s link');
      await page.getByRole('button',{name:'Edit…',exact:true}).click();
      await edit.getByLabel('Name',{exact:true}).fill('Stale title');
      await page.evaluate(() => {
        const w = window as any;
        w.originWorkspace = w.controller.active();
        w.shared.profiles.find((row:any) => row.id === w.originWorkspace.id).work={kind:'project',id:'P-01'};
        w.shared.revision++;
      });
      await edit.getByRole('button',{name:'Save',exact:true}).click();
      await edit.getByText(messages['workspaces.conflict'],{exact:true}).waitFor();
      assert.equal(await edit.getByLabel('Name',{exact:true}).inputValue(), 'Stale title');
      assert.equal(await page.evaluate(() => (window as any).controller.active().work.id),'P-01');
      await edit.getByRole('button',{name:'Close',exact:true}).click();
      assert.equal(await page.evaluate(() => {
        const w = window as any;
        return w.controller.linkCreated(w.originWorkspace, {name:'delayed',created:42});
      }),false,'a changed launch scope refuses the receipt');
      const origin = await page.evaluate(() => (window as any).controller.active());
      await page.getByLabel('Active workspace').selectOption({label:'octarizer'});
      assert.equal(await page.evaluate(origin => (window as any).controller.linkCreated(origin,{name:'delayed',created:42}), origin),true);
      assert.equal(await includes('delayed',42),false,'a late receipt does not change the selected workspace');
      await page.getByLabel('Active workspace').selectOption(origin.id);
      assert.equal(await includes('delayed',42),true);
      const calls=await page.evaluate(() => (window as any).calls);
      assert.ok(calls.some((call:{op:string,args:Record<string,string>}) => call.op === 'sessions-of' && call.args.project === 'P-02'));
      assert.ok(calls.every((call:{op:string}) => ['products','projects','sessions-of'].includes(call.op)));
    } finally {await browser.close();}
  });
