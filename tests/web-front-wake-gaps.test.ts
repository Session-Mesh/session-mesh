// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The agent mail wakes that reach an agent without the PTY host's typed notice, answered by mesh-web's wake owner
// (ocaml/web/mail_wake.ml with claude_poster.ml and codex_wake.ml):
// - a terminal's clean human-input lease release triggers a dispatcher pass (websocket_handler);
// - a typed notice whose turn changed before the PTY host answered has its Enter withdrawn (cancel_submit);
// - a Claude session with Mesh's messaging socket gets one fixed line on it, confirmed by a look at its inbox or
//   left "unconfirmed" (shown to the owner, nothing typed), and nothing while a turn runs; a lost state file puts
//   the live incarnations in doubt after a restart;
// - a Codex session whose conversation is known exactly (Codex in the foreground of a real terminal, holding its
//   rollout open) is woken by `codex queue --thread <uuid>` with MESH_CODEX_QUEUE_WAKE unset (on by default): exit 0 delivers, a
//   failure or a timeout leaves it unconfirmed until the inbox is read.
//
// The server runs on a scripted PTY host, a fake Claude socket and a fake Codex process, and gets a fixed sequence of
// steps. After each step the test waits until it is quiet, then observes: the response, the mailbox, the remembered
// wake lines, the Codex queue state, the notices its PTY host received, the lines its Claude socket received and the
// `codex queue` calls. Each observation must equal the one recorded in tests/fixtures/golden/web-front-wake-gaps.json,
// which holds server.py's. Identifiers are numbered by appearance, dates of the last day replaced by <t> and the
// scratch directory by <scratch>. MESH_WRITE_VECTORS=1 rewrites the file from the server the harness starts.
import assert from 'node:assert/strict';
import {spawn, type ChildProcess} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {isDeepStrictEqual} from 'node:util';
import {GOLDEN_DIR} from './helpers/golden.ts';
import {removeScratch, runServer, scratchHome, stopServer, type Scratch} from './mesh-server-lib.ts';
import {exchange, parseResponse, sleep, type Parsed} from './web-front-lib.ts';

const GOLDEN = path.join(GOLDEN_DIR, 'web-front-wake-gaps.json');
const WRITE = process.env.MESH_WRITE_VECTORS === '1';
const VOLATILE = new Set(['date', 'connection', 'keep-alive', 'server']);
const HOST = 'mesh.test';
const CAPABLE = ['agent_wake_v1', 'human_input_lease_v1'];
const THREAD = '0193a3c4-1b2c-7d3e-8f40-5a6b7c8d9e0f';
const LINUX = process.platform === 'linux';

const nonce = (c: string): string => c.repeat(32);
type Item = Record<string, unknown>;
const item = (name: string, created: number, meta: Record<string, unknown>, extra: Record<string, unknown> = {}): Item =>
  ({name, pid: 4242, cwd: '/tmp', created, activity: created + 1, attached: 0, meta, ...extra});
const BASE: Item[] = [
  item('gem0', 1_700_000_000.5, {nonce: nonce('a'), agent: 'gemini'}),
  item('claude1', 1_700_000_001.25, {nonce: nonce('b'), agent: 'claude'}, {pty_capabilities: CAPABLE}),
  item('race1', 1_700_000_002.5, {nonce: nonce('c'), agent: 'claude'}, {pty_capabilities: CAPABLE}),
  item('lease1', 1_700_000_003.75, {nonce: nonce('d'), agent: 'claude'}, {pty_capabilities: CAPABLE}),
  item('codex1', 1_700_000_004.5, {nonce: nonce('e'), agent: 'codex'}),
];
const NONCES: Record<string, string> = Object.fromEntries(BASE.map(i => [i.name, (i.meta as {nonce: string}).nonce]));
const CREATED: Record<string, number> = Object.fromEntries(BASE.map(i => [i.name, i.created as number]));

function sessionToken(master: string, name: string, n: string): string {
  const key = crypto.createHmac('sha256', master).update('session-mesh/session-token/v1').digest();
  const mac = crypto.createHmac('sha256', key).update(`ms1\0${name}\0${n}`).digest('hex');
  return `ms1.${name}.${n}.${mac}`;
}

function credentials(auth: string, token: string): string {
  if (auth in NONCES) return `Authorization: MeshSession ${sessionToken(token, auth, NONCES[auth]!)}\r\n`;
  if (auth === 'cookie') return `Cookie: mesh_auth=${crypto.createHmac('sha256', token).update('session-mesh').digest('hex')}\r\n`;
  if (auth === 'bearer') return `Authorization: Bearer ${token}\r\n`;
  throw new Error(`unknown auth ${auth}`);
}

type Step = {name: string; auth: string; method?: string; path: string; body?: string; build?: (k: Known) => {path: string; body?: string}};
type Known = {pending?: string; message?: string};

function requestOf(method: string, target: string, auth: string, token: string, body?: string): Buffer {
  const raw = body === undefined ? undefined : Buffer.from(body, 'utf8');
  const head = `${method} ${target} HTTP/1.1\r\nHost: ${HOST}\r\n` + credentials(auth, token) +
    (raw === undefined ? '' : `Content-Type: application/json\r\nContent-Length: ${raw.length}\r\n`) + 'Connection: close\r\n\r\n';
  return Buffer.concat([Buffer.from(head, 'latin1'), raw ?? Buffer.alloc(0)]);
}

const frame = (kind: string, payload: Buffer): Buffer => {
  const head = Buffer.alloc(5);
  head.write(kind, 0, 'latin1');
  head.writeUInt32BE(payload.length, 1);
  return Buffer.concat([head, payload]);
};

/** The socket directory server.py derives (claudewake.wake_directory): the fallback when a socket would not fit. */
function claudeWakeDir(runtime: string): string {
  const preferred = path.join(runtime, 'session-mesh', 'claude-wake');
  if (Buffer.byteLength(path.join(preferred, '0'.repeat(20) + '.sock')) <= 103) return preferred;
  const tag = crypto.createHash('sha256').update(preferred).digest('hex').slice(0, 8);
  return path.join('/tmp', `session-mesh-${process.getuid!()}-${tag}`);
}
const socketName = (n: string): string =>
  crypto.createHash('sha256').update(Buffer.concat([Buffer.from('session-mesh/claude-wake\0'), Buffer.from(n)])).digest('hex').slice(0, 20) + '.sock';

/** A fake `codex`: `queue ...` logs its call and behaves as the mode file says; otherwise it holds its rollout open. */
function fakeCodex(control: string): string {
  return [
    "const fs = require('node:fs'), path = require('node:path');",
    `const control = ${JSON.stringify(control)};`,
    'const args = process.argv.slice(2);',
    "if (args[0] === 'queue') {",
    "  const env = Object.keys(process.env).sort();",
    "  fs.appendFileSync(path.join(control, 'queue.log'), JSON.stringify({argv: args, env, cwd: process.cwd()}) + '\\n');",
    "  const mode = fs.readFileSync(path.join(control, 'mode'), 'utf8').trim();",
    "  if (mode === 'fail') process.exit(1);",
    "  else if (mode === 'timeout') setInterval(() => {}, 1000); else process.exit(0);",
    '} else {',
    "  const day = path.join(process.env.HOME, '.codex', 'sessions', '2026', '11', '16');",
    '  fs.mkdirSync(day, {recursive: true});',
    `  const rollout = path.join(day, 'rollout-2026-11-16T00-00-00-${THREAD}.jsonl');`,
    "  const fd = fs.openSync(rollout, 'a');",
    `  fs.writeSync(fd, JSON.stringify({type: 'session_meta', payload: {id: '${THREAD}', cwd: process.cwd()}}) + '\\n');`,
    `  fs.writeSync(fd, JSON.stringify({type: 'event_msg', payload: {type: 'task_started', turn_id: '${THREAD}'}}) + '\\n');`,
    `  fs.writeSync(fd, JSON.stringify({type: 'event_msg', payload: {type: 'task_complete', turn_id: '${THREAD}'}}) + '\\n');`,
    "  fs.writeFileSync(path.join(control, 'pid.tmp'), String(process.pid)); fs.renameSync(path.join(control, 'pid.tmp'), path.join(control, 'pid'));",
    '  setInterval(() => { if (!fs.existsSync(control)) process.exit(0); }, 200);',
    '}',
    '',
  ].join('\n');
}

type Host = {server: net.Server; notices: string[]; last: {at: number}; listing: Item[]; frames: string[];
  notifyAnswers: Map<string, string[]>; race?: () => Promise<void>};

/** One server's PTY host: the listing, the notices, a terminal attachment (its H frames), and the race of race1. */
async function scriptedHost(socketPath: string, listing: Item[]): Promise<Host> {
  const host: Host = {server: undefined as unknown as net.Server, notices: [], last: {at: Date.now()}, listing, frames: [],
    notifyAnswers: new Map()};
  const answer = async (socket: net.Socket, raw: Buffer, attached: {on: boolean}): Promise<void> => {
    let request: Record<string, unknown> = {};
    try { request = JSON.parse(raw.toString('utf8')); } catch { /* an unknown op */ }
    const json = (value: unknown): void => { socket.end(frame('C', Buffer.from(JSON.stringify(value)))); };
    if (request.op === 'list') return json(host.listing);
    if (request.op === 'attach') {
      attached.on = true;
      socket.write(frame('C', Buffer.from(JSON.stringify({ok: true, pty_capabilities: ['human_input_lease_v1']}))));
      return;
    }
    if (request.op === 'notify_if' || request.op === 'cancel_submit') {
      host.last.at = Date.now();
      const {op, name} = request as {op: string; name: string};
      host.notices.push(JSON.stringify({op, name, extra: Object.keys(request).sort()}));
    }
    if (request.op === 'notify_if') {
      const name = request.name as string;
      if (name === 'race1' && host.race) {
        // a turn starts while the notice is being typed: its event reaches the server before this answer
        const race = host.race;
        host.race = undefined;
        await race();
      }
      const queued = host.notifyAnswers.get(name);
      const reason = queued?.shift();
      host.last.at = Date.now();
      return json(reason ? {ok: false, reason} : {ok: true, accepted: true});
    }
    if (request.op === 'cancel_submit') return json({ok: true, cancelled: false});
    return json({error: 'unknown op'});
  };
  host.server = net.createServer(socket => {
    socket.on('error', () => undefined);
    let pending = Buffer.alloc(0);
    const attached = {on: false};
    socket.on('data', data => {
      pending = Buffer.concat([pending, data]);
      while (pending.length >= 5 && pending.length >= 5 + pending.readUInt32BE(1)) {
        const kind = pending.subarray(0, 1).toString('latin1');
        const body = pending.subarray(5, 5 + pending.readUInt32BE(1));
        pending = pending.subarray(5 + body.length);
        if (attached.on) {
          // the frame's JSON, decoded: the relays' spacing is the terminal tests' subject (ws-terminal.test.ts)
          let payload = body.toString('utf8');
          try { payload = JSON.stringify(JSON.parse(payload)); } catch { /* not JSON */ }
          host.frames.push(`${kind}${payload}`);
          continue;
        }
        void answer(socket, body, attached);
      }
    });
  });
  fs.mkdirSync(path.dirname(socketPath), {recursive: true, mode: 0o700});
  await new Promise<void>(resolve => host.server.listen(socketPath, () => resolve()));
  return host;
}

/** mesh-history: --flow-write appends its input to <conf>/flow.log. */
function history(dir: string): string {
  const program = path.join(dir, 'mesh-history');
  fs.writeFileSync(program, `#!/bin/sh
[ "$1" = --flow-write ] || { cat >/dev/null; exit 0; }
cat >>"$MESH_CONF_DIR/flow.log"; printf '\\n' >>"$MESH_CONF_DIR/flow.log"; printf '{"ok":true}\\n'
`, {mode: 0o700});
  return program;
}

/** The server's environment, fixed rather than inherited: `codex queue` gets the names of an allow-list the server's
 * environment has (recorded in codexCalls[].env), so the ambient one must not decide them. Only the MESH_* settings
 * and the scratch locations are kept; USER, LOGNAME, LANG and SHELL get fixed values; LC_*, TMPDIR, XDG_DATA_HOME
 * and CODEX_HOME are left out. */
function fixedEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const user = os.userInfo().username;
  const fixed: NodeJS.ProcessEnv = {USER: user, LOGNAME: user, LANG: 'C.UTF-8', SHELL: '/bin/bash'};
  for (const name of ['HOME', 'PATH', 'XDG_RUNTIME_DIR', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME']) fixed[name] = env[name];
  for (const [name, value] of Object.entries(env)) if (name.startsWith('MESH_') && value !== undefined) fixed[name] = value;
  return fixed;
}

type Rig = {where: Scratch; host: Host; wakeDir: string; lines: string[]; control: string; codex?: ChildProcess;
  socket?: net.Server};

/** One server's view, with its own identifier numbering. */
class Side {
  ids = new Map<string, string>();
  readonly name: string;
  readonly rig: Rig;
  constructor(name: string, rig: Rig) { this.name = name; this.rig = rig; }
  get port(): number { return this.rig.where.port; }
  canon(text: string): string {
    const now = Date.now() / 1000;
    return text.replaceAll(this.rig.where.scratch, '<scratch>').replace(/[0-9a-f]{32}/g, id => {
      if (!this.ids.has(id)) this.ids.set(id, `<id${this.ids.size}>`);
      return this.ids.get(id)!;
    }).replace(/-?\d+(\.\d+)?(e[+-]?\d+)?/g, n =>
      (Math.abs(Number(n) - now) < 86_400 && String(Number(n)) === n ? '<t>' : n));
  }
  file(file: string): string | null {
    return fs.existsSync(file) ? this.canon(fs.readFileSync(file, 'utf8')) : null;
  }
  calls(): unknown[] {
    const log = path.join(this.rig.control, 'queue.log');
    return fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(this.canon(line))) : [];
  }
  /** Everything a step may change, comparable between the sides. */
  state(): Record<string, unknown> {
    const conf = this.rig.where.confDir;
    return {mailbox: this.file(path.join(conf, 'agent-mail.json')),
      wakeLines: this.file(path.join(this.rig.wakeDir, 'wake-lines.json')),
      codexQueue: this.file(path.join(conf, 'codex-queue-wakes.json')),
      notices: [...this.rig.host.notices], socketLines: [...this.rig.lines], codexCalls: this.calls(),
      hostFrames: [...this.rig.host.frames]};
  }
}

type Normal = {status: number; headers: [string, string][]; body: string};
const normalise = (side: Side, response: Parsed): Normal => ({
  status: response.status,
  headers: response.headers.filter(([name]) => !VOLATILE.has(name))
    .map(([name, value]): [string, string] =>
      [name, name === 'content-length' && Number(value) === response.body.length ? '<length of the body>' : value])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  body: side.canon(response.body.toString('utf8')),
});

/** Until nothing a step can change has changed for 2.5 s (longer than the confirmation window and a readiness retry).
 * That 2.5 s is shorter than the 5 s per-conversation throttle of the Codex queue wake, so this wait does not exercise it. */
async function quiet(side: Side): Promise<void> {
  let previous = '';
  let since = Date.now();
  for (let i = 0; i < 200; i += 1) {
    await sleep(150);
    const now = JSON.stringify(side.state());
    if (now !== previous) { previous = now; since = Date.now(); continue; }
    if (Date.now() - since >= 2500 && Date.now() - side.rig.host.last.at > 500) return;
  }
}

/** A terminal attachment that sends one control text, then closes (a raw WebSocket client, masked frames). */
async function leaseRelease(port: number, token: string, name: string, text: string): Promise<number> {
  const masked = (opcode: number, payload: Buffer): Buffer => {
    const mask = crypto.randomBytes(4);
    return Buffer.concat([Buffer.from([0x80 | opcode, 0x80 | payload.length]), mask,
      Buffer.from(payload.map((byte, i) => byte ^ mask[i & 3]!))]);
  };
  const socket = net.connect(port, '127.0.0.1');
  socket.on('error', () => undefined);
  let data = Buffer.alloc(0);
  socket.on('data', chunk => { data = Buffer.concat([data, chunk]); });
  await new Promise<void>(resolve => socket.once('connect', () => resolve()));
  socket.write([`GET /ws/${name} HTTP/1.1`, `Host: 127.0.0.1:${port}`, `Authorization: Bearer ${token}`, 'Upgrade: websocket',
    'Connection: Upgrade', 'Sec-WebSocket-Version: 13', `Sec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}`, '', ''].join('\r\n'));
  for (let i = 0; i < 100 && data.indexOf('\r\n\r\n') < 0; i += 1) await sleep(20);
  const status = Number(/^HTTP\/1\.1 (\d{3})/.exec(data.toString('latin1'))?.[1] ?? 0);
  await sleep(300);
  if (status === 101) socket.write(masked(1, Buffer.from(text, 'utf8')));
  await sleep(500);
  if (status === 101) socket.write(masked(8, Buffer.from([0x03, 0xe8])));
  await sleep(300);
  socket.destroy();
  return status;
}

test('mesh-web wakes Claude sockets, Codex queues, lease releases and withdraws a raced Enter as recorded',
  {timeout: 900_000, skip: !LINUX && 'a Codex in a real terminal is found through /proc'}, async t => {
    let server: ChildProcess | undefined;
    const rigs: Rig[] = [];
    let token = '';
    try {
      for (const prefix of ['fwg-']) {
        const where = await scratchHome(prefix);
        const bin = path.join(where.scratch, 'bin');
        const control = path.join(where.scratch, 'control');
        fs.mkdirSync(bin, {recursive: true});
        fs.mkdirSync(control, {recursive: true});
        fs.writeFileSync(path.join(control, 'mode'), 'ok');
        fs.writeFileSync(path.join(bin, 'fake-codex.js'), fakeCodex(control));
        // bash, not sh: `exec -a` names the Node process codex (argv[0]), which is how discover finds Codex
        fs.writeFileSync(path.join(bin, 'codex'),
          `#!/bin/bash\nexec -a codex '${process.execPath}' '${path.join(bin, 'fake-codex.js')}' "$@"\n`, {mode: 0o755});
        Object.assign(where.env, {MESH_MESH_HISTORY_CMD: history(where.scratch), PATH: `${bin}:${process.env.PATH}`,
          MESH_CLAUDE_WAKE_CONFIRM_SECONDS: '1', MESH_CODEX_QUEUE_TIMEOUT_SECONDS: '2'});
        // the flag is left unset: the Codex wake is on by default (only MESH_CODEX_QUEUE_WAKE=0 turns it off)
        delete where.env.MESH_CODEX_QUEUE_WAKE;
        where.env = fixedEnvironment(where.env);
        // Codex in the foreground of a terminal of its own, holding its rollout open
        const codex = spawn('script', ['-qfec', path.join(bin, 'codex'), '/dev/null'],
          {cwd: where.home, env: {...where.env}, stdio: ['pipe', 'ignore', 'ignore']});
        for (let i = 0; i < 200 && !fs.existsSync(path.join(control, 'pid')); i += 1) await sleep(50);
        const pid = Number(fs.readFileSync(path.join(control, 'pid'), 'utf8'));
        const listing = BASE.map(i => (i.name === 'codex1' ? {...i, pid} : {...i}));
        const runtime = where.env.XDG_RUNTIME_DIR!;
        const host = await scriptedHost(path.join(runtime, 'session-mesh', 'ptyhost.sock'), listing);
        // Mesh's private socket directory and its remembered lines, as a launch with a socket leaves them
        const wakeDir = claudeWakeDir(runtime);
        fs.mkdirSync(wakeDir, {recursive: true, mode: 0o700});
        fs.chmodSync(wakeDir, 0o700);
        fs.writeFileSync(path.join(wakeDir, 'wake-lines.json'), '{"version":1,"lines":[]}', {mode: 0o600});
        const lines: string[] = [];
        const socket = net.createServer(c => {
          let text = '';
          c.on('data', d => { text += d.toString('utf8'); });
          c.on('end', () => { lines.push(text); });
          c.on('error', () => undefined);
        });
        await new Promise<void>(resolve => socket.listen(path.join(wakeDir, socketName(NONCES.claude1!)), () => resolve()));
        rigs.push({where, host, wakeDir, lines, control, codex, socket});
      }
      const [rig] = rigs as [Rig];
      const started = await runServer(rig.where);
      server = started.child;
      assert.equal(started.result.listened, true, started.result.output);
      token = fs.readFileSync(path.join(rig.where.confDir, 'token'), 'utf8').trim();
      const generation = path.join(rig.where.confDir, 'cookie-generation');
      if (!fs.existsSync(generation)) fs.writeFileSync(generation, '0\n', {mode: 0o600});
      const P = new Side('server', rig);
      const recorded = (WRITE ? {} : JSON.parse(fs.readFileSync(GOLDEN, 'utf8'))) as Record<string, unknown>;
      const observed: Record<string, unknown> = {};

      // the host leaves lease1's first notice unconfirmed
      P.rig.host.notifyAnswers.set('lease1', ['unconfirmed']);
      const json = (value: unknown): string => JSON.stringify(value);
      const ev = (type: string, id: string): string => json({v: 0, type, id, detail: {source: 'claude'}});
      const send = (to: string, text: string): Step => ({name: `send gem0 -> ${to}: ${text}`, auth: 'gem0',
        path: '/api/agent-mail/@self/send', body: json({target: to, target_created: CREATED[to], kind: 'message', text})});
      const always: Step = {name: 'decision: always', auth: 'cookie', path: '',
        build: k => ({path: `/api/agent-mail/consent/${k.pending}/decision`, body: json({decision: 'always'})})};
      // the recipient's read of a message from an unknown sender asks the owner (pending consent)
      const read = (who: string): Step => ({name: `read: ${who} pending`, auth: who, path: '',
        build: k => ({path: '/api/agent-mail/@self/read', body: json({message_id: k.message})})});
      const inbox = (who: string): Step => ({name: `inbox: ${who}`, auth: who, method: 'GET', path: '/api/agent-mail/@self/inbox'});
      const overview: Step = {name: 'overview', auth: 'cookie', method: 'GET', path: '/api/agent-mail/overview'};
      const event = (who: string, type: string, id: string): Step =>
        ({name: `event: ${who} ${type}`, auth: who, path: '/api/event', body: ev(type, id)});
      const mode = (value: string): Step => ({name: `codex mode ${value}`, auth: '', path: ''});
      const lease: Step = {name: 'lease1: a clean lease release', auth: '', path: ''};
      const control: Step = {name: 'lease1: nothing more without a trigger', auth: '', path: ''};
      const race: Step = {name: 'race1: arm the race', auth: '', path: ''};

      const steps: Step[] = [
        // the lease release: a notice left unconfirmed by the host waits for the next trigger
        event('lease1', 'done', 'l1'),
        send('lease1', 'first'), read('lease1'), always,
        control,
        lease,
        overview,
        // the raced Enter
        event('race1', 'done', 'r1'),
        race,
        send('race1', 'raced'), read('race1'), always,
        // the Claude socket: one line, unconfirmed without a look at the inbox
        send('claude1', 'socket one'), read('claude1'), always,
        overview,
        inbox('claude1'),
        overview,
        // a second batch, confirmed within the window
        send('claude1', 'socket two'),
        inbox('claude1'),
        // while a turn runs nothing is written; its end writes the line
        event('claude1', 'working', 'c1'),
        send('claude1', 'during a turn'),
        overview,
        event('claude1', 'done', 'c2'),
        inbox('claude1'),
        // Codex: one `codex queue` for the exact conversation
        send('codex1', 'queue one'), read('codex1'), always,
        overview,
        mode('fail'),
        send('codex1', 'queue fails'),
        overview,
        inbox('codex1'),
        overview,
        mode('timeout'),
        send('codex1', 'queue times out'),
        overview,
        mode('ok'),
        inbox('codex1'),
        overview,
      ];

      const known: Record<string, Known> = {server: {}};
      const observe = async (side: Side, step: Step): Promise<Record<string, unknown>> => {
        const k = known[side.name]!;
        const rig = side.rig;
        let response: Normal | string | undefined;
        if (step === lease) {
          response = String(await leaseRelease(side.port, token, 'lease1', json({t: 'h', client_id: 'client-0001', dirty: false})));
        } else if (step === control) {
          await sleep(2500);
        } else if (step === race) {
          rig.host.race = async () => {
            const {data} = await exchange(side.port, requestOf('POST', '/api/event', 'race1', token, ev('working', 'r2')), {quiet: 3000});
            rig.host.notices.push(`event answered ${parseResponse(data).status}`);
          };
        } else if (step.name.startsWith('codex mode')) {
          fs.writeFileSync(path.join(rig.control, 'mode'), step.name.slice('codex mode '.length));
        } else {
          const built = step.build ? step.build(k) : {path: step.path, body: step.body};
          const {data} = await exchange(side.port, requestOf(step.method ?? 'POST', built.path, step.auth, token, built.body), {quiet: 3000});
          const parsed = parseResponse(data);
          try {
            const reply = JSON.parse(parsed.body.toString('utf8'));
            if (reply.pending?.id) k.pending = reply.pending.id;
            if (reply.receipt?.id) k.message = reply.receipt.id;
          } catch { /* text */ }
          response = normalise(side, parsed);
        }
        await quiet(side);
        return {response, ...side.state()};
      };
      // steps repeat: each observation is named by its place in the sequence
      for (const [i, step] of steps.entries()) observed[`${String(i).padStart(2, '0')} ${step.name}`] = await observe(P, step);
      // what the scenario is about
      const end = P.state();
      if (process.env.MESH_WAKE_GAPS_DEBUG) console.log(JSON.stringify(end, null, 1));
      assert.ok((end.notices as string[]).filter(n => n.includes('"lease1"')).length === 2, 'the lease release typed the waiting notice');
      assert.ok((end.hostFrames as string[]).some(f => f.startsWith('H')), 'the lease frame reached the host');
      assert.deepEqual((end.notices as string[]).filter(n => n.includes('race1') || n.startsWith('event')).map(n => n.replace(/,"extra".*/, '')),
        ['{"op":"notify_if","name":"race1"', '{"op":"cancel_submit","name":"race1"', 'event answered 200', '{"op":"cancel_submit","name":"race1"'],
        'the event withdrew nothing yet; the dispatcher withdrew the Enter');
      assert.equal((end.socketLines as string[]).length, 3, 'one line per batch on the Claude socket');
      assert.ok(!(end.notices as string[]).some(n => n.includes('claude1')), 'nothing typed for the Claude session');
      assert.ok((end.codexCalls as unknown[]).length >= 3, 'codex queue runs');

      // A lost state file: after a restart every live incarnation is in doubt, gets no line and no typed notice.
      await stopServer(server);
      server = undefined;
      fs.rmSync(path.join(rig.wakeDir, 'wake-lines.json'));
      const again = await runServer(rig.where);
      server = again.child;
      assert.equal(again.result.listened, true, again.result.output);
      const doubt: Step[] = [send('claude1', 'in doubt'), send('race1', 'in doubt too'), overview];
      for (const [i, step] of doubt.entries()) observed[`after the restart ${i} ${step.name}`] = await observe(P, step);
      const last = P.state();
      assert.equal((last.socketLines as string[]).length, 3, 'no line in doubt');
      assert.match(String(last.wakeLines), /doubt_before/);

      if (WRITE) {
        fs.writeFileSync(GOLDEN, `${JSON.stringify(observed, null, 1)}\n`);
        return;
      }
      const seen = JSON.parse(JSON.stringify(observed)) as Record<string, Record<string, unknown>>;
      assert.deepEqual(Object.keys(seen), Object.keys(recorded), 'the steps are the recorded ones');
      const failures = Object.keys(recorded).filter(name => !isDeepStrictEqual(seen[name], recorded[name])).map(name => {
        const e = recorded[name] as Record<string, unknown>, a = seen[name]!;
        const keys = Object.keys(e).filter(key => JSON.stringify(e[key]) !== JSON.stringify(a[key]));
        return `${name}: ${keys.map(key => `${key}\n  recorded ${JSON.stringify(e[key]).slice(0, 900)}\n  mesh-web ${JSON.stringify(a[key]).slice(0, 900)}`).join('\n')}`;
      });
      t.diagnostic(`${Object.keys(recorded).length} observations checked`);
      assert.deepEqual(failures, [], failures.join('\n'));
    } finally {
      if (server) await stopServer(server);
      for (const rig of rigs) {
        rig.host.server.close();
        rig.socket?.close();
        rig.codex?.kill('SIGKILL');
        fs.rmSync(rig.control, {recursive: true, force: true});
        if (!rig.wakeDir.startsWith(rig.where.scratch)) fs.rmSync(rig.wakeDir, {recursive: true, force: true});
        removeScratch(rig.where.scratch);
      }
    }
  });
