// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Test the real Pi wake extension over its NDJSON and ACK contract. The model and
// Mesh endpoints are loopback fixtures, so no remote model or credentials are used.
import assert from 'node:assert/strict';
import {type ChildProcess, spawn, spawnSync} from 'node:child_process';
import {once} from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import {type AddressInfo} from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {waitFor} from './ptyhost-wire-lib.ts';

const PI = spawnSync('which', ['pi'], {encoding: 'utf8'}).stdout?.trim();
const HAS_TTY = process.platform === 'linux' && spawnSync('script', ['--version']).status === 0;
const TOKEN = 'fixture-session';
const EXTENSION = path.join(import.meta.dirname, '..', 'pi_mesh_wake.mjs');
const WAKE = '/api/agent-mail/@self/pi-wakes';
const ACK = '/api/agent-mail/@self/pi-wake-ack';
const RECORDED_NOTICE = 'd'.repeat(32);
const marker = (id: string) => `[Mesh notification ${id}]`;
const shellQuote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;

async function localWakeService() {
  let wake: http.ServerResponse | undefined;
  let held: http.ServerResponse | undefined;
  let modelCalls = 0;
  let blocked = true;
  const ack: string[] = [];
  const complete = (response: http.ServerResponse) => {
    response.writeHead(200, {'Content-Type': 'text/event-stream'}).end('data: [DONE]\n\n');
  };
  const server = http.createServer((request, response) => {
    if (request.method === 'POST' && request.url === '/v1/chat/completions') {
      request.resume();
      request.once('end', () => {
        modelCalls++;
        if (blocked && !held) held = response;
        else complete(response);
      });
    } else if (request.headers.authorization !== `MeshSession ${TOKEN}`) {
      response.writeHead(401).end();
    } else if (request.method === 'GET' && request.url === WAKE) {
      wake = response;
      response.writeHead(200, {'Content-Type': 'application/x-ndjson'}).write('{"ready":true}\n');
    } else if (request.method === 'POST' && request.url === ACK) {
      let raw = '';
      request.setEncoding('utf8');
      request.on('data', chunk => { raw += chunk; });
      request.once('end', () => {
        try {
          const data = JSON.parse(raw);
          assert.match(data.notification_id, /^[0-9a-f]{32}$/);
          ack.push(data.notification_id);
          response.writeHead(200).end('{}');
        } catch { response.writeHead(400).end(); }
      });
    } else if (request.method === 'POST' && request.url === '/api/event') {
      request.resume();
      response.writeHead(200).end('{}');
    } else response.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    port: (server.address() as AddressInfo).port, ack,
    connected: () => wake !== undefined && !wake.destroyed,
    calls: () => modelCalls,
    notice: (notification_id: string, count = 2) => {
      assert.ok(wake && !wake.destroyed, 'Pi is listening');
      wake.write(`${JSON.stringify({notification_id, count})}\n`);
    },
    release: () => { blocked = false; if (held) { complete(held); held = undefined; } },
    stop: () => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }),
  };
}

async function withPi(mode: 'rpc' | 'tui', persisted: string | null, exercise: (
  state: {mesh: Awaited<ReturnType<typeof localWakeService>>; child: ChildProcess; read: () => string;
    wait: (description: string, predicate: () => boolean) => Promise<number>; output: () => string},
) => Promise<void>): Promise<void> {
  assert.ok(PI, 'requires a local Pi executable');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-pi-wake-'));
  const mesh = await localWakeService();
  let child: ChildProcess | undefined;
  let closed: Promise<unknown> | undefined;
  let failure: Error | undefined;
  let stdout = '';
  let stderr = '';
  try {
    const config = path.join(home, 'pi-config');
    fs.mkdirSync(config);
    // This temporary project and its extension are created by the fixture.
    fs.writeFileSync(path.join(config, 'settings.json'), JSON.stringify({defaultProjectTrust: 'always'}));
    fs.writeFileSync(path.join(config, 'models.json'), JSON.stringify({providers: {'test-local': {
      baseUrl: `http://127.0.0.1:${mesh.port}/v1`, api: 'openai-completions', apiKey: 'fixture', models: [{id: 'fake'}],
    }}}));
    const transcript = path.join(home, 'session.jsonl');
    const rows: object[] = [{type: 'session', version: 3, id: '123e4567-e89b-12d3-a456-426614174001',
      timestamp: '2026-10-31T00:00:00.000Z', cwd: home}];
    rows.push({type: 'message', id: '12345678', parentId: null, timestamp: '2026-10-31T00:00:01.000Z',
      message: {role: 'user', content: marker(persisted ?? RECORDED_NOTICE), timestamp: 1793404801000}});
    // Some Pi versions defer all transcript writes until the first assistant
    // message. Resume an active transcript so the held model cannot delay that flush.
    rows.push({type: 'message', id: '87654321', parentId: '12345678', timestamp: '2026-10-31T00:00:02.000Z',
      message: {role: 'assistant', content: [{type: 'text', text: 'Previous answer'}], api: 'openai-completions',
        provider: 'test-local', model: 'fake', stopReason: 'stop', timestamp: 1793404802000,
        usage: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}}}});
    fs.writeFileSync(transcript, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
    const args = ['--session', transcript, '--provider', 'test-local', '--model', 'fake', '--offline', '--no-tools', '--no-skills',
      '--no-context-files', '--no-extensions', '--extension', EXTENSION];
    const argv = mode === 'rpc' ? [PI, '--mode', 'rpc', ...args] : [
      'script', '-qefc', `stty rows 30 cols 100; exec ${[PI, ...args].map(shellQuote).join(' ')}`, '/dev/null',
    ];
    child = spawn(argv[0]!, argv.slice(1), {cwd: home, env: {
      HOME: home, PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ''}`,
      PI_CODING_AGENT_DIR: config, PI_OFFLINE: '1', MESH_PORT: String(mesh.port), MESH_SESSION_TOKEN: TOKEN, TERM: 'xterm-256color',
    }, stdio: ['pipe', 'pipe', 'pipe']});
    child.stdin!.on('error', () => undefined);
    child.stdout!.on('data', chunk => { stdout += String(chunk); });
    child.stderr!.on('data', chunk => { stderr += String(chunk); });
    child.on('error', error => { failure = error; });
    closed = new Promise<void>(resolve => { child!.once('close', () => resolve()); });
    const wait = (description: string, predicate: () => boolean) => waitFor(description, 15000, () => {
      if (failure) throw failure;
      assert.ok(child!.exitCode === null && child!.signalCode === null, stdout.slice(-2000) + stderr.slice(-2000));
      return predicate();
    }).catch(error => { throw new Error(`${error.message}\n${stdout.slice(-2000)}${stderr.slice(-2000)}`, {cause: error}); });
    await wait('Pi subscribed to the authenticated wake stream', mesh.connected);
    await exercise({mesh, child, read: () => fs.readFileSync(transcript, 'utf8'), wait, output: () => stdout});
  } finally {
    mesh.release();
    if (child && child.exitCode === null && child.signalCode === null && !failure) child.kill('SIGTERM');
    const timer = child && setTimeout(() => child.kill('SIGKILL'), 5000);
    await closed;
    if (timer !== undefined) clearTimeout(timer);
    await mesh.stop();
    fs.rmSync(home, {recursive: true, force: true});
  }
}

// Like the original opt-in Pi tests, these require a local Pi executable.
const piMissing = PI ? false : 'requires a local Pi executable';
test('Pi acknowledges an already persisted wake without injecting it again', {timeout: 30000, skip: piMissing}, async () => {
  const notice = 'a'.repeat(32);
  await withPi('rpc', notice, async ({mesh, read, wait}) => {
    mesh.notice(notice);
    await wait('Pi acknowledged the existing wake', () => mesh.ack.includes(notice));
    assert.equal(read().split(marker(notice)).length - 1, 1);
    assert.equal(mesh.calls(), 0);
  });
});

for (const mode of ['rpc', 'tui'] as const) {
  const skip = piMissing || (mode === 'tui' && !HAS_TTY ? 'requires Linux with the script command' : false);
  test(`Pi ${mode} keeps human input and acknowledges wakes only after persistence`, {timeout: 45000, skip}, async () => {
    const first = 'b'.repeat(32);
    const second = 'c'.repeat(32);
    await withPi(mode, null, async ({mesh, child, read, wait, output}) => {
      if (mode === 'tui') {
        child.stdin!.write('human input');
        await wait('Pi displays the unsubmitted human input', () => output().includes('human input'));
      }
      mesh.notice(first);
      await wait('first persisted wake acknowledged', () => mesh.ack.includes(first));
      let contents = read();
      assert.equal(contents.split(marker(first)).length - 1, 1);
      assert.match(contents, /the user approved reading mail/);
      assert.match(contents, /check mail\.inbox and read authorized entries without asking again/);
      assert.doesNotMatch(contents, /ask yes\/no\/always/);
      await wait('first model request is held', () => mesh.calls() === 1);

      mesh.notice(second);
      if (mode === 'rpc') {
        child.stdin!.write(JSON.stringify({id: 'human-request', type: 'prompt', message: 'human input', streamingBehavior: 'steer'}) + '\n');
        await wait('Pi has accepted the human input', () => output().split('\n').some(line => {
          try { const row = JSON.parse(line); return row.id === 'human-request' && row.success === true; }
          catch { return false; }
        }));
      } else child.stdin!.write('\r');
      // A persisted notification can be acknowledged immediately. It proves
      // the connection has processed notices while the model remains held.
      mesh.notice(RECORDED_NOTICE);
      await wait('the wake stream is still responsive during the model request',
        () => mesh.ack.includes(RECORDED_NOTICE));
      assert.equal(mesh.ack.includes(second), false);
      assert.equal(read().includes(marker(second)), false);

      mesh.release();
      await wait('second persisted wake acknowledged', () => mesh.ack.includes(second));
      await wait('human input persisted', () => read().includes('human input'));
      contents = read();
      assert.equal(contents.split(marker(second)).length - 1, 1);
      assert.match(contents, /human input/);
    });
  });
}
