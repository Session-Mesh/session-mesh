// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {openMobileActions} from '../browser-fixtures/mobile-navigation.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { chromium, type Browser, type Page, type WebSocketRoute } from 'playwright-core';
import {chromiumLaunchOptions} from './browser-launch.ts';

declare const active: {send(text: string): void; inputAck?: {state: string; pendingBytes: number};
  conn?: {terminal?: {isOpen(): boolean}}};

export function projectSocketInput(socket: WebSocketRoute, input: (string | Buffer)[]) {
  const url = new URL(socket.url());
  const id = url.searchParams.get('input_ack_id');
  const created = Number(url.searchParams.get('input_ack_created'));
  assert.equal(url.searchParams.get('input_ack'), '1', 'Projects fixture exercises acknowledged attachments');
  assert.ok(id && Number.isFinite(created) && created > 0, 'attachment has a listed identity');
  socket.onMessage(message => {
    input.push(message);
    if (!Buffer.isBuffer(message)) return;
    assert.ok(message.length > 4, 'acknowledged input carries a sequence and nonempty data');
    socket.send(JSON.stringify({t: 'input_ack', created, id, seq: message.readUInt32BE(0), input_ack: true}));
  });
  socket.send(JSON.stringify({t: 'input_capability', created, id, supported: true}));
}

export async function projectContinuityInput(page: Page, input: (string | Buffer)[], marker: string) {
  await page.waitForFunction(() => active?.inputAck?.state === 'ready' && active.conn?.terminal?.isOpen());
  const before = input.length;
  await page.evaluate(text => active.send(text), marker);
  await page.waitForFunction(() => active.inputAck?.state === 'ready' && active.inputAck.pendingBytes === 0);
  const frames = input.slice(before).filter(Buffer.isBuffer);
  assert.deepEqual(frames.map(frame => frame.subarray(4).toString()), [marker],
    'exactly one acknowledged input frame reaches the selected Sessions socket');
  assert.ok(frames[0]!.readUInt32BE(0) > 0, 'the input frame carries a sequence');
}

export class ProjectsUiFixture {
  private browser!: Browser;
  private server!: http.Server;
  private origin = '';
  private root: string;
  constructor(root: string) { this.root = root; }
  async start() {
    this.server = http.createServer((request,response) => {
      const url = new URL(request.url ?? '/', 'http://localhost');
      if (url.pathname === '/api/sessions') {
        response.setHeader('Content-Type','application/json');
        response.end(JSON.stringify({mesh:[{id:'session-one',name:'session-one',kind:'mesh',created:1234,
          pty_capabilities:['acknowledged_input_v1'],
          cwd:'/tmp/project',pid:123,label:'Session one'}],external:[],home:'/tmp',now:Date.now()/1000,management:{state:'observed',sessions:[]}})); return;
      }
      if (url.pathname.startsWith('/api/')) {
        response.setHeader('Content-Type','application/json');
        response.end(JSON.stringify(url.pathname==='/api/history'?{sessions:[],full:true,gen:'test'}:{available:false})); return;
      }
      const file = path.resolve(this.root, url.pathname==='/' ? 'static/index.html' : '.'+url.pathname);
      if (!file.startsWith(this.root+path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {response.writeHead(404).end();return;}
      const ext=path.extname(file);
      response.setHeader('Content-Type',({'.js':'text/javascript','.html':'text/html','.json':'application/json','.css':'text/css'} as Record<string,string>)[ext] ?? 'application/octet-stream');
      const body = fs.readFileSync(file);
      response.end(body);
    });
    await new Promise<void>(resolve=>this.server.listen(0,'127.0.0.1',resolve));
    this.origin=`http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    this.browser=await chromium.launch(chromiumLaunchOptions(process.env.MESH_CHROMIUM ?? '', ['--no-sandbox','--mute-audio']));
  }
  async stop() { await this.browser?.close(); this.server?.close(); }
  async mountFollowup(page: Page, catalog: unknown, followupContext?: unknown) {
    const translations = JSON.parse(fs.readFileSync(path.join(this.root, 'static/i18n/en.json'), 'utf8'));
    await page.evaluate(async ({ catalog, followupContext, translations }) => {
      const module = await import('/static/projects.js');
      const previous = (window as unknown as { standalone?: { destroy: () => void } }).standalone; previous?.destroy();
      document.querySelector('#standalone-followup')?.remove();
      const root = document.createElement('section'); root.id = 'standalone-followup'; document.querySelector('#projects')!.append(root);
      const translate = (key: string, params: Record<string, string | number> = {}) => String(translations[key] ?? key).replace(/\{(\w+)\}/g, (_, name) => String(params[name] ?? ''));
      const value = catalog as { machine_id: string; projects: { id: string; sources: { id: string; summary: unknown }[] }[] };
      const project = value.projects[0]!, source = project.sources[0]!;
      (window as unknown as { standalone: unknown }).standalone = module.mountProjectFollowup({ root, summary: source.summary, project, source: source.id,
        machine: value.machine_id, translate, followupContext });
    }, { catalog, followupContext, translations });
  }

  async sessionPage(mobile=false,catalogOverride?:Record<string,string>,twoSessions=false,locale='en-US') {
    const page=await this.browser.newPage({viewport:mobile?{width:390,height:844}:{width:1280,height:900},locale,hasTouch:mobile});
    let sockets=0; const input:(string|Buffer)[]=[]; let inventories=0;const projectRequests:string[]=[];
    let output = (_value:string) => { throw new Error('socket not ready'); };
    page.on('request',request=>{const pathname=new URL(request.url()).pathname;if(pathname==='/api/sessions') inventories++;if(pathname==='/static/projects.js'||pathname==='/api/view')projectRequests.push(pathname);});
    await page.routeWebSocket(url=>/^\/ws\/[^/]+$/.test(url.pathname),socket=>{
      sockets++; projectSocketInput(socket, input);
      output = value => socket.send(Buffer.from(value));
      socket.send(Buffer.from('Ready\r\n'+Array.from({length:80},(_,i)=>`line ${i}\r\n`).join('')));
    });
    if(catalogOverride) await page.route('**/static/i18n/en.json*',route=>route.fulfill({json:catalogOverride}));
    if(twoSessions) await page.route('**/api/sessions',route=>route.fulfill({json:{mesh:[
      {id:'session-one',name:'session-one',kind:'mesh',created:1234,cwd:'/tmp/project',pid:123,label:'Session one',pty_capabilities:['acknowledged_input_v1']},
      {id:'session-two',name:'session-two',kind:'mesh',created:5678,cwd:'/tmp/second',pid:124,label:'Session two',pty_capabilities:['acknowledged_input_v1']},
    ],external:[],home:'/tmp',now:Date.now()/1000,management:{state:'observed',sessions:[]}}}));
    await page.goto(this.origin);
    try {
      await page.waitForFunction(expected=>typeof meshContext !== 'undefined' && panes.length > 0 && data.mesh.length===expected,twoSessions?2:1);
    } catch (error) {
      await this.reportInitialRenderFailure(page,twoSessions?2:1,inventories,sockets).catch(()=>{});
      throw error;
    }
    await page.evaluate('openSession("session-one")');
    await page.waitForFunction('active?.conn?.terminal?.isOpen() && active.term.buffer.active.length > 80');
    await page.evaluate(`(() => {
      window.sessionEvidence={pane:active,term:active.term,conn:active.conn,terminal:active.conn.terminal};
      observePaneActions(active);
      window.sessionEvidence.target=paneTargets.capture(active,true);
      window.sessionEvidence.id=active.id;
      window.sessionEvidence.created=data.mesh.find(row=>row.id===active.id||row.name===active.id).created;
      document.querySelector('#line-text').value='pending draft';
      document.querySelector('#line-text').dispatchEvent(new Event('input',{bubbles:true}));
    })()`);
    // The draft changes the input height; its ResizeObserver refit must precede the scroll baseline.
    await this.waitForTermFit(page);
    await page.evaluate(`(() => {
      window.sessionScrollStable = 0;
      active.noteUserScroll(false);
      active.term.scrollToLine(20);
    })()`);
    // xterm updates the logical row synchronously but applies scrollTop and
    // handles its native scroll event on a later frame. Capture the baseline
    // only after that DOM and buffer state agree.
    await page.waitForFunction(`(() => {
      const viewport = active.termEl.querySelector('.xterm-viewport');
      if (!viewport) return false;
      const lineHeight = viewport.scrollHeight / (active.term.buffer.active.baseY + active.term.rows);
      const aligned = Math.abs(viewport.scrollTop / lineHeight - active.term.buffer.active.viewportY) < 1;
      const previous = window.sessionScrollStable;
      window.sessionScrollStable = aligned ? (previous ?? 0) + 1 : 0;
      return window.sessionScrollStable >= 2 && active.term.buffer.active.viewportY < active.term.buffer.active.baseY;
    })()`);
    await page.evaluate('window.sessionViewport=active.term.buffer.active.viewportY');
    assert.equal(await page.evaluate('window.sessionViewport'), 20, 'explicit history scroll is applied before Projects navigation');
    assert.equal(await page.evaluate('active.conn.followOutput'), false, 'history scroll disables live following');
    assert.equal(await page.evaluate('!!sessionEvidence.target && paneTargets.valid(sessionEvidence.target)'),true,'exact action target captured from observed fixture inventory');
    assert.deepEqual(projectRequests,[], 'Sessions boot does not load Projects module or artifact');
    return {page,input,sockets:()=>sockets,inventories:()=>inventories,output:(value:string)=>output(value)};
  }
  private async reportInitialRenderFailure(page:Page,expectedSessions:1|2,sessionsRequests:number,socketCount:number) {
    let timer:ReturnType<typeof setTimeout>|undefined;
    let metadata:unknown={stage:'initial-render',capture:'unavailable',expectedSessions,sessionsRequests,socketCount};
    try {
      const state=await Promise.race([page.evaluate(`(async () => {
        const read=f=>{try{return f();}catch{return undefined;}};
        const describe=value=>({type:typeof value,present:value!=null,isNull:value===null});
        const count=value=>{const length=read(()=>Array.isArray(value)?value.length:undefined);
          return Number.isSafeInteger(length)&&length>=0?length:null;};
        const flag=f=>{const value=read(f);return typeof value==='boolean'?value:null;};
        const promiseState=async value=>{
          if(!value||typeof value.then!=='function')return 'absent';
          let timer;
          try{return await Promise.race([Promise.resolve(value).then(()=>'resolved',()=>'rejected'),
            new Promise(resolve=>{timer=setTimeout(()=>resolve('pending'),100);})]);}
          finally{clearTimeout(timer);}
        };
        const startup=read(()=>localMesh),i18nReady=read(()=>MeshI18n.ready);
        const [localMeshState,i18nReadyState]=await Promise.all([promiseState(startup),promiseState(i18nReady)]);
        const context=read(()=>meshContext),inventory=read(()=>data),allPanes=read(()=>panes);
        const readiness=read(()=>typeof meshContext !== 'undefined' && panes.length > 0 && data.mesh.length===${expectedSessions});
        const readyState=document.readyState,visibilityState=document.visibilityState;
        return {meshContext:describe(context),MeshUI:describe(read(()=>MeshUI)),localMesh:describe(startup),data:describe(inventory),
          panesCount:count(allPanes),meshCount:count(inventory?.mesh),externalCount:count(inventory?.external),
          meshStopped:flag(()=>meshStopped),meshTransportOpen:flag(()=>meshTransportOpen),meshPageSuspended:flag(()=>meshPageSuspended),
          readinessSatisfied:readiness===true,readinessEvaluable:typeof readiness==='boolean',
          documentReadyState:['loading','interactive','complete'].includes(readyState)?readyState:'unknown',
          visibilityState:['visible','hidden'].includes(visibilityState)?visibilityState:'unknown',localMeshState,i18nReadyState};
      })()`),new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(),1000);})]);
      metadata={stage:'initial-render',capture:'available',expectedSessions,sessionsRequests,socketCount,...state};
    } catch {} finally {if(timer!==undefined)clearTimeout(timer);}
    try {console.error('Projects initial render diagnostic:',JSON.stringify(metadata));} catch {}
  }

  /** The new Projects view is the default; tests driving the old workspace opt out of it first. */
  async optIntoLegacy(page:Page) {
    await page.waitForFunction('typeof meshContext !== "undefined" && meshContext !== null');await page.evaluate('store.set("projects.legacy", true)');
  }
  async enter(page:Page,mobile=false) {
    await this.optIntoLegacy(page);
    if(mobile){await openMobileActions(page);await page.locator('[data-mobile-action="btn-projects"]').click();}
    else await page.locator('#btn-projects').click();
    await page.locator('#projects').waitFor({state:'visible'});
  }
  /** Wait until xterm has applied the dimensions measured from its current layout. */
  async waitForTermFit(page:Page) {
    await page.evaluate('window.termFitStable = null');
    await page.waitForFunction(`(() => {
      const size = active.fitSize();
      if (!size || active.term.rows !== size.rows || active.term.cols !== size.cols) {
        window.termFitStable = null;
        return false;
      }
      const element = active.termEl.querySelector('.xterm-viewport');
      if (!element) return false;
      const lineHeight = element.scrollHeight / (active.term.buffer.active.baseY + active.term.rows);
      const viewport = active.term.buffer.active.viewportY;
      if (!Number.isFinite(lineHeight) || lineHeight <= 0 || Math.abs(element.scrollTop / lineHeight - viewport) >= 1) {
        window.termFitStable = null;
        return false;
      }
      const previous = window.termFitStable;
      window.termFitStable = {rows: size.rows, cols: size.cols, viewport};
      return previous?.rows === size.rows && previous?.cols === size.cols && previous?.viewport === viewport;
    })()`);
  }
  async readableText(page:Page, selector:string) {
    const geometries=await page.locator(selector).evaluateAll(elements=>elements.map(element=>{
      const range=document.createRange();range.selectNodeContents(element);
      const box=element.getBoundingClientRect();
      return {text:element.textContent,client:element.clientWidth,scroll:element.scrollWidth,
        left:box.left,right:box.right,viewport:innerWidth,
        fragments:[...range.getClientRects()].map(rect=>({left:rect.left,right:rect.right}))};
    }));
    assert.ok(geometries.length>0, `expected visible text at ${selector}`);
    for(const geometry of geometries){
      assert.ok(geometry.scroll<=geometry.client+1, `${selector} scroll ${geometry.scroll} exceeds client ${geometry.client}`);
      assert.ok(geometry.left>=-1 && geometry.right<=geometry.viewport+1, `${selector} element outside viewport`);
      for(const fragment of geometry.fragments)
        assert.ok(fragment.left>=geometry.left-1 && fragment.right<=geometry.right+1, `${selector} text outside its element`);
    }
  }
  async continuity(page:Page, sockets:()=>number,input:(string|Buffer)[],sameViewport=true) {
    assert.equal(await page.evaluate(`active===window.sessionEvidence.pane && active.term===window.sessionEvidence.term
      && active.conn===window.sessionEvidence.conn && active.conn.terminal===window.sessionEvidence.terminal
      && active.conn.terminal.isOpen()`),true);
    assert.equal(await page.locator('#line-text').inputValue(),'pending draft');
    if(sameViewport) {
      await this.waitForTermFit(page);
      const viewport = await page.evaluate(`(() => {
        const element = active.termEl.querySelector('.xterm-viewport');
        return {actual: active.term.buffer.active.viewportY, expected: window.sessionViewport,
          rows: active.term.rows, base: active.term.buffer.active.baseY, fit: active.fitSize(), touch,
          scrollTop: element?.scrollTop, height: element?.clientHeight, scrollHeight: element?.scrollHeight,
          followOutput: active.conn.followOutput, fonts: document.fonts.status};
      })()`);
      assert.equal(viewport.actual, viewport.expected, JSON.stringify(viewport));
    }
    assert.equal(await page.evaluate('paneTargets.valid(sessionEvidence.target) && active.id===sessionEvidence.id && data.mesh.find(row=>row.id===active.id||row.name===active.id).created===sessionEvidence.created'),true);
    assert.equal(sockets(),1);
    await projectContinuityInput(page, input, 'continuity');
  }
}
