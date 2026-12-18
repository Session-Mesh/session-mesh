// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Output streams of the local session extension (docs/local-extension.md), end to end: mesh-web with
// MESH_LOCAL_EXTENSION=1 in front of the real native PTY host (MESH_PTYHOST_CMD). A client pairs through the page's
// routes, is granted an incarnation, and reads its output through the host's `observe`. Each session runs a small
// bash program that prints a history line, then prints what the test writes to its FIFO, floods on request, or exits.
// Covered: replay only with the `replay` right and before live output, contiguous `seq`, cancel ordering, revocation
// with nothing of the session after the route's 2xx, unpairing and logout of every device, a slow consumer cut while
// another connection of the same client gets every byte, the session's exit, the PTY host's death, the web server's
// stop, the host's observer released within a second of a disconnect, and the four stream examples of
// docs/local-extension/vectors-v1.jsonl replayed against the real host.
import assert from 'node:assert/strict';
import {type ChildProcess, execFileSync, spawn} from 'node:child_process';
import {createHmac, randomBytes} from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import {nativePtyhost} from './helpers/native-ptyhost.ts';
import {removeScratch, REPO, type Scratch, scratchHome} from './mesh-server-lib.ts';
import {request as hostRequest, waitFor} from './ptyhost-wire-lib.ts';
import {type Front, sleep, startFront} from './web-front-lib.ts';

type Credential = {client_id: string; secret: string};
type Lab = Scratch & {runtime: string; token: string; cookie: string; socket: string; hostSocket: string;
  host: ChildProcess; front: Front; env: NodeJS.ProcessEnv; credential: Credential};
type Session = {name: string; created: number; fifo: string};
type Frame = any;

const PROGRAM = `#!/bin/bash
exec 3<>"$1"
printf 'history-%s\\n' "$2"
: > "$1.ready"
while IFS= read -r line <&3; do
  case "$line" in
    flood:*) left="\${line#flood:}"
      # in pieces of 16 KiB, 10 ms apart: a reading client keeps up
      while [ "\$left" -gt 0 ]; do
        n=\$(( left < 16384 ? left : 16384 )); head -c "\$n" /dev/zero | tr '\\0' 'f'; left=\$(( left - n )); sleep 0.01
      done
      printf '\\nflood-done\\n' ;;
    exit) exit 7 ;;
    *) printf '%s\\n' "$line" ;;
  esac
done
`;

function call(lab: Lab, method: string, route: string, body?: unknown, headers: Record<string, string> = {}):
  Promise<{status: number; body: string}> {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const request = http.request({host: '127.0.0.1', port: lab.port, method, path: route, headers: {
      Host: `127.0.0.1:${lab.port}`,
      ...(data ? {'Content-Type': 'application/json', 'Content-Length': String(data.length)} : {}),
      ...headers,
    }}, response => {
      let text = '';
      response.on('data', chunk => { text += chunk; });
      response.on('end', () => resolve({status: response.statusCode!, body: text}));
    });
    request.on('error', reject);
    request.end(data);
  });
}

const page = (lab: Lab, method: string, route: string, body?: unknown) =>
  call(lab, method, route, body, {Cookie: lab.cookie, Origin: `http://127.0.0.1:${lab.port}`});

/** A JSON-lines client of the extension socket; `pause` stops reading (the kernel's buffers then fill). */
class Client {
  private buffer = '';
  private frames: Frame[] = [];
  private waiting: ((frame: Frame) => void) | undefined;
  closed = false;
  readonly socket: net.Socket;
  private constructor(socket: net.Socket) {
    this.socket = socket;
    socket.setEncoding('utf8');
    socket.on('data', chunk => {
      this.buffer += chunk;
      for (let at = this.buffer.indexOf('\n'); at >= 0; at = this.buffer.indexOf('\n')) {
        const frame = JSON.parse(this.buffer.slice(0, at));
        this.buffer = this.buffer.slice(at + 1);
        if (this.waiting) { const w = this.waiting; this.waiting = undefined; w(frame); } else this.frames.push(frame);
      }
    });
    socket.on('close', () => {
      this.closed = true;
      if (this.waiting) { const w = this.waiting; this.waiting = undefined; w(null); }
    });
    socket.on('error', () => undefined);
  }
  static connect(file: string): Promise<Client> {
    return new Promise((resolve, reject) => {
      const socket = net.connect(file, () => resolve(new Client(socket)));
      socket.once('error', reject);
    });
  }
  send(frame: unknown): void { this.socket.write(JSON.stringify(frame) + '\n'); }
  next(ms = 10_000): Promise<Frame> {
    if (this.frames.length) return Promise.resolve(this.frames.shift());
    if (this.closed) return Promise.resolve(null);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.waiting = undefined; reject(new Error('no frame')); }, ms);
      this.waiting = frame => { clearTimeout(timer); resolve(frame); };
    });
  }
  /** Frames already received, without waiting. */
  pending(): Frame[] { return this.frames.splice(0); }
  pause(): void { this.socket.pause(); }
  resume(): void { this.socket.resume(); }
  close(): void { this.socket.destroy(); }
}

type Chunk = {seq: number; replay: boolean; data: Buffer};
type Stream = {chunks: Chunk[]; final: Frame | null};

/** The frames of stream `req` up to its final frame (null: the connection closed first). Frames of other requests go
 * to `others`. */
async function collect(client: Client, req: number, others: Frame[] = [], ms = 20_000): Promise<Stream> {
  const chunks: Chunk[] = [];
  for (;;) {
    const frame = await client.next(ms);
    if (frame === null) return {chunks, final: null};
    if (frame.req !== req) { others.push(frame); continue; }
    if (frame.event === 'output.data') {
      chunks.push({seq: frame.seq, replay: frame.replay, data: Buffer.from(frame.data, 'base64')});
      continue;
    }
    return {chunks, final: frame};
  }
}

/** Contiguous seq from 0, every chunk 1 to 32 KiB, replay chunks before live ones. */
function checkOrder(chunks: Chunk[], first = 0): void {
  let live = false;
  chunks.forEach((chunk, index) => {
    assert.equal(chunk.seq, first + index, 'seq has no gap');
    assert.ok(chunk.data.length >= 1 && chunk.data.length <= 32 * 1024, `a chunk of ${chunk.data.length} bytes`);
    if (chunk.replay) assert.equal(live, false, 'a replay chunk after live output');
    else live = true;
  });
}

const text = (chunks: Chunk[]): string => Buffer.concat(chunks.map(chunk => chunk.data)).toString('latin1');

async function waitHost(socket: string): Promise<void> {
  await waitFor('ptyhost answering', 10_000, async () => {
    if (!fs.existsSync(socket)) return false;
    try { await hostRequest(socket, {op: 'list'}); return true; } catch { return false; }
  });
}

function startHost(lab: Pick<Lab, 'home' | 'runtime' | 'env'>): ChildProcess {
  const [command, ...args] = nativePtyhost();
  return spawn(command!, args, {cwd: REPO, stdio: 'ignore',
    env: {PATH: lab.env.PATH, HOME: lab.home, XDG_RUNTIME_DIR: lab.runtime, LANG: 'C', SHELL: '/bin/bash'}});
}

async function pair(lab: Omit<Lab, 'credential'>): Promise<Credential> {
  // bind creates the path before listen can accept a connection. Only wait
  // for the initial connection, before sending any protocol message.
  let connected: Client | undefined;
  await waitFor('the extension listener', 30_000, async () => {
    try {
      connected = await Client.connect(lab.socket);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ECONNREFUSED') return false;
      throw error;
    }
  });
  const client = connected!;
  client.send({v: 1, req: 1, op: 'hello', versions: [1], client: 'stream test'});
  await client.next();
  client.send({v: 1, req: 2, op: 'pair.request', label: 'stream test'});
  const pending = await client.next();
  assert.equal((await page(lab as Lab, 'POST', '/api/local-clients/pairing', {code: pending.code, approve: true})).status, 200);
  const paired = await client.next();
  client.close();
  return paired.credential as Credential;
}

async function withLab(fn: (lab: Lab) => Promise<void>): Promise<void> {
  const where = await scratchHome('lxs-');
  const runtime = where.env.XDG_RUNTIME_DIR!;
  fs.mkdirSync(path.join(runtime, 'session-mesh'), {recursive: true, mode: 0o700});
  fs.mkdirSync(where.confDir, {recursive: true, mode: 0o700});
  const token = randomBytes(32).toString('hex');
  fs.writeFileSync(path.join(where.confDir, 'token'), token + '\n', {mode: 0o600});
  fs.writeFileSync(path.join(where.confDir, 'cookie-generation'), '0\n', {mode: 0o600});
  const cookie = `mesh_auth=${createHmac('sha256', token).update('session-mesh').digest('hex')}`;
  const env = {...where.env, MESH_LOCAL_EXTENSION: '1'};
  const partial = {...where, runtime, token, cookie, env,
    socket: path.join(runtime, 'session-mesh', `extension-${where.port}.sock`),
    hostSocket: path.join(runtime, 'session-mesh', 'ptyhost.sock')};
  const host = startHost(partial);
  let front: Front | undefined;
  try {
    await waitHost(partial.hostSocket);
    front = await startFront(env, where.port);
    const credential = await pair({...partial, host, front});
    await fn({...partial, host, front, credential});
  } catch (error) {
    if (front) console.log(`mesh-web output:\n${front.output()}`);
    throw error;
  } finally {
    if (front) await front.stop();
    if (host.exitCode === null && host.signalCode === null) {
      const gone = new Promise(resolve => host.once('close', resolve));
      host.kill('SIGTERM');
      await gone;
    }
    removeScratch(where.scratch);
  }
}

async function newSession(lab: Lab, name: string): Promise<Session> {
  const program = path.join(lab.scratch, 'program.sh');
  if (!fs.existsSync(program)) fs.writeFileSync(program, PROGRAM, {mode: 0o755});
  const fifo = path.join(lab.scratch, `${name}.fifo`);
  execFileSync('mkfifo', [fifo]);
  const reply = await hostRequest(lab.hostSocket, {op: 'new', name, cwd: lab.home, command: `exec bash ${program} ${fifo} ${name}`});
  assert.deepEqual(reply, {ok: true, name});
  await waitFor(`${name} ready`, 30_000, () => fs.existsSync(`${fifo}.ready`));
  const listed = await hostRequest(lab.hostSocket, {op: 'list'}) as {name: string; created: number}[];
  const created = listed.find(row => row.name === name)!.created;
  return {name, created, fifo};
}

/** Write a line to the session's program. */
function say(session: Session, line: string): void {
  const fd = fs.openSync(session.fifo, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK);
  try { fs.writeSync(fd, line + '\n'); } finally { fs.closeSync(fd); }
}

async function grant(lab: Lab, session: Session, rights: string[]): Promise<number> {
  const reply = await page(lab, 'POST', '/api/local-clients/grant',
    {client_id: lab.credential.client_id, session: {name: session.name, created: session.created}, rights});
  return reply.status;
}

async function viewer(lab: Lab): Promise<Client> {
  const client = await Client.connect(lab.socket);
  client.send({v: 1, req: 1, op: 'hello', versions: [1], client: 'viewer', credential: lab.credential});
  assert.equal((await client.next()).paired, true);
  return client;
}

const open = (client: Client, req: number, session: Session, replay: 'snapshot' | 'none' = 'none') =>
  client.send({v: 1, req, op: 'output.open', session: {name: session.name, created: session.created}, replay});

/** Data frames of `req` until one holds `marker`; data frames of other streams are passed over. */
async function until(client: Client, req: number, marker: string): Promise<Chunk[]> {
  const chunks: Chunk[] = [];
  while (!text(chunks).includes(marker)) {
    const frame = await client.next();
    if (frame?.event === 'output.data' && frame.req !== req) continue;
    assert.ok(frame && frame.req === req && frame.event === 'output.data', `a data frame of ${req}: ${JSON.stringify(frame)}`);
    chunks.push({seq: frame.seq, replay: frame.replay, data: Buffer.from(frame.data, 'base64')});
  }
  return chunks;
}

const LIVE_MS = 30_000;

/** Print `marker` in the session until a live data frame of `req` holds it (the stream may not be admitted yet when
 * it is first printed, or the line may land in its replay: it is printed again every half second); the data frames of
 * `req` up to it. */
async function live(client: Client, req: number, session: Session, marker: string): Promise<Chunk[]> {
  const chunks: Chunk[] = [];
  // bounded: a stream that never delivers it fails the test, which then reaches its cleanup
  const deadline = Date.now() + LIVE_MS;
  say(session, marker);
  for (;;) {
    assert.ok(Date.now() < deadline, `stream ${req}: no live frame with ${marker} within ${LIVE_MS} ms`);
    let frame: Frame;
    try { frame = await client.next(500); } catch { say(session, marker); continue; }
    if (frame?.event === 'output.data' && frame.req !== req) continue;
    assert.ok(frame && frame.req === req && frame.event === 'output.data', `a data frame of ${req}: ${JSON.stringify(frame)}`);
    chunks.push({seq: frame.seq, replay: frame.replay, data: Buffer.from(frame.data, 'base64')});
    if (text(chunks.filter(chunk => !chunk.replay)).includes(marker)) return chunks;
  }
}

test('replay only with its right, before live output; cancel ends the stream first; nothing after a revocation', {timeout: 120_000}, async () => {
  await withLab(async lab => {
    const alpha = await newSession(lab, 'alpha');
    assert.equal(await grant(lab, alpha, ['list', 'output']), 200);
    const client = await viewer(lab);

    open(client, 2, alpha, 'snapshot');
    const refused = await client.next();
    assert.equal(refused.error.code, 'forbidden', 'no history without the replay right');
    assert.equal(refused.error.message, 'replay is not granted for this session');

    // live only: the history line never comes
    open(client, 3, alpha);
    const liveOnly = await live(client, 3, alpha, 'live-one');
    assert.equal(text(liveOnly).includes('history-alpha'), false, 'no history without a snapshot');
    assert.ok(liveOnly.every(chunk => !chunk.replay));
    client.send({v: 1, req: 4, op: 'cancel', target: 3});
    const ended = await collect(client, 3);
    assert.deepEqual(ended.final, {v: 1, req: 3, ok: true, reason: 'cancelled'}, 'the stream ends first');
    assert.deepEqual(await client.next(), {v: 1, req: 4, ok: true}, 'then cancel is answered');

    // with the replay right: the history first
    assert.equal(await grant(lab, alpha, ['list', 'output', 'replay']), 200);
    open(client, 5, alpha, 'snapshot');
    const both = await live(client, 5, alpha, 'live-two');
    checkOrder(both);
    assert.ok(both[0]!.replay, 'a replay chunk first');
    assert.ok(text(both.filter(chunk => chunk.replay)).includes('history-alpha'), 'the history is replayed');
    assert.ok(text(both.filter(chunk => !chunk.replay)).includes('live-two'), 'live output follows');

    // revoked: the stream ends with revoked, and what the session prints after the 2xx never arrives
    assert.equal(await grant(lab, alpha, []), 200);
    say(alpha, 'after-the-revocation');
    await sleep(500);
    const rest = await collect(client, 5);
    assert.equal(rest.final?.error?.code, 'revoked');
    assert.equal(rest.final?.error?.message, 'the grant for this session was revoked');
    assert.equal(text(rest.chunks).includes('after-the-revocation'), false, 'nothing of the session after the 2xx');
    checkOrder([...both, ...rest.chunks]);
    client.send({v: 1, req: 6, op: 'sessions.list'});
    const listed = await client.next();
    assert.deepEqual(listed, {v: 1, req: 6, ok: true, sessions: []}, 'no data frame after the final one');
    client.close();
  });
});

test('a slow consumer loses its stream; the reading connection gets every byte; a reopened snapshot recovers', {timeout: 180_000}, async () => {
  await withLab(async lab => {
    const alpha = await newSession(lab, 'alpha');
    assert.equal(await grant(lab, alpha, ['list', 'output', 'replay']), 200);
    const slow = await viewer(lab);
    const fast = await viewer(lab);
    open(slow, 2, alpha);
    open(fast, 2, alpha);
    const slowSync = await live(slow, 2, alpha, 'sync-slow');
    const fastSync = await live(fast, 2, alpha, 'sync-fast');
    slow.pause();
    const size = 2_000_000;
    say(alpha, `flood:${size}`);
    const got = await until(fast, 2, 'flood-done');
    checkOrder([...fastSync, ...got]);
    assert.equal(text(got).replace('flood-done', '').split('').filter(c => c === 'f').length, size, 'every byte to the reading connection');
    // the host was not held up: it still answers at once
    say(alpha, 'still-here');
    await until(fast, 2, 'still-here');
    slow.resume();
    const cut = await collect(slow, 2);
    checkOrder([...slowSync, ...cut.chunks]);
    assert.equal(cut.final?.error?.code, 'slow_consumer');
    assert.equal(cut.final?.error?.message, 'the stream was not read fast enough');
    assert.ok(text(cut.chunks).length < size, 'the slow connection lost the rest');
    // recovery: a new stream with a snapshot
    open(slow, 3, alpha, 'snapshot');
    const again = await live(slow, 3, alpha, 'recovered');
    checkOrder(again);
    assert.ok(again[0]!.replay);
    slow.close();
    fast.close();
  });
});

test('the session exits, the client unpairs or every device logs out: the right final frame', {timeout: 120_000}, async () => {
  await withLab(async lab => {
    const alpha = await newSession(lab, 'alpha');
    const beta = await newSession(lab, 'beta');
    assert.equal(await grant(lab, alpha, ['list', 'output']), 200);
    assert.equal(await grant(lab, beta, ['list', 'output']), 200);
    const client = await viewer(lab);
    open(client, 2, alpha);
    await live(client, 2, alpha, 'bye');
    say(alpha, 'exit');
    const ended = await collect(client, 2);
    assert.deepEqual(ended.final, {v: 1, req: 2, ok: true, reason: 'ended'});
    client.send({v: 1, req: 3, op: 'sessions.list'});
    assert.deepEqual((await client.next()).sessions.map((row: {name: string}) => row.name), ['beta']);

    open(client, 4, beta);
    await live(client, 4, beta, 'beta-live');
    const out = await call(lab, 'POST', '/api/logout-all', undefined, {Authorization: `Bearer ${lab.token}`});
    assert.equal(out.status, 200, out.body);
    const forgotten = await collect(client, 4);
    assert.equal(forgotten.final?.error?.code, 'revoked', 'a logout of every device revokes');
    assert.equal(await client.next(), null, 'then the connection closes');
  });
  await withLab(async lab => {
    const alpha = await newSession(lab, 'alpha');
    assert.equal(await grant(lab, alpha, ['list', 'output']), 200);
    const client = await viewer(lab);
    open(client, 2, alpha);
    await live(client, 2, alpha, 'sync');
    assert.equal((await page(lab, 'POST', '/api/local-clients/unpair', {client_id: lab.credential.client_id})).status, 200);
    say(alpha, 'after-unpair');
    const gone = await collect(client, 2);
    assert.equal(gone.final?.error?.code, 'revoked', 'unpairing revokes');
    assert.equal(text(gone.chunks).includes('after-unpair'), false);
    assert.equal(await client.next(), null, 'then the connection closes');
  });
});

test('the PTY host dies: unavailable; the web server stops: shutting_down', {timeout: 120_000}, async () => {
  await withLab(async lab => {
    const alpha = await newSession(lab, 'alpha');
    assert.equal(await grant(lab, alpha, ['list', 'output']), 200);
    const client = await viewer(lab);
    open(client, 2, alpha);
    await live(client, 2, alpha, 'up');
    const gone = new Promise(resolve => lab.host.once('close', resolve));
    lab.host.kill('SIGKILL');
    await gone;
    fs.rmSync(lab.hostSocket, {force: true});
    const final = await collect(client, 2);
    assert.equal(final.final?.error?.code, 'unavailable');
    client.close();
  });
  await withLab(async lab => {
    const alpha = await newSession(lab, 'alpha');
    assert.equal(await grant(lab, alpha, ['list', 'output']), 200);
    const client = await viewer(lab);
    open(client, 2, alpha);
    await live(client, 2, alpha, 'sync');
    await lab.front.stop();
    const final = await collect(client, 2);
    assert.equal(final.final?.error?.code, 'shutting_down');
    assert.equal(await client.next(), null);
  });
});

test('a disconnect releases the host\'s observer within one second', {timeout: 60_000}, async t => {
  if (!fs.existsSync('/proc/self/fd')) { t.skip('needs /proc to count the host\'s descriptors'); return; }
  await withLab(async lab => {
    const alpha = await newSession(lab, 'alpha');
    assert.equal(await grant(lab, alpha, ['list', 'output']), 200);
    const descriptors = () => fs.readdirSync(`/proc/${lab.host.pid}/fd`).length;
    const client = await viewer(lab);
    await sleep(300);
    const before = descriptors();
    open(client, 2, alpha);
    open(client, 3, alpha);
    await live(client, 2, alpha, 'observed');
    await waitFor('two observers on the host', 10_000, () => descriptors() >= before + 2);
    client.close();
    const took = await waitFor('observers released', 1000, () => descriptors() <= before);
    assert.ok(took < 1000);
  });
});

// The four examples of docs/local-extension/vectors-v1.jsonl that stream output, against the real host. The terminal
// bytes, the credential and the creation time are generated values (the example's `generated` list): data frames are
// matched by request, replay flag and order, not content; the session prints a line for each live data frame.
test('the stream examples replayed against the real PTY host', {timeout: 240_000}, async () => {
  const vectors = fs.readFileSync(path.join(REPO, 'docs', 'local-extension', 'vectors-v1.jsonl'), 'utf8')
    .split('\n').filter(line => line !== '').map(line => JSON.parse(line));
  const ids = ['stream-cancel', 'revoke-mid-stream', 'slow-consumer', 'session-end'];
  for (const id of ids) {
    const vector = vectors.find(v => v.id === id);
    assert.ok(vector, id);
    await withLab(async lab => {
      const alpha = await newSession(lab, 'alpha');
      const setup = vector.steps[0].action as string;
      const rights = setup.includes('list+output+replay') ? ['list', 'output', 'replay'] : ['list', 'output'];
      assert.equal(await grant(lab, alpha, rights), 200);
      const client = await Client.connect(lab.socket);
      const real = (frame: Frame): Frame => JSON.parse(JSON.stringify(frame)
        .replaceAll('"lx-example-client-01"', JSON.stringify(lab.credential.client_id))
        .replaceAll('"example-secret-from-the-hostxxxxxxxxxxxxxxx"', JSON.stringify(lab.credential.secret))
        .replaceAll('1764950400.25', String(alpha.created)));
      const seen = new Map<number, number>();  // req -> data frames received
      const count = (frame: Frame, replay?: boolean): void => {
        assert.equal(frame?.event, 'output.data', `${id}: ${JSON.stringify(frame)}`);
        if (replay !== undefined) assert.equal(frame.replay, replay, `${id}: replay flag`);
        assert.equal(frame.seq, seen.get(frame.req) ?? 0, `${id}: seq`);
        seen.set(frame.req, (seen.get(frame.req) ?? 0) + 1);
      };
      // the next frame that is not a replay frame of a stream whose replay is still arriving
      let replaying: number | undefined;
      const next = async (ms = 10_000): Promise<Frame> => {
        for (;;) {
          const frame = await client.next(ms);
          if (frame?.event === 'output.data' && frame.replay && frame.req === replaying) { count(frame, true); continue; }
          if (frame?.req === replaying) replaying = undefined;
          return frame;
        }
      };
      let skipping = false;
      let line = 0;
      for (const step of vector.steps.slice(1)) {
        if (step.from === 'client' && step.frame) { client.send(real(step.frame)); await sleep(150); continue; }
        if (step.from === 'client') {  // stops reading while more than 1 MiB is pending
          client.pause();
          // a second connection, reading, tells when the session has printed the whole flood
          const watcher = await viewer(lab);
          open(watcher, 99, alpha);
          await live(watcher, 99, alpha, 'watching');
          say(alpha, 'flood:3000000');
          await until(watcher, 99, 'flood-done');
          watcher.close();
          client.resume();
          skipping = true;
          continue;
        }
        if (step.from === 'operator') { assert.equal(await grant(lab, alpha, []), 200, id); continue; }
        if (step.from === 'host') { if (step.action === 'alpha exits') say(alpha, 'exit'); continue; }
        const expected = real(step.frame);
        if (expected.event === 'output.data' && expected.replay) {
          // the history: one replay frame at least, then any number until live output
          const frame = await next();
          assert.equal(frame.req, expected.req, id);
          count(frame, true);
          replaying = frame.req;
          continue;
        }
        if (expected.event === 'output.data') {
          // a line printed now: the live data frames of that request up to it
          const marker = `vector-line-${++line}`;
          say(alpha, marker);
          let got = '';
          const deadline = Date.now() + LIVE_MS;
          while (!got.includes(marker)) {
            assert.ok(Date.now() < deadline, `${id}: no live frame with ${marker} within ${LIVE_MS} ms`);
            let frame: Frame;
            // the stream may not be admitted yet: the line is printed again
            try { frame = await next(500); } catch { say(alpha, marker); continue; }
            assert.equal(frame.req, expected.req, id);
            count(frame, false);
            got += Buffer.from(frame.data, 'base64').toString('latin1');
          }
          continue;
        }
        let frame = await next();
        while (frame?.event === 'output.data' && (skipping || frame.req === expected.req)) {
          count(frame);
          frame = await next();
        }
        skipping = false;
        assert.deepEqual(frame, expected, id);
      }
      client.close();
    });
  }
});
