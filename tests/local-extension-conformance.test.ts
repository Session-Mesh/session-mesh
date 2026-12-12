// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Every example of docs/local-extension/vectors-v1.jsonl, played by the conformance client
// (tools/local-extension-conformance.ts) against mesh-web with MESH_LOCAL_EXTENSION=1 in front of the native PTY host
// (MESH_PTYHOST_CMD), each in a lab of its own: a temporary home, configuration and runtime directory, and a free port.
// This file is the client's driver: it starts the sessions, answers in the page's place through the cookie-only routes,
// and restarts the web server. Each session runs a small bash program that prints what the test writes to its FIFO,
// floods or exits on request, and records in a log any line typed into its terminal and any size change, so that
// "the PTY host received no input and no resize" is observed, not assumed. The pairing example waits out the real
// 120 s expiry; it runs beside the others.
import assert from 'node:assert/strict';
import {type ChildProcess, execFileSync, spawn} from 'node:child_process';
import {createHmac, randomBytes} from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {type Credential, Connection, type Driver, type Frame, play, readVectors, type Rights, type Setup, setupOf, type Vector}
  from '../tools/local-extension-conformance.ts';
import {nativePtyhost} from './helpers/native-ptyhost.ts';
import {removeScratch, REPO, type Scratch, scratchHome} from './mesh-server-lib.ts';
import {request as hostRequest, waitFor} from './ptyhost-wire-lib.ts';
import {type Front, startFront} from './web-front-lib.ts';

const VECTORS = path.join(REPO, 'docs', 'local-extension', 'vectors-v1.jsonl');
const PAIRING_SECONDS = 120;

const PROGRAM = `#!/bin/bash
exec 3<>"$1"
trap 'printf "resized\\n" >> "$3"' WINCH
printf 'history-%s\\n' "$2"
# typed input is read by a job of its own, so that the loop below waits on the FIFO alone; its timeout is a whole
# second because the bash 3.2 of macOS refuses a fractional one, and only bounds how late a resize is logged
exec 4<&0
while IFS= read -r typed; do printf 'input:%s\\n' "$typed" >> "$3"; done <&4 &
reader=$!
: > "$1.ready"
while :; do
  if IFS= read -r -t 1 line <&3; then
    case "$line" in
      flood:*) left="\${line#flood:}"
        while [ "\$left" -gt 0 ]; do
          n=\$(( left < 16384 ? left : 16384 )); head -c "\$n" /dev/zero | tr '\\0' 'f'; left=\$(( left - n )); sleep 0.01
        done
        printf '\\nflood-done\\n' ;;
      exit) kill "\$reader" 2>/dev/null; exit 7 ;;
      probe:*) printf '%s\\n' "$line" >> "$3" ;;
      *) printf '%s\\n' "$line" ;;
    esac
  fi
done
`;

type Session = {name: string; created: number; fifo: string; log: string};

class Lab implements Driver {
  readonly pairingSeconds = PAIRING_SECONDS;
  readonly socket: string;
  private readonly hostSocket: string;
  private readonly cookie: string;
  private readonly env: NodeJS.ProcessEnv;
  private front: Front | undefined;
  private host: ChildProcess | undefined;
  private paired: Credential | undefined;
  private readonly sessions = new Map<string, Session>();
  private incarnations = 0;
  private probes = 0;
  private held = false;
  private readonly fences = new Map<string, string>();

  private readonly where: Scratch;
  private readonly runtime: string;

  private constructor(where: Scratch, runtime: string, token: string) {
    this.where = where;
    this.runtime = runtime;
    this.cookie = `mesh_auth=${createHmac('sha256', token).update('session-mesh').digest('hex')}`;
    this.env = {...where.env, MESH_LOCAL_EXTENSION: '1'};
    this.socket = path.join(runtime, 'session-mesh', `extension-${where.port}.sock`);
    this.hostSocket = path.join(runtime, 'session-mesh', 'ptyhost.sock');
  }

  static async open(): Promise<Lab> {
    const where = await scratchHome('lxc-');
    const runtime = where.env.XDG_RUNTIME_DIR!;
    fs.mkdirSync(path.join(runtime, 'session-mesh'), {recursive: true, mode: 0o700});
    fs.mkdirSync(where.confDir, {recursive: true, mode: 0o700});
    const token = randomBytes(32).toString('hex');
    fs.writeFileSync(path.join(where.confDir, 'token'), token + '\n', {mode: 0o600});
    fs.writeFileSync(path.join(where.confDir, 'cookie-generation'), '0\n', {mode: 0o600});
    const lab = new Lab(where, runtime, token);
    try {
      await lab.startHost();
      await lab.startFront();
    } catch (error) {
      await lab.close();
      throw error;
    }
    return lab;
  }

  private async startHost(): Promise<void> {
    const [command, ...args] = nativePtyhost();
    this.host = spawn(command!, args, {cwd: REPO, stdio: 'ignore',
      env: {PATH: this.env.PATH, HOME: this.where.home, XDG_RUNTIME_DIR: this.runtime, LANG: 'C', SHELL: '/bin/bash'}});
    await waitFor('ptyhost answering', 15_000, async () => {
      if (!fs.existsSync(this.hostSocket)) return false;
      try { await hostRequest(this.hostSocket, {op: 'list'}); return true; } catch { return false; }
    });
  }

  private async startFront(): Promise<void> {
    this.front = await startFront(this.env, this.where.port);
    await waitFor('the extension socket accepting connections', 30_000, async () => {
      if (this.front!.child.exitCode !== null || this.front!.child.signalCode !== null) {
        throw new Error(`mesh-web exited before the extension socket accepted connections:\n${this.front!.output()}`);
      }
      if (!fs.existsSync(this.socket)) return false;
      try {
        const client = await Connection.open(this.socket);
        client.close();
        return true;
      } catch {
        return false;
      }
    });
  }

  output(): string { return this.front?.output() ?? ''; }

  async close(): Promise<void> {
    if (this.front) await this.front.stop();
    const host = this.host;
    if (host && host.exitCode === null && host.signalCode === null) {
      const gone = new Promise(resolve => host.once('close', resolve));
      if (this.held) host.kill('SIGCONT');
      host.kill('SIGTERM');
      await gone;
    }
    removeScratch(this.where.scratch);
  }

  /** A request of the page: the login cookie, from the page's origin. */
  private page(route: string, body: unknown): Promise<{status: number; body: string}> {
    return new Promise((resolve, reject) => {
      const data = Buffer.from(JSON.stringify(body));
      const request = http.request({host: '127.0.0.1', port: this.where.port, method: 'POST', path: route, headers: {
        Host: `127.0.0.1:${this.where.port}`, 'Content-Type': 'application/json', 'Content-Length': String(data.length),
        Cookie: this.cookie, Origin: `http://127.0.0.1:${this.where.port}`,
      }}, response => {
        let text = '';
        response.on('data', chunk => { text += chunk; });
        response.on('end', () => resolve({status: response.statusCode!, body: text}));
      });
      request.on('error', reject);
      request.end(data);
    });
  }

  private async newSession(name: string): Promise<Session> {
    const program = path.join(this.where.scratch, 'program.sh');
    if (!fs.existsSync(program)) fs.writeFileSync(program, PROGRAM, {mode: 0o755});
    const base = path.join(this.where.scratch, `${name}-${++this.incarnations}`);
    const fifo = `${base}.fifo`;
    const log = `${base}.log`;
    execFileSync('mkfifo', [fifo]);
    fs.writeFileSync(log, '');
    const reply = await hostRequest(this.hostSocket, {op: 'new', name, cwd: this.where.home,
      command: `exec bash ${program} ${fifo} ${name} ${log}`, meta: {known_agent: 'claude'}});
    assert.deepEqual(reply, {ok: true, name});
    await waitFor(`${name} ready`, 30_000, () => fs.existsSync(`${fifo}.ready`));
    const listed = await hostRequest(this.hostSocket, {op: 'list'}) as {name: string; created: number}[];
    const session = {name, created: listed.find(row => row.name === name)!.created, fifo, log};
    this.sessions.set(name, session);
    return session;
  }

  private say(name: string, line: string): void {
    const session = this.sessions.get(name);
    assert.ok(session, `no session ${name}`);
    const fd = fs.openSync(session.fifo, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK);
    try { fs.writeSync(fd, line + '\n'); } finally { fs.closeSync(fd); }
  }

  private async grant(name: string, rights: readonly string[]): Promise<void> {
    const session = this.sessions.get(name)!;
    const reply = await this.page('/api/local-clients/grant',
      {client_id: this.credential().client_id, session: {name, created: session.created}, rights});
    assert.equal(reply.status, 200, `grant ${name} ${rights.join('+')}: ${reply.body}`);
  }

  private async pair(): Promise<Credential> {
    const client = await Connection.open(this.socket);
    try {
      client.send({v: 1, req: 1, op: 'hello', versions: [1], client: 'conformance'});
      assert.equal((await client.next(10_000))?.paired, false);
      client.send({v: 1, req: 2, op: 'pair.request', label: 'conformance'});
      const pending = await client.next(10_000);
      assert.equal(pending?.event, 'pair.pending');
      await this.decide(String(pending!.code), true);
      const paired = await client.next(10_000);
      return paired!.credential as Credential;
    } finally {
      client.close();
    }
  }

  async prepare(setup: Setup): Promise<void> {
    this.paired = await this.pair();
    for (const name of setup.sessions) await this.newSession(name);
    for (const [name, rights] of setup.grants) await this.grant(name, rights);
    if (!setup.restart) return;
    await this.front!.stop();
    this.front = undefined;
    for (const name of setup.sessions) {
      const old = this.sessions.get(name)!;
      this.say(name, 'exit');
      await waitFor(`${name} gone`, 15_000, async () =>
        !(await hostRequest(this.hostSocket, {op: 'list'}) as {name: string}[]).some(row => row.name === name));
      const fresh = await this.newSession(name);
      assert.notEqual(fresh.created, old.created);
    }
    await this.startFront();
  }

  credential(): Credential {
    assert.ok(this.paired, 'not paired yet');
    return this.paired;
  }

  created(name: string): number | undefined { return this.sessions.get(name)?.created; }

  print(name: string, line: string): void { this.say(name, line); }

  exit(name: string): void { this.say(name, 'exit'); }

  async decide(code: string, approve: boolean): Promise<void> {
    const reply = await this.page('/api/local-clients/pairing', {code, approve});
    assert.equal(reply.status, 200, `pairing ${code}: ${reply.body}`);
  }

  async revoke(name: string): Promise<void> { await this.grant(name, []); }

  async overflow(name: string): Promise<void> {
    // a second connection of the same client, reading, tells when the session has printed the whole flood
    const watcher = await Connection.open(this.socket);
    try {
      watcher.send({v: 1, req: 1, op: 'hello', versions: [1], client: 'watcher', credential: this.credential()});
      assert.equal((await watcher.next(10_000))?.paired, true);
      const session = this.sessions.get(name)!;
      watcher.send({v: 1, req: 2, op: 'output.open', session: {name, created: session.created}, replay: 'none'});
      await this.until(watcher, name, 'watching', true);
      this.say(name, 'flood:3000000');
      await this.until(watcher, name, 'flood-done', false);
    } finally {
      watcher.close();
    }
  }

  /** Read `client`'s stream until its output holds `marker`; with `repeat`, the session prints it every half second
   * (the stream may not be admitted yet). */
  private async until(client: Connection, name: string, marker: string, repeat: boolean): Promise<void> {
    let got = '';
    const deadline = Date.now() + 30_000;
    if (repeat) this.say(name, marker);
    while (!got.includes(marker)) {
      assert.ok(Date.now() < deadline, `${name}: ${marker} not read within 30 s`);
      let frame: Frame | null;
      try { frame = await client.next(repeat ? 500 : 20_000); } catch (error) {
        if (!repeat) throw error;
        this.say(name, marker);
        continue;
      }
      assert.equal(frame?.event, 'output.data', JSON.stringify(frame));
      got = (got + Buffer.from(String(frame!.data), 'base64').toString('latin1')).slice(-4096);
    }
  }

  /** SIGSTOP: the host reads nothing until `release`; mesh-web's requests to it wait. */
  async hold(): Promise<void> {
    assert.ok(this.host?.kill('SIGSTOP'), 'the PTY host could not be stopped');
    this.held = true;
  }

  /** SIGCONT, after a moment for mesh-web to read the requests the client sent while the host was held. */
  async release(): Promise<void> {
    await new Promise(resolve => setTimeout(resolve, 500));
    assert.ok(this.host?.kill('SIGCONT'), 'the PTY host could not be continued');
    this.held = false;
  }

  async untouched(): Promise<void> {
    await new Promise(resolve => setTimeout(resolve, 300));
    for (const [name, session] of this.sessions) {
      const probe = `probe:${++this.probes}`;
      this.say(name, probe);
      await waitFor(`${name} read its probe`, 10_000, () => fs.readFileSync(session.log, 'utf8').includes(probe));
      const log = fs.readFileSync(session.log, 'utf8');
      assert.equal(log, `${probe}\n`, `${name} received no input and no size change`);
    }
  }

  async setRights(name: string, rights: Rights): Promise<void> { await this.grant(name, rights); }

  /** The incarnation of `name` with its creation receipt, which the host's input lease operations need. */
  private async bound(name: string): Promise<{created: number; creation_receipt: string}> {
    const rows = await hostRequest(this.hostSocket, {op: 'list_bound'}) as
      {name: string; created: number; creation_receipt: string}[];
    const row = rows.find(r => r.name === name);
    assert.ok(row, `${name} is not live`);
    return row;
  }

  /** An account switch's fence on the session's input: the PTY host then refuses every writer's input. The extension's
   * writer reports its lease clean right after the host accepted its input; until that report arrives, the host
   * answers input_pending, and the request is made again. */
  async holdInput(name: string): Promise<void> {
    const {created, creation_receipt} = await this.bound(name);
    const fence_id = randomBytes(16).toString('hex');
    await waitFor(`${name}'s input fenced`, 10_000, async () => {
      const reply = await hostRequest(this.hostSocket,
        {op: 'switch_input_acquire', name, created, creation_receipt, fence_id}) as {ok?: boolean; reason?: string};
      if (reply.ok === true) return true;
      assert.equal(reply.reason, 'input_pending', `switch_input_acquire: ${JSON.stringify(reply)}`);
      return false;
    });
    this.fences.set(name, fence_id);
  }

  async releaseInput(name: string): Promise<void> {
    const {created, creation_receipt} = await this.bound(name);
    const fence_id = this.fences.get(name);
    assert.ok(fence_id, `${name}'s input is not held`);
    const reply = await hostRequest(this.hostSocket,
      {op: 'switch_input_release', name, created, creation_receipt, fence_id}) as {ok?: boolean};
    assert.equal(reply.ok, true, `switch_input_release: ${JSON.stringify(reply)}`);
    this.fences.delete(name);
  }

  private typed(name: string): string[] {
    const session = this.sessions.get(name);
    assert.ok(session, `no session ${name}`);
    return fs.readFileSync(session.log, 'utf8').split('\n').filter(line => line.startsWith('input:'));
  }

  async received(name: string, lines: string[]): Promise<void> {
    const expected = lines.map(line => `input:${line}`);
    await waitFor(`${name} read ${lines.join(', ')}`, 10_000, () => this.typed(name).length >= expected.length);
    // a moment for anything else to arrive, which would fail the check
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.deepEqual(this.typed(name), expected, `${name} received exactly these input lines`);
  }

  async resized(name: string): Promise<void> {
    const session = this.sessions.get(name)!;
    await waitFor(`${name} resized`, 10_000, () => fs.readFileSync(session.log, 'utf8').includes('resized\n'));
  }
}

async function run(vector: Vector): Promise<void> {
  const lab = await Lab.open();
  try {
    await play(vector, lab);
  } catch (error) {
    console.log(`${vector.id}: mesh-web output:\n${lab.output()}`);
    throw error;
  } finally {
    await lab.close();
  }
}

test('every conformance example against mesh-web and the native PTY host', {timeout: 600_000, concurrency: 2}, async t => {
  const vectors = readVectors(VECTORS);
  assert.equal(vectors.length, 20);
  assert.equal(new Set(vectors.map(v => v.id)).size, 20);
  // the pairing example waits out the expiry: it runs while the others are played one after another
  const slow = vectors.filter(v => v.steps.some(s => s.action === `${PAIRING_SECONDS} s pass without an answer`));
  assert.deepEqual(slow.map(v => v.id), ['pairing']);
  const pairing = t.test(slow[0]!.id, () => run(slow[0]!));
  for (const vector of vectors.filter(v => !slow.includes(v))) await t.test(vector.id, () => run(vector));
  await pairing;
});

test('the client keeps the digits of a number a double cannot hold', () => {
  const malformed = readVectors(VECTORS).find(v => v.id === 'malformed-fields')!;
  const sent = malformed.steps.filter(s => s.from === 'client' && s.frame).map(s => JSON.stringify(s.frame));
  assert.ok(sent.some(line => line.includes('"created":9007199254740993')), sent.join('\n'));
});

test('the setup each example needs', () => {
  const setups = Object.fromEntries(readVectors(VECTORS).map(v => {
    const s = setupOf(v);
    return [v.id, `${s.sessions.join(',')}|${[...s.grants].map(([n, r]) => `${n}:${r.join('+')}`).join(',')}|${s.restart}|${s.described}`];
  }));
  assert.deepEqual(setups, {
    'hello-list': 'alpha,beta|alpha:list+output|false|true',
    'not-found-forbidden': 'alpha,beta|alpha:list|false|true',
    'replay-not-granted': 'alpha|alpha:list+output|false|true',
    'input-refused': 'alpha||false|false',
    'malformed-fields': '||false|false',
    'stream-cancel': 'alpha|alpha:list+output+replay|false|true',
    'revoke-mid-stream': 'alpha|alpha:list+output|false|true',
    'slow-consumer': 'alpha|alpha:list+output+replay|false|true',
    'session-end': 'alpha|alpha:list+output|false|true',
    'version-mismatch': '||false|false',
    'pairing': '||false|false',
    'restart-credential': 'alpha|alpha:list+output|true|true',
    'admitted-silent': 'alpha|alpha:list+output|false|true',
    'admitted-refused': 'alpha|alpha:list+output|false|true',
    'admitted-replay': 'alpha|alpha:list+output+replay|false|true',
    'admitted-cancel-first': 'alpha|alpha:list+output|false|true',
    'write-refused': 'alpha|alpha:list+output|false|true',
    'write-granted': 'alpha|alpha:list+input+resize|false|true',
    'write-lease-held': 'alpha|alpha:list+input|false|true',
    'write-revoked': 'alpha|alpha:list+output+input|false|true',
  });
});

test('the client fails an example the server does not follow', {timeout: 60_000}, async () => {
  const vector = readVectors(VECTORS).find(v => v.id === 'not-found-forbidden')!;
  // the server answers not_found for beta; an example expecting forbidden must fail
  const altered: Vector = JSON.parse(JSON.stringify(vector).replace('"code":"not_found"', '"code":"forbidden"'));
  await assert.rejects(run(altered), /not-found-forbidden, step 7[\s\S]*code: 'not_found'/);
  // an unknown step outside the protocol fails too, rather than being passed over
  const unknown: Vector = {...vector, steps: [...vector.steps, {from: 'host', action: 'alpha is renamed'}]};
  await assert.rejects(run(unknown), /unknown host step "alpha is renamed"/);
});

test('the client fails a data frame that comes before output.admitted', {timeout: 30_000}, async () => {
  const vector = readVectors(VECTORS).find(v => v.id === 'admitted-replay')!;
  const frames = vector.steps.filter(s => s.from === 'server').map(s => s.frame!);
  const [hello, admitted, history] = frames;
  // a listener that follows the example, except that the history comes before output.admitted
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lxc-script-'));
  const socket = path.join(dir, 'x.sock');
  const server = net.createServer(peer => {
    let buffer = '';
    peer.setEncoding('utf8');
    peer.on('data', (chunk: string) => {
      buffer += chunk;
      for (let at = buffer.indexOf('\n'); at >= 0; at = buffer.indexOf('\n')) {
        const op = (JSON.parse(buffer.slice(0, at)) as Frame).op;
        buffer = buffer.slice(at + 1);
        if (op === 'hello') peer.write(JSON.stringify(hello) + '\n');
        if (op === 'output.open') peer.write(JSON.stringify(history) + '\n' + JSON.stringify(admitted) + '\n');
      }
    });
    peer.on('error', () => undefined);
  });
  await new Promise<void>(resolve => server.listen(socket, resolve));
  const unused = (): never => { throw new Error('not used by this example'); };
  const scripted: Driver = {
    socket, pairingSeconds: PAIRING_SECONDS,
    prepare: async () => undefined,
    credential: () => (vector.steps.find(s => s.frame?.op === 'hello')!.frame!.credential as Credential),
    created: () => undefined,
    print: unused, exit: unused, decide: unused, revoke: unused, overflow: unused, untouched: unused,
    hold: unused, release: unused, received: unused, resized: unused, holdInput: unused, releaseInput: unused,
    setRights: unused,
  };
  try {
    await assert.rejects(play(vector, scripted, 5_000), /admitted-replay, step 5: a data frame before output\.admitted/);
  } finally {
    server.close();
    fs.rmSync(dir, {recursive: true, force: true});
  }
});
