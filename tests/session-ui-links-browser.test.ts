// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { after, afterEach, before, describe, test } from 'node:test';
import type { Page } from 'playwright-core';
import { REPO, TerminalMesh, skip as noBrowser } from './terminal-browser-lib.ts';
import { openMobileActions } from './browser-fixtures/mobile-navigation.ts';

const reader = process.env.MESH_WORK_READ_CMD || path.join(REPO, 'ocaml/_build/default/work_read/bin/work_read_main.exe');
const skip = noBrowser || (!process.env.MESH_PTYHOST_CMD && !process.env.MESH_REQUIRE_BROWSER ? 'MESH_PTYHOST_CMD is required' : false)
  || (!fs.existsSync(reader) && !process.env.MESH_REQUIRE_WORK_READ ? 'built work-read required' : false);
const NAME = 'qa-prose-link', SOURCE = 'qa-prose-source', MISSING = 'qa-prose-missing';
const TASK = 'T-8e8e', QUESTION = 'N-0000d0c1';
const prose = `Read ${NAME}, mesh://${NAME}, ${MISSING}, mesh://${MISSING}, ${NAME.toUpperCase()}, https://example.test/${NAME} and ~/session-notes.md. The task ${TASK} and session mesh://${TASK}.`;
const markdown = `# A reference\n\nOpen ${NAME} or [the session](mesh://${NAME}).\n\n${MISSING} mesh://${MISSING}\n\nTask ${TASK}; [tracker-named session](mesh://${TASK}).\n\n\x60\x60\x60\nmesh://${NAME}\n\x60\x60\x60\n\n<span data-mesh-session-reference="mesh://${NAME}">untrusted markup</span>\n\n` +
  Array.from({length:4200},(_,i)=>`word${i}`).join(" ") + `\n\n[late reference](mesh://${NAME})\n`;
const projectsEvents = [
  {ts:'2026-11-07T09:00:00Z', task:TASK, type:'created', title:`Layout task ${NAME}`,project:'gateway',category:'platform',priority:'P1',status:'todo'},
  {ts:'2026-11-07T09:01:00Z', task:TASK, type:'set', field:'project', to:'P-5e6f'},
  {ts:'2026-11-07T09:02:00Z', task:TASK, type:'session_linked',agent:'codex',session:NAME,host:'fictional-host',repo:null,branch:null},
  {ts:'2026-11-08T09:00:00Z', task:TASK, type:'question', id:QUESTION, text:prose,agent:'claude',session:NAME},
];
let scratch = '', mesh: TerminalMesh;
const pages: Page[] = [];
const errors: string[] = [];
declare const active: {id:string} | null;
declare const panes: {id:string; el:HTMLElement}[];
declare function addPane(id:string): unknown;
declare function setActive(pane:unknown): void;
declare function setTab(tab:string): void;
declare function setExplorer(on:boolean): void;
declare function find(id:string): {created:number;kind:string} | undefined;
declare function refresh(): Promise<unknown>;
declare function openWeb(target:string): Promise<void>;
declare function openSession(id:string): void;

before(async () => {
  if (skip) return;
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'proselink-'));
  const tracker = path.join(scratch, 'tracker');
  fs.cpSync(path.join(REPO, 'ocaml/worklog/test/fixture'), tracker, {recursive:true});
  fs.writeFileSync(path.join(tracker,'events','2026-11.hostd.jsonl'), projectsEvents.map(event=>JSON.stringify(event)).join('\n')+'\n');
  for (const args of [['init','-q'],['add','-A'],['-c','user.name=t','-c','user.email=t@example.invalid','commit','-q','-m','init']]) {
    assert.equal(spawnSync('git',['-C',tracker,...args],{stdio:'ignore'}).status,0);
  }
  mesh = new TerminalMesh({WL_HOME:tracker, WL_NOW:'2026-11-10T00:00:00Z', MESH_WORK_READ_CMD:reader, MESH_WORK_READ_TIMEOUT:'90'});
  await mesh.start();
  await mesh.newShell(SOURCE);
  await mesh.newShell(NAME);
  await mesh.newShell(TASK);
  await mesh.newShell('relay');
  await mesh.newShell('codex');
  await mesh.newShell('You');
  await mesh.newShell('Recap');
  fs.writeFileSync(path.join(mesh.home,'session-notes.md'),markdown);
});
afterEach(async () => { for(const page of pages.splice(0)) await page.context().close(); });
after(async () => {
  await mesh?.stop();
  if(scratch) fs.rmSync(scratch,{recursive:true,force:true});
  assert.deepEqual(errors,[]);
});
async function open(width=1440, init?:()=>void) {
  const page = await mesh.openPage(SOURCE,{width,height:900},init,page=>page.on('pageerror', error=>errors.push(String(error))),{phone:width===390});
  pages.push(page);
  return page;
}
async function projects(page:Page,width=1440) {
  if (width===390) {
    await openMobileActions(page);
    await page.locator('[data-mobile-action="btn-projects"]').click();
  } else await page.locator('#btn-projects').click();
  const toggle=page.locator('.work-qsection-toggle'); await toggle.waitFor();
  if(await toggle.getAttribute('aria-expanded')!=='true') await toggle.click();
  const text=page.locator(`.work-entry-questions .work-qcard[data-question-id="${QUESTION}"] .work-question-text`);
  await text.waitFor();
  await text.locator('.mesh-session-link').first().waitFor();
  return text;
}

describe('session references in the Mesh interface',{skip},()=>{
  for(const width of [1440,390]) test(`Projects resolves exact live names and explicit URIs at ${width}px`,{timeout:120_000},async()=>{
    const page=await open(width);
    const text=await projects(page,width);
    assert.deepEqual(await text.locator('.mesh-session-link').allTextContents(),[NAME,`mesh://${NAME}`,`mesh://${MISSING}`,`mesh://${TASK}`]);
    const asking=text.locator('xpath=..').locator('.work-qcard-meta');
    assert.match(await asking.innerText(),new RegExp(NAME));
    assert.equal(await asking.locator('.mesh-session-link').count(),0,'the historical asking-agent identity stays plain');
    assert.equal(await text.locator('a.work-link').getAttribute('href'),`https://example.test/${NAME}`);
    assert.equal(await text.locator('button.work-doc-link').count(),1);
    await text.getByRole('button',{name:`mesh://${MISSING}`,exact:true}).click();
    await page.locator('#flash').filter({hasText:'unavailable or no longer active'}).waitFor();
    assert.equal(await page.locator('#projects').isVisible(),true);
    const target=text.getByRole('button',{name:NAME,exact:true});
    await target.focus();
    await target.press('Enter');
    await page.waitForFunction(name=>active?.id===name,NAME);
    assert.equal(await page.locator('#projects').isVisible(),false);
  });

  test('Projects prose reserves bare tracker identifiers and accepts an explicit URI for the same session',{timeout:120_000},async()=>{
    const page=await open();
    const text=await projects(page);
    assert.ok(await page.evaluate(name=>find(name)?.kind==='mesh',TASK));
    assert.match(await text.innerText(),new RegExp(`task ${TASK} and session`));
    assert.equal(await text.getByRole('button',{name:TASK,exact:true}).count(),0);
    await text.getByRole('button',{name:`mesh://${TASK}`,exact:true}).click();
    await page.waitForFunction(name=>active?.id===name,TASK);
  });

  test('a task card keeps its normal action and exposes a separate session link',{timeout:120_000},async()=>{
    const page=await open();
    await projects(page);
    // The rail's ARIA treeitem remains a project navigation control even
    // when an active session has the same identifier as the product.
    const tree = page.locator('#work-rail [role=treeitem] .work-tree-name').filter({hasText:/^relay$/});
    await tree.waitFor();
    assert.equal(await tree.locator('xpath=ancestor::*[@role="treeitem"][1]').locator('.mesh-session-link').count(),0);
    await tree.click();
    await page.locator('.work-entry-project',{hasText:'Delivery rollout'}).click();
    await page.getByRole('tab',{name:'Board',exact:true}).click();
    const card=page.locator(`#work-panel-board .work-card[data-task="${TASK}"]`);
    const adjacent=card.locator('xpath=following-sibling::*[1]').getByRole('button',{name:NAME,exact:true});
    await adjacent.waitFor();
    assert.equal(await card.locator('button').count(),0);
    await card.click();
    await page.locator('.work-detail-pane .work-detail-heading',{hasText:NAME}).waitFor();
    const historical=page.locator('.work-task-session').filter({hasText:NAME});
    await historical.waitFor();
    assert.equal(await historical.locator('.mesh-session-link').count(),0,'a recorded participant does not follow a reused name');
    assert.equal(await page.locator('.work-event-identity,.work-event-who').locator('.mesh-session-link').count(),0);
    // The title of the sheet also offers the reference, with no overlapping action.
    await page.locator('.work-detail-heading').getByRole('button',{name:NAME,exact:true}).click();
    await page.waitForFunction(name=>active?.id===name,NAME);
  });

  test('an existing Projects reference cannot follow a restarted session',{timeout:120_000},async()=>{
    const page=await open();
    const text=await projects(page);
    const old=await page.evaluate(name=>find(name)!.created,NAME);
    const link=text.getByRole('button',{name:NAME,exact:true});
    await link.hover();
    const result=await fetch(`${mesh.base}/api/kill/${NAME}`,{method:'POST',
      headers:{Authorization:`Bearer ${mesh.token()}`,'Content-Type':'application/json'},body:JSON.stringify({created:old})});
    assert.equal(result.status,200,await result.text());
    await mesh.newShell(NAME);
    await page.waitForFunction(async ({name,old})=>{await refresh();return find(name)?.created!==old&&find(name)?.kind==='mesh';},{name:NAME,old},{polling:250});
    await link.click();
    await page.locator('#flash').filter({hasText:'unavailable or no longer active'}).waitFor();
    assert.equal(await page.locator('#projects').isVisible(),true);
    assert.equal(await page.evaluate(()=>active?.id),SOURCE);
  });

  test('the Projects Markdown panel offers session links without enabling source blocks',{timeout:120_000},async()=>{
    const page=await open();
    const text=await projects(page);
    await text.locator('button.work-doc-link').click();
    const frame=page.frameLocator('.work-doc-panel iframe');
    const target=frame.getByRole('button',{name:'tracker-named session',exact:true});
    await target.waitFor();
    assert.deepEqual(await frame.locator('.mesh-session-link').allTextContents(),[NAME,'the session',`mesh://${MISSING}`,'tracker-named session','late reference']);
    assert.equal(await frame.locator('pre .mesh-session-link').count(),0);
    await target.click();
    await page.waitForFunction(name=>active?.id===name,TASK);
  });

  test('past-conversation recap, exchanges and summary offer session references',{timeout:120_000},async()=>{
    const page=await open();
    const id='01900000-0000-0000-0000-000000000456';
    await page.route(`**/api/history/codex/${id}`,route=>route.fulfill({json:{
      agent:'codex',id,name:NAME,cwd:'/tmp',n_user:2,n_assistant:1,updated:100,started:90,
      tin:0,tout:0,tcr:0,tcw:0,recap:NAME,last_user:`open mesh://${NAME}`,last_assistant:MISSING,summary:`notes for ${NAME}`,
    }}));
    await page.evaluate(id=>openSession(`h:codex:${id}`),id);
    const card=page.locator('.card.hist');
    const recap=card.locator('.recap .mesh-session-link');
    await recap.waitFor();
    assert.equal(await card.locator('h2 .mesh-session-link').count(),0,'the historical title identifies another conversation');
    assert.equal(await card.locator('.msg > b .mesh-session-link,.recap .lbl .mesh-session-link').count(),0,'speaker and section labels are not references');
    assert.equal(await recap.innerText(),NAME);
    assert.deepEqual(await card.locator('.msg .mesh-session-link').allTextContents(),[`mesh://${NAME}`]);
    assert.deepEqual(await card.locator('details pre .mesh-session-link').allTextContents(),[NAME]);
    await recap.click();
    await page.waitForFunction(name=>active?.id===name,NAME);
  });



  test('an external terminal card offers only the last prompt as session references',{timeout:120_000},async()=>{
    const page=await open();
    const id='external-prose-conversation';
    await page.route('**/api/sessions*',async route=>{
      const response=await route.fetch();const body=await response.json();
      body.external=[{id,name:NAME,kind:'external',pid:4242,tty:'/dev/pts/9',host:NAME,cwd:'/tmp',cmd:NAME,
        agent:{type:'codex',status:'idle',updated:100,session_id:NAME,last:`Open mesh://${NAME}`}}];
      await route.fulfill({response,json:body});
    });
    await page.evaluate(()=>refresh());
    await page.evaluate(id=>openSession(id),id);
    const card=page.locator('.pane.active .detail .card');
    const link=card.locator('.quote .mesh-session-link');
    await link.waitFor();
    assert.equal(await card.locator('.mesh-session-link').count(),1);
    // Refresh redraws the external metadata during activation. The unchanged
    // prompt must retain the offered incarnation and remain usable.
    await link.click();
    await page.waitForFunction(name=>active?.id===name,NAME);
  });

  test('Explorer links recap prose without interpreting history metadata',{timeout:120_000},async()=>{
    const page=await open();
    await page.route('**/api/history*',route=>route.fulfill({json:{gen:1,full:true,gone:[],indexing:false,mesh_names:[],
      sessions:[{agent:'codex',id:'01900000-0000-0000-0000-000000000679',name:NAME,branch:NAME,cwd:'/tmp',
        n_user:2,n_assistant:1,updated:100,started:90,tin:0,tout:0,tcr:0,tcw:0,recap:`Open mesh://${NAME}`}]}}));
    await page.evaluate(()=>setExplorer(true));
    const row=page.locator('#ex-rows .ex-row');
    const link=row.locator('.ex-sub .mesh-session-link');
    await link.waitFor();
    assert.equal(await row.locator('.mesh-session-link').count(),1);
    await link.click();
    await page.waitForFunction(name=>active?.id===name,NAME);
  });

  test('a recently closed session name does not bind to a live replacement',{timeout:120_000},async()=>{
    const page=await open();
    const id='01900000-0000-0000-0000-000000000789';
    const current=await page.evaluate(name=>find(name)!.created,NAME);
    const binding={name:NAME,label:NAME,aliases:[NAME],agent:'codex',sid:id,created:current-60,seen:101,closed_at:101};
    await page.route('**/api/history*',route=>route.fulfill({json:{gen:1,full:true,sessions:[],gone:[],indexing:false,
      mesh_names:[binding],names_gen:'fixture-reused-name',names_unchanged:false}}));
    await page.evaluate(()=>setTab('hist'));
    const row=page.locator('#hlist .hitem').filter({hasText:NAME});
    await row.waitFor();
    assert.equal(await row.locator('.mesh-session-link').count(),0);
    assert.equal(await row.locator('xpath=following-sibling::*[1]').locator('.mesh-session-link').count(),0);
  });

  test('changing columns while a History link is being checked cancels the navigation',{timeout:120_000},async()=>{
    const page=await open();
    const id='01900000-0000-0000-0000-000000000654';
    await page.route(`**/api/history/codex/${id}`,route=>route.fulfill({json:{
      agent:'codex',id,name:'Past conversation',cwd:'/tmp',n_user:2,n_assistant:1,updated:100,started:90,
      tin:0,tout:0,tcr:0,tcw:0,recap:NAME,
    }}));
    await page.evaluate(({id,source})=>{openSession(`h:codex:${id}`);addPane(source);},{id,source:SOURCE});
    const recap=page.locator('.card.hist .recap .mesh-session-link');
    await recap.waitFor();
    await page.evaluate(id=>setActive(panes.find(pane=>pane.id===`h:codex:${id}`)),id);
    let release!:()=>void, observed!:()=>void, held=false;
    const gate=new Promise<void>(resolve=>{release=resolve;});
    const captured=new Promise<void>(resolve=>{observed=resolve;});
    await page.route('**/api/sessions*',async route=>{
      if(held) return route.continue();
      held=true;
      const response=await route.fetch(); observed(); await gate; await route.fulfill({response});
    });
    try {
      await recap.click();
      await captured;
      await page.evaluate(source=>setActive(panes.find(pane=>pane.id===source)),SOURCE);
      release();
      await page.evaluate(()=>refresh());
      assert.equal(await page.evaluate(()=>active?.id),SOURCE);
      assert.equal(await page.evaluate(name=>panes.some(pane=>pane.id===name),NAME),false);
    } finally {release();await page.unrouteAll({behavior:'wait'});}
  });

  test('Markdown session links require the matching frame, current load and a real gesture',{timeout:120_000},async()=>{
    const page=await open(1440,()=>{
      window.addEventListener('message',event=>{
        if(event.source===window.parent&&event.data?.smesh==='session-links-accepted')
          (window as any).__sessionOffers=event.data;
        if(event.data?.smesh==='session-links-offer')
          (window as any).__sessionCandidateWords=event.data.values;
        if(event.data?.smesh==='session-link-open') {
          (window as any).__sessionOpenGesture=navigator.userActivation.isActive;
          (window as any).__sessionOpenFocused=document.activeElement instanceof HTMLIFrameElement && document.activeElement.contentWindow===event.source;
        }
      });
    });
    await page.evaluate(target=>openWeb(target),path.join(mesh.home,'session-notes.md'));
    const frameBox=page.locator('iframe.web:visible');
    const target=page.frameLocator('iframe.web:visible').getByRole('button',{name:'the session',exact:true});
    await target.waitFor();
    const frame=await frameBox.elementHandle().then(handle=>handle!.contentFrame());
    assert.ok(frame);
    const offer=await frame.evaluate(()=> (window as any).__sessionOffers as {token:string;load:string;accepted:{index:number;id:string}[]});
    assert.ok(offer?.accepted.length>0);
    // The first offered explicit URI is the live session. Capture the opaque
    // parent-issued id without allowing the child to invent an incarnation.
    const index=await page.evaluate(text=>((window as any).__sessionCandidateWords as string[]).indexOf(text),`mesh://${NAME}`);
    const accepted=offer.accepted.find(item=>item.index===index);
    assert.ok(accepted,'the tested capability belongs to the active session');
    const payload={smesh:'session-link-open',token:offer.token,load:offer.load,id:accepted.id};
    const before=await page.evaluate(()=>active?.id);
    // Playwright's evaluate itself can carry a DevTools user gesture. Post
    // from a delayed document callback after that transient activation expires.
    await frame.evaluate(message=>setTimeout(()=>{
      document.querySelector<HTMLElement>('.mesh-session-link')!.focus();
      window.parent.postMessage(message,'*');
    },7000),payload);
    await page.waitForTimeout(7300);
    assert.equal(await page.evaluate(()=>(window as any).__sessionOpenGesture),false,'the parent actually received an activation-free request');
    assert.equal(await page.evaluate(()=>(window as any).__sessionOpenFocused),true,'the requesting frame has focus');
    await page.evaluate(()=>refresh());
    assert.equal(await page.evaluate(()=>active?.id),before,'an otherwise valid request without a gesture is inert');
    await page.evaluate(()=>{const other=document.createElement('iframe');other.id='wrong-session-frame';Object.assign(other.style,{position:'fixed',top:'20px',left:'20px',zIndex:'9999'});document.body.append(other);});
    const other=await page.locator('#wrong-session-frame').elementHandle().then(handle=>handle!.contentFrame());
    assert.ok(other);
    await page.locator('#wrong-session-frame').click({position:{x:10,y:10}});
    await other.evaluate(message=>window.parent.postMessage(message,'*'),payload);
    await page.waitForTimeout(300);
    await page.evaluate(()=>refresh());
    assert.equal(await page.evaluate(()=>active?.id),before,'an unrelated frame cannot use a valid offer');
    assert.equal(await page.evaluate(()=>(window as any).__sessionOpenGesture),true);
    assert.equal(await page.evaluate(()=>(window as any).__sessionOpenFocused),true);
    await page.locator('#wrong-session-frame').evaluate(node=>node.remove());
    await page.frameLocator('iframe.web:visible').locator('h1').click();
    for(const message of [{...payload,token:'stale-token'},{...payload,load:'00000000-0000-0000-0000-000000000000'},{...payload,extra:true}]) {
      await frame.evaluate(payload=>window.parent.postMessage(payload,'*'),message);
    }
    await page.waitForTimeout(300);
    await page.evaluate(()=>refresh());
    assert.equal(await page.evaluate(()=>active?.id),before,'stale tokens and non-exact message shapes are refused');
    assert.equal(await page.evaluate(()=>(window as any).__sessionOpenGesture),true);
    assert.equal(await page.evaluate(()=>(window as any).__sessionOpenFocused),true);
    await target.click();
    await page.waitForFunction(name=>active?.id===name,NAME);
  });

  test('a Markdown document pane opens a session beside the document',{timeout:120_000},async()=>{
    const page=await open();
    await page.evaluate(target=>openWeb(target),path.join(mesh.home,'session-notes.md'));
    const frame=page.frameLocator('iframe.web:visible');
    const target=frame.getByRole('button',{name:'the session',exact:true});
    await target.waitFor();
    await target.click();
    await page.waitForFunction(name=>active?.id===name,NAME);
    assert.equal(await page.locator('iframe.web:visible').count(),1);
  });
  test('a Markdown link offered before restart keeps the original incarnation',{timeout:120_000},async()=>{
    const page=await open();
    await page.evaluate(target=>openWeb(target),path.join(mesh.home,'session-notes.md'));
    const target=page.frameLocator('iframe.web:visible').getByRole('button',{name:'the session',exact:true});
    await target.waitFor();
    const old=await page.evaluate(name=>find(name)!.created,NAME);
    const result=await fetch(`${mesh.base}/api/kill/${NAME}`,{method:'POST',
      headers:{Authorization:`Bearer ${mesh.token()}`,'Content-Type':'application/json'},body:JSON.stringify({created:old})});
    assert.equal(result.status,200,await result.text());
    await mesh.newShell(NAME);
    await page.waitForFunction(async ({name,old})=>{await refresh();return find(name)?.created!==old&&find(name)?.kind==='mesh';},{name:NAME,old},{polling:250});
    await target.click();
    await page.locator('#flash').filter({hasText:'unavailable or no longer active'}).waitFor();
    assert.equal(await page.locator('iframe.web:visible').count(),1);
    assert.notEqual(await page.evaluate(()=>active?.id),NAME);
  });

});
