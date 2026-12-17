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
declare const active: {send(s:string):void};
const helper = nativeProbe('MESH_BOARD_MCP_CMD');

// Auto-discovered by test-local-node.sh and the existing CI Node browser inventory
// (terminal-browser-lib import). No manual browser/macOS allow-list is required.
test('actual Tools -> Artifacts, synthetic Notes, durable restart and restore, desktop/mobile EN/FR', {timeout:180000,skip}, async () => {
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
      if(rpc.params.arguments.label==='disk failure') failStorage();
      if(outage) {res.writeHead(503).end('synthetic outage');return;}
      result={isError:false,content:[],structuredContent:rpc.params.name==='mint_share'
        ? {id:'qa-share',share_url:`http://127.0.0.1:${(upstream.address() as {port:number}).port}/s/qa#synthetic`,scope_path:'qa.md',scope_kind:'note',target_present:false}
        :rpc.params.name==='revoke_share'?{revoked:true}:{status:'ok'}};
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
  const mesh=new TerminalMesh({MESH_BOARD_MCP_CMD:helper,MESH_NOTES_TOKEN_FILE:bearer,MESH_NOTES_MCP_URL:`http://127.0.0.1:${(upstream.address() as {port:number}).port}/mcp`});
  try {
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
    const op=async(tool:string,args:unknown)=>{
      const res=await fetch(mesh.base+'/api/session-artifacts/@self/notes',{method:'POST',headers:{Authorization:'MeshSession '+token,'Content-Type':'application/json'},body:JSON.stringify({tool,arguments:args})});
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
    assert.equal((await op('create_note',{path:'qa.md',content:'synthetic'})).catalogue,'not-applicable');
    await open();await page.getByText('No confirmed share references for this session.',{exact:true}).waitFor();assert.equal(await page.locator('.session-artifacts a').count(),0);await close();
    const minted=await op('mint_share',{path:'qa.md',label:'QA'});
    assert.deepEqual(minted,{status:'success',catalogue:'recorded'});
    for(const lang of ['en','fr']) for(const width of [1440,390]) {
      await page.close();
      page=await mesh.openPage('qa-artifacts',{width,height:844},()=>{},undefined,{phone:width===390});
      await page.evaluate(l=>localStorage.setItem('mesh.lang',JSON.stringify(l)),lang);await page.reload();
      await page.waitForFunction(l=>document.documentElement.lang===l,lang);
      await open();await page.locator('.session-artifacts a').waitFor();
      assert.equal(await page.locator('.session-artifacts a').getAttribute('rel'),'noopener noreferrer');
      assert.equal(await page.locator('.session-artifacts a').getAttribute('href'),`http://127.0.0.1:${(upstream.address() as {port:number}).port}/s/qa#synthetic`);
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
    await mesh.restartServer();await page.reload();await page.locator('.p-provenance summary').first().waitFor();await open();await page.locator('.session-artifacts a').waitFor();await close();
    // The full lifecycle sequence runs once; the display matrix above has four cells.
    const ownerHeaders={Authorization:'Bearer '+mesh.token(),'Content-Type':'application/json'};
    await fetch(mesh.base+'/api/sessions',{headers:ownerHeaders});
    await mesh.restartHost();await page.reload();
    await page.locator('#btn-menu').click();
    await page.locator('#restore-go').waitFor({timeout:30000});
    await page.locator('#restore-go').click();
    await page.waitForFunction(()=>!document.querySelector('#restore-go') || !(document.querySelector('#restore-go') as HTMLElement).offsetParent);
    await page.close();page=await mesh.openPage('qa-artifacts',{width:1440,height:900});
    await open();await page.locator('.session-artifacts a').waitFor();await close();
    token=await sessionToken();
    await grant();
    assert.equal((await op('revoke_share',{id:'qa-share'})).catalogue,'recorded');
    await open();await page.getByText(/revoked|révoqué/i).last().waitFor();assert.equal(await page.locator('.session-artifacts a').count(),0);await close();
    const conf=path.join(mesh.home,'.config/session-mesh');failStorage=()=>fs.chmodSync(conf,0o755);
    const partial=await op('mint_share',{path:'qa.md',label:'disk failure'});
    assert.equal(partial.status,'success');assert.equal(partial.catalogue,'not-recorded');
    assert.deepEqual(Object.keys(partial).sort(),['catalogue','status','warning']);
    await open();await page.getByText('Artifact references unavailable. The terminal is unaffected.',{exact:true}).waitFor();assert.equal(await page.locator('.session-artifacts a').count(),0);await close();fs.chmodSync(conf,0o700);
    outage=true;assert.notEqual((await op('mint_share',{path:'qa.md',label:'outage'})).status,'success');
    const terminalWitness=path.join(mesh.home,'terminal-witness');
    await page.evaluate(f=>active.send(`printf terminal-still-works > '${f}'\r`),terminalWitness);
    for(let n=0;n<100&&!fs.existsSync(terminalWitness);n++) await new Promise(r=>setTimeout(r,50));
    assert.equal(fs.readFileSync(terminalWitness,'utf8'),'terminal-still-works');
    outage = false;
    assert.equal((await op('mint_share',{path:'qa.md',label:'before stopping'})).catalogue,'recorded');
    holdRevoke = true;
    const revocation = op('revoke_share',{id:'qa-share'});
    void revocation.catch(() => {});
    await revokeStarted;
    const sessions=await (await fetch(mesh.base+'/api/sessions',{headers:ownerHeaders})).json();
    const old=sessions.mesh.find((s:any)=>s.name==='qa-artifacts');assert.ok(old);
    const killed=await fetch(mesh.base+'/api/kill/qa-artifacts',{method:'POST',headers:ownerHeaders,body:JSON.stringify({created:old.created})});assert.equal(killed.status,200);
    releaseRevoke();
    assert.deepEqual(await revocation,{status:'success',catalogue:'recorded'});
    await mesh.newShell('qa-artifacts');await page.close();page=await mesh.openPage('qa-artifacts',{width:1440,height:900});
    await open();await page.getByText('No confirmed share references for this session.',{exact:true}).waitFor();assert.equal(await page.locator('.session-artifacts a').count(),0);await close();
    assert.deepEqual(calls,['create_note','mint_share','revoke_share','mint_share','mint_share','mint_share','revoke_share']);
  } finally {releaseRevoke();await mesh.stop();await new Promise<void>(r=>upstream.close(()=>r()));fs.rmSync(fixture,{recursive:true,force:true});}
});
