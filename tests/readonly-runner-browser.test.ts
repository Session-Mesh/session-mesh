// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>
import assert from 'node:assert/strict';
import {spawn, spawnSync, type ChildProcess} from 'node:child_process';
import {createServer} from 'node:http';
import {chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {chromium} from 'playwright-core';
import {HashAlgorithm, NamedCurveAlgorithm, RTCCertificate, SignatureAlgorithm} from 'werift';
import {chromiumLaunchOptions} from './helpers/browser-launch.ts';
import {ptyhostArgv} from './ptyhost-command.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const RUNNER_BUNDLE = path.join(ROOT, 'static/vendor/readonly-runner.cjs');
const RUNNER_WRAPPER = path.join(ROOT, 'scripts/bundle/mesh-readonly-runner');
const CHROMIUM = process.env.MESH_CHROMIUM ?? '';
const BROWSER_SKIP = !CHROMIUM && !process.env.MESH_REQUIRE_BROWSER ? 'MESH_CHROMIUM not set' : false;
const SCRATCH: string[] = [];
const CHILDREN: ChildProcess[] = [];
after(() => {
  for (const child of CHILDREN) if (child.exitCode === null) child.kill('SIGKILL');
  for (const dir of SCRATCH) rmSync(dir, {recursive: true, force: true});
});

test('bundle wrapper runs from an extracted package layout', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mesh-extracted-runner-'));
  SCRATCH.push(dir);
  const wrapper = path.join(dir, 'bin', 'mesh-readonly-runner');
  const node = path.join(dir, 'runtime', 'node', 'bin', 'node');
  const bundle = path.join(dir, 'app', 'static', 'vendor', 'readonly-runner.cjs');
  mkdirSync(path.dirname(wrapper), {recursive: true});
  mkdirSync(path.dirname(node), {recursive: true});
  mkdirSync(path.dirname(bundle), {recursive: true});
  copyFileSync(RUNNER_WRAPPER, wrapper);
  chmodSync(wrapper, 0o755);
  symlinkSync(process.execPath, node);
  copyFileSync(RUNNER_BUNDLE, bundle);
  const result = spawnSync(wrapper, ['--version'], {encoding: 'utf8'});
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '0.1.0\n');
});

test('managed runner reads its credential from stdin without echoing it on failure', () => {
  const bearer = 'TEST_BEARER_MUST_NOT_BE_PRINTED';
  const input = JSON.stringify({version: 1, url: 'https://example.test', bearer,
    runnerId: 'runner', registrationId: 'registration', allowedSessions: [{name: 'session', created: 1}],
    socketPath: '/missing/pty.sock', certificatePath: '/missing/cert.pem', privateKeyPath: '/missing/key.pem',
    localFingerprint: Array(32).fill('00').join(':'), remoteFingerprint: Array(32).fill('11').join(':')}) + '\n';
  const result = spawnSync(process.execPath, [RUNNER_BUNDLE, '--managed'], {input, encoding: 'utf8'});
  assert.equal(result.status, 1);
  assert.match(result.stderr, /managed_runner_failed/);
  assert.equal((result.stdout + result.stderr).includes(bearer), false);
  const diagnosed = spawnSync(process.execPath, [RUNNER_BUNDLE, '--managed'], {
    input, encoding: 'utf8', env: {...process.env, MESH_RUNNER_DIAGNOSTIC: '1'},
  });
  assert.equal(diagnosed.status, 1);
  assert.match(diagnosed.stderr, /managed_diagnostic phase=certificate code=library_error/);
  assert.equal((diagnosed.stdout + diagnosed.stderr).includes(bearer), false);
});

test('bundled runner rejects wrong, missing, and conflicting offer fingerprints before peer setup', async () => {
  await rejectsBadFingerprints();
});

test('Chromium receives exact-incarnation PTY history over pinned runner DataChannel', {skip: BROWSER_SKIP}, async () => {
  await runBrowserCase({});
});

test('bundled runner rejects a stale created value without replay', {skip: BROWSER_SKIP}, async () => {
  await runBrowserCase({createdOffset: 1});
});

test('bundled runner closes on browser input and resize payloads without PTY effects', {skip: BROWSER_SKIP}, async () => {
  await runBrowserCase({sendInbound: true});
});

test('bundled runner refuses unordered unreliable channels before PTY observe', {skip: BROWSER_SKIP}, async () => {
  await runBrowserCase({unreliableChannel: true});
});

async function runBrowserCase(options: {createdOffset?: number; sendInbound?: boolean; unreliableChannel?: boolean}): Promise<void> {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mesh-readonly-runner-'));
  SCRATCH.push(dir);
  const hostRuntime = path.join(dir, 'runtime');
  const hostHome = path.join(dir, 'home');
  const socketPath = path.join(hostRuntime, 'session-mesh', 'ptyhost.sock');
  const proxySocketPath = path.join(dir, 'runner-proxy.sock');
  const shellPath = path.join(dir, 'shell.sh');
  const sessionName = 'readonly-runner-browser-test';
  const marker = 'READONLY_RUNNER_HISTORY_MARKER_91f83';
  const [ptyHostCommand, ...ptyHostArgs] = ptyhostArgv();
  let host: ChildProcess;
  let runner: ChildProcess | undefined;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  const server = createServer();
  let ptyProxy: ReturnType<typeof startPtyProxy> | undefined;
  try {
    await import('node:fs/promises').then(({mkdir, writeFile}) => mkdir(hostHome, {recursive: true}));
    await import('node:fs/promises').then(({mkdir}) => mkdir(hostRuntime, {recursive: true, mode: 0o700}));
    const shellScript = options.sendInbound
      ? `#!/bin/sh\nprintf '%s\\n' '${marker}'\ntrap 'printf RESIZE_SEEN' WINCH\nIFS= read -r line\nprintf INPUT_SEEN_%s\\n \"$line\"\nsleep 30\n`
      : `#!/bin/sh\nprintf '%s\\n' '${marker}'\nsleep 30\n`;
    writeFileSync(shellPath, shellScript, {mode: 0o700});
    host = spawn(ptyHostCommand!, ptyHostArgs, {cwd: ROOT, env: {...process.env, HOME: hostHome,
      XDG_RUNTIME_DIR: hostRuntime, SHELL: shellPath, MESH_TEST_INSTANCE: '1'}, stdio: 'ignore'});
    CHILDREN.push(host);
    await bounded(waitForSocket(socketPath, host), 10_000, 'PTY host');
    const listed = await ptyRequest(socketPath, {op: 'list'}) as Array<{name: string; created: number}>;
    assert.deepEqual(listed, []);
    assert.equal((await ptyRequest(socketPath, {op: 'new', name: sessionName, cwd: hostHome}) as {ok: boolean}).ok, true);
    const sessions = await bounded(waitForSession(socketPath, sessionName), 10_000, 'PTY session');
    const created = sessions.created;
    await bounded(waitForReplayMarker(socketPath, sessionName, created, marker), 7_000, 'marker in PTY replay');
    ptyProxy = startPtyProxy(socketPath, proxySocketPath);
    await ptyProxy.listen();
    const generatedCertificate = await import('werift').then(module => module.createSelfSignedCertificate({hash: HashAlgorithm.sha256_4, signature: SignatureAlgorithm.ecdsa_3}, NamedCurveAlgorithm.secp256r1_23));
    const runnerCertificate = new RTCCertificate(generatedCertificate.keyPem, generatedCertificate.certPem, generatedCertificate.signatureHash);
    const runnerFingerprint = runnerCertificate.getFingerprints().find(item => item.algorithm.toLowerCase() === 'sha-256')!.value;
    const certPath = path.join(dir, 'runner.crt.pem');
    const keyPath = path.join(dir, 'runner.key.pem');
    writeFileSync(certPath, generatedCertificate.certPem, {mode: 0o600});
    writeFileSync(keyPath, generatedCertificate.keyPem, {mode: 0o600});
    const configPath = path.join(dir, 'runner.json');
    let runnerStderr = '';
    const serverState: {clientPin?: string; offer?: string; answer?: string} = {};
    server.on('request', async (request, response) => {
      try {
        if (request.method === 'GET') {
          response.writeHead(200, {'content-type': 'text/html'}).end(browserPage(runnerFingerprint, options.sendInbound ?? false, Boolean(options.createdOffset), options.unreliableChannel ?? false));
          return;
        }
        const body = await readBody(request);
        if (request.url === '/provision') {
          const parsed = JSON.parse(body) as {fingerprint: string};
          serverState.clientPin = parsed.fingerprint;
          response.writeHead(204).end();
          return;
        }
        if (request.url === '/offer') {
          assert.ok(serverState.clientPin, 'browser certificate pin was not provisioned independently');
          serverState.offer = body;
          writeFileSync(configPath, JSON.stringify({version: 1, name: sessionName, created: created + (options.createdOffset ?? 0), socketPath: proxySocketPath,
            localFingerprint: runnerFingerprint, remoteFingerprint: serverState.clientPin, certificatePath: certPath,
            privateKeyPath: keyPath}));
          runner = spawn(process.execPath, [RUNNER_BUNDLE, '--config', configPath],
            {cwd: ROOT, stdio: ['pipe', 'pipe', 'pipe']});
          CHILDREN.push(runner);
          runner.stderr!.setEncoding('utf8').on('data', chunk => { runnerStderr += chunk; });
          const answerLine = readJsonLine(runner.stdout!);
          runner.stdin!.write(`${JSON.stringify(JSON.parse(body))}\n`);
          const answer = await answerLine;
          serverState.answer = JSON.stringify(answer);
          response.writeHead(200, {'content-type': 'application/json'}).end(serverState.answer);
          return;
        }
        response.writeHead(404).end();
      } catch (error) {
        response.writeHead(400, {'content-type': 'application/json'}).end(JSON.stringify({error: String(error)}));
      }
    });
    await bounded(new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve)), 5_000, 'signaling listen');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    browser = await bounded(chromium.launch(chromiumLaunchOptions(CHROMIUM, ['--no-sandbox'])), 15_000, 'Chromium launch');
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${address.port}/`);
    const result = await bounded(page.evaluate(async () => {
      const state = window as typeof window & {runnerPin: string; sendInbound: boolean; expectNoOutput: boolean; unreliableChannel: boolean; done: Promise<string[]>; messages: string[]; phase: string};
      state.phase = 'browser-certificate';
      const cert = await RTCPeerConnection.generateCertificate({name: 'ECDSA', namedCurve: 'P-256'});
      const pc = new RTCPeerConnection({iceServers: [], certificates: [cert]});
      (state as typeof state & {pc: RTCPeerConnection}).pc = pc;
      const channel = state.unreliableChannel
        ? pc.createDataChannel('terminal-output', {ordered: false, maxRetransmits: 0})
        : pc.createDataChannel('terminal-output');
      state.messages = [];
      state.done = new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('data-channel outcome timeout')), 10_000);
        channel.onclose = () => { clearTimeout(timeout); resolve(state.messages); };
        if (state.expectNoOutput) channel.onopen = () => setTimeout(() => { clearTimeout(timeout); resolve(state.messages); }, 500);
        channel.onmessage = event => {
          state.messages.push(typeof event.data === 'string' ? event.data : new TextDecoder().decode(event.data));
          if (event.data === '{"t":"history_end"}') {
            if (state.sendInbound) channel.send(JSON.stringify({input: 'INPUT_PAYLOAD', resize: {rows: 7, cols: 11}}));
            else { clearTimeout(timeout); resolve(state.messages); }
          }
        };
      });
      const own = cert.getFingerprints().find(item => item.algorithm.toLowerCase() === 'sha-256')!.value;
      state.phase = 'browser-pin-provision';
      await fetch('/provision', {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({fingerprint: own})});
      state.phase = 'create-offer';
      const createdOffer = await pc.createOffer();
      state.phase = 'set-local-description';
      void pc.setLocalDescription(createdOffer).catch(() => {});
      const gatheringDeadline = Date.now() + 10_000;
      while (pc.signalingState !== 'have-local-offer' || pc.iceGatheringState !== 'complete') {
        if (Date.now() >= gatheringDeadline) throw new Error(`local offer timeout: ${pc.signalingState}/${pc.iceGatheringState}`);
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      const offer = pc.localDescription!;
      const offerPin = fingerprint(offer.sdp);
      if (offerPin !== own.toUpperCase()) throw new Error('client pin mismatch before signaling');
      state.phase = 'signaling-offer';
      const response = await fetch('/offer', {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(offer)});
      if (!response.ok) throw new Error(`runner offer failed: ${response.status}`);
      state.phase = 'receive-answer';
      const answer = await response.json() as RTCSessionDescriptionInit;
      const answerPin = fingerprint(answer.sdp!);
      if (answerPin !== state.runnerPin.toUpperCase()) throw new Error('runner pin mismatch before remote description');
      state.phase = 'set-remote-description';
      await pc.setRemoteDescription(answer);
      state.phase = 'datachannel-history';
      return await state.done;
    }), 30_000, 'browser WebRTC and history').catch(async error => {
      const browserPhase = await page.evaluate(() => { const state = window as typeof window & {phase?: string; pc?: RTCPeerConnection}; return `${state.phase ?? 'unknown'} signaling=${state.pc?.signalingState} ice=${state.pc?.iceGatheringState} local=${Boolean(state.pc?.localDescription)}`; }).catch(() => 'page unavailable');
      throw new Error(`${String(error)}; browser phase=${browserPhase}; signaling offer=${Boolean(serverState.offer)} answer=${Boolean(serverState.answer)}; runner stderr=${runnerStderr}; PTY requests=${JSON.stringify(ptyProxy?.requests)}`);
    });
    if (options.unreliableChannel) {
      assert.deepEqual(result, [], 'unreliable channel received output');
      await waitForCondition(() => runnerStderr.includes('data_channel_unreliable'), 3_000, 'unreliable-channel refusal');
    } else if (options.createdOffset) {
      assert.deepEqual(result, [], 'stale incarnation received output');
      await waitForCondition(() => runnerStderr.includes('session_incarnation_unavailable'), 3_000, 'stale incarnation refusal');
      assert.match(runnerStderr, /session_incarnation_unavailable/);
    } else {
      const markerIndex = result.findIndex(message => message.includes(marker));
      const historyEndIndex = result.indexOf('{"t":"history_end"}');
      assert.ok(markerIndex >= 0 && markerIndex < historyEndIndex, 'replay marker did not precede history_end');
      assert.ok(historyEndIndex >= 0, 'history marker missing');
      if (options.sendInbound) {
        assert.ok(!result.some(message => message.includes('INPUT_SEEN_') || message.includes('RESIZE_SEEN')), 'browser payload affected the PTY');
      }
    }
    const expectedObserve = options.unreliableChannel ? [] : [{kind: 'C', payload: JSON.stringify({op: 'observe', name: sessionName,
      created: created + (options.createdOffset ?? 0), replay: 'snapshot'})}];
    assert.deepEqual(ptyProxy.requests, expectedObserve, 'runner sent PTY operations beyond exact read-only observe');
    assert.ok(!serverState.offer?.includes(marker) && !serverState.answer?.includes(marker), 'terminal output entered signaling');
    if (!options.createdOffset && !options.sendInbound && !options.unreliableChannel) assert.equal(runner!.exitCode, null, runnerStderr);
  } finally {
    await browser?.close();
    await bounded(new Promise<void>(resolve => server.close(() => resolve())), 5_000, 'signaling close').catch(() => {});
    if (runner && runner.exitCode === null) runner.kill('SIGKILL');
    await ptyProxy?.close();
    if (host! && host.exitCode === null) host.kill('SIGKILL');
  }
}

async function waitForReplayMarker(socketPath: string, name: string, created: number, marker: string): Promise<void> {
  const deadline = Date.now() + 4_500;
  let lastError = 'no replay response';
  while (Date.now() < deadline) {
    const socket = net.createConnection(socketPath);
    try {
      await new Promise<void>((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); });
      const frames = socketFrameQueue(socket);
      const request = Buffer.from(JSON.stringify({op: 'observe', name, created, replay: 'snapshot'}));
      const header = Buffer.alloc(5); header[0] = 67; header.writeUInt32BE(request.length, 1);
      socket.write(Buffer.concat([header, request]));
      const control = await frames.next();
      if (control.kind !== 'C') throw new Error('observe control frame missing');
      const response = JSON.parse(control.payload.toString('utf8')) as {ok: boolean; created: number; replay_bytes: number};
      lastError = `observe ok=${response.ok} created=${response.created} replay_bytes=${response.replay_bytes}`;
      if (response.ok && response.created === created && response.replay_bytes > 0) {
        const replay = await bounded(frames.next(), 250, "replay frame");
        if (replay.kind === 'D' && replay.payload.toString('utf8').includes(marker)) return;
      }
    } catch (error) { lastError = String(error); /* Retry while the session's first output is being captured. */ }
    finally { socket.destroy(); }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`session output marker did not appear in replay: ${lastError}`);
}

function socketFrameQueue(socket: net.Socket) {
  let buffer = Buffer.alloc(0);
  const waiters: Array<{resolve: (frame: {kind: string; payload: Buffer}) => void; reject: (error: Error) => void}> = [];
  const drain = () => {
    while (waiters.length && buffer.length >= 5) {
      const length = buffer.readUInt32BE(1);
      if (buffer.length < 5 + length) return;
      const frame = {kind: buffer.toString('latin1', 0, 1), payload: buffer.subarray(5, 5 + length)};
      buffer = buffer.subarray(5 + length);
      waiters.shift()!.resolve(frame);
    }
  };
  socket.on('data', chunk => { buffer = Buffer.concat([buffer, chunk]); drain(); });
  socket.on('error', error => { for (const waiter of waiters.splice(0)) waiter.reject(error); });
  return {next: () => new Promise<{kind: string; payload: Buffer}>((resolve, reject) => { waiters.push({resolve, reject}); drain(); })};
}

async function waitForCondition(predicate: () => boolean, ms: number, label: string): Promise<void> {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`${label} timed out`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

async function rejectsBadFingerprints(): Promise<void> {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mesh-runner-pins-'));
  SCRATCH.push(dir);
  const generated = await import('werift').then(module => module.createSelfSignedCertificate({
    hash: HashAlgorithm.sha256_4, signature: SignatureAlgorithm.ecdsa_3,
  }, NamedCurveAlgorithm.secp256r1_23));
  const cert = new RTCCertificate(generated.keyPem, generated.certPem, generated.signatureHash);
  const localPin = cert.getFingerprints().find(item => item.algorithm.toLowerCase() === 'sha-256')!.value;
  const configPath = path.join(dir, 'config.json');
  writeFileSync(path.join(dir, 'runner.crt.pem'), generated.certPem, {mode: 0o600});
  writeFileSync(path.join(dir, 'runner.key.pem'), generated.keyPem, {mode: 0o600});
  writeFileSync(configPath, JSON.stringify({version: 1, name: 'fingerprint-test', created: 1,
    socketPath: path.join(dir, 'no-pty-socket'), localFingerprint: localPin,
    remoteFingerprint: '11:'.repeat(31) + '11', certificatePath: 'runner.crt.pem', privateKeyPath: 'runner.key.pem'}));
  const pinA = '22:'.repeat(31) + '22';
  const pinB = '33:'.repeat(31) + '33';
  const cases = [
    {name: 'wrong', sdp: `v=0\r\na=fingerprint:sha-256 ${pinA}\r\n`, error: 'remote_fingerprint_mismatch'},
    {name: 'missing', sdp: 'v=0\r\n', error: 'sdp_fingerprint_missing'},
    {name: 'conflicting', sdp: `v=0\r\na=fingerprint:sha-256 ${pinA}\r\na=fingerprint:sha-256 ${pinB}\r\n`, error: 'sdp_fingerprint_conflict'},
  ];
  for (const item of cases) {
    const child = spawn(process.execPath, [RUNNER_BUNDLE, '--config', configPath], {cwd: ROOT, stdio: ['pipe', 'pipe', 'pipe']});
    CHILDREN.push(child);
    let stdout = '';
    let stderr = '';
    child.stdout!.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr!.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.stdin!.end(`${JSON.stringify({type: 'offer', sdp: item.sdp})}\n`);
    const result = await bounded(new Promise<{code: number | null; signal: NodeJS.Signals | null}>(resolve => {
      child.once('close', (code, signal) => resolve({code, signal}));
    }), 5_000, `${item.name} fingerprint rejection`);
    assert.equal(result.code, 1, `${item.name}: ${stderr}`);
    assert.equal(stdout, '', `${item.name} fingerprint unexpectedly received an SDP answer`);
    assert.match(stderr, new RegExp(item.error));
  }
}

function browserPage(runnerPin: string, sendInbound: boolean, expectNoOutput: boolean, unreliableChannel: boolean): string {
  return `<!doctype html><script>window.runnerPin=${JSON.stringify(runnerPin)};window.sendInbound=${JSON.stringify(sendInbound)};window.expectNoOutput=${JSON.stringify(expectNoOutput)};window.unreliableChannel=${JSON.stringify(unreliableChannel)};function fingerprint(sdp){const rows=sdp.split(/\\r?\\n/).filter(x=>x.toLowerCase().startsWith('a=fingerprint:'));if(!rows.length)throw Error('missing fingerprint');const all=rows.map(x=>x.slice(x.indexOf(':')+1).trim().split(/\\s+/,2));if(all.some(([a])=>a.toLowerCase()!=='sha-256')||new Set(all.map(([,v])=>v.toUpperCase())).size!==1)throw Error('bad fingerprint');return all[0][1].toUpperCase();}</script>`;
}
function startPtyProxy(targetPath: string, listenPath: string) {
  const requests: Array<{kind: string; payload: string}> = [];
  const server = net.createServer(client => {
    const upstream = net.createConnection(targetPath);
    let buffer = Buffer.alloc(0);
    client.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 5) {
        const length = buffer.readUInt32BE(1);
        if (buffer.length < 5 + length) break;
        const kind = buffer.toString('latin1', 0, 1);
        const payload = buffer.subarray(5, 5 + length);
        requests.push({kind, payload: payload.toString('utf8')});
        buffer = buffer.subarray(5 + length);
      }
      upstream.write(chunk);
    });
    upstream.on('data', chunk => client.write(chunk));
    client.on('error', () => upstream.destroy());
    upstream.on('error', () => client.destroy());
    client.on('close', () => upstream.destroy());
    upstream.on('close', () => client.destroy());
  });
  return {
    requests,
    listen: () => new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(listenPath, () => { server.removeListener('error', reject); resolve(); });
    }),
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  };
}

async function waitForSocket(socketPath: string, child: ChildProcess): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (child.exitCode !== null) throw new Error(`PTY host exited: ${child.exitCode}`);
    try { await new Promise<void>((resolve, reject) => { const socket = net.createConnection(socketPath); socket.once('connect', () => { socket.destroy(); resolve(); }); socket.once('error', reject); }); return; }
    catch { await new Promise(resolve => setTimeout(resolve, 50)); }
  }
  throw new Error('PTY host socket timeout');
}
async function ptyRequest(socketPath: string, value: object): Promise<unknown> {
  return await new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath); let input = Buffer.alloc(0);
    socket.once('connect', () => { const payload = Buffer.from(JSON.stringify(value)); const head = Buffer.alloc(5); head[0] = 67; head.writeUInt32BE(payload.length, 1); socket.write(Buffer.concat([head, payload])); });
    socket.on('data', chunk => { input = Buffer.concat([input, chunk]); if (input.length >= 5 && input.length >= 5 + input.readUInt32BE(1)) { const length = input.readUInt32BE(1); socket.destroy(); try { resolve(JSON.parse(input.subarray(5, 5 + length).toString())); } catch (error) { reject(error); } } });
    socket.once('error', reject);
  });
}
async function waitForSession(socketPath: string, name: string): Promise<{name: string; created: number}> {
  for (let attempt = 0; attempt < 100; attempt++) { const sessions = await ptyRequest(socketPath, {op: 'list'}) as Array<{name: string; created: number}>; const found = sessions.find(item => item.name === name); if (found) return found; await new Promise(resolve => setTimeout(resolve, 50)); }
  throw new Error('PTY session timeout');
}
async function readJsonLine(stream: NodeJS.ReadableStream): Promise<RTCSessionDescriptionInit> {
  let data = ''; for await (const chunk of stream) { data += String(chunk); const newline = data.indexOf('\n'); if (newline >= 0) return JSON.parse(data.slice(0, newline)) as RTCSessionDescriptionInit; }
  throw new Error('runner exited before answer');
}
async function readBody(request: import('node:http').IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []; let size = 0; for await (const chunk of request) { const bytes = Buffer.from(chunk); size += bytes.length; if (size > 256 * 1024) throw new Error('signaling body too large'); chunks.push(bytes); } return Buffer.concat(chunks).toString('utf8');
}
function fingerprint(sdp: string): string {
  const rows = sdp.split(/\r?\n/).filter(row => row.toLowerCase().startsWith('a=fingerprint:'));
  assert.ok(rows.length);
  const values = rows.map(row => row.slice(row.indexOf(':') + 1).trim().split(/\s+/, 2));
  assert.ok(values.every(([algorithm, value]) => algorithm?.toLowerCase() === 'sha-256' && value));
  assert.equal(new Set(values.map(([, value]) => value!.toUpperCase())).size, 1);
  return values[0]![1]!.toUpperCase();
}

function bounded<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms);
    promise.then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
  });
}
