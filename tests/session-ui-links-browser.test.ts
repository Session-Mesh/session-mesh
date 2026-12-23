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
const prose = `Read ${NAME}, mesh://${NAME}, ${MISSING}, mesh://${MISSING}, ${NAME.toUpperCase()}, https://example.test/${NAME} and ~/session-notes.md.`;
const markdown = `# A reference\n\nOpen ${NAME} or [the session](mesh://${NAME}).\n\n${MISSING} mesh://${MISSING}\n\n\x60\x60\x60\nmesh://${NAME}\n\x60\x60\x60\n\n<span data-mesh-session-reference="mesh://${NAME}">untrusted markup</span>\n\n` +
  Array.from({length:4200},(_,i)=>`word${i}`).join(" ") + `\n\n[late reference](mesh://${NAME})\n`;
const projectsEvents = [
  {ts:'2026-11-07T09:00:00Z', task:TASK, type:'created', title:`Layout task ${NAME}`,project:'gateway',category:'platform',priority:'P1',status:'todo'},
  {ts:'2026-11-07T09:01:00Z', task:TASK, type:'set', field:'project', to:'P-5e6f'},
  {ts:'2026-11-08T09:00:00Z', task:TASK, type:'question', id:QUESTION, text:prose,agent:'claude',session:'asking-session'},
];
let scratch = '', mesh: TerminalMesh;
const pages: Page[] = [];
const errors: string[] = [];
declare const active: {id:string} | null;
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
  fs.writeFileSync(path.join(mesh.home,'session-notes.md'),markdown);
});
afterEach(async () => { for(const page of pages.splice(0)) await page.context().close(); });
after(async () => {
  await mesh?.stop();
  if(scratch) fs.rmSync(scratch,{recursive:true,force:true});
  assert.deepEqual(errors,[]);
});
async function open(width=1440) {
  const page = await mesh.openPage(SOURCE,{width,height:900},undefined,page=>page.on('pageerror', error=>errors.push(String(error))),{phone:width===390});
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
    assert.deepEqual(await text.locator('.mesh-session-link').allTextContents(),[NAME,`mesh://${NAME}`,`mesh://${MISSING}`]);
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

  test('a task card keeps its normal action and exposes a separate session link',{timeout:120_000},async()=>{
    const page=await open();
    await projects(page);
    await page.locator('.work-overview-product[data-product="relay"]').click();
    await page.locator('.work-entry-project',{hasText:'Delivery rollout'}).click();
    await page.getByRole('tab',{name:'Board',exact:true}).click();
    const card=page.locator(`#work-panel-board .work-card[data-task="${TASK}"]`);
    const adjacent=card.locator('xpath=following-sibling::*[1]').getByRole('button',{name:NAME,exact:true});
    await adjacent.waitFor();
    assert.equal(await card.locator('button').count(),0);
    await card.click();
    await page.locator('.work-detail-pane .work-detail-heading',{hasText:NAME}).waitFor();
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
    const target=frame.getByRole('button',{name:'the session',exact:true});
    await target.waitFor();
    assert.deepEqual(await frame.locator('.mesh-session-link').allTextContents(),[NAME,'the session',`mesh://${MISSING}`,'late reference']);
    assert.equal(await frame.locator('pre .mesh-session-link').count(),0);
    await target.click();
    await page.waitForFunction(name=>active?.id===name,NAME);
  });

  test('past-conversation recap, exchanges and summary offer session references',{timeout:120_000},async()=>{
    const page=await open();
    const id='01900000-0000-0000-0000-000000000456';
    await page.route(`**/api/history/codex/${id}`,route=>route.fulfill({json:{
      agent:'codex',id,name:'Past conversation',cwd:'/tmp',n_user:2,n_assistant:1,updated:100,started:90,
      tin:0,tout:0,tcr:0,tcw:0,recap:NAME,last_user:`open mesh://${NAME}`,last_assistant:MISSING,summary:`notes for ${NAME}`,
    }}));
    await page.evaluate(id=>openSession(`h:codex:${id}`),id);
    const card=page.locator('.card.hist');
    const recap=card.locator('.recap .mesh-session-link');
    await recap.waitFor();
    assert.equal(await recap.innerText(),NAME);
    assert.deepEqual(await card.locator('.msg .mesh-session-link').allTextContents(),[`mesh://${NAME}`]);
    assert.deepEqual(await card.locator('details pre .mesh-session-link').allTextContents(),[NAME]);
    await recap.click();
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
