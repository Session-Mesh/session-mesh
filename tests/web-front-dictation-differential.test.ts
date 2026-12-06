// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import {createHmac, randomUUID} from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {fixture, identityHeaders, processBirth, request, until} from '../checks/dictation-fixture.ts';
import {removeScratch, scratchHome} from './mesh-server-lib.ts';
import {nativeProbe} from './native-probe.ts';
import {parseResponse, startFront} from './web-front-lib.ts';

const FRONT = nativeProbe('MESH_FRONT_DICTATION_WEB');
const FRONT_ALL = nativeProbe('MESH_FRONT_ALL_WEB');
const MESH_WEB = nativeProbe('MESH_WEB_CMD');
const config = '/api/transcribe/config';
const transcribe = '/api/transcribe';
type Fixture = Awaited<ReturnType<typeof fixture>>;
type Reply = Awaited<ReturnType<Fixture['call']>>;
type Run = (f: Fixture, index: number) => Promise<Reply>;

function comparable(reply: Reply, id?: string) {
  const {date, server, connection, 'keep-alive': keepAlive, ...headers} = reply.headers;
  const body: unknown = id && reply.body?.job_id === id
    ? {...reply.body, job_id: '<job>'}
    : reply.body;
  return {status: reply.status, headers, body};
}

// The reference side is the production web server (the fixture's default); the other side is the dictation
// front probe, which must answer the same.
async function pair(enabled: boolean, options: Parameters<typeof fixture>[3], run: (sides: [Fixture, Fixture]) => Promise<void>) {
  const web = await fixture(enabled, false, process.execPath, options);
  try {
    const probe = await fixture(enabled, false, process.execPath, {...options, frontExecutable: FRONT});
    try { await run([web, probe]); }
    finally { await probe.close(); }
  } finally { await web.close(); }
}

async function equal(sides: [Fixture, Fixture], run: Run, status: number, ids?: string[]) {
  const [web, probe] = await Promise.all(sides.map(run));
  assert.equal(web!.status, status, JSON.stringify(web!.body));
  assert.deepEqual(comparable(probe!, ids?.[1]), comparable(web!, ids?.[0]));
  return [web!, probe!] as const;
}

function writeGeneration(f: Fixture, number: number): void {
  const generation = path.join(f.config, 'cookie-generation');
  fs.writeFileSync(`${generation}.next`, `${number}\n`, {mode: 0o600});
  fs.renameSync(`${generation}.next`, generation);
}

test('mesh-web starts the dictation worker itself, once', {timeout: 90_000}, async () => {
  const where = await scratchHome('front-dictation-worker-', {MESH_WHISPER_URL: 'http://127.0.0.1:1/fixed'});
  try {
    const launches = path.join(where.scratch, 'worker-launches');
    const node = path.join(where.scratch, 'worker-node');
    const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
    fs.writeFileSync(node, `#!/bin/sh\nprintf '%s\\n' "$PPID" >> ${quote(launches)}\nexec ${quote(process.execPath)} "$@"\n`, {mode: 0o700});
    where.env.MESH_NODE = node;
    const token = randomUUID();
    fs.mkdirSync(where.confDir, {recursive: true, mode: 0o700});
    fs.writeFileSync(path.join(where.confDir, 'token'), `${token}\n`, {mode: 0o600});
    const front = await startFront(where.env, where.port);
    try {
      const auth = {Authorization: `Bearer ${token}`};
      const reply = await request({hostname: '127.0.0.1', port: where.port, path: config, headers: auth});
      assert.equal(reply.status, 200, JSON.stringify(reply.body));
      assert.equal(reply.body.enabled, true);
      assert.equal(fs.readFileSync(launches, 'utf8'), `${front.child.pid}\n`);
    } finally { await front.stop(); }
  } finally { removeScratch(where.scratch); }
});

test('native dictation preserves the disabled response and early request checks', {timeout: 90_000}, async () => {
  await pair(false, {}, async sides => {
    const [disabled] = await equal(sides, f => f.call(config, 'GET', f.auth), 200);
    assert.deepEqual(disabled.body, {enabled: false, disabled_reason: 'not_configured'});
    await equal(sides, f => f.call(config, 'HEAD', f.auth), 200);
    const [transfer] = await equal(sides, f => f.call(transcribe, 'POST', f.auth), 503);
    assert.equal(transfer.body.error.code, 'disabled');
    await equal(sides, f => f.call(`${config}?probe=1`, 'GET', f.auth), 400);
    await equal(sides, f => f.call(config, 'GET', {...f.auth, Origin: 'https://other.invalid'}), 403);
    await equal(sides, f => f.call(config, 'GET', {...f.auth, 'Content-Encoding': 'gzip'}), 400);
    await equal(sides, f => f.call(config), 401);
  });
});

test('native dictation matches the real worker for all routes and rotates the principal', {timeout: 90_000}, async () => {
  await pair(true, {}, async sides => {
    const headers = identityHeaders();
    const requestId = headers['X-Mesh-Request-Id'];
    const lookup = `${transcribe}/request/${requestId}`;
    await equal(sides, f => f.call(config, 'GET', {...f.auth, 'X-Mesh-Principal': 'a'.repeat(64)}), 200);
    await equal(sides, f => f.call(config, 'HEAD', f.auth), 200);
    const noType: Partial<typeof headers> = {...headers};
    delete noType['Content-Type'];
    const [unsupported] = await equal(sides, f => f.retry(transcribe, 'POST', {...f.auth, ...noType}, 'audio'), 415);
    assert.equal(unsupported.body.error.code, 'unsupported_audio');
    for (const f of sides) f.holdUpstream();
    const started = await Promise.all(sides.map(f => f.transcribe({...f.auth, ...headers}, Buffer.from('audio'))));
    const ids = started.map(reply => String(reply.body.job_id));
    for (const [i, reply] of started.entries()) {
      assert.equal(reply.status, 202, JSON.stringify(reply.body));
      assert.match(ids[i]!, /^[a-f0-9-]{36}$/);
    }
    assert.deepEqual(comparable(started[1]!, ids[1]), comparable(started[0]!, ids[0]));
    await Promise.all(sides.map(f => until(() => f.upstreamCalls === 1)));
    await equal(sides, f => f.call(lookup, 'GET', {...f.auth, ...headers}), 200, ids);
    await equal(sides, (f, i) => f.call(`${transcribe}/${ids[i]}`, 'GET', {...f.auth, ...headers}), 200, ids);
    const [busy] = await equal(sides,
      f => f.retry(transcribe, 'POST', {...f.auth, ...identityHeaders()}, 'other audio'), 409);
    assert.equal(busy.body.error.code, 'session_busy');
    await equal(sides, (f, i) => f.call(`${transcribe}/${ids[i]}/settle`, 'POST',
      {...f.auth, ...headers, 'Content-Type': 'application/json'}, '{"outcome":"submitted"}'), 409);
    const [cancel] = await equal(sides, (f, i) => f.call(`${transcribe}/${ids[i]}/cancel`, 'POST',
      {...f.auth, ...headers, 'Content-Type': 'application/json'}, '{}'), 200, ids);
    assert.equal(cancel.body.state, 'cancelled');
    const [settled] = await equal(sides, (f, i) => f.call(`${transcribe}/${ids[i]}/settle`, 'POST',
      {...f.auth, ...headers, 'Content-Type': 'application/json'}, '{"outcome":"discarded"}'), 200, ids);
    assert.equal(settled.body.state, 'settled');

    const oldCookie = sides.map(f => createHmac('sha256', f.token).update('session-mesh').digest('hex'));
    for (const f of sides) writeGeneration(f, 1);
    await equal(sides, (f, i) => f.call(config, 'GET', {Cookie: `mesh_auth=${oldCookie[i]}`}), 401);
    const [retired] = await equal(sides, f => f.call(lookup, 'GET', {...f.auth, ...headers}), 404);
    assert.equal(retired.body.error.code, 'not_found');
    await equal(sides, f => f.call(config, 'GET', f.auth), 200);
  });
});

test('native logout-all rotates the real worker before answering', {timeout: 90_000}, async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'front-dictation-logout-'));
  const principalChanges = path.join(directory, 'principal-changes');
  const preload = path.join(directory, 'principal.cjs');
  fs.writeFileSync(preload, `
const {Server} = require('node:http');
const fs = require('node:fs');
const emit = Server.prototype.emit;
Server.prototype.emit = function (event, ...args) {
  if (event === 'request') {
    const [request, response] = args;
    if (request.method === 'POST' && request.url === '/internal/principal') {
      const end = response.end;
      response.end = function (...body) {
        if (response.statusCode === 200) fs.appendFileSync(${JSON.stringify(principalChanges)}, '.');
        return end.apply(this, body);
      };
    }
  }
  return emit.call(this, event, ...args);
};
`);
  try {
    const f = await fixture(true, false, process.execPath,
      {frontExecutable: FRONT_ALL, workerPreload: preload});
    try {
      const headers = identityHeaders();
      const lookup = `${transcribe}/request/${headers['X-Mesh-Request-Id']}`;
      const cookie = createHmac('sha256', f.token).update('session-mesh').digest('hex');
      const browser = {Cookie: `mesh_auth=${cookie}`};
      const started = await f.transcribe({...browser, ...headers}, Buffer.from('audio'));
      assert.equal(started.status, 202, JSON.stringify(started.body));

      const refused = await f.call('/api/logout-all', 'POST', {...browser, Origin: 'https://other.invalid'});
      assert.equal(refused.status, 403);
      assert.equal((await f.call('/api/logout', 'POST', browser)).status, 200);
      assert.equal((await f.call(lookup, 'GET', {...browser, ...headers})).status, 200);
      assert.equal(fs.existsSync(principalChanges), false);

      const revoked = await f.call('/api/logout-all', 'POST', browser);
      assert.equal(revoked.status, 200);
      assert.deepEqual(revoked.body, {ok: true, generation: 1});
      assert.equal(fs.readFileSync(principalChanges, 'utf8'), '.',
        'the worker acknowledged the new principal before any further dictation request');
      assert.equal((await f.call(config, 'GET', browser)).status, 401);
      const retired = await f.call(lookup, 'GET', {...f.auth, ...headers});
      assert.equal(retired.status, 404);
      assert.equal(retired.body.error.code, 'not_found');
      assert.equal((await f.transcribe({...f.auth, ...identityHeaders()}, 'fresh audio')).status, 202);
    } finally {
      await f.close();
    }
  } finally {
    fs.rmSync(directory, {force: true, recursive: true});
  }
});

function probeWorker(directory: string, stalledOperation?: string): string {
  const stub = path.join(directory, 'worker.cjs');
  fs.writeFileSync(stub, `
const fs = require('node:fs');
const http = require('node:http');
const readline = require('node:readline');
const input = readline.createInterface({input: process.stdin});
input.once('line', () => {
  const directory = fs.mkdtempSync('/tmp/mesh-dictation-');
  const socket = directory + '/worker.sock';
  const signal = ${JSON.stringify(directory)} + '/waiting-' + process.ppid;
  console.log(JSON.stringify({directory}));
  const server = http.createServer((request, response) => {
    if (request.url === ${JSON.stringify(stalledOperation ?? null)}) { fs.appendFileSync(signal, '.'); return; }
    response.writeHead(200, {'Content-Type': 'application/json'})
      .end(JSON.stringify({enabled: true, method: request.method, path: request.url}));
  });
  server.listen(socket, () => { fs.chmodSync(socket, 0o600); console.log(JSON.stringify({socket})); });
  const stop = () => { server.closeAllConnections(); server.close(() => fs.rmSync(directory, {force:true, recursive:true})); };
  input.once('close', stop);
  process.once('SIGTERM', () => input.close());
});
`);
  return stub;
}

test('the matched route determines the private dictation operation', {timeout: 90_000}, async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'front-dictation-route-'));
  try {
    await pair(true, {workerEntry: probeWorker(directory)}, async sides => {
      for (const [method, path] of [
        ['POST', `${transcribe}/request/cancel`],
        ['POST', `${transcribe}/request/settle`],
        ['GET', `${transcribe}/request/cancel`],
      ] as const) {
        const [reply] = await equal(sides, f => f.call(path, method, f.auth), 200);
        assert.deepEqual(reply.body, {enabled: true, method, path});
      }
    });
  } finally {
    fs.rmSync(directory, {force: true, recursive: true});
  }
});

test('a generation replaced during a stuck principal sync is refused as unauthorized', {timeout: 90_000}, async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'front-dictation-sync-'));
  const stub = probeWorker(directory, '/internal/principal');
  try {
    await pair(true, {workerEntry: stub}, async sides => {
      await equal(sides, f => f.call(config, 'GET', f.auth), 200);
      for (const f of sides) writeGeneration(f, 1);
      await equal(sides, async f => {
        const reply = f.call(config, 'GET', f.auth);
        await until(() => fs.existsSync(path.join(directory, `waiting-${f.child.pid}`)));
        writeGeneration(f, 2);
        return reply;
      }, 401);
    });
  } finally {
    fs.rmSync(directory, {force: true, recursive: true});
  }
});

test('the 33rd simultaneous transfer gets the same bounded busy response', {timeout: 90_000}, async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'front-dictation-cap-'));
  const stub = probeWorker(directory, config);
  let running: Promise<PromiseSettledResult<Reply>[]> | undefined;
  try {
    await pair(true, {workerEntry: stub}, async sides => {
      running = Promise.allSettled(sides.flatMap(f =>
        Array.from({length: 32}, () => f.call(config, 'GET', f.auth))));
      const count = (f: Fixture): number => {
        try { return fs.statSync(path.join(directory, `waiting-${f.child.pid}`)).size; }
        catch { return 0; }
      };
      await until(() => sides.every(f => count(f) === 32), 10_000);
      const [busy] = await equal(sides, f => f.call(config, 'GET', f.auth), 503);
      assert.equal(busy.body.error.code, 'unavailable');
      assert.deepEqual(sides.map(count), [32, 32]);
    });
  } finally {
    await running;
    fs.rmSync(directory, {force: true, recursive: true});
  }
});

test('a real worker exit disables all subsequent dictation transfers', {timeout: 90_000}, async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'front-dictation-exit-'));
  const preload = path.join(directory, 'pid.cjs');
  const records = path.join(directory, 'workers');
  fs.writeFileSync(preload, `require('node:fs').appendFileSync(${JSON.stringify(records)}, JSON.stringify([process.pid, process.ppid]) + '\\n');\n`);
  try {
    await pair(true, {workerPreload: preload}, async sides => {
      await equal(sides, f => f.call(config, 'GET', f.auth), 200);
      const workers = fs.readFileSync(records, 'utf8').trim().split('\n').map(line => JSON.parse(line) as [number, number]);
      for (const f of sides) {
        const matching = workers.filter(([, parent]) => parent === f.child.pid);
        assert.equal(matching.length, 1);
        process.kill(matching[0]![0], 'SIGTERM');
      }
      await Promise.all(sides.map(f => until(async () =>
        (await f.call(config, 'GET', f.auth)).body?.disabled_reason === 'worker_failed')));
      const [disabled] = await equal(sides, f => f.call(config, 'GET', f.auth), 200);
      assert.deepEqual(disabled.body, {enabled: false, disabled_reason: 'worker_failed'});
      await equal(sides, f => f.call(transcribe, 'POST', {...f.auth, ...identityHeaders()}, 'audio'), 503);
    });
  } finally {
    fs.rmSync(directory, {force: true, recursive: true});
  }
});

test('the native relay writes a real early worker response, then drains and reuses the connection', {timeout: 60_000}, async () => {
  const f = await fixture(true, false, process.execPath,
    {frontExecutable: FRONT, whisperEnv: {MESH_WHISPER_MAX_BYTES: '16'}});
  try {
    const auth = `Authorization: ${f.auth.Authorization}\r\n`;
    const headers = Object.entries(identityHeaders()).map(([key, value]) => `${key}: ${value}\r\n`).join('');
    const part = 'x'.repeat(32);
    const remainder = 'y'.repeat(32);
    const results = await new Promise<ReturnType<typeof parseResponse>[]>((resolve, reject) => {
      const socket = net.createConnection({host: '127.0.0.1', port: f.port}, () => {
        socket.write(`POST ${transcribe} HTTP/1.1\r\nHost: localhost\r\n${auth}${headers}Content-Length: 64\r\n\r\n${part}`);
      });
      const replies: ReturnType<typeof parseResponse>[] = [];
      let pending = Buffer.alloc(0);
      socket.setTimeout(8000, () => socket.destroy(Error('response stalled at the unfinished upload')));
      socket.once('error', reject);
      socket.on('data', chunk => {
        pending = Buffer.concat([pending, chunk]);
        let response: ReturnType<typeof parseResponse>;
        try { response = parseResponse(pending); }
        catch { return; }
        replies.push(response);
        pending = Buffer.from(response.rest);
        if (replies.length === 1) {
          socket.write(`${remainder}GET ${config} HTTP/1.1\r\nHost: localhost\r\n${auth}Connection: close\r\n\r\n`);
        }
      });
      socket.once('end', () => resolve(replies));
    });
    assert.deepEqual(results.map(r => r.status), [413, 200]);
    assert.equal(JSON.parse(results[0]!.body.toString()).error.code, 'audio_too_large');
    assert.equal(JSON.parse(results[1]!.body.toString()).enabled, true);
    assert.equal(f.upstreamCalls, 0);
  } finally {
    await f.close();
  }
});

// A signal during mesh-web's stop does not cut it short: the worker, stopped when its input closes and so
// unable to exit by itself, is still killed and reaped, and its private socket directory removed.
test('mesh-web interrupted during its stop still reaps a worker stopped during cleanup', {timeout: 30_000}, async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'front-dictation-interrupted-stop-'));
  fs.chmodSync(directory, 0o700);
  const marker = path.join(directory, 'identity'), interrupted = path.join(directory, 'interrupted');
  const preload = path.join(directory, 'interrupt.cjs');
  fs.writeFileSync(preload, `const fs=require('node:fs'),write=process.stdout.write;
process.stdout.write=function(part){
 if(String(part).startsWith('{"socket":'))fs.writeFileSync(${JSON.stringify(marker)},JSON.stringify({pid:process.pid,socket:JSON.parse(String(part)).socket}));
 return write.apply(this,arguments);
};
process.stdin.once('end',()=>{
 fs.writeFileSync(${JSON.stringify(interrupted)},'cleanup reached child stdin close');
 process.kill(process.ppid,'SIGINT');
 process.kill(process.pid,'SIGSTOP');
});`);
  const f = await fixture(true, false, process.execPath, {frontExecutable: MESH_WEB, workerPreload: preload});
  let owned: {pid: number; birth: string} | undefined;
  try {
    await until(() => fs.existsSync(marker));
    const identity = JSON.parse(fs.readFileSync(marker, 'utf8')) as {pid: number; socket: string};
    const birth = processBirth(identity.pid);
    assert.ok(birth);
    owned = {pid: identity.pid, birth};
    f.child.kill('SIGTERM');
    await until(() => fs.existsSync(interrupted));
    await until(() => f.child.exitCode !== null || f.child.signalCode !== null);
    assert.notEqual(processBirth(identity.pid), birth, 'the stopped worker was killed and reaped');
    assert.equal(fs.existsSync(path.dirname(identity.socket)), false, 'private socket directory removed');
  } finally {
    try {
      if (owned && processBirth(owned.pid) === owned.birth) {
        const {pid, birth} = owned;
        process.kill(pid, 'SIGKILL');
        await until(() => processBirth(pid) !== birth);
      }
    } finally {
      await f.close();
      fs.rmSync(directory, {force: true, recursive: true});
    }
  }
});
