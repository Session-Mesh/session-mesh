// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// A side of the web-front tests: the test server with every native group (ocaml/web/lifecycle/test/front_all_web.exe,
// or another native probe given to the side), with its own home, configuration directory and real native PTY host.
import assert from 'node:assert/strict';
import {spawn, type ChildProcess} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {nativePtyhost} from './helpers/native-ptyhost.ts';
import {isBindCollision} from './helpers/bind-retry.ts';
import {freePort, REPO, startupState, type Scratch} from './mesh-server-lib.ts';
import {nativeProbe} from './native-probe.ts';
import {request as hostRequest, waitFor} from './ptyhost-wire-lib.ts';
import {accepts, exchange, parseResponse, sleep, type Parsed} from './web-front-lib.ts';

export const HISTORY = process.env.MESH_MESH_HISTORY_CMD || path.join(REPO, 'ocaml/_build/default/bin/mesh_history_main.exe');
const VOLATILE = new Set(['date', 'connection', 'keep-alive', 'server']);
export const HOST = 'mesh.test';
const FIRST_BYTE_MS = 45000;
const QUIET_MS = 8000;

export type Normal = {status: number; headers: [string, string][]; body: string};
export const normalise = (response: Parsed): Normal => ({
  status: response.status,
  headers: response.headers.filter(([name]) => !VOLATILE.has(name)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  body: response.body.toString('utf8'),
});

export type Snapshot = {live: {name: string}[]; lost: {name: string}[]};

/** One side: its home, its PTY host, its web server (a native probe). */
export class Side {
  readonly label: string;
  readonly where: Scratch;
  token = '';
  host: ChildProcess | null = null;
  server: {stop: () => Promise<void>; kill: () => Promise<void>} | null = null;
  output: () => string = () => '';
  /** The native server's process, while it runs. */
  child: ChildProcess | null = null;
  readonly probe: string;
  /** probe: the native probe the side runs (tests/native-probes.txt). */
  constructor(label: string, where: Scratch, probe = 'MESH_FRONT_ALL_WEB') {
    this.label = label; this.where = where; this.probe = probe;
  }

  get socket(): string { return path.join(this.where.env.XDG_RUNTIME_DIR!, 'session-mesh', 'ptyhost.sock'); }

  /** extra: more environment for the PTY host (its sessions' shells inherit it through clean_env). */
  async startHost(extra: Record<string, string> = {}): Promise<void> {
    fs.rmSync(this.socket, {force: true});
    const [command, ...args] = nativePtyhost();
    const host = this.host = spawn(command!, args, {cwd: this.where.home, stdio: ['ignore', 'ignore', 'pipe'],
      env: {PATH: this.where.env.PATH, HOME: this.where.home, XDG_RUNTIME_DIR: this.where.env.XDG_RUNTIME_DIR,
        LANG: 'C', SHELL: '/bin/sh', ...extra}});
    let errorOutput = '';
    let spawnError = '';
    host.on('error', error => { spawnError = String(error); });
    host.stderr?.on('data', chunk => { errorOutput = (errorOutput + String(chunk)).slice(-4096); });
    try {
      await waitFor(`${this.label}: the PTY host answering`, 10000, async () => {
        if (!fs.existsSync(this.socket)) return false;
        try { await hostRequest(this.socket, {op: 'list'}); return true; } catch { return false; }
      });
    } catch (error) {
      throw new Error(`${error}; host exit=${host.exitCode}, signal=${host.signalCode}; spawn=${spawnError}; stderr=${errorOutput}`);
    }
  }

  async stopHost(): Promise<void> {
    const host = this.host;
    if (!host || host.exitCode !== null || host.signalCode !== null) return;
    const gone = new Promise(resolve => host.once('close', resolve));
    host.kill('SIGKILL');
    await gone;
  }

  /** The processes still running in this side's home: its sessions' shells, agents and their children outlive a
   * killed PTY host and go on writing there (a shell saves its history on the hang-up, an agent that ignores SIGHUP
   * keeps running). Killed until none is left, so that the home and the folders they write in can be removed.
   * Linux only (/proc); elsewhere nothing is done. */
  async endSessions(): Promise<void> {
    if (!fs.existsSync('/proc/self/environ')) return;
    const homes = new Set([`HOME=${this.where.home}`, `HOME=${fs.realpathSync(this.where.home)}`]);
    const running = (): number[] => fs.readdirSync('/proc').filter(entry => /^\d+$/.test(entry)).flatMap(entry => {
      try {
        const stat = fs.readFileSync(`/proc/${entry}/stat`, 'utf8');
        if (stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) === 'Z') return [];
        return fs.readFileSync(`/proc/${entry}/environ`, 'utf8').split('\0').some(v => homes.has(v)) ? [Number(entry)] : [];
      } catch { return []; }   // gone meanwhile, or not ours
    });
    await waitFor(`${this.label}: the processes of the sessions gone`, 30000, () => {
      const left = running();
      for (const pid of left) try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
      return left.length === 0;
    });
  }

  async newSessions(names: string[]): Promise<void> {
    for (const name of names) {
      const reply = await hostRequest(this.socket, {op: 'new', name, cwd: this.where.home, command: null,
        env: {MESH_SESSION: name}, meta: {agent: null, known_agent: null, nonce: `n-${name}`}}) as Record<string, unknown>;
      assert.equal(reply.ok, true, JSON.stringify(reply));
    }
  }

  /** sessiontoken.issue(name, nonce) under this side's master token: ms1.<name>.<nonce>.<HMAC>. */
  sessionToken(name: string, nonce: string): string {
    const key = crypto.createHmac('sha256', this.token).update('session-mesh/session-token/v1').digest();
    return `ms1.${name}.${nonce}.${crypto.createHmac('sha256', key).update(`ms1\0${name}\0${nonce}`).digest('hex')}`;
  }

  /** The PTY host's sessions: name to creation time. */
  async listed(): Promise<Map<string, number>> {
    const listed = await hostRequest(this.socket, {op: 'list'}) as {name: string; created: number}[];
    return new Map(listed.map(item => [item.name, item.created]));
  }

  snapshot(): Snapshot {
    return JSON.parse(fs.readFileSync(path.join(this.where.confDir, 'sessions-snapshot.json'), 'utf8')) as Snapshot;
  }

  /** A fresh master token and cookie generation 0 in the configuration directory, before a native side starts. */
  writeToken(): string {
    this.token = crypto.randomBytes(32).toString('hex');
    fs.mkdirSync(this.where.confDir, {recursive: true, mode: 0o700});
    fs.writeFileSync(path.join(this.where.confDir, 'token'), `${this.token}\n`, {mode: 0o600});
    fs.writeFileSync(path.join(this.where.confDir, 'cookie-generation'), '0\n', {mode: 0o600});
    return this.token;
  }

  async startServer(): Promise<void> { return this.listen(0); }

  /** Only for fixtures that read where.port anew on every request, including after restart. */
  async startServerOnAvailablePort(): Promise<void> { return this.listen(4); }

  private async listen(retries: number): Promise<void> {
    let output = '';
    const child = spawn(nativeProbe(this.probe), [path.join(REPO, 'static')], {env: this.where.env, stdio: ['ignore', 'pipe', 'pipe']});
    child.stdout!.on('data', chunk => { output += chunk; });
    child.stderr!.on('data', chunk => { output += chunk; });
    this.output = () => output;
    this.child = child;
    const stop = async (): Promise<void> => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const closed = new Promise(resolve => child.on('close', resolve));
      child.kill('SIGTERM');
      await closed;
    };
    this.server = {stop, kill: () => killed(child)};
    const start = performance.now();
    let probes = 0;
    for (let attempt = 0; attempt < 400; attempt += 1) {
      if (child.exitCode !== null) break;
      probes++;
      if (output.includes('mesh-web on') && await accepts(this.where.port)) return;
      await sleep(25);
    }
    // Only a failed bind before the startup banner can move a scratch port.
    // Timeouts, signals and errors after startup must still fail the test.
    if (retries > 0 && child.exitCode !== null && child.exitCode !== 0
        && !output.includes('mesh-web on') && isBindCollision(output)) {
      this.where.port = await freePort();
      this.where.env.MESH_PORT = String(this.where.port);
      return this.listen(retries - 1);
    }
    const startup = startupState(child, performance.now() - start, probes);
    const phase = output.includes('mesh-web on') ? 'TCP' : 'startup banner';
    await stop();
    throw new Error(`${this.probe} did not listen:\n${startup}, waiting for ${phase}\n${output}`);
  }

  async stopServer(): Promise<void> { await this.server?.stop(); this.server = null; }

  /** The web server killed (SIGKILL): nothing it was doing gets to finish. */
  async killServer(): Promise<void> { await this.server?.kill(); this.server = null; }

  /** One request on a new connection. A loaded machine may take many seconds to begin an answer (each request of
   * an agent's session lists the sessions), so the first byte gets a generous bound; once begun, an answer ends
   * when the server closes or after QUIET ms of silence. A missing answer says whether the server closed the
   * connection or did not answer in time, which are different failures. */
  async send(raw: Buffer): Promise<Normal> {
    const started = performance.now();
    const {data, closed} = await exchange(this.where.port, raw, {first: FIRST_BYTE_MS, quiet: QUIET_MS});
    if (data.indexOf('\r\n\r\n') < 0) {
      const line = raw.subarray(0, Math.max(0, raw.indexOf('\r\n'))).toString('latin1');
      const waited = Math.round(performance.now() - started);
      throw new Error(closed
        ? `${this.label}: the server closed the connection after ${waited} ms without a complete answer to ${line}: ${JSON.stringify(data.toString('latin1'))}`
        : data.length === 0
          ? `${this.label}: no answer to ${line}: timed out after ${FIRST_BYTE_MS} ms`
          : `${this.label}: an incomplete answer to ${line}: nothing more for ${QUIET_MS} ms: ${JSON.stringify(data.toString('latin1'))}`);
    }
    return normalise(parseResponse(data, raw.subarray(0, 5).toString('latin1') === 'HEAD '));
  }
}

async function killed(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const closed = new Promise(resolve => child.once('close', resolve));
  child.kill('SIGKILL');
  await closed;
}

export function http(method: string, target: string, token: string, body?: string | Buffer): Buffer {
  const payload = body === undefined ? Buffer.alloc(0) : Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
  const head = `${method} ${target} HTTP/1.1\r\nHost: ${HOST}\r\nAuthorization: Bearer ${token}\r\n` +
    `Content-Type: application/json\r\nContent-Length: ${payload.length}\r\nConnection: close\r\n\r\n`;
  return Buffer.concat([Buffer.from(head, 'latin1'), payload]);
}

