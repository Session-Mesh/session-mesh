// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>
//
// Opt-in, native 2.3.2 development proof (MESH_OC_LINEAGE_BINARY; for the
// adapter path, also MESH_OC_LINEAGE_DRIVER built by dune). Set MESH_NATIVE_PTYHOST
// on Linux to verify the imported conversation in the same real PTY. Every process
// has fresh private HOME/XDG/runtime and only the scripted loopback provider.
import assert from 'node:assert/strict';
import {execFileSync, spawn, spawnSync, type ChildProcessWithoutNullStreams} from 'node:child_process';
import {createHash, randomBytes} from 'node:crypto';
import fs from 'node:fs';
import {createConnection, createServer, type Server} from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {stripVTControlCharacters} from 'node:util';
import {chromium} from 'playwright-core';
import {chromiumLaunchOptions} from './helpers/browser-launch.ts';
import {startMesh} from './mesh-server-lib.ts';
import {startTestPtyhost} from './helpers/managed-test-ptyhost.ts';
import {ptyhostArgv} from './ptyhost-command.ts';
import {attach, request as ptyRequest, waitFor} from './ptyhost-wire-lib.ts';
import {startFakeProvider} from './helpers/fake-openai-provider.ts';

type Session = {id: string; parentID?: string; fork?: {sessionID: string; boundary: unknown}};
type Export = {info: Session; messages: {id: string; type: string; text?: string; content?: unknown}[]};

const binary = process.env.MESH_OC_LINEAGE_BINARY && path.resolve(process.env.MESH_OC_LINEAGE_BINARY);
const expectedNativeVersion = process.env.MESH_OC_LINEAGE_NATIVE_VERSION ?? '2.3.2';
const validBinary = binary && fs.existsSync(binary);
const nativeHost = process.env.MESH_NATIVE_PTYHOST || process.env.MESH_OC_LINEAGE_PTYHOST;
const driver = process.env.MESH_OC_LINEAGE_DRIVER && path.resolve(process.env.MESH_OC_LINEAGE_DRIVER);
const platform = process.env.MESH_MESH_PLATFORM_CMD ||
  path.resolve(import.meta.dirname, '../ocaml/_build/default/platform/cli/mesh_platform_main.exe');
const ocamlTest = process.env.MESH_OC_LINEAGE_OCAML_TEST && path.resolve(process.env.MESH_OC_LINEAGE_OCAML_TEST);

async function readNativeRoute(pid: number): Promise<unknown> {
  const prefix = 'MESH_OPENCODE_ROUTE_SOCKET=';
  const variables = fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0');
  const routes = variables.filter(value => value.startsWith(prefix));
  assert.equal(routes.length, 1, 'the foreground agent has exactly one route socket');
  const address = routes[0]!.slice(prefix.length);
  assert.ok(path.isAbsolute(address));
  return new Promise((resolve, reject) => {
    const client = createConnection({path: address});
    let wire = '';
    client.setEncoding('utf8').setTimeout(2000, () => client.destroy(new Error('Route probe timed out')));
    client.once('error', reject);
    client.on('data', chunk => {
      wire += chunk;
      if (Buffer.byteLength(wire) > 256) client.destroy(new Error('Invalid route report length'));
    });
    client.once('end', () => {
      try {
        assert.match(wire, /\n$/);
        resolve(JSON.parse(wire));
      } catch (error) {
        reject(error);
      }
    });
  });
}

function writeLineageProfiles(scratch: string): void {
  fs.writeFileSync(path.join(scratch, 'backend-profiles.json'), JSON.stringify({
    version: 1, profiles: ['a', 'b'].map(id => ({
      id, backend: 'opencode-v2', label: id, enabled: true,
      roots: Object.fromEntries(['config', 'data', 'state', 'cache'].map(role =>
        [role, path.join(scratch, id, role)])),
    })),
  }), {mode: 0o600});
}

async function server(binaryPath: string, root: string, work: string, providerPort: number,
  startupMs = 15_000, observeSpawn?: (child: ChildProcessWithoutNullStreams) => void) {
  for (const role of ['home', 'config', 'data', 'state', 'cache', 'runtime']) {
    fs.mkdirSync(path.join(root, role), {recursive: true, mode: 0o700});
    fs.chmodSync(path.join(root, role), 0o700);
  }
  const configDir = path.join(root, 'config', 'opencode');
  fs.mkdirSync(configDir, {recursive: true, mode: 0o700});
  fs.writeFileSync(path.join(configDir, 'opencode.json'), JSON.stringify({
    providers: {
      fixture: {
        name: 'Private scripted fixture',
        package: '@opencode/ai/providers/openai-compatible',
        settings: {baseURL: `http://127.0.0.1:${providerPort}/v1`, apiKey: 'local-fixture'},
        models: {scripted: {name: 'Scripted fixture'}},
      },
    },
    model: 'fixture/scripted',
  }), {mode: 0o600});
  const password = randomBytes(24).toString('hex');
  const env = {
    PATH: '/usr/bin:/bin', HOME: path.join(root, 'home'),
    XDG_CONFIG_HOME: path.join(root, 'config'), XDG_DATA_HOME: path.join(root, 'data'),
    XDG_STATE_HOME: path.join(root, 'state'), XDG_CACHE_HOME: path.join(root, 'cache'),
    XDG_RUNTIME_DIR: path.join(root, 'runtime'), TMPDIR: root,
    OPENCODE_SERVER_PASSWORD: password, OPENCODE_DISABLE_AUTOUPDATE: '1',
    OPENCODE_DISABLE_CLAUDE_CODE: '1',
  };
  if (binaryPath === binary) {
    const version = execFileSync(binaryPath, ['--version'], {cwd: work, env, encoding: 'utf8', timeout: 5_000});
    assert.equal(version.trim().replace(/^opencode v?/, ''), expectedNativeVersion,
      'unexpected native OpenCode binary version');
  }
  const child: ChildProcessWithoutNullStreams = spawn(binaryPath,
    ['serve', '--stdio', '--hostname', '127.0.0.1', '--port', '0'], {cwd: work, env});
  observeSpawn?.(child);
  let stderr = '';
  child.stderr.on('data', bytes => { stderr = (stderr + bytes.toString()).slice(-2000); });
  const stop = async () => {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
    child.kill('SIGTERM');
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([exited, new Promise<void>(resolve => {
        timer = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 2_000);
      })]);
      if (child.exitCode === null && child.signalCode === null) await exited;
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
  let url: string;
  try {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onExit: (code: number | null) => void;
    let onError: (error: Error) => void;
    let onData: (bytes: Buffer) => void;
    url = await new Promise<string>((resolve, reject) => {
      let output = '';
      timer = setTimeout(() => reject(new Error(`server startup timeout: ${stderr}`)), startupMs);
      onExit = (code: number | null) => reject(new Error(`server exited ${code}: ${stderr}`));
      onError = (error: Error) => reject(error);
      onData = (bytes: Buffer) => {
        output += bytes.toString();
        const newline = output.indexOf('\n');
        if (newline < 0) return;
        try {
          const value = JSON.parse(output.slice(0, newline)) as {url: string};
          assert.match(value.url, /^http:\/\/127\.0\.0\.1:\d+$/);
          resolve(value.url);
        } catch (error) { reject(error); }
      };
      child.once('exit', onExit);
      child.once('error', onError);
      child.stdout.on('data', onData);
    }).finally(() => {
      if (timer) clearTimeout(timer);
      child.off('exit', onExit);
      child.off('error', onError);
      child.stdout.off('data', onData);
    });
  } catch (error) {
    await stop();
    throw error;
  }
  const api = async (method: 'GET' | 'POST', route: string, body?: unknown) => {
    const response = await fetch(url + route, {
      method, signal: AbortSignal.timeout(15_000),
      headers: {Authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`,
        ...(body === undefined ? {} : {'Content-Type': 'application/json'})},
      ...(body === undefined ? {} : {body: JSON.stringify(body)}),
    });
    return {status: response.status, value: await response.json() as {data?: any; version?: string}};
  };
  return {api, close: stop};
}

test('native fork, import, resume, fork back with nonempty context', {skip: !validBinary}, async () => {
  const scratch = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'mesh-oc-lineage-'));
  fs.chmodSync(scratch, 0o700);
  let provider: Awaited<ReturnType<typeof startFakeProvider>> | undefined;
  let a: Awaited<ReturnType<typeof server>> | undefined;
  let b: Awaited<ReturnType<typeof server>> | undefined;
  const get = async (api: typeof a, route: string) => (await api!.api('GET', route)).value.data;
  const post = async (api: typeof a, route: string, body: unknown) => {
    const answer = await api!.api('POST', route, body);
    assert.equal(answer.status, 200, `${route}: ${JSON.stringify(answer.value)}`);
    return answer.value.data;
  };
  const settled = async (api: typeof a, id: string) => {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const active = await get(api, '/api/session/active') as Record<string, unknown>;
      const exported = await get(api, `/api/experimental/session/${id}/export`) as Export;
      if (!active[id] && exported.messages.at(-1)?.type === 'idle') return exported;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error(`session ${id} did not become idle`);
  };
  try {
    const work = path.join(scratch, 'work');
    fs.mkdirSync(work, {mode: 0o700});
    provider = await startFakeProvider();
    a = await server(binary!, path.join(scratch, 'a'), work, provider.port);
    b = await server(binary!, path.join(scratch, 'b'), work, provider.port);
    const info = (await a.api('GET', '/api/info')).value;
    assert.equal(info.data?.version ?? info.version, expectedNativeVersion);
    const root = await post(a, '/api/session', {location: {directory: work}});
    const s = root.id as string;
    await post(a, `/api/session/${s}/prompt`,
      {text: 'CANARY_INITIAL_USER [[execute: console.log("CANARY_INITIAL_TOOL")]]'});
    const initial = await settled(a, s);
    assert.ok(initial.messages.length >= 3, 'native transcript is nonempty');
    assert.ok(initial.messages.some(message => message.type === 'assistant'
      && JSON.stringify(message.content).includes('"status":"completed"')
      && JSON.stringify(message.content).includes('CANARY_INITIAL_TOOL')),
    'native assistant contains a completed real tool turn');
    const forkA = await post(a, `/api/session/${s}/fork`, {});
    assert.notEqual(forkA.id, s);
    assert.equal(forkA.fork?.sessionID, s, 'native fork records its source under fork.sessionID');
    const aFork = await settled(a, forkA.id);
    assert.ok(aFork.messages.length >= initial.messages.length, 'fork inherited native messages');
    assert.deepEqual(aFork.messages.map(({id: _, ...rest}) => rest),
      initial.messages.map(({id: _, ...rest}) => rest), 'native fork remaps IDs, not settled payload');
    assert.equal(aFork.info.fork?.sessionID, s);
    const importedFork = await post(b, '/api/experimental/session/import',
      {info: aFork.info, messages: aFork.messages, location: {directory: work}});
    assert.equal(importedFork.id, forkA.id);
    assert.equal(importedFork.fork, undefined, 'native import does not preserve fork metadata');
    const importedRoot = await post(b, '/api/experimental/session/import',
      {info: initial.info, messages: initial.messages, location: {directory: work}});
    assert.equal(importedRoot.id, s);
    const beforeB = provider.requests.length;
    await post(b, `/api/session/${forkA.id}/prompt`, {text: 'CANARY_B_INTERVENING_USER'});
    const bContinued = await settled(b, forkA.id);
    assert.ok(bContinued.messages.length > aFork.messages.length, 'B added real messages');
    const requestsB = provider.requests.slice(beforeB);
    assert.ok(requestsB.some(request => JSON.stringify(request).includes('CANARY_INITIAL_USER')));
    assert.ok(requestsB.some(request => JSON.stringify(request).includes('CANARY_INITIAL_TOOL')));
    assert.ok(requestsB.some(request => (request as {messages?: {role?: string; content?: unknown}[]}).messages
      ?.some(message => message.role === 'tool' && JSON.stringify(message.content).includes('CANARY_INITIAL_TOOL'))),
    'B provider received the prior tool result as a tool message');
    assert.ok(requestsB.some(request => (request as {messages?: {role?: string}[]}).messages
      ?.some(message => message.role === 'assistant')), 'B provider received prior assistant turns');
    assert.ok(requestsB.some(request => JSON.stringify(request).includes('CANARY_B_INTERVENING_USER')));
    const forkB = await post(b, `/api/session/${forkA.id}/fork`, {});
    assert.equal(forkB.fork?.sessionID, forkA.id);
    const bFork = await settled(b, forkB.id);
    const importedBack = await post(a, '/api/experimental/session/import',
      {info: bFork.info, messages: bFork.messages, location: {directory: work}});
    assert.equal(importedBack.id, forkB.id);
    const beforeA = provider.requests.length;
    await post(a, `/api/session/${forkB.id}/prompt`, {text: 'CANARY_A_RETURN_USER'});
    const returned = await settled(a, forkB.id);
    assert.ok(returned.messages.length > bFork.messages.length, 'A appended a real turn');
    const requestsA = provider.requests.slice(beforeA);
    for (const canary of ['CANARY_INITIAL_USER', 'CANARY_INITIAL_TOOL', 'CANARY_B_INTERVENING_USER', 'CANARY_A_RETURN_USER']) {
      assert.ok(requestsA.some(request => JSON.stringify(request).includes(canary)), `returned provider input retains ${canary}`);
    }
    assert.ok(requestsA.some(request => (request as {messages?: {role?: string; content?: unknown}[]}).messages
      ?.some(message => message.role === 'tool' && JSON.stringify(message.content).includes('CANARY_INITIAL_TOOL'))),
    'A provider received the earlier real tool result');
    assert.ok(requestsA.some(request => (request as {messages?: {role?: string}[]}).messages
      ?.some(message => message.role === 'assistant')), 'A provider received earlier assistant turns');
    assert.equal((await get(a, `/api/experimental/session/${s}/export`) as Export).info.id, s);
    assert.equal((await get(a, `/api/experimental/session/${forkA.id}/export`) as Export).info.id, forkA.id);
    console.log(JSON.stringify({nativeIDs: [s, forkA.id, forkB.id], messages: [
      initial.messages.length, aFork.messages.length, bContinued.messages.length, returned.messages.length],
    providerRequests: provider.requests.length, forkMetadata: [forkA.fork, importedFork.fork, forkB.fork, importedBack.fork]}));
  } finally {
    await b?.close();
    await a?.close();
    await provider?.close();
    fs.rmSync(scratch, {recursive: true, force: true});
  }
});

test('fixture startup failure stops only its child before returning', async () => {
  const scratch = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'mesh-oc-startup-'));
  const children: ChildProcessWithoutNullStreams[] = [];
  const observe = (child: ChildProcessWithoutNullStreams) => { children.push(child); };
  const reaped = (child: ChildProcessWithoutNullStreams) =>
    child.exitCode !== null || child.signalCode !== null;
  try {
    const work = path.join(scratch, 'work');
    fs.mkdirSync(work, {mode: 0o700});
    const stalled = path.join(scratch, 'stalled');
    fs.writeFileSync(stalled, `#!${process.execPath}\nprocess.stdin.resume();\n`, {mode: 0o700});
    await assert.rejects(server(stalled, path.join(scratch, 'stalled-root'), work, 1, 80, observe),
      /startup timeout/);
    assert.equal(children.length, 1, 'observed the timed-out child directly');
    assert.ok(reaped(children[0]!), 'timed-out child exited before rejection');
    const malformed = path.join(scratch, 'malformed');
    fs.writeFileSync(malformed, `#!${process.execPath}\n` +
      `process.stdout.write('not json\\n'); process.stdin.resume();\n`, {mode: 0o700});
    await assert.rejects(server(malformed, path.join(scratch, 'malformed-root'), work, 1, 1_000, observe),
      /Unexpected token|not valid JSON/);
    assert.equal(children.length, 2, 'observed the malformed child directly');
    assert.ok(reaped(children[1]!), 'malformed child exited before rejection');
    const exits = path.join(scratch, 'exits');
    fs.writeFileSync(exits, `#!${process.execPath}\nprocess.exit(7);\n`, {mode: 0o700});
    await assert.rejects(server(exits, path.join(scratch, 'exits-root'), work, 1, 1_000, observe),
      /server exited 7/);
    assert.equal(children[2]!.exitCode, 7, 'observed the early-exit child');
    await assert.rejects(server(path.join(scratch, 'missing'), path.join(scratch, 'missing-root'), work, 1, 80, observe),
      /ENOENT/, 'spawn error rejects without an unhandled child error');
    assert.equal(children[3]!.pid, undefined, 'missing executable never started a child');
  } finally {
    for (const child of children) {
      if (child.pid && !reaped(child)) {
        const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
        child.kill('SIGKILL');
        await exited;
      }
    }
    fs.rmSync(scratch, {recursive: true, force: true});
  }
});

test('native OCaml roundtrip removes only its target on success and refusal', {
  skip: !(validBinary && ocamlTest),
}, async () => {
  const scratch = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'mesh-oc-target-cleanup-'));
  let host: Awaited<ReturnType<typeof server>> | undefined;
  let provider: Awaited<ReturnType<typeof startFakeProvider>> | undefined;
  try {
    const root = path.join(scratch, 'source');
    const work = path.join(scratch, 'workspace');
    fs.mkdirSync(work, {recursive: true, mode: 0o700});
    fs.writeFileSync(path.join(work, 'sentinel'), 'workspace is not target scratch');
    provider = await startFakeProvider();
    host = await server(binary!, root, work, provider.port);
    const created = await host.api('POST', '/api/session', {location: {directory: work}});
    assert.equal(created.status, 200);
    const sessionID = created.value.data.id as string;
    const prompt = await host.api('POST', `/api/session/${sessionID}/prompt`,
      {text: 'CANARY [[execute: console.log("CANARY_TOOL")]]'});
    assert.equal(prompt.status, 200);
    const deadline = Date.now() + 15_000;
    for (;;) {
      const active = (await host.api('GET', '/api/session/active')).value.data;
      const exported = (await host.api('GET', `/api/experimental/session/${sessionID}/export`)).value.data as Export;
      if (!active[sessionID] && exported.messages.at(-1)?.type === 'idle') break;
      assert.ok(Date.now() < deadline, 'scripted source became idle');
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    await host.close(); host = undefined;
    const listing = execFileSync(ocamlTest!, ['list', '--color=never'], {encoding: 'utf8', timeout: 5_000});
    const selected = /^adapter\s+(\d+)\s+isolated installed native roundtrip\.$/m.exec(listing);
    assert.ok(selected, 'the native harness lists the installed roundtrip scenario');
    const run = (id: string) => execFileSync(ocamlTest!, ['test', 'adapter', selected[1]!], {
      cwd: work, encoding: 'utf8', timeout: 30_000,
      env: {...process.env, MESH_OC_TRANSFER_BINARY: binary!, MESH_OC_TRANSFER_SOURCE: root,
        MESH_OC_TRANSFER_WORKSPACE: work, MESH_OC_TRANSFER_ID: id, MESH_OC_TRANSFER_EXPECTED: '4'},
    });
    run(sessionID);
    assert.deepEqual(fs.readdirSync(scratch), ['source', 'workspace'], 'successful transfer removed only its target');
    assert.throws(() => run('ses_missingNativeSource'), 'refusal still cleans target');
    assert.deepEqual(fs.readdirSync(scratch), ['source', 'workspace'], 'failed transfer removed only its target');
    assert.ok(fs.existsSync(path.join(root, 'data')), 'provided source remains untouched');
    assert.equal(fs.readFileSync(path.join(work, 'sentinel'), 'utf8'), 'workspace is not target scratch',
      'target cleanup cannot remove or alter the shared workspace');
  } finally {
    await host?.close();
    await provider?.close();
    fs.rmSync(scratch, {recursive: true, force: true});
  }
});

async function assertImportedTerminalRoute(root: string, work: string, sessionID: string): Promise<void> {
  const plugin = path.join(root, 'route-proof');
  const witness = path.join(root, 'terminal-route.json');
  fs.mkdirSync(plugin, {mode: 0o700});
  fs.writeFileSync(path.join(plugin, 'index.ts'), 'export default {id:"mesh.route-proof-server",setup(){}};');
  fs.writeFileSync(path.join(plugin, 'tui.ts'), `
    import {renameSync, writeFileSync} from "node:fs";
    export default {id:"mesh.route-proof", setup(context) {
      let reported = false;
      context.ui.slot({append:"session.composer.top", render(input) {
        if (!reported) {
          const path = process.env.MESH_TEST_ROUTE_WITNESS;
          writeFileSync(path + ".tmp", JSON.stringify({route:context.ui.router.current(), sessionID:input.sessionID}));
          renameSync(path + ".tmp", path);
          reported = true;
        }
        return null;
      }});
    }};
  `);
  const terminal = spawn('script', ['-qefc', 'stty rows 30 cols 120; exec "$MESH_TEST_BINARY" --standalone --session "$MESH_TEST_SESSION"', '/dev/null'], {
    cwd: work, env: {
      PATH: '/usr/bin:/bin', HOME: path.join(root, 'home'), TERM: 'xterm-256color',
      XDG_CONFIG_HOME: path.join(root, 'config'), XDG_DATA_HOME: path.join(root, 'data'),
      XDG_STATE_HOME: path.join(root, 'state'), XDG_CACHE_HOME: path.join(root, 'cache'),
      XDG_RUNTIME_DIR: path.join(root, 'runtime'), TMPDIR: root,
      OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_DISABLE_CLAUDE_CODE: '1',
      OPENCODE_CONFIG_CONTENT: JSON.stringify({plugins:[{package:plugin}]}),
      MESH_TEST_ROUTE_WITNESS: witness, MESH_TEST_BINARY: binary!, MESH_TEST_SESSION: sessionID,
    },
  });
  const closed = new Promise<void>(resolve => terminal.once('close', () => resolve()));
  let output = '';
  let spawnError: Error | undefined;
  terminal.once('error', error => { spawnError = error; });
  for (const stream of [terminal.stdout, terminal.stderr]) {
    stream.on('data', bytes => { output = (output + bytes.toString()).slice(-16_384); });
  }
  try {
    const deadline = Date.now() + 15_000;
    while (!fs.existsSync(witness) && !spawnError && terminal.exitCode === null && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.ifError(spawnError);
    assert.ok(fs.existsSync(witness), `imported conversation did not open: ${output}`);
    assert.deepEqual(JSON.parse(fs.readFileSync(witness, 'utf8')),
      {route:{type:'session', sessionID}, sessionID});
  } finally {
    if (terminal.exitCode === null && terminal.signalCode === null) terminal.kill('SIGTERM');
    await closed;
  }
}

test('adapter records two durable logical epochs while native IDs change', {
  skip: !(validBinary && fs.existsSync(platform)),
}, async () => {
  const scratch = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'mesh-oc-adapter-lineage-'));
  fs.chmodSync(scratch, 0o700);
  const work = path.join(scratch, 'work');
  const receipts = path.join(scratch, 'receipts');
  let provider: Awaited<ReturnType<typeof startFakeProvider>> | undefined;
  let a: Awaited<ReturnType<typeof server>> | undefined;
  let b: Awaited<ReturnType<typeof server>> | undefined;
  const hostBinary = process.platform === 'linux' && nativeHost;
  const runtime = path.join(scratch, 'pty-run');
  const socket = path.join(runtime, 'session-mesh', 'ptyhost.sock');
  const name = 'open-code-fork';
  const meta = {agent: 'opencode', known_agent: 'opencode'};
  let host: ReturnType<typeof startTestPtyhost> | undefined;
  let terminal: Awaited<ReturnType<typeof attach>> | undefined;
  const control = (fields: object) => ptyRequest(socket, {name, ...fields});
  type BoundSession = {created: number; pid: number; creation_receipt: string};
  const current = async (): Promise<BoundSession> => {
    const [identity] = await ptyRequest(socket, {op: 'list_bound'}) as Omit<BoundSession, 'pid'>[];
    const [session] = await ptyRequest(socket, {op: 'list'}) as Pick<BoundSession, 'pid' | 'created'>[];
    assert.equal(identity.created, session.created);
    return {...identity, pid: session.pid};
  };
  const fenceID = 'opencode-test-switch-fence';
  const fence = (op: string, created: number, creation_receipt: string) =>
    control({op, created, creation_receipt, fence_id: fenceID});
  const expectFenced = async (created: number) => {
    const reply = await control({op: 'attach_if', created, size: 'claim'}) as {ok: boolean; outcome?: string};
    assert.equal(reply.ok, false);
    assert.equal(reply.outcome, 'switch_input_fenced');
  };
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  const addresses = new Map<string, string>();
  const operation = (profile: string) => `opencode-test-${profile}-receipt`;
  const receivers: Server[] = [];
  const receive = async (profile: string, conversation: string) => {
    const address = path.join(scratch, `resume-${profile}.sock`);
    const expected = JSON.stringify({operation: operation(profile), session: conversation}) + '\n';
    // Observe the real TUI report and deliberately refuse it once to exercise retry.
    // The browser switch tests exercise the production listener's peer verification.
    let attempts = 0;
    const receiver = createServer(client => {
      let report = '';
      client.setEncoding('utf8');
      client.setTimeout(1500, () => client.destroy());
      client.on('error', () => client.destroy());
      client.on('data', chunk => {
        report += chunk;
        if (report.length > expected.length) client.destroy();
        else if (report === expected) client.end(++attempts === 1 ? '' : 'ok\n');
      });
    });
    await new Promise<void>((resolve, reject) => {
      receiver.once('error', reject);
      receiver.listen(address, resolve);
    });
    receivers.push(receiver);
    fs.chmodSync(address, 0o600);
    addresses.set(profile, address);
    return () => waitFor('real composer report after a refusal', 15_000, () => attempts >= 2);
  };
  const foreground = async (shell: number) => {
    const observe = async (pid: number) => {
      const result = await ptyRequest(socket, {op: 'processes', pids: [pid]}) as {
        complete: boolean; errors: unknown[];
        processes: {pid: number; sid: number; pgrp: number; tpgid: number; comm: string; incarnation: string}[];
      };
      assert.equal(result.complete, true);
      assert.deepEqual(result.errors, []);
      assert.equal(result.processes.length, 1);
      return result.processes[0]!;
    };
    const shellProcess = await observe(shell);
    const target = await observe(shellProcess.tpgid);
    assert.equal(target.comm, 'opencode');
    assert.equal(target.sid, shell);
    assert.equal(target.pgrp, shellProcess.tpgid);
    assert.equal(target.tpgid, target.pgrp);
    assert.match(target.incarnation, /^\d+$/);
    return target.pid;
  };
  const registry = path.join(scratch, 'accounts.json');
  const revision = (account: string): string => JSON.parse(execFileSync(platform,
    ['accounts', 'launch-context', registry, 'opencode-v2', account],
    {cwd: work, timeout: 5000, encoding: 'utf8'})).context.context_revision;
  const launch = (profile: string, id: string) => {
    const root = path.join(scratch, profile);
    const config = {plugins: [{package: path.resolve('opencode-mesh-plugin-v2')}]};
    const vars = {
      HOME: path.join(root, 'home'), XDG_CONFIG_HOME: path.join(root, 'config'),
      XDG_DATA_HOME: path.join(root, 'data'), XDG_STATE_HOME: path.join(root, 'state'),
      XDG_CACHE_HOME: path.join(root, 'cache'), XDG_RUNTIME_DIR: path.join(root, 'runtime'),
      OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_DISABLE_CLAUDE_CODE: '1',
      OPENCODE_CONFIG_CONTENT: JSON.stringify(config), MESH_OPENCODE_RESUME_SESSION: id,
      MESH_OPENCODE_RESUME_SOCKET: addresses.get(profile)!, MESH_OPENCODE_RESUME_OPERATION: operation(profile),
    };
    return ['env', ...Object.entries(vars).map(([key, value]) => `${key}=${quote(value)}`),
      ...[platform, 'accounts', 'exec-opencode-profile', registry, profile, revision(profile),
        binary!, '--standalone', '--session', id].map(quote)].join(' ');
  };
  const api = async (host: typeof a, method: 'GET' | 'POST', route: string, body?: unknown) => {
    const result = await host!.api(method, route, body);
    assert.equal(result.status, 200, `${route}: ${JSON.stringify(result.value)}`);
    return result.value.data;
  };
  const idle = async (host: typeof a, id: string): Promise<Export> => {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const active = await api(host, 'GET', '/api/session/active') as Record<string, unknown>;
      const value = await api(host, 'GET', `/api/experimental/session/${id}/export`) as Export;
      if (!active[id] && value.messages.at(-1)?.type === 'idle') return value;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error('fixture did not become idle');
  };
  const runAdapter = (source: string, target: string, parentID: string, epoch: number,
    refusalCode?: 'carry_in_progress' | 'opencode-profile-busy') => {
    const env = {PATH: '/usr/bin:/bin', HOME: path.join(scratch, source, 'home'), TMPDIR: scratch};
    const request = {
      binary, conversation: parentID, epoch, from_account: source, home: env.HOME,
      logical_id: 'mesh-logical-proof', operation_id: `proof-epoch-${epoch}`,
      receipt_directory: receipts, source_revision: revision(source),
      source_runtime: path.join(scratch, source, 'runtime'), target_revision: revision(target),
      target_runtime: path.join(scratch, target, 'runtime'), to_account: target, workspace: work,
    };
    const run = (sourceRevision = request.source_revision) => spawnSync(platform,
      ['accounts', 'carry-opencode', registry], {
        cwd: work, env, timeout: 25_000, encoding: 'utf8',
        input: JSON.stringify({...request, source_revision: sourceRevision}),
      });
    if (refusalCode) {
      const busy = run();
      assert.equal(busy.status, 1, busy.stderr);
      assert.equal(JSON.parse(busy.stdout).code, refusalCode);
      assert.deepEqual(fs.readdirSync(receipts), []);
      return parentID;
    }
    if (epoch === 1) {
      const stale = run('0'.repeat(64));
      assert.equal(stale.status, 1, stale.stderr);
      assert.equal(JSON.parse(stale.stdout).code, 'profile-context-changed');
      assert.deepEqual(fs.readdirSync(receipts), [], 'a stale revision must not begin transfer');
    }
    const output = run();
    if (output.error) throw output.error;
    const result = JSON.parse(output.stdout) as { code?: string; lineage?: {
      native_id: string; logical_id: string; epoch: number; parent_native_id: string;
      source_profile: string; target_profile: string; boundary_message_id: string;
    }};
    const refusal = fs.readdirSync(receipts).find(file => file.endsWith(`proof-epoch-${epoch}-refused`));
    const reason = refusal ? fs.readFileSync(path.join(receipts, refusal), 'utf8') : '';
    assert.equal(output.status, 0,
      `adapter refused: ${result.code}; phases=${fs.readdirSync(receipts).join(',')}; reason=${reason}`);
    const lineage = result.lineage!;
    assert.equal(lineage.epoch, epoch);
    assert.equal(lineage.parent_native_id, parentID);
    assert.equal(lineage.logical_id, 'mesh-logical-proof');
    assert.equal(lineage.source_profile, source);
    assert.equal(lineage.target_profile, target);
    assert.match(lineage.boundary_message_id, /^msg_/);
    return lineage.native_id;
  };
  try {
    fs.mkdirSync(work, {mode: 0o700});
    fs.mkdirSync(receipts, {mode: 0o700});
    writeLineageProfiles(scratch);
    provider = await startFakeProvider();
    a = await server(binary!, path.join(scratch, 'a'), work, provider.port);
    const root = await api(a, 'POST', '/api/session', {location: {directory: work}});
    const initialID = root.id as string;
    await api(a, 'POST', `/api/session/${initialID}/prompt`,
      {text: 'CANARY_ROOT_USER [[execute: console.log("CANARY_ROOT_TOOL")]]'});
    const initial = await idle(a, initialID);
    assert.ok(initial.messages.some(message => JSON.stringify(message.content ?? null).includes('"status":"completed"')));
    for (const role of ['config', 'data', 'state', 'cache', 'runtime']) {
      fs.mkdirSync(path.join(scratch, 'b', role), {recursive: true, mode: 0o700});
    }
    runAdapter('a', 'b', initialID, 1, 'opencode-profile-busy');
    await a.close(); a = undefined;
    b = await server(binary!, path.join(scratch, 'b'), work, provider.port);
    runAdapter('a', 'b', initialID, 1, 'opencode-profile-busy');
    await b.close(); b = undefined;
    let original: BoundSession | undefined;
    let stopped: {ok: boolean; created: number} | undefined;
    if (hostBinary) {
      fs.mkdirSync(runtime, {mode: 0o700});
      const sourceReport = await receive('a', initialID);
      host = startTestPtyhost([hostBinary], {cwd: work, stdio: 'ignore', env: {
        PATH: '/usr/bin:/bin', HOME: path.join(scratch, 'a', 'home'), SHELL: '/bin/bash',
        TERM: 'xterm-256color', XDG_RUNTIME_DIR: runtime,
      }}, socket);
      await host.ready;
      assert.deepEqual(await control({op: 'new', cwd: work, command: launch('a', initialID), meta}), {ok: true, name});
      terminal = await attach(socket, name);
      await sourceReport();
      await foreground((await current()).pid);
      runAdapter('a', 'b', initialID, 1, 'carry_in_progress');
      terminal.close(); terminal = undefined;
      await waitFor('legacy readback attachment retired', 5_000, async () => {
        const [session] = await ptyRequest(socket, {op: 'list'}) as {attached: number}[];
        return session.attached === 0;
      });
      original = await current();
      const acquired = await fence('switch_input_acquire', original.created, original.creation_receipt) as {ok: boolean};
      assert.equal(acquired.ok, true, JSON.stringify(acquired));
      await expectFenced(original.created);
      stopped = await control({op: 'stop_agent_if', agent: 'opencode', created: original.created,
        fence_id: fenceID}) as typeof stopped;
      assert.equal(stopped?.ok, true, JSON.stringify(stopped));
      assert.notEqual(stopped!.created, original.created);
      await expectFenced(stopped!.created);
    }
    const onB = runAdapter('a', 'b', initialID, 1);
    assert.notEqual(onB, initialID);
    if (host && original && stopped) {
      const providerRequests = provider.requests.length;
      const targetReport = await receive('b', onB);
      assert.deepEqual(await control({op: 'start_if', created: stopped.created,
        command: launch('b', onB), meta, fence_id: fenceID}), {ok: true});
      await targetReport();
      const resumed = await current();
      const targetPid = await foreground(resumed.pid);
      const environment = fs.readFileSync(`/proc/${targetPid}/environ`, 'utf8').split('\0');
      for (const role of ['config', 'data', 'state', 'cache']) {
        assert.ok(environment.includes(`XDG_${role.toUpperCase()}_HOME=${path.join(scratch, 'b', role)}`));
      }
      assert.ok(environment.every(value => !value.startsWith('OPENCODE_DB=')));
      assert.equal(resumed.pid, original.pid);
      assert.equal(resumed.creation_receipt, original.creation_receipt);
      await expectFenced(resumed.created);
      assert.equal(provider.requests.length, providerRequests, 'the target opens before any new prompt');
      assert.equal((await fence('switch_input_release', resumed.created, resumed.creation_receipt) as {ok: boolean}).ok, true);
      const attached = await control({op: 'attach_if', created: resumed.created, size: 'claim'}) as {ok: boolean};
      assert.equal(attached.ok, true, 'the target can be attached after composer confirmation and release');
      terminal?.close(); terminal = undefined;
      await host.stop(); host = undefined;
    } else if (process.platform === 'linux' && expectedNativeVersion === '2.4.2') {
      const beforeTerminal = provider.requests.length;
      await assertImportedTerminalRoute(path.join(scratch, 'b'), work, onB);
      assert.equal(provider.requests.length, beforeTerminal, 'first terminal resume sends no model input');
    }
    b = await server(binary!, path.join(scratch, 'b'), work, provider.port);
    const beforeB = provider.requests.length;
    await api(b, 'POST', `/api/session/${onB}/prompt`, {text: 'CANARY_B_INTERVENING'});
    const bTurn = await idle(b, onB);
    assert.ok(bTurn.messages.length > initial.messages.length);
    assert.ok(bTurn.messages.some(message => message.type === 'synthetic'),
      'restored notice was delivered as native context');
    assert.ok(provider.requests.slice(beforeB).some(request => (request as {messages?: {role?: string; content?: unknown}[]})
      .messages?.some(message => message.role === 'tool' && JSON.stringify(message.content).includes('CANARY_ROOT_TOOL'))));
    assert.ok(provider.requests.slice(beforeB).some(request => JSON.stringify(request).includes('<fork-notice>')),
      'restored native fork notice reaches the B model input');
    await b.close(); b = undefined;
    const onA = runAdapter('b', 'a', onB, 2);
    assert.notEqual(onA, onB);
    assert.notEqual(onA, initialID);
    if (process.platform === 'linux' && expectedNativeVersion === '2.4.2') {
      const beforeTerminal = provider.requests.length;
      await assertImportedTerminalRoute(path.join(scratch, 'a'), work, onA);
      assert.equal(provider.requests.length, beforeTerminal, 'return terminal resume sends no model input');
    }
    b = await server(binary!, path.join(scratch, 'b'), work, provider.port);
    assert.deepEqual((await api(b, 'GET', `/api/experimental/session/${onB}/export`) as Export).messages,
      bTurn.messages, 'B original stays untouched after the return fork');
    await b.close(); b = undefined;
    a = await server(binary!, path.join(scratch, 'a'), work, provider.port);
    const beforeA = provider.requests.length;
    await api(a, 'POST', `/api/session/${onA}/prompt`, {text: 'CANARY_A_RETURN'});
    const aTurn = await idle(a, onA);
    assert.ok(aTurn.messages.length > bTurn.messages.length);
    const returnedBodies = provider.requests.slice(beforeA).map(request => JSON.stringify(request));
    for (const canary of ['CANARY_ROOT_USER', 'CANARY_ROOT_TOOL', 'CANARY_B_INTERVENING', 'CANARY_A_RETURN']) {
      assert.ok(returnedBodies.some(body => body.includes(canary)), `provider input retains ${canary}`);
    }
    assert.ok(provider.requests.slice(beforeA).some(request => (request as {messages?: {role?: string; content?: unknown}[]})
      .messages?.some(message => message.role === 'tool' && JSON.stringify(message.content).includes('CANARY_ROOT_TOOL'))));
    assert.ok(provider.requests.slice(beforeA).some(request => JSON.stringify(request).includes('<fork-notice>')),
      'fork notices and earlier turns reach the return model input');
    assert.deepEqual((await api(a, 'GET', `/api/experimental/session/${initialID}/export`) as Export).messages,
      initial.messages, 'original native transcript remains intact');
    const files = fs.readdirSync(receipts);
    assert.equal(files.length, 8, 'two create-only four-phase operation receipts');
    const imported = files.filter(file => file.endsWith('-imported')).map(file =>
      JSON.parse(fs.readFileSync(path.join(receipts, file), 'utf8')));
    assert.deepEqual(imported.map(row => row.epoch).sort(), [1, 2]);
    assert.deepEqual(imported.map(row => row.native_id).sort(), [onA, onB].sort());
    assert.deepEqual(imported.map(row => row.logical_id), ['mesh-logical-proof', 'mesh-logical-proof']);
    assert.ok(imported.some(row => row.epoch === 1 && row.parent_native_id === initialID
      && row.source_profile === 'a' && row.target_profile === 'b'));
    assert.ok(imported.some(row => row.epoch === 2 && row.parent_native_id === onB
      && row.source_profile === 'b' && row.target_profile === 'a'));
    for (const file of files) {
      assert.equal(fs.statSync(path.join(receipts, file)).mode & 0o777, 0o600,
        `durable phase ${file} stays private`);
    }
    console.log(JSON.stringify({nativeIDs: [initialID, onB, onA], messages: [
      initial.messages.length, bTurn.messages.length, aTurn.messages.length], receipts: files.length,
    providerRequests: provider.requests.length}));
  } finally {
    terminal?.close();
    await host?.stop();
    await Promise.all(receivers.map(receiver => new Promise<void>(resolve => receiver.close(() => resolve()))));
    await b?.close();
    await a?.close();
    await provider?.close();
    fs.rmSync(scratch, {recursive: true, force: true});
  }
});

test('native completed summary remaps keepID on fork and imports; adapter refuses derived context', {
  skip: !(validBinary && driver),
}, async () => {
  const scratch = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'mesh-oc-compaction-'));
  fs.chmodSync(scratch, 0o700);
  const work = path.join(scratch, 'work');
  const receipts = path.join(scratch, 'receipts');
  let provider: Awaited<ReturnType<typeof startFakeProvider>> | undefined;
  let source: Awaited<ReturnType<typeof server>> | undefined;
  let target: Awaited<ReturnType<typeof server>> | undefined;
  try {
    fs.mkdirSync(work, {mode: 0o700});
    fs.mkdirSync(receipts, {mode: 0o700});
    writeLineageProfiles(scratch);
    provider = await startFakeProvider({compactionSummary: '## Objective\n- Preserve the scripted conversation.'});
    source = await server(binary!, path.join(scratch, 'a'), work, provider.port);
    target = await server(binary!, path.join(scratch, 'b'), work, provider.port);
    const api = async (host: typeof source, method: 'GET' | 'POST', route: string, body?: unknown) => {
      const result = await host!.api(method, route, body);
      assert.equal(result.status, 200, `${route}: ${JSON.stringify(result.value)}`);
      return result.value.data;
    };
    const idle = async (host: typeof source, id: string): Promise<Export> => {
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        const active = await api(host, 'GET', '/api/session/active') as Record<string, unknown>;
        const result = await api(host, 'GET', `/api/experimental/session/${id}/export`) as Export;
        if (!active[id] && result.messages.at(-1)?.type === 'idle') return result;
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) break;
        await new Promise(resolve => setTimeout(resolve, Math.min(50, remainingMs)));
      }
      throw new Error(`scripted compaction session ${id} did not become idle`);
    };
    const root = await api(source, 'POST', '/api/session', {location: {directory: work}});
    const parentID = root.id as string;
    await api(source, 'POST', `/api/session/${parentID}/prompt`, {text: 'CANARY_FIRST'});
    await idle(source, parentID);
    await api(source, 'POST', `/api/session/${parentID}/prompt`, {text: 'CANARY_SECOND'});
    await idle(source, parentID);
    await api(source, 'POST', `/api/session/${parentID}/compact`, {});
    const original = await idle(source, parentID);
    const compaction = original.messages.find(message => message.type === 'compaction') as
      ({id: string; status: string; metadata?: {keepID?: string}} | undefined);
    assert.equal(compaction?.status, 'completed', 'native completed summary');
    assert.ok(compaction.metadata?.keepID, 'native summary references kept parent message');
    assert.ok(original.messages.some(message => message.id === compaction.metadata!.keepID));
    const context = await api(source, 'GET', `/api/session/${parentID}/context`) as
      {type: string; id: string; metadata?: {recent?: string}}[];
    assert.equal(original.messages.at(-2)?.id, context[0]?.id);
    assert.ok(context[0]?.metadata?.recent, 'active context derives recent text from kept parent history');
    assert.notDeepEqual(context, original.messages.slice(-2),
      'the adapter must not silently ignore derived context metadata');
    await target.close(); target = undefined;
    await source.close(); source = undefined;
    const output = execFileSync(driver!, [binary!, path.join(scratch, 'a'), path.join(scratch, 'b'),
      work, receipts, parentID, '1'], {
      cwd: work, env: {PATH: '/usr/bin:/bin', HOME: path.join(scratch, 'a', 'home'), TMPDIR: scratch},
      timeout: 25_000, encoding: 'utf8',
    });
    const transferred = JSON.parse(output) as {ok: boolean; native_id?: string; code?: string};
    assert.equal(transferred.ok, false, 'adapter does not silently relax derived compaction context');
    assert.equal(transferred.code, 'transfer_unsupported_state');
    assert.deepEqual(fs.readdirSync(receipts), [], 'adapter refused before any fork or receipt');
    assert.deepEqual(context.map(message => message.type), ['compaction', 'idle']);
    source = await server(binary!, path.join(scratch, 'a'), work, provider.port);
    target = await server(binary!, path.join(scratch, 'b'), work, provider.port);
    const fork = await api(source, 'POST', `/api/session/${parentID}/fork`, {}) as Session;
    const child = await idle(source, fork.id);
    assert.equal(fork.fork?.sessionID, parentID);
    assert.equal(child.messages.length, original.messages.length);
    const suffixes = child.messages.map(message => {
      const match = /^(msg_[0-9a-zA-Z]{26})_([1-9][0-9]*)$/.exec(message.id);
      assert.ok(match, `fork child ID has pinned event-plus-seq shape: ${message.id}`);
      return {prefix: match[1], seq: BigInt(match[2]!)};
    });
    assert.equal(new Set(suffixes.map(row => row.prefix)).size, 1);
    assert.ok(suffixes.every((row, i) => i === 0 || row.seq > suffixes[i - 1]!.seq),
      'native child IDs increase by source row sequence');
    const before = child.messages.find(message => message.type === 'compaction') as
      ({id: string; status: string; metadata?: {keepID?: string}} | undefined);
    assert.equal(before?.status, 'completed');
    const index = original.messages.findIndex(message => message.id === compaction.metadata!.keepID);
    assert.ok(index >= 0);
    assert.equal(before.metadata?.keepID, child.messages[index]?.id, 'native fork maps exact kept position');
    assert.notEqual(before.metadata?.keepID, compaction.metadata!.keepID);
    const importResult = await api(target, 'POST', '/api/experimental/session/import',
      {info: child.info, messages: child.messages, location: {directory: work}}) as Session;
    assert.equal(importResult.id, fork.id);
    const imported = await api(target, 'GET',
      `/api/experimental/session/${fork.id}/export`) as Export;
    assert.deepEqual(imported.messages, child.messages, 'native import preserved remapped compaction');
    const mapped = imported.messages.find(message => message.type === 'compaction') as
      ({id: string; status: string; metadata?: {keepID?: string}} | undefined);
    assert.equal(mapped?.status, 'completed');
    assert.equal(mapped.metadata?.keepID, imported.messages[index]?.id, 'native fork maps exact kept position');
    assert.notEqual(mapped.metadata?.keepID, compaction.metadata!.keepID);
  } finally {
    await target?.close();
    await source?.close();
    await provider?.close();
    fs.rmSync(scratch, {recursive: true, force: true});
  }
});

for (const profileLock of [false, true])
test(`named OpenCode launch follows platform support (profile lock: ${profileLock})`, {
  skip: !['linux', 'darwin'].includes(process.platform) || !fs.existsSync(platform),
  timeout: 20_000,
}, async () => {
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  const mesh = await startMesh('opencode-old-helper-', {
    MESH_MESH_PROFILE_CMD: process.env.MESH_MESH_PROFILE_CMD,
    MESH_MESH_HISTORY_CMD: process.env.MESH_MESH_HISTORY_CMD,
  }, where => {
    const bin = path.join(where.home, 'bin');
    fs.mkdirSync(bin, {mode: 0o700});
    const executable = path.join(bin, 'opencode');
    const helper = path.join(bin, 'mesh-platform');
    fs.writeFileSync(executable, [
      '#!/bin/sh',
      'if [ "$1" = --version ]; then printf "%s\\n" 2.3.2; exit 0; fi',
      '[ "$1" = --standalone ] || exit 1',
      `record=${quote(path.join(where.home, 'launched'))}`,
      "printf '%s\\n' \"${MESH_OPENCODE_ROUTE_SOCKET-unset}\" \"$XDG_DATA_HOME\" > \"$record.tmp\" && mv \"$record.tmp\" \"$record\"",
      '',
    ].join('\n'), {mode: 0o700});
    fs.writeFileSync(helper, [
      '#!/bin/sh',
      ...(profileLock ? [] : [
        'if [ "$1" = accounts ] && [ "$2" = opencode-launch-capabilities ]; then exit 1; fi',
      ]),
      `if [ "$1" = accounts ] && [ "$2" = exec-opencode-profile ]; then : > ${quote(path.join(where.home, 'locked-launch'))}; fi`,
      `exec ${quote(platform)} "$@"`,
      '',
    ].join('\n'), {mode: 0o700});
    where.env.PATH = `${bin}:/usr/bin:/bin`;
    where.env.MESH_MESH_PLATFORM_CMD = helper;
    const roots = Object.fromEntries(['config', 'data', 'state', 'cache'].map(role => {
      const directory = path.join(where.home, 'profile', role);
      fs.mkdirSync(directory, {recursive: true, mode: 0o700});
      return [role, directory];
    }));
    fs.mkdirSync(where.confDir, {recursive: true, mode: 0o700});
    fs.writeFileSync(path.join(where.confDir, 'backend-profiles.json'), JSON.stringify({
      version: 1, profiles: [{id: 'source', label: 'Source', backend: 'opencode-v2', enabled: true, roots}],
    }), {mode: 0o600});
  });
  let host: ReturnType<typeof startTestPtyhost> | undefined;
  try {
    const runtime = path.join(mesh.home, 'run');
    const socket = path.join(runtime, 'session-mesh', 'ptyhost.sock');
    const [command, ...args] = ptyhostArgv();
    host = startTestPtyhost([command!, ...args], {cwd: mesh.home, stdio: 'ignore', env: {
      HOME: mesh.home, PATH: '/usr/bin:/bin', SHELL: '/bin/sh', XDG_RUNTIME_DIR: runtime,
    }}, socket);
    await host.ready;
    const response = await fetch(`${mesh.base}/api/new`, {
      method: 'POST', headers: {Authorization: `Bearer ${mesh.token()}`, Origin: mesh.base, 'Content-Type': 'application/json'},
      body: JSON.stringify({preset: 'opencode', cwd: mesh.home, name: 'legacy-launch', account: 'source'}),
    });
    const launched = path.join(mesh.home, 'launched');
    if (process.platform === 'linux' && !profileLock) {
      assert.equal(response.status, 409, await response.clone().text());
      assert.match(await response.text(), /OpenCode profile locking is unavailable/);
      assert.deepEqual(await ptyRequest(socket, {op: 'list'}), []);
    } else {
      assert.equal(response.status, 200, await response.text());
      await waitFor('the named profile launches', 5000, () => fs.existsSync(launched));
      const [route, data] = fs.readFileSync(launched, 'utf8').trim().split('\n');
      assert.equal(data, fs.realpathSync(path.join(mesh.home, 'profile', 'data')));
      if (process.platform === 'linux') assert.match(route!, /\/oc-[^/]+\.sock$/);
      else assert.equal(route, 'unset');
      assert.equal(fs.existsSync(path.join(mesh.home, 'locked-launch')), profileLock);
    }
  } finally {
    try { await host?.stop(); }
    finally { await mesh.stop(); }
  }
});

const replacedTargetRoots = new Map(["config", "data", "state", "cache"].map(role =>
  [`replaced target ${role}`, role]));
const browserScenarios = [
  "round trip", "round trip phone", "foreign resume reporter", "wrong resume profile", "stale resume operation",
  "wrong source profile", "source database override", "agent request", "missing profile lock", "occupied target", "busy during transfer", "lost carry reply", "malformed carry reply",
  "checkpoint write refusal", "checkpoint target exited", "stale checkpoint", "lost source route",
  ...replacedTargetRoots.keys(), "independent conversations",
];
for (const scenario of browserScenarios)
test(`OpenCode account switch reaches the native PTY from the browser (${scenario})`,
  {timeout: 90_000}, async t => {
  const phone = scenario === "round trip phone";
  const occupied = scenario === "occupied target";
  const malformedCarryReply = scenario === "malformed carry reply";
  const uncertainCarry = scenario === "lost carry reply" || malformedCarryReply;
  const checkpointTargetExited = scenario === "checkpoint target exited";
  const checkpointFailure = scenario === "checkpoint write refusal" || checkpointTargetExited;
  const observeCheckpointOrder = scenario === "round trip";
  const staleCheckpoint = scenario === "stale checkpoint";
  const missingProfileLock = scenario === "missing profile lock";
  const lostSourceRoute = scenario === "lost source route";
  const busyDuringTransfer = scenario === "busy during transfer";
  const foreignReporter = scenario === "foreign resume reporter";
  const wrongResumeProfile = scenario === "wrong resume profile";
  const staleResumeOperation = scenario === "stale resume operation";
  const unverifiedResume = wrongResumeProfile || staleResumeOperation;
  const sourceDatabaseOverride = scenario === "source database override";
  const wrongSourceProfile = scenario === "wrong source profile" || sourceDatabaseOverride;
  const replacedTargetStore = replacedTargetRoots.get(scenario);
  const chrome = process.env.MESH_CHROMIUM;
  const hostBinary = nativeHost;
  const profile = process.env.MESH_MESH_PROFILE_CMD;
  const history = process.env.MESH_MESH_HISTORY_CMD;
  if (process.platform !== "linux" || !validBinary || !["2.3.2", "2.4.2"].includes(expectedNativeVersion)
      || !chrome || !hostBinary || !profile || !history || !fs.existsSync(platform)) {
    t.skip("requires Chrome, supported OpenCode and native history, profile, platform and PTY helpers");
    return;
  }
  const version = execFileSync(binary!, ["--version"], {encoding: "utf8", timeout: 5000});
  assert.equal(version.trim().replace(/^opencode v?/, ""), expectedNativeVersion);
  const provider = await startFakeProvider();
  let ptyhost: ReturnType<typeof startTestPtyhost> | undefined;
  let terminal: Awaited<ReturnType<typeof attach>> | undefined;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    const mesh = await startMesh("mesh-opencode-switch-", {
      MESH_MESH_PLATFORM_CMD: platform, MESH_MESH_PROFILE_CMD: profile, MESH_MESH_HISTORY_CMD: history,
    }, where => {
      const bin = path.join(where.home, "bin");
      fs.mkdirSync(bin, {mode: 0o700});
      fs.symlinkSync(binary!, path.join(bin, "opencode"));
      const shell = path.join(bin, "fixture-shell");
      fs.writeFileSync(shell, "#!/bin/sh\nexec /bin/bash --noprofile --norc \"$@\"\n", {mode: 0o700});
      where.env.SHELL = shell;
      where.env.PATH = bin + ":/usr/bin:/bin";
      if (observeCheckpointOrder || missingProfileLock || uncertainCarry || checkpointFailure || replacedTargetStore || lostSourceRoute || busyDuringTransfer || foreignReporter || unverifiedResume || wrongSourceProfile) {
        const helper = path.join(bin, "mesh-platform-fixture");
        const native = "'" + platform.replaceAll("'", "'\\''") + "'";
        const checkpoint = "'" + path.join(where.confDir, "opencode-lineage").replaceAll("'", "'\\''") + "'";
        const targetRoot = "'" + path.join(where.home, "target", replacedTargetStore ?? "data").replaceAll("'", "'\\''") + "'";
        // Complete the real transfer before injecting a transfer failure.
        const afterCarry = uncertainCarry ? [
          `  ${native} "$@" >/dev/null || exit "$?"`,
          ...(malformedCarryReply
            ? ['  printf \'%s\\n\' \'{"lineage":{}}\'', '  exit 0']
            : ['  exit 1']),
        ] : replacedTargetStore ? [
          `  ${native} "$@" || exit "$?"`,
          `  mv ${targetRoot} ${targetRoot}.original && mkdir -m 700 ${targetRoot}`,
          '  exit "$?"',
        ] : [
          `  ${native} "$@" || exit "$?"`,
          `  if [ ! -e ${checkpoint} ]; then : > ${checkpoint} || exit "$?"; fi`,
          "  exit 0",
        ];
        const routeDirectory = "'" + path.join(where.home, "run", "session-mesh").replaceAll("'", "'\\''") + "'";
        const probe = path.join(bin, "resume-peer-probe.cjs");
        if (foreignReporter) fs.writeFileSync(probe, [
          "const {createConnection} = require('node:net');",
          "const {MESH_OPENCODE_RESUME_SOCKET: path, MESH_OPENCODE_RESUME_SESSION: session,",
          "  MESH_OPENCODE_RESUME_OPERATION: operation} = process.env;",
          "const socket = createConnection({path});",
          "socket.setTimeout(3000, () => socket.destroy(new Error('no reply')));",
          "socket.once('connect', () => socket.write(JSON.stringify({operation, session}) + '\\n'));",
          "let response = '';",
          "socket.setEncoding('utf8').on('data', chunk => { response += chunk; });",
          "socket.once('end', () => console.log(JSON.stringify({response})));",
        ].join("\n"), {mode: 0o600});
        const shellQuote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
        const fault = observeCheckpointOrder ? [
          'if [ "$1" = accounts ] && [ "$2" = opencode-checkpoint ]; then',
          '  payload=$(cat)',
          '  case "$payload" in',
          '    *\'"from_profile": "source"\'*)',
          `      : > ${shellQuote(path.join(where.home, "checkpoint-pending"))}`,
          `      while [ ! -f ${shellQuote(path.join(where.home, "checkpoint-continue"))} ]; do sleep 0.05; done ;;`,
          '  esac',
          `  printf '%s' "$payload" | ${native} "$@"`,
          '  exit "$?"',
        ] : foreignReporter ? [
          'if [ "$1" = accounts ] && [ "$2" = exec-opencode-profile ] && [ -n "$MESH_OPENCODE_RESUME_SOCKET" ]; then',
          `  ${shellQuote(process.execPath)} ${shellQuote(probe)} >> ${shellQuote(path.join(where.home, "resume-peer-probe.log"))} || exit "$?"`,
        ] : staleResumeOperation ? [
          'if [ "$1" = accounts ] && [ "$2" = exec-opencode-profile ] && [ "$4" = target ]; then',
          '  export MESH_OPENCODE_RESUME_OPERATION=stale-resume-operation',
        ] : wrongResumeProfile || wrongSourceProfile ? [
          `if [ "$1" = accounts ] && [ "$2" = exec-opencode-profile ] && [ "$4" = ${wrongSourceProfile ? "source" : "target"} ]; then`,
          sourceDatabaseOverride
            ? `  export OPENCODE_DB=${shellQuote(path.join(where.home, "foreign-opencode.db"))}`
            : `  export XDG_CACHE_HOME=${shellQuote(path.join(where.home, "foreign-cache"))}`,
        ] : missingProfileLock ? [
          'if [ "$1" = accounts ] && [ "$2" = opencode-launch-capabilities ]; then',
          '  printf \'%s\\n\' \'{"error":"unknown command"}\'',
          "  exit 1",
        ] : lostSourceRoute ? [
          'if [ "$1" = accounts ] && [ "$2" = opencode-checkpoint ]; then',
          `  ${native} "$@" || exit "$?"`,
          `  for route in ${routeDirectory}/oc-*.sock; do [ ! -S "$route" ] || rm -- "$route"; done`,
          "  exit 0",
        ] : [
          'if [ "$1" = accounts ] && [ "$2" = carry-opencode ]; then',
          ...(busyDuringTransfer
            ? ['  printf \'%s\\n\' \'{"code":"opencode-profile-busy","error":"fixture busy profile"}\'', "  exit 1"]
            : afterCarry),
        ];
        fs.writeFileSync(helper, [
          "#!/bin/sh",
          ...fault,
          "fi",
          `exec ${native} "$@"`,
          "",
        ].join("\n"), {mode: 0o700});
        where.env.MESH_MESH_PLATFORM_CMD = helper;
      }
      const profiles = ["source", "target"].map(id => {
        const roots = Object.fromEntries(["config", "data", "state", "cache"].map(role => {
          const directory = path.join(where.home, id, role);
          fs.mkdirSync(directory, {recursive: true, mode: 0o700});
          return [role, directory];
        }));
        const config = path.join(roots.config, "opencode");
        fs.mkdirSync(config, {mode: 0o700});
        fs.writeFileSync(path.join(config, "opencode.json"), JSON.stringify({
          providers: {fixture: {name: "Fixture", package: "@opencode/ai/providers/openai-compatible",
            settings: {baseURL: `http://127.0.0.1:${provider.port}/v1`, apiKey: "fixture"},
            models: {scripted: {name: "Scripted fixture"}}}},
          model: "fixture/scripted",
        }), {mode: 0o600});
        return {backend: "opencode-v2", id, label: id, roots, enabled: true};
      });
      fs.mkdirSync(where.confDir, {recursive: true, mode: 0o700});
      fs.writeFileSync(path.join(where.confDir, "backend-profiles.json"),
        JSON.stringify({version: 1, profiles}), {mode: 0o600});
    });
    try {
      const runtime = path.join(mesh.home, "run");
      const socket = path.join(runtime, "session-mesh", "ptyhost.sock");
      const bin = path.join(mesh.home, "bin");
      ptyhost = startTestPtyhost([hostBinary], {cwd: mesh.home, stdio: "ignore", env: {
        HOME: mesh.home, PATH: bin + ":/usr/bin:/bin", SHELL: path.join(bin, "fixture-shell"),
        XDG_RUNTIME_DIR: runtime, TERM: "xterm-256color", LANG: "C.UTF-8",
      }}, socket);
      await ptyhost.ready;
      browser = await chromium.launch(chromiumLaunchOptions(chrome, ["--no-sandbox"]));
      const page = await browser.newPage({locale: "en-US", viewport: {width: phone ? 390 : 1440, height: 900},
        isMobile: phone, hasTouch: phone, serviceWorkers: "block"});
      await page.goto(`${mesh.base}/login?token=${encodeURIComponent(mesh.token())}`);
      const launched = await page.request.post(`${mesh.base}/api/new`, {
        headers: {Origin: mesh.base}, data: {preset: "opencode", cwd: mesh.home, name: "oc-switch", account: "source"},
      });
      if (missingProfileLock) {
        assert.equal(launched.status(), 409);
        assert.match(await launched.text(), /OpenCode profile locking is unavailable/);
        assert.deepEqual(await ptyRequest(socket, {op: "list"}), []);
        assert.equal(provider.requests.length, 0);
        return;
      }
      assert.equal(launched.status(), 200, await launched.text());
      terminal = await attach(socket, "oc-switch");
      const readSession = async () => (await (await page.request.get(`${mesh.base}/api/sessions`)).json())
        .mesh.find((session: {id: string}) => session.id === "oc-switch");
      await waitFor("OpenCode TUI router and selected model are ready", 30_000, async () => {
        if (!stripVTControlCharacters(terminal!.output()).includes("Scripted fixture")) return false;
        const pid = (await readSession())?.agent?.pid;
        if (!Number.isSafeInteger(pid) || pid <= 0) return false;
        try {
          const route = await readNativeRoute(pid);
          return route !== null && typeof route === "object" && "session" in route && "activity" in route;
        } catch {
          return false;
        }
      });
      terminal.send("D", Buffer.from("CANARY_OPENCode_BROWSER"));
      await waitFor("source prompt appears in the composer", 5000,
        () => terminal!.output().includes("CANARY_OPENCode_BROWSER"));
      terminal.send("D", Buffer.from("\r"));
      await waitFor("source turn reaches provider", 15_000,
        () => provider.requests.some(request => JSON.stringify(request).includes("CANARY_OPENCode_BROWSER")));
      await waitFor("OpenCode is ready for a switch", 15_000, async () => {
        const session = await readSession();
        return session?.switch_qualified && session.agent?.status === "idle" && session.agent.session_id;
      });
      const before = await readSession();
      assert.equal(before.account, "source", "the fixture starts on the selected source profile");
      assert.equal(before.agent.identity_source, "opencode_route",
        "a named launch exposes the live composer route before its first switch");
      terminal.close(); terminal = undefined;
      await waitFor("fixture attachment closes", 5000, async () =>
        (await ptyRequest(socket, {op: "list"}) as {attached: number}[])[0]?.attached === 0);
      const [bound] = await ptyRequest(socket, {op: "list_bound"}) as {creation_receipt: string}[];
      assert.ok(bound.creation_receipt);
      const [shell] = await ptyRequest(socket, {op: "list"}) as {pid: number}[];
      assert.ok(shell.pid > 0);
      if (staleCheckpoint) {
        const directory = path.join(mesh.confDir, "opencode-lineage");
        const logical = createHash("sha256").update(bound.creation_receipt).digest("hex");
        fs.mkdirSync(directory, {mode: 0o700});
        fs.writeFileSync(path.join(directory, logical + ".json"), JSON.stringify({
          logical_id: logical, epoch: 1, native_id: "ses_previous", profile: "source",
        }), {mode: 0o600});
      }
      if (occupied) {
        const contender = await page.request.post(`${mesh.base}/api/new`, {
          headers: {Origin: mesh.base},
          data: {preset: "opencode", cwd: mesh.home, name: "oc-contender", account: "target"},
        });
        assert.equal(contender.status(), 200, await contender.text());
        await waitFor("target OpenCode occupies its profile", 15_000, async () => {
          const {mesh: inventory} = await (await page.request.get(`${mesh.base}/api/sessions`)).json();
          return inventory.some((session: {id: string; agent?: {foreground?: boolean}}) =>
            session.id === "oc-contender" && session.agent?.foreground === true);
        });
      }
      if (phone) await page.locator("#btn-menu").click();
      await page.locator("#list .item[draggable][data-id=oc-switch]").click();
      const switchAccount = async (account: string) => {
        const dialog = page.locator("#dlg-account-switch");
        const requestedByAgent = (scenario === "agent request" || lostSourceRoute || wrongSourceProfile) && account === "target";
        if (requestedByAgent) {
          const environment = fs.readFileSync(`/proc/${before.agent.pid}/environ`, "utf8").split("\0");
          const prefix = "MESH_SESSION_TOKEN=";
          const token = environment.find(value => value.startsWith(prefix))?.slice(prefix.length);
          assert.ok(token, "the isolated OpenCode process has a session token");
          const actions = `${mesh.base}/api/session-actions`;
          const asked = await fetch(`${actions}/@self/request`, {
            method: "POST", headers: {Authorization: `MeshSession ${token}`, "Content-Type": "application/json"},
            body: JSON.stringify({action: "switch_account", account}),
          });
          if (wrongSourceProfile) {
            assert.equal(asked.status, 409);
            assert.match(await asked.text(), /profile context changed; nothing was stopped/i);
            return null;
          }
          assert.equal(asked.status, 202, await asked.clone().text());
          const {request: pending} = await asked.json();
          const claim = await page.request.post(`${actions}/${pending.id}/claim`, {
            headers: {Origin: mesh.base}, data: {tab_nonce: "a".repeat(32)},
          });
          assert.equal(claim.status(), 200, await claim.text());
          const {claim_nonce} = await claim.json();
          const approved = await page.request.post(`${actions}/${pending.id}/decision`, {
            headers: {Origin: mesh.base}, data: {approve: true, claim_nonce},
          });
          assert.equal(approved.status(), 200, await approved.text());
          const {request: confirmed} = await approved.json();
          if (lostSourceRoute) {
            assert.equal(confirmed.state, "failed", JSON.stringify(confirmed));
            assert.match(confirmed.result.error, /OpenCode must be idle with no pending items; nothing was stopped/);
            return null;
          }
          assert.equal(confirmed.state, "completed", JSON.stringify(confirmed));
        } else {
          await page.locator("#panes .pane.active .p-account").click();
          await page.locator(`[data-switch-menu] [role=menuitem][data-account="${account}"]`).click();
          const response = page.waitForResponse(value => value.url().endsWith("/api/session-actions/operator/switch"));
          await dialog.locator("[data-switch-confirm]").click();
          const accepted = await response;
          assert.equal(accepted.status(), 202, await accepted.text());
          const {request: receipt} = await accepted.json();
          if (observeCheckpointOrder && account === "target") {
            try {
              await waitFor("lineage checkpoint is about to be written", 20_000, async () => {
                if (fs.existsSync(path.join(mesh.home, "checkpoint-pending"))) return true;
                const response = await page.request.get(`${mesh.base}/api/session-actions/operator/switch/${receipt.id}`);
                assert.equal(response.status(), 200, await response.text());
                const {request: current} = await response.json();
                assert.ok(["pending", "approved", "executing"].includes(current.state),
                  `switch ended before checkpoint: ${JSON.stringify(current)}`);
                return false;
              });
              const [fenced] = await ptyRequest(socket, {op: "list_bound"}) as
                {created: number; creation_receipt: string}[];
              const key = createHash("sha256").update(receipt.id).digest("hex");
              const fenceBase = path.join(mesh.confDir, "switch-fences", key);
              const fence = JSON.parse(fs.readFileSync(fenceBase + ".json", "utf8"));
              const checkpoint = JSON.parse(fs.readFileSync(fenceBase + ".checkpoint", "utf8"));
              const route = await readNativeRoute(checkpoint.peer.process_pid) as {session: string};
              assert.equal(fence.creation_receipt, fenced.creation_receipt);
              assert.equal(checkpoint.fence_id, fence.fence_id);
              assert.equal(checkpoint.created, fenced.created);
              assert.equal(checkpoint.native_id, route.session);
              const attachment = await ptyRequest(socket, {op: "attach_if", name: "oc-switch",
                created: fenced.created, size: "claim"}) as {ok: boolean; outcome?: string};
              assert.deepEqual([attachment.ok, attachment.outcome], [false, "switch_input_fenced"]);
            } finally {
              fs.writeFileSync(path.join(mesh.home, "checkpoint-continue"), "");
            }
          }
          const repair = checkpointFailure && account === "target";
          const returnsWithoutVerifiedTarget = occupied || uncertainCarry || staleCheckpoint || replacedTargetStore
            || busyDuringTransfer || unverifiedResume;
          const expectsFailure = returnsWithoutVerifiedTarget || repair;
          await waitFor("operator transfer completed", 20_000, async () => {
            const response = await page.request.get(`${mesh.base}/api/session-actions/operator/switch/${receipt.id}`);
            assert.equal(response.status(), 200, await response.text());
            const {request: current} = await response.json();
            assert.notEqual(current.state, "execution_unknown", JSON.stringify(current));
            if (current.state === "failed") {
              assert.ok(expectsFailure, JSON.stringify(current));
              if (uncertainCarry || repair) {
                assert.equal(current.result.code, "switch_fence_recovery");
                assert.equal(current.result.target_copy_uncertain, uncertainCarry);
                assert.equal(current.result.retryable, false);
              } else if (unverifiedResume) {
                assert.equal(current.result.code, "switch_fence_recovery");
                assert.equal(current.result.switch_phase, "target_start_unconfirmed");
                assert.equal(current.result.target_copy_remains, true);
              } else if (staleCheckpoint) {
                assert.match(current.result.error, /lineage could not be confirmed; nothing was stopped/);
              } else if (replacedTargetStore) {
                assert.equal(current.result.code, "profile-context-changed");
                assert.equal(current.result.target_copy_remains, true);
              } else if (busyDuringTransfer) {
                assert.equal(current.result.code, "opencode-profile-busy");
                assert.equal(current.result.target_copy_remains, false);
              } else {
                assert.match(current.result.error, /target OpenCode profile is in use/);
              }
              if (uncertainCarry || unverifiedResume) {
                const key = createHash("sha256").update(receipt.id).digest("hex");
                const pathToFence = path.join(mesh.confDir, "switch-fences", key + ".json");
                const fence = JSON.parse(fs.readFileSync(pathToFence, "utf8"));
                assert.equal(fence.name, "oc-switch");
                assert.equal(fence.creation_receipt, bound.creation_receipt);
              }
            }
            return current.state === (expectsFailure ? "failed" : "completed");
          });
          if (returnsWithoutVerifiedTarget) return null;
          if (repair) {
            const checkpointBlocker = path.join(mesh.confDir, "opencode-lineage");
            assert.ok(fs.lstatSync(checkpointBlocker).isFile());
            fs.unlinkSync(checkpointBlocker);
            const fences = path.join(mesh.confDir, "switch-fences");
            const [fenceFile] = fs.readdirSync(fences).filter(file => file.endsWith(".json"));
            assert.ok(fenceFile);
            const key = path.parse(fenceFile).name;
            const checkpointPath = path.join(fences, key + ".checkpoint");
            assert.ok(fs.existsSync(checkpointPath));
            const [fenced] = await ptyRequest(socket, {op: "list_bound"}) as {created: number}[];
            const attachment = await ptyRequest(socket, {op: "attach_if", name: "oc-switch",
              created: fenced!.created, size: "claim"}) as {ok: boolean; outcome?: string};
            assert.deepEqual([attachment.ok, attachment.outcome], [false, "switch_input_fenced"],
              "the verified target cannot receive terminal input before the lineage is saved");
            if (checkpointTargetExited) {
              const endpoint = `${mesh.base}/api/session-actions/sha256-${key}/recover-fence`;
              const abandon = () => page.request.post(endpoint, {
                headers: {Origin: mesh.base}, data: {action: "abandon_opencode_checkpoint"},
              });
              assert.equal((await abandon()).status(), 409, "a live target cannot be abandoned");
              const checkpoint = JSON.parse(fs.readFileSync(checkpointPath, "utf8"));
              const {agent} = await readSession();
              assert.equal(checkpoint.peer.process_pid, agent.pid);
              process.kill(agent.pid, "SIGTERM");
              await waitFor("verified target process exits", 10_000, () => !fs.existsSync(`/proc/${agent.pid}`));
              assert.equal((await abandon()).status(), 200, "owner can release after the verified process exits");
              assert.deepEqual(fs.readdirSync(fences), [key + ".checkpoint"]);
              assert.equal(fs.existsSync(path.join(mesh.confDir, "opencode-lineage")), false);
              return null;
            }
            const release = () => page.request.post(`${mesh.base}/api/session-actions/sha256-${key}/recover-fence`, {
              headers: {Origin: mesh.base}, data: {action: "release_fence"},
            });
            const originalCheckpoint = fs.readFileSync(checkpointPath, "utf8");
            try {
              const checkpoint = JSON.parse(originalCheckpoint);
              fs.writeFileSync(checkpointPath, JSON.stringify({...checkpoint, native_id: "ses_differentConversation"}));
              const refused = await release();
              assert.equal(refused.status(), 409, await refused.text());
              assert.equal(fs.existsSync(path.join(mesh.confDir, "opencode-lineage")), false);
              const stillFenced = await ptyRequest(socket, {op: "attach_if", name: "oc-switch",
                created: fenced.created, size: "claim"}) as {ok: boolean; outcome?: string};
              assert.deepEqual([stillFenced.ok, stillFenced.outcome], [false, "switch_input_fenced"]);
            } finally {
              fs.writeFileSync(checkpointPath, originalCheckpoint);
            }
            const released = await release();
            assert.equal(released.status(), 200, await released.text());
            assert.deepEqual(fs.readdirSync(fences), []);
            const receipts = fs.readdirSync(path.join(mesh.confDir, "opencode-transfer-receipts"));
            assert.equal(receipts.filter(file => file.endsWith("-imported")).length, 1);
          } else {
            await dialog.locator("[data-switch-status]").getByText(/Account change completed/i).waitFor();
          }
          await dialog.locator("[data-switch-cancel]").click();
          await dialog.waitFor({state: "hidden"});
        }
        const after = await readSession();
        assert.equal(after.account, account);
        const [rebound] = await ptyRequest(socket, {op: "list_bound"}) as typeof bound[];
        const [currentShell] = await ptyRequest(socket, {op: "list"}) as {pid: number}[];
        assert.equal(currentShell.pid, shell.pid);
        assert.equal(rebound.creation_receipt, bound.creation_receipt);
        const [file] = fs.readdirSync(path.join(mesh.confDir, "opencode-lineage")).filter(name => name.endsWith(".json"));
        const {entries: [checkpoint]} = JSON.parse(fs.readFileSync(path.join(mesh.confDir, "opencode-lineage", file!), "utf8")) as
          {entries: [{epoch: number; native_id: string; profile: string; logical_id: string}]};
        assert.deepEqual(await readNativeRoute(after.agent.pid), {session: checkpoint.native_id, activity: 'pending'});
        await page.evaluate(() => refresh());
        await page.waitForFunction(() => {
          const badge = document.querySelector<HTMLButtonElement>("#panes .pane.active .p-account");
          return badge?.getAttribute("aria-disabled") === "true" && badge.getAttribute("aria-label")?.includes("after OpenCode processes its pending message");
        });
        return checkpoint;
      };
      const onTarget = await switchAccount("target");
      if (foreignReporter) {
        assert.ok(onTarget, "the real foreground composer completes the switch");
        const probe = fs.readFileSync(path.join(mesh.home, "resume-peer-probe.log"), "utf8").trim();
        assert.deepEqual(JSON.parse(probe), {response: ""}, "a different process cannot attest the composer");
      }
      if (unverifiedResume) {
        assert.equal(onTarget, null);
        const [fenced] = await ptyRequest(socket, {op: "list_bound"}) as (typeof bound & {created: number})[];
        assert.equal(fenced.creation_receipt, bound.creation_receipt);
        const attachment = await ptyRequest(socket, {op: "attach_if", name: "oc-switch",
          created: fenced.created, size: "claim"}) as {ok: boolean; outcome?: string};
        assert.deepEqual([attachment.ok, attachment.outcome], [false, "switch_input_fenced"]);
        assert.equal(fs.existsSync(path.join(mesh.confDir, "opencode-lineage")), false);
        const fences = fs.readdirSync(path.join(mesh.confDir, "switch-fences"));
        assert.equal(fences.filter(file => file.endsWith(".checkpoint")).length, 0);
        const target = await readSession();
        assert.equal(target.account, "target");
        assert.equal(target.agent.foreground, true);
        const environment = fs.readFileSync(`/proc/${target.agent.pid}/environ`, "utf8").split("\0");
        const mismatch = staleResumeOperation ? "MESH_OPENCODE_RESUME_OPERATION=stale-resume-operation"
          : `XDG_CACHE_HOME=${path.join(mesh.home, "foreign-cache")}`;
        assert.ok(environment.includes(mismatch));
        const receipts = path.join(mesh.confDir, "opencode-transfer-receipts");
        const [imported] = fs.readdirSync(receipts).filter(file => file.endsWith("-imported"));
        const {native_id} = JSON.parse(fs.readFileSync(path.join(receipts, imported!), "utf8"));
        assert.equal((await readNativeRoute(target.agent.pid) as {session: string}).session, native_id,
          "the real target reached its imported composer despite the rejected report");
        return;
      }
      if (lostSourceRoute || wrongSourceProfile) {
        assert.equal(onTarget, null);
        const [after] = await ptyRequest(socket, {op: "list_bound"}) as (typeof bound & {created: number})[];
        assert.equal(after.created, before.created);
        assert.equal(after.creation_receipt, bound.creation_receipt);
        assert.ok(fs.existsSync(`/proc/${before.agent.pid}`));
        assert.equal(fs.existsSync(path.join(mesh.confDir, "opencode-transfer-receipts")), false);
        const attachment = await ptyRequest(socket, {op: "attach_if", name: "oc-switch",
          created: after.created, size: "claim"}) as {ok: boolean};
        assert.equal(attachment.ok, true, "the unchanged source accepts input after route verification fails");
        return;
      }
      if (replacedTargetStore || busyDuringTransfer) {
        assert.equal(onTarget, null);
        await waitFor("source conversation is restored", 10_000, async () => {
          const after = await readSession();
          return after?.account === "source" && after.agent?.session_id === before.agent.session_id;
        });
        const [rebound] = await ptyRequest(socket, {op: "list_bound"}) as (typeof bound & {created: number})[];
        assert.equal(rebound.creation_receipt, bound.creation_receipt);
        assert.equal(fs.existsSync(path.join(mesh.confDir, "opencode-lineage")), false);
        assert.deepEqual(fs.readdirSync(path.join(mesh.confDir, "switch-fences")), []);
        const attachment = await ptyRequest(socket, {op: "attach_if", name: "oc-switch",
          created: rebound.created, size: "claim"}) as {ok: boolean};
        assert.equal(attachment.ok, true, "the restored source accepts a bound attachment");
        if (busyDuringTransfer) {
          const receipts = path.join(mesh.confDir, "opencode-transfer-receipts");
          assert.ok(!fs.existsSync(receipts) || fs.readdirSync(receipts).length === 0);
        }
        return;
      }
      if (checkpointTargetExited) {
        assert.equal(onTarget, null);
        const [rebound] = await ptyRequest(socket, {op: "list_bound"}) as typeof bound[];
        const [currentShell] = await ptyRequest(socket, {op: "list"}) as {pid: number}[];
        assert.equal(rebound.creation_receipt, bound.creation_receipt);
        assert.equal(currentShell.pid, shell.pid);
        terminal = await attach(socket, "oc-switch");
        terminal.send("D", Buffer.from("printf 'RECOVERY_%s\\n' INPUT_OK\r"));
        await waitFor("original PTY executes input after abandonment", 5000,
          () => terminal!.output().includes("RECOVERY_INPUT_OK"));
        return;
      }
      if (occupied || staleCheckpoint) {
        assert.equal(onTarget, null);
        const after = await readSession();
        assert.equal(after.created, before.created);
        assert.equal(after.agent.pid, before.agent.pid);
        assert.equal(after.agent.session_id, before.agent.session_id);
        assert.equal(after.account, "source");
        assert.equal(fs.existsSync(path.join(mesh.confDir, "opencode-transfer-receipts")), false);
        const attachment = await ptyRequest(socket, {op: "attach_if", name: "oc-switch",
          created: after.created, size: "claim"}) as {ok: boolean};
        assert.equal(attachment.ok, true, "the unchanged source accepts input after a refused switch");
        return;
      }
      if (uncertainCarry) {
        assert.equal(onTarget, null);
        const [after] = await ptyRequest(socket, {op: "list_bound"}) as (typeof bound & {created: number})[];
        const [currentShell] = await ptyRequest(socket, {op: "list"}) as {pid: number}[];
        assert.equal(currentShell.pid, shell.pid);
        assert.equal(after.creation_receipt, bound.creation_receipt);
        const foreground = await ptyRequest(socket, {op: "processes", pids: [shell.pid]}) as {
          complete: boolean; errors: unknown[]; processes: {pid: number; pgrp: number; tpgid: number}[];
        };
        assert.equal(foreground.complete, true);
        assert.deepEqual(foreground.errors, []);
        assert.equal(foreground.processes.length, 1);
        const [shellProcess] = foreground.processes;
        assert.equal(shellProcess!.pid, shell.pid);
        assert.ok(shellProcess!.pgrp > 0);
        assert.equal(shellProcess!.tpgid, shellProcess!.pgrp,
          "an uncertain transfer leaves the original shell in the foreground");
        const attachResult = await ptyRequest(socket, {op: "attach_if", name: "oc-switch",
          created: after.created, size: "claim"}) as {ok: boolean; outcome?: string};
        assert.deepEqual([attachResult.ok, attachResult.outcome], [false, "switch_input_fenced"]);
        const receipts = fs.readdirSync(path.join(mesh.confDir, "opencode-transfer-receipts"));
        assert.equal(receipts.filter(file => file.endsWith("-imported")).length, 1);
        assert.equal(fs.existsSync(path.join(mesh.confDir, "opencode-lineage")), false);
        return;
      }
      assert.ok(onTarget);
      assert.equal(onTarget.epoch, 1);
      assert.notEqual(onTarget.native_id, before.agent.session_id);
      const attachmentCount = async () => (await ptyRequest(socket, {op: "list"}) as
        {name: string; attached: number}[]).find(session => session.name === "oc-switch")?.attached;
      const reopenAfterFixture = async () => {
        // Retire the browser's attachment too so the native inventory can prove
        // that no fixture attachment has survived before opening the pane again.
        await page.goto("about:blank");
        await waitFor("all test attachments close", 5000, async () => await attachmentCount() === 0);
        await page.goto(mesh.base);
        if (phone) await page.locator("#btn-menu").click();
        await page.locator("#list .item[draggable][data-id=oc-switch]").click();
      };
      terminal = await attach(socket, "oc-switch");
      terminal.send("D", Buffer.from("CANARY_TARGET_BROWSER"));
      await waitFor("target prompt appears in composer", 5000,
        () => terminal!.output().includes("CANARY_TARGET_BROWSER"));
      terminal.send("D", Buffer.from("\r"));
      await waitFor("target model receives the inherited conversation", 15_000,
        () => provider.requests.some(request => {
          const serialized = JSON.stringify(request);
          return serialized.includes("CANARY_TARGET_BROWSER") && serialized.includes("CANARY_OPENCode_BROWSER");
        }));
      await waitFor("target conversation becomes idle", 15_000, async () => {
        const session = await readSession();
        return session?.account === "target" && session.agent?.status === "idle"
          && session.agent.session_id === onTarget.native_id;
      });
      terminal.close(); terminal = undefined;
      await reopenAfterFixture();
      const returned = await switchAccount("source");
      assert.ok(returned);
      assert.notEqual(returned.native_id, onTarget.native_id);
      assert.notEqual(returned.native_id, before.agent.session_id);
      assert.equal(returned.epoch, 2);
      assert.equal(returned.profile, "source");
      assert.equal(returned.logical_id, onTarget.logical_id);
      if (scenario === "independent conversations") {
        terminal = await attach(socket, "oc-switch");
        terminal.send("D", Buffer.from("/new"));
        await waitFor("OpenCode shows the new session command", 5000, () => terminal!.output().includes("/new"));
        terminal.send("D", Buffer.from("\r"));
        await waitFor("OpenCode leaves the previous conversation", 5000, async () => {
          const current = (await readSession())?.agent;
          return current && current.session_id !== returned.native_id;
        });
        terminal.send("D", Buffer.from("CANARY_INDEPENDENT_OPENCode"));
        await waitFor("independent prompt appears in composer", 5000,
          () => terminal!.output().includes("CANARY_INDEPENDENT_OPENCode"));
        terminal.send("D", Buffer.from("\r"));
        await waitFor("independent conversation reaches the provider", 15_000, () =>
          provider.requests.some(request => JSON.stringify(request).includes("CANARY_INDEPENDENT_OPENCode")));
        await waitFor("independent conversation is idle", 15_000, async () => {
          const current = (await readSession())?.agent;
          return current?.identity_source === "opencode_route" && current.status === "idle"
            && current.session_id && current.session_id !== returned.native_id;
        });
        terminal.close(); terminal = undefined;
        await reopenAfterFixture();
        const independent = await switchAccount("target");
        assert.ok(independent);
        assert.equal(independent.epoch, 1);
        assert.notEqual(independent.logical_id, returned.logical_id);
        const directory = path.join(mesh.confDir, "opencode-lineage");
        const [filename] = fs.readdirSync(directory).filter(file => file.endsWith(".json"));
        const {entries} = JSON.parse(fs.readFileSync(path.join(directory, filename!), "utf8"));
        assert.deepEqual(entries.find((entry: typeof returned) => entry.logical_id === returned.logical_id), returned);
      }
    } catch (error) {
      throw new Error(`OpenCode integration failed (${String(error)}): ${mesh.output().slice(-3500)}\n${terminal?.output().slice(-1500) ?? ""}`, {cause: error});
    } finally {
      terminal?.close();
      try {
        await browser?.close();
      } finally {
        try {
          await ptyhost?.stop();
        } finally {
          await mesh.stop();
        }
      }
    }
  } finally {
    await provider.close();
  }
});
