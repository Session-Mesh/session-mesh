// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Shared isolated real-server fixture. All services, credentials and paths are test-owned.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import net from 'node:net';
import {spawn, spawnSync, type ChildProcess} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';

// Readiness is a condition, not a delay: poll it until a deadline that a loaded CI machine meets
// (the work is two processes and a worker), so that only a condition that never holds fails.
export const READINESS_MS=30000;
export async function until(check:()=>boolean|Promise<boolean>,limitMs=READINESS_MS){
  const deadline=performance.now()+limitMs;
  for(;;){if(await check())return;if(performance.now()>=deadline)throw Error('fixture readiness timeout');await delay(10);}
}
export function request(options:http.RequestOptions,body:string|Buffer=''){
  return new Promise<{status:number;body:any;headers:http.IncomingHttpHeaders}>((resolve,reject)=>{
    const req=http.request({...options,agent:false},res=>{const parts:Buffer[]=[];res.on('data',p=>parts.push(p));res.on('end',()=>{const text=Buffer.concat(parts).toString();let body;try{body=JSON.parse(text);}catch{body=text;}resolve({status:res.statusCode!,body,headers:res.headers});});res.on('error',reject);});
    req.on('error',reject);req.setTimeout(READINESS_MS,()=>req.destroy(Error('fixture timeout')));req.end(body);
  });
}
// What the server may ask of the PTY host while a test requires "no mutation, no input": reading the listing and
// the update notice (the sessions listing reads both).
export const readOnlyOp=(op:string)=>op==='list'||op==='update_notice';
// The worker reads the live session inventory within one second and, when it cannot, answers 503 "unavailable";
// the server answers the same when the worker closes its connection while the audio is still being sent. Both
// are a transient refusal: a retry with the same request identity is the recovery (matching attempts share one
// preparation). The request is repeated only while the answer is exactly that; any other answer, a specific
// refusal such as session_busy included, is returned at once.
export async function untilAvailable(send:()=>Promise<{status:number;body:any}>){
  const deadline=performance.now()+READINESS_MS;
  for(;;){
    const reply=await send();
    if(!(reply.status===503&&reply.body?.error?.code==='unavailable')||performance.now()>=deadline)return reply;
    await delay(50);
  }
}
export const identityHeaders=()=>({'X-Mesh-Dictation-Client':randomUUID(),'X-Mesh-Request-Id':randomUUID(),'X-Mesh-Session':'alpha','X-Mesh-Created':'1','Content-Type':'audio/webm'});
export const python=()=>process.env.MESH_PYTHON??(fs.existsSync('.venv/bin/python')?path.resolve('.venv/bin/python'):
  (process.env.PATH??'').split(path.delimiter).map(dir=>path.resolve(dir,'python3')).find(file=>{try{fs.accessSync(file,fs.constants.X_OK);return true;}catch{return false;}})??'python3');
export function processBirth(pid:number):string|null {
  if(process.platform==='linux'){
    try{const stat=fs.readFileSync(`/proc/${pid}/stat`,'utf8');return stat.slice(stat.lastIndexOf(') ')+2).split(' ')[19]!;}catch{return null;}
  }
  const result=spawnSync('ps',['-p',String(pid),'-o','lstart='],{encoding:'utf8',timeout:2000});
  return result.status===0?result.stdout.trim()||null:null;
}
export function processState(pid:number):string|null {
  if(process.platform==='linux'){
    try{const stat=fs.readFileSync(`/proc/${pid}/stat`,'utf8');return stat.slice(stat.lastIndexOf(') ')+2).split(' ')[0]!;}catch{return null;}
  }
  const result=spawnSync('ps',['-p',String(pid),'-o','stat='],{encoding:'utf8',timeout:2000});
  return result.status===0?result.stdout.trim().slice(0,1)||null:null;
}

// The first port the system hands out for listen(0) and outgoing connections (Linux; elsewhere the IANA default).
const EPHEMERAL_LOW=(()=>{
  try{return Number(fs.readFileSync('/proc/sys/net/ipv4/ip_local_port_range','utf8').trim().split(/\s+/)[0])||49152;}
  catch{return 49152;}
})();

interface FixtureOptions {childTempDepth?:number;workerEntry?:string;workerPreload?:string;whisperEnv?:NodeJS.ProcessEnv;startupWaitMs?:number;beforeSpawn?:(config:string)=>void;onSpawn?:(child:ChildProcess)=>void;sessions?:readonly string[];frontExecutable?:string}
export async function fixture(enabled=true,noNode=false,nodePath?:string,options:FixtureOptions={}){
  const root=process.cwd();
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'mesh-http-'));fs.chmodSync(directory,0o700);
  const home=path.join(directory,'home'),config=path.join(directory,'config'),run=path.join(directory,'run');
  for(const dir of [home,config,run,path.join(run,'session-mesh')])fs.mkdirSync(dir,{recursive:true,mode:0o700});
  let created=1,malformed=false,upstreamCalls=0,inventoryCalls=0;
  let response={type:'application/json',body:'{"text":"bonjour"}'};
  let holdUpstream=false,activeUpstream=0,peakUpstream=0;
  const upstreamReleases:(()=>void)[]=[];
  const ops:string[]=[];
  let inventoryHandler:((reply:(incarnation?:number)=>void)=>void)|null=null;
  const peers=new Set<net.Socket>();
  const inventory=net.createServer({allowHalfOpen:true},socket=>{peers.add(socket);socket.on('close',()=>peers.delete(socket));let bytes=Buffer.alloc(0);socket.on('error',()=>{});socket.on('data',(part:Buffer)=>{
    bytes=Buffer.concat([bytes,part]);if(bytes.length<5||bytes.length<bytes.readUInt32BE(1)+5)return;
    if(bytes[0]!==67){socket.destroy();return;}
    const command=JSON.parse(bytes.subarray(5).toString());ops.push(command.op);inventoryCalls++;
    if(command.op==='attach_if'){
      socket.removeAllListeners('data');
      const body=Buffer.from(JSON.stringify({ok:(options.sessions??['alpha']).includes(command.name)&&command.created===created,pty_capabilities:['conditional_input_v1']}));
      const head=Buffer.alloc(5);head[0]=67;head.writeUInt32BE(body.length,1);
      socket.write(Buffer.concat([head,body,Buffer.from([68,0,0,0,0])]));return;
    }
    const listedCreated=created,listedMalformed=malformed;
    const reply=(incarnation=listedCreated)=>{
      if(socket.destroyed)return;
      const body=Buffer.from(JSON.stringify(listedMalformed?{bad:true}:(options.sessions??['alpha']).map(name=>({name,created:incarnation,activity:1,pid:123,cwd:home,attached:0,pty_capabilities:['conditional_input_v1'],meta:{nonce:'a'.repeat(32)}}))));
      const head=Buffer.alloc(5);head[0]=67;head.writeUInt32BE(body.length,1);socket.end(Buffer.concat([head,body]));
    };
    if(inventoryHandler)inventoryHandler(reply);else reply();
  });});
  await new Promise<void>(r=>inventory.listen(path.join(run,'session-mesh','ptyhost.sock'),r));
  const upstream=http.createServer(async(req,res)=>{
    try {
      for await(const _ of req){/* drain fake audio */}
    } catch (error) {
      if (req.aborted && (error as NodeJS.ErrnoException).code === 'ECONNRESET') return;
      throw error;
    }
    // Only the worker's transcription request counts. Another fixture whose server lost its port to this listener
    // sends its readiness probes here until its server exits.
    if(req.method!=='POST'||req.url!=='/fixed'){res.writeHead(404).end();return;}
    upstreamCalls++;activeUpstream++;peakUpstream=Math.max(peakUpstream,activeUpstream);
    if(holdUpstream)await new Promise<void>(resolve=>upstreamReleases.push(resolve));
    activeUpstream--;res.setHeader('Content-Type',response.type);res.end(response.body);
  });
  await new Promise<void>(r=>upstream.listen(0,'127.0.0.1',r));
  // The server port is free when probed but released before server.py binds it. Taken below the ephemeral range,
  // no listen(0) (such as another fixture's upstream) or outgoing connection can be given it meanwhile; startup still
  // retries on another port when the address is in use.
  const freePort=async()=>{
    for(let attempt=0;attempt<20;attempt++){
      const candidate=EPHEMERAL_LOW>11000?10000+Math.floor(Math.random()*(EPHEMERAL_LOW-10000)):0;
      const probe=net.createServer();
      const free=await new Promise<number|null>(resolve=>{
        probe.once('error',()=>resolve(null));
        probe.listen(candidate,'127.0.0.1',()=>resolve((probe.address() as net.AddressInfo).port));
      });
      if(free!==null){await new Promise<void>(r=>probe.close(()=>r()));return free;}
    }
    throw Error('server fixture found no free loopback port');
  };
  let port=0;
  const env:NodeJS.ProcessEnv={PATH:noNode?'/nonexistent':process.env.PATH,HOME:home,MESH_CONF_DIR:config,MESH_CACHE_DIR:path.join(directory,'cache'),XDG_CONFIG_HOME:path.join(home,'.config'),XDG_CACHE_HOME:path.join(home,'.cache'),XDG_DATA_HOME:path.join(home,'.local','share'),XDG_RUNTIME_DIR:run,TMPDIR:directory,MESH_HOST:'127.0.0.1',MESH_PORT:'',PYTHONDONTWRITEBYTECODE:'1'};
  if(enabled)env.MESH_WHISPER_URL=`http://127.0.0.1:${(upstream.address() as net.AddressInfo).port}/fixed`;
  Object.assign(env,options.whisperEnv);
  if(options.childTempDepth){
    env.TMPDIR=path.join(directory,...Array.from({length:options.childTempDepth},()=> 'long-child-temp-segment'));
    fs.mkdirSync(env.TMPDIR,{recursive:true,mode:0o700});
  }
  if(options.workerEntry||options.workerPreload){
    const quote=(value:string)=>"'"+value.replaceAll("'","'\\''")+"'";
    nodePath=path.join(directory,'worker-node');
    fs.writeFileSync(nodePath,`#!/bin/sh\nexec ${quote(process.execPath)} ${options.workerPreload?'--require '+quote(options.workerPreload):''} ${options.workerEntry?quote(options.workerEntry):'"$@"'}\n`,{mode:0o700});
  }
  if(nodePath!==undefined)env.MESH_NODE=nodePath;
  let startedChild: ReturnType<typeof spawn> | undefined;
  const call=(p:string,method='GET',headers:any={},body:string|Buffer='')=>request({hostname:'127.0.0.1',port,path:p,method,headers},body);
  const close = async () => {
    const child = startedChild;
    for (const release of upstreamReleases) release();
    try {
      if (child?.pid && child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
        await until(() => child.exitCode !== null || child.signalCode !== null);
      }
    } finally {
      if (child?.pid && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      child?.stderr?.destroy();
      for (const peer of peers) peer.destroy();
      upstream.closeAllConnections();
      await Promise.all([new Promise<void>(r => inventory.close(() => r())), new Promise<void>(r => upstream.close(() => r()))]);
      fs.rmSync(directory, {recursive: true, force: true});
    }
  };
  let errors = '';
  try{
    port=await freePort();
    if(options.frontExecutable)fs.writeFileSync(path.join(config,'token'),randomUUID()+'\n',{mode:0o600});
    options.beforeSpawn?.(config);
    let child!: ChildProcess, stderrClosed!: Promise<void>;
    let spawnError: Error | undefined;
    let deadline = 0;
    const start = () => {
      spawnError = undefined;
      errors = '';
      env.MESH_PORT = String(port);
      const executable = options.frontExecutable ?? python();
      const args = options.frontExecutable ? [path.join(root, 'static')] : ['-B', path.join(root, 'server.py')];
      const spawned = spawn(executable, args,
        {cwd: root, env, stdio: ['ignore', 'ignore', 'pipe']});
      child = spawned;
      startedChild = spawned;
      stderrClosed = new Promise<void>(resolve => spawned.stderr.once('close', () => resolve()));
      spawned.stderr.on('data', chunk => { if (child === spawned) errors += chunk; });
      spawned.once('error', error => { if (child === spawned) spawnError = error; });
      options.onSpawn?.(spawned);
      deadline = performance.now() + (options.startupWaitMs ?? READINESS_MS);
    };
    start();
    const tokenPath = path.join(config, 'token');
    let token: string;
    let startRetries = 3;
    const stopChild = async (running: ChildProcess) => {
      if (running.exitCode !== null || running.signalCode !== null) return;
      const exited = new Promise<void>(resolve => running.once('exit', () => resolve()));
      running.kill('SIGTERM');
      await Promise.race([exited, delay(5000)]);
      if (running.exitCode === null && running.signalCode === null) { running.kill('SIGKILL'); await exited; }
    };
    for (let retries = 3; ;) {
      if(spawnError)throw new Error('server fixture could not start',{cause:spawnError});
      if(child.exitCode!==null||child.signalCode!==null){
        await Promise.race([stderrClosed, delay(1000)]);
        if (retries-- > 0 && /address already in use/i.test(errors)) {
          port = await freePort();
          start();
          continue;
        }
        throw Error(`server fixture failed: ${errors}`);
      }
      const candidate = (await fs.promises.readFile(tokenPath, 'utf8').catch(error => {
        if (error.code === 'ENOENT') return '';
        throw error;
      })).trim();
      if (candidate) {
        // An invalid query is rejected after authentication and before contacting the worker.
        const ready = await call('/api/transcribe/config?probe=1', 'GET', {
          Authorization: `Bearer ${candidate}`,
        }).then(reply => reply.status === 400 && reply.body?.error?.code === 'invalid_request', () => false);
        // The server gives its worker 5 s to start and disables dictation after that. A loaded machine can take
        // longer: such a server answers every dictation request as disabled for good, so start another one.
        if (ready && enabled && !options.workerEntry && startRetries > 0 && /dictation disabled: startup_timeout/.test(errors)) {
          startRetries--;
          await stopChild(child);
          start();
          continue;
        }
        if (ready) {
          token = candidate;
          break;
        }
      }
      if(performance.now()>=deadline)throw Error('server fixture startup timeout');
      await delay(10);
    }
    const auth={Authorization:`Bearer ${token}`};
    return {call,retry:(p:string,method='GET',headers:any={},body:string|Buffer='')=>untilAvailable(()=>call(p,method,headers,body)),transcribe:(headers:any,body:string|Buffer)=>untilAvailable(()=>call('/api/transcribe','POST',headers,body)),close,auth,token,config,directory,port,child,ops,onInventory:(handler:typeof inventoryHandler)=>inventoryHandler=handler,get errors(){return errors;},get upstreamCalls(){return upstreamCalls;},get peakUpstream(){return peakUpstream;},get inventoryCalls(){return inventoryCalls;},setCreated:(n:number)=>created=n,setMalformed:(v:boolean)=>malformed=v,setResponse:(type:string,body:string)=>response={type,body},holdUpstream:()=>{holdUpstream=true;},releaseUpstream:()=>{upstreamReleases.shift()!();}};
  }catch(error){await close();throw error;}
}

export async function staticDictationInventory(directory: string, sessions = ['alpha']) {
  const socketPath = path.join(directory, 'fixture-pty.sock');
  const server = net.createServer({allowHalfOpen: true}, socket => {
    socket.once('error', () => socket.destroy());
    socket.once('end', () => {
      const body = Buffer.from(JSON.stringify(sessions.map(name => ({
        name, created: 1, activity: 1, pid: 123, cwd: directory, attached: 0, meta: {},
      }))));
      const header = Buffer.alloc(5);
      header[0] = 67;
      header.writeUInt32BE(body.length, 1);
      socket.end(Buffer.concat([header, body]));
    });
    socket.resume();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, resolve);
  });
  return {socketPath, close: () => new Promise<void>(resolve => server.close(() => resolve()))};
}
