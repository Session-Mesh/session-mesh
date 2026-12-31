// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>
import {nativeProbe} from "./native-probe.ts";
import assert from 'node:assert/strict';
import type {Page} from 'playwright-core';
import {test} from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import os from 'node:os';
import {TerminalMesh, skip} from './terminal-browser-lib.ts';
import {waitForFixtureGate, withFixtureCleanup} from './helpers/fixture-cleanup.ts';
declare const active: {send(s:string):void};
declare const startControlEvents: () => void;
declare const stopControlEvents: () => void;
const helper = nativeProbe('MESH_BOARD_MCP_CMD');

// Auto-discovered by test-local-node.sh and the existing CI Node browser inventory
// (terminal-browser-lib import). No manual browser/macOS allow-list is required.
test('actual Tools -> Artifacts, synthetic Notes, durable restart and restore, desktop/mobile EN/FR', {timeout:180000,skip}, async ({signal}) => {
  const calls:string[] = []; let outage=false; let failStorage=()=>{};
  let holdRevoke = false, releaseRevoke = () => {}, revokeReached = () => {};
  const pendingRevoke = new Promise<void>(resolve => {releaseRevoke = resolve;});
  const revokeStarted = new Promise<void>(resolve => {revokeReached = resolve;});
  const upstream=http.createServer(async(req,res)=>{
    assert.equal(req.headers.authorization,'Bearer synthetic-only');
    const chunks=[]; for await(const chunk of req) chunks.push(chunk);
    const rpc=JSON.parse(Buffer.concat(chunks).toString());
    if(rpc.method==='notifications/initialized') {res.writeHead(202).end();return;}
    let result:unknown={protocolVersion:'2025-11-25',capabilities:{},serverInfo:{name:'synthetic',version:'1'}};
    if(rpc.method==='tools/call') {
      calls.push(rpc.params.name);
      if (holdRevoke && rpc.params.name === 'revoke_share') {revokeReached(); await pendingRevoke;}
      if(rpc.params.arguments.label==='disk failure'||rpc.params.arguments.path==='partial.md') failStorage();
      if(outage) {res.writeHead(503).end('synthetic outage');return;}
      result={isError:false,content:[],structuredContent:rpc.params.name==='mint_share'
        ? {id:'qa-share',share_url:`http://127.0.0.1:${(upstream.address() as {port:number}).port}/s/qa#synthetic`,scope_path:'qa.md',scope_kind:'note',target_present:false}
        :rpc.params.name==='revoke_share'?{revoked:true}
        :rpc.params.arguments.path==='refused.md'?{status:'error',reason:'exists',message:'synthetic refusal'}
        :rpc.params.arguments.path==='unknown.md'?{status:'unrecognized'}
        :{status:'ok'}};
    }
    assert.match(req.headers.accept ?? '', /application\/json.*text\/event-stream/);
    const message = JSON.stringify({jsonrpc:'2.0',id:rpc.id,result});
    if (rpc.method === 'initialize' || rpc.params.name === 'mint_share') {
      res.writeHead(200,{'content-type':'text/event-stream; charset=utf-8'})
        .end(`: fixture\r\n\r\nevent: message\r\ndata: ${message}\r\n\r\n`);
    } else res.writeHead(200,{'content-type':'application/json'}).end(message);
  });
  await new Promise<void>(r=>upstream.listen(0,'127.0.0.1',r));
  const fixture=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'artifacts-actual-')));
  const bearer=path.join(fixture,'synthetic-token');fs.writeFileSync(bearer,'synthetic-only',{mode:0o600});
  // Simulate a lost worker response after the real catalogue publication.
  const dropRecord=path.join(fixture,'drop-record');
  const worker=path.join(fixture,'worker');
  const workerScript=path.join(fixture,'worker.cjs');
  fs.writeFileSync(workerScript,`
    const fs = require('node:fs');
    const { spawnSync } = require('node:child_process');
    const input = fs.readFileSync(0, 'utf8');
    const result = spawnSync(${JSON.stringify(helper)}, ['--artifacts-worker'], {input, encoding: 'utf8'});
    if (result.status !== 0) process.exit(1);
    if (JSON.parse(input).op === 'notes-record' &&
        JSON.parse(result.stdout).catalogue === 'recorded' &&
        fs.existsSync(${JSON.stringify(dropRecord)})) {
      fs.unlinkSync(${JSON.stringify(dropRecord)});
    } else process.stdout.write(result.stdout);
  `);
  const shellQuote=(value:string)=>"'"+value.replaceAll("'","'\"'\"'")+"'";
  fs.writeFileSync(worker,`#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(workerScript)}\n`,{mode:0o700});
  const mesh=new TerminalMesh({MESH_BOARD_MCP_CMD:helper,MESH_ARTIFACTS_CMD:worker,MESH_NOTES_TOKEN_FILE:bearer,MESH_NOTES_MCP_URL:`http://127.0.0.1:${(upstream.address() as {port:number}).port}/mcp`});
  await withFixtureCleanup(async () => {
    await mesh.start();await mesh.newShell('qa-artifacts');
    let page=await mesh.openPage('qa-artifacts',{width:1440,height:900});
    const tokenFile=path.join(mesh.home,'session-token');
    const sessionToken = async () => {
      fs.rmSync(tokenFile, {force:true});
      await page.evaluate(f => active.send(
        `umask 077; printf %s "$MESH_SESSION_TOKEN" > '${f}.tmp' && mv '${f}.tmp' '${f}'\r`), tokenFile);
      for(let n=0;n<100&&!fs.existsSync(tokenFile);n++) await new Promise(r=>setTimeout(r,50));
      return fs.readFileSync(tokenFile,'utf8');
    };
    let token=await sessionToken();
    const grant=async()=>{
      const snapshot=await (await fetch(mesh.base+'/api/sessions',{headers:{Authorization:'Bearer '+mesh.token()}})).json();
      const session=snapshot.mesh.find((s:any)=>s.name==='qa-artifacts');assert.ok(session);
      fs.writeFileSync(path.join(mesh.home,'.config/session-mesh/notes-grants.json'),JSON.stringify({version:1,sessions:[{name:session.name,created:session.created,nonce:token.split('.')[2],tools:['create_note','replace_note','mint_share','revoke_share']}]}),{mode:0o600});
    };
    const denied=await fetch(mesh.base+'/api/session-artifacts/@self/notes',{method:'POST',headers:{Authorization:'MeshSession '+token,'Content-Type':'application/json'},body:JSON.stringify({tool:'create_note',arguments:{path:'qa.md',content:'synthetic'}})});
    assert.equal(denied.status,403);assert.equal(calls.length,0);await grant();
    const op=async(tool:string,args:unknown,requestSignal:AbortSignal|null=null)=>{
      const res=await fetch(mesh.base+'/api/session-artifacts/@self/notes',{signal:requestSignal,method:'POST',headers:{Authorization:'MeshSession '+token,'Content-Type':'application/json'},body:JSON.stringify({tool,arguments:args})});
      const text=await res.text();assert.equal(res.status,200,tool+' failed with status '+res.status);return JSON.parse(text);
    };
    const open=async()=>{
      assert.equal(await page.locator('.p-provenance-body button').filter({hasText:/^(Artifacts|Artefacts)$/}).count(),0);
      await page.locator('.p-tools:not([hidden]) > summary').click();
      await page.locator('.p-tools-body button').filter({hasText:/^(Artifacts|Artefacts)$/}).click();
      await page.locator('.session-artifacts').waitFor();
    };
    const artifacts = (page: Page) => page.locator('.session-artifacts');
    const artifactPane = (page: Page) => page.locator('.pane').filter({has: artifacts(page)});
    const terminalPane = (page: Page) => page.locator('.pane').filter({has: page.locator('.p-tools:not([hidden])')});
    const close = async () => {
      await artifactPane(page).locator('[data-act="close"]').click();
      await artifacts(page).waitFor({state:'detached'});
      await terminalPane(page).waitFor({state:'visible'});
    };
    const noteUrl = `http://127.0.0.1:${(upstream.address() as {port:number}).port}/notes/qa.md`;
    const shareUrl = `http://127.0.0.1:${(upstream.address() as {port:number}).port}/s/qa#synthetic`;
    const checkLinks = async (shared: boolean) => {
      const panel = artifacts(page);
      const note = panel.getByRole('link',{name:/^(Open note|Ouvrir la note)$/});
      const share = panel.getByRole('link',{name:/^(Open share|Ouvrir le partage)$/});
      await note.waitFor();
      if (shared) await share.waitFor();
      assert.equal(await panel.locator('ul > li').count(),1);
      assert.equal(await panel.locator('a').count(),shared?2:1);
      assert.equal(await note.getAttribute('href'),noteUrl);
      if (shared) assert.equal(await share.getAttribute('href'),shareUrl);
      for (const link of await panel.locator('a').all()) {
        assert.equal(await link.getAttribute('rel'),'noopener noreferrer');
        assert.equal(await link.getAttribute('referrerpolicy'),'no-referrer');
      }
    };
    assert.deepEqual(await op('create_note',{path:'refused.md',content:'synthetic'}),{status:'upstream-error'});
    assert.deepEqual(await op('create_note',{path:'unknown.md',content:'synthetic'}),{status:'uncertain'});
    await open();await page.getByText('No confirmed artifact references for this session.',{exact:true}).waitFor();assert.equal(await artifacts(page).locator('a').count(),0);await close();
    assert.deepEqual(await op('create_note',{path:'qa.md',content:'synthetic'}),{status:'success',catalogue:'recorded'});
    // The panel stays open: a share minted while the owner is looking at it must appear in place.
    await open();await checkLinks(false);
    let reads=0;
    page.on('request',request=>{if(new URL(request.url()).pathname==='/api/session-artifacts') reads++;});
    // Inventory answers alone never read the catalogue again; the control socket announces the change.
    await page.waitForResponse(response=>new URL(response.url()).pathname==='/api/sessions');
    assert.equal(reads,0);
    const minted=await op('mint_share',{path:'qa.md',label:'QA'});
    assert.deepEqual(minted,{status:'success',catalogue:'recorded'});
    await checkLinks(true);assert.equal(reads,1);await close();
    const ownerHeaders={Authorization:'Bearer '+mesh.token(),'Content-Type':'application/json'};
    const ownerSessions=await (await fetch(mesh.base+'/api/sessions',{headers:ownerHeaders})).json();
    const session=ownerSessions.mesh.find((s:any)=>s.name==='qa-artifacts');assert.ok(session);
    const catalogueUrl=mesh.base+'/api/session-artifacts?'+new URLSearchParams({session:session.name,created:String(session.created)});
    const agentCatalogue=await fetch(catalogueUrl,{headers:{Authorization:'MeshSession '+token}});
    assert.ok(!agentCatalogue.ok);
    const forbiddenBody=await agentCatalogue.text();
    assert.ok(!forbiddenBody.includes(noteUrl)&&!forbiddenBody.includes(shareUrl));
    for(const lang of ['en','fr']) for(const width of [1440,390]) {
      await page.close();
      page=await mesh.openPage('qa-artifacts',{width,height:844},()=>{},undefined,{phone:width===390});
      await page.evaluate(l=>localStorage.setItem('mesh.lang',JSON.stringify(l)),lang);await page.reload();
      await page.waitForFunction(l=>document.documentElement.lang===l,lang);
      await open();await checkLinks(true);
      assert.ok((await page.locator('.session-artifacts').boundingBox())!.width<=width);
      assert.equal(await page.locator('dialog[open]').count(),0);
      if (width === 1440) {
        const terminal = await terminalPane(page).boundingBox();
        const panel = await artifactPane(page).boundingBox();
        assert.ok(terminal && panel && terminal.x + terminal.width <= panel.x);
        assert.equal(terminal.y, panel.y);
      } else {
        await terminalPane(page).waitFor({state:'hidden'});
        await page.locator('#btn-mobile-panels').click();
        await page.locator('#mobile-panels-list').getByRole('button', {name: /^terminal.*qa-artifacts/i}).click();
        await terminalPane(page).waitFor({state:'visible'});
        await page.locator('#btn-mobile-panels').click();
        await page.locator('#mobile-panels-list').getByRole('button', {name: /^(?:Artifacts|Artefacts).*qa-artifacts/i}).click();
        await artifacts(page).waitFor({state:'visible'});
      }
      if(process.env.MESH_SHOT_DIR) await page.locator('.session-artifacts').screenshot({path:path.join(process.env.MESH_SHOT_DIR,`pane-${lang}-${width}.png`)});
      await close();
    }
    await mesh.restartServer();await page.reload();await page.locator('.p-provenance summary').first().waitFor();await open();await checkLinks(true);await close();
    // The full lifecycle sequence runs once; the display matrix above has four cells.
    await fetch(mesh.base+'/api/sessions',{headers:ownerHeaders});
    await mesh.restartHost();await page.reload();
    await page.locator('#btn-menu').click();
    await page.locator('#restore-go').waitFor({timeout:30000});
    await page.locator('#restore-go').click();
    await page.waitForFunction(()=>!document.querySelector('#restore-go') || !(document.querySelector('#restore-go') as HTMLElement).offsetParent);
    await page.close();page=await mesh.openPage('qa-artifacts',{width:1440,height:900});
    await open();await checkLinks(true);await close();
    token=await sessionToken();
    await grant();
    // A change made while the control socket is down reaches the open panel on reconnection.
    await open();await checkLinks(true);
    await page.evaluate(()=>stopControlEvents());
    assert.equal((await op('revoke_share',{id:'qa-share'})).catalogue,'recorded');
    await checkLinks(true);
    await page.evaluate(()=>startControlEvents());
    await page.getByText(/revoked|révoqué/i).last().waitFor();await checkLinks(false);await close();
    const conf=path.join(mesh.home,'.config/session-mesh');failStorage=()=>fs.chmodSync(conf,0o755);
    // The owner is told in the open panel; confirmed operations and refusals above gave no warning.
    const warning=page.locator('.session-artifacts-unrecorded');
    await open();await checkLinks(false);assert.equal(await warning.textContent(),'');
    const partialCreate=await op('create_note',{path:'partial.md',content:'synthetic'});
    assert.equal(partialCreate.status,'success');assert.equal(partialCreate.catalogue,'not-recorded');
    assert.deepEqual(Object.keys(partialCreate).sort(),['catalogue','status','warning']);
    fs.chmodSync(conf,0o700);
    await warning.locator('time').waitFor();await checkLinks(false);
    const warningText=await warning.innerText();
    assert.match(warningText,/succeeded in Notes|réussi dans Notes/);assert.ok(!/partial|https?:/.test(warningText));
    await close();
    const partial=await op('mint_share',{path:'qa.md',label:'disk failure'});
    assert.equal(partial.status,'success');assert.equal(partial.catalogue,'not-recorded');
    assert.deepEqual(Object.keys(partial).sort(),['catalogue','status','warning']);
    await open();await page.getByText('Artifact references unavailable. The terminal is unaffected.',{exact:true}).waitFor();assert.equal(await page.locator('.session-artifacts a').count(),0);
    assert.equal(await warning.locator('time').count(),1,'the warning does not depend on a readable catalogue');await close();fs.chmodSync(conf,0o700);
    outage=true;assert.notEqual((await op('mint_share',{path:'qa.md',label:'outage'})).status,'success');
    const terminalWitness=path.join(mesh.home,'terminal-witness');
    fs.rmSync(terminalWitness,{force:true});
    await page.evaluate(f=>active.send(`printf terminal-still-works > '${f}'\r`),terminalWitness);
    // Shell redirection can expose the empty file before printf writes the marker.
    let terminalOutput:string|undefined;
    for(let n=0;n<100;n++) {
      if(n) await new Promise(r=>setTimeout(r,50));
      try { terminalOutput=fs.readFileSync(terminalWitness,'utf8'); }
      catch(error) {
        if((error as NodeJS.ErrnoException).code!=='ENOENT') throw error;
        terminalOutput=undefined;
      }
      if(terminalOutput==='terminal-still-works') break;
    }
    assert.equal(terminalOutput,'terminal-still-works');
    outage = false;
    fs.writeFileSync(dropRecord,'');
    const unknownCatalogue=await op('mint_share',{path:'qa.md',label:'before stopping'});
    assert.equal(unknownCatalogue.status,'success');assert.equal(unknownCatalogue.catalogue,'uncertain');
    assert.deepEqual(Object.keys(unknownCatalogue).sort(),['catalogue','status','warning']);
    assert.ok(!fs.existsSync(dropRecord));
    await open();await checkLinks(true);await close();
    holdRevoke = true;
    const revocation = op('revoke_share',{id:'qa-share'},signal);
    await waitForFixtureGate(revokeStarted, revocation, 'revoke_share', signal);
    const sessions=await (await fetch(mesh.base+'/api/sessions',{signal,headers:ownerHeaders})).json();
    const old=sessions.mesh.find((s:any)=>s.name==='qa-artifacts');assert.ok(old);
    const killed=await fetch(mesh.base+'/api/kill/qa-artifacts',{signal,method:'POST',headers:ownerHeaders,body:JSON.stringify({created:old.created})});assert.equal(killed.status,200);
    releaseRevoke();
    assert.deepEqual(await revocation,{status:'success',catalogue:'recorded'});
    await mesh.newShell('qa-artifacts');await page.close();page=await mesh.openPage('qa-artifacts',{width:1440,height:900});
    await open();await page.getByText('No confirmed artifact references for this session.',{exact:true}).waitFor();assert.equal(await page.locator('.session-artifacts a').count(),0);
    assert.equal(await page.locator('.session-artifacts-unrecorded').textContent(),'','a replacement session inherits no warning');await close();
    assert.deepEqual(calls,['create_note','create_note','create_note','mint_share','revoke_share','create_note','mint_share','mint_share','mint_share','revoke_share']);
  }, () => [
    releaseRevoke,
    () => mesh.stop(),
    () => new Promise<void>((resolve, reject) => upstream.close(error => error ? reject(error) : resolve())),
    () => fs.rmSync(fixture,{recursive:true,force:true}),
  ]);
});
