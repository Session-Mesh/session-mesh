// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// GET /api/portfolio/diff/{selector} answered by the front's test server with the native listing
// (ocaml/web/test/front_listing_web.exe, Portfolio_diff_route) against server.py's api_portfolio_diff.
//
// Both servers look for the two Git observers in <install dir>/_opam/bin, the directory of server.py and the
// parent of the front's static directory: the test copies the server's files and static/ into a scratch
// install root whose _opam/bin holds a fake worktree observer (every directory observed, so the listing mints a
// selector for it) and a fake contextual diff driven by a mode file. Each server has its own home and its own
// scripted PTY host, both reading one control file. A selector is signed by each server's own key: each side's
// request carries the selector of its own listing answer. Every answer is compared on its status, its headers
// (but the date and the server) and its body, byte for byte.
import assert from 'node:assert/strict';
import {spawn, type ChildProcess} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {removeScratch, REPO, runServer, scratchHome, stopServer, type Scratch} from './mesh-server-lib.ts';
import {nativeProbe} from './native-probe.ts';
import {accepts, exchange, parseResponse, sleep, type Parsed} from './web-front-lib.ts';

const FRONT_LISTING_WEB = nativeProbe('MESH_FRONT_LISTING_WEB');
const VOLATILE = new Set(['date', 'server']);
const MESH_HISTORY = process.env.MESH_MESH_HISTORY_CMD || path.join(REPO, 'ocaml/_build/default/bin/mesh_history_main.exe');

// ---------------------------------------------------------------- the install root

/** server.py and its siblings, and the directories it reads at run time, copied: both servers resolve their
 * install directory through links, so the copy must be real files. */
function installRoot(root: string, mode: string): void {
  fs.mkdirSync(root);
  for (const entry of fs.readdirSync(REPO, {withFileTypes: true})) {
    if (entry.isFile()) fs.copyFileSync(path.join(REPO, entry.name), path.join(root, entry.name));
  }
  for (const dir of ['static', 'bin', 'backend', 'shared']) {
    if (fs.existsSync(path.join(REPO, dir))) fs.cpSync(path.join(REPO, dir), path.join(root, dir), {recursive: true});
  }
  const bin = path.join(root, '_opam', 'bin');
  fs.mkdirSync(bin, {recursive: true});
  fs.writeFileSync(path.join(bin, 'gitwright-worktree-observe'),
    '#!/bin/sh\nprintf \'{"state":"observed","worktrees":[]}\'\n', {mode: 0o755});
  // one write of a small output, then exit: what the two readers of the output agree on
  const quoted = "'" + mode.replaceAll("'", "'\\''") + "'";
  fs.writeFileSync(path.join(bin, 'gitwright-contextual-diff'), `#!/bin/sh
case "$(cat ${quoted})" in
observed) printf '{"state":"observed","files":["a.txt","d\\\\u00e9j\\\\u00e0/b.ml"],"unified":"--- %s\\\\n+caf\\\\u00e9 \\\\u2713 \\\\ud83d\\\\ude00\\\\n"}' "$1" ;;
clean) printf '{"state":"clean"}' ;;
over) printf '{"state":"over-limit"}' ;;
extra) printf '{"state":"clean","more":1}' ;;
garbage) printf 'not json' ;;
surrogate) printf '{"state":"observed","files":[],"unified":"\\\\ud800"}' ;;
fail) printf '{"state":"clean"}'; exit 3 ;;
esac
`, {mode: 0o755});
}

// ---------------------------------------------------------------- the scripted PTY host

const HOST_SCRIPT = `
const fs = require('node:fs'); const net = require('node:net');
const [socketPath, control] = process.argv.slice(1);
const frame = (payload) => { const head = Buffer.alloc(5); head.write('C', 0, 'latin1'); head.writeUInt32BE(payload.length, 1); return Buffer.concat([head, payload]); };
const server = net.createServer(socket => {
  socket.on('error', () => undefined);
  let pending = Buffer.alloc(0);
  socket.on('data', data => {
    pending = Buffer.concat([pending, data]);
    if (pending.length < 5 || pending.length < 5 + pending.readUInt32BE(1)) return;
    let request = {}; try { request = JSON.parse(pending.subarray(5, 5 + pending.readUInt32BE(1)).toString('utf8')); } catch {}
    const state = JSON.parse(fs.readFileSync(control, 'utf8'));
    const reply = (value) => socket.end(frame(Buffer.from(JSON.stringify(value))));
    if (request.op === 'list') {
      if (state.mode === 'down') { socket.destroy(); return; }
      if (state.mode === 'refused') return reply({error: 'list refused'});
      if (state.mode === 'text') return reply('ab');
      return reply(state.listing);
    }
    return reply({error: 'unknown op'});
  });
});
try { fs.unlinkSync(socketPath); } catch {}
server.listen(socketPath, () => process.stdout.write('ready\\n'));
process.on('SIGTERM', () => { server.close(); process.exit(0); });
`;

type Host = {child: ChildProcess};

async function startHost(socketPath: string, control: string): Promise<Host> {
  fs.mkdirSync(path.dirname(socketPath), {recursive: true, mode: 0o700});
  const child = spawn(process.execPath, ['-e', HOST_SCRIPT, socketPath, control], {stdio: ['ignore', 'pipe', 'inherit']});
  await new Promise<void>((resolve, reject) => {
    child.stdout!.on('data', chunk => { if (String(chunk).includes('ready')) resolve(); });
    child.on('exit', code => reject(new Error(`scripted host exited ${code}`)));
  });
  return {child};
}

async function stopHost(host: Host | undefined): Promise<void> {
  if (!host || host.child.exitCode !== null) return;
  const closed = new Promise(resolve => host.child.on('close', resolve));
  host.child.kill('SIGTERM');
  await closed;
}

// ---------------------------------------------------------------- requests and comparison

function sessionToken(master: string, name: string, n: string): string {
  const key = crypto.createHmac('sha256', master).update('session-mesh/session-token/v1').digest();
  const mac = crypto.createHmac('sha256', key).update(`ms1\0${name}\0${n}`).digest('hex');
  return `ms1.${name}.${n}.${mac}`;
}

type Side = {name: string; where: Scratch; token: string; host?: Host; front?: ChildProcess; python?: ChildProcess;
  output: () => string; selectors: Map<string, string>};
type Auth = {kind: 'bearer'} | {kind: 'none'} | {kind: 'session'; name: string; nonce: string};

function credentials(auth: Auth, token: string): string {
  switch (auth.kind) {
    case 'none': return '';
    case 'bearer': return `Authorization: Bearer ${token}\r\n`;
    case 'session': return `Authorization: MeshSession ${sessionToken(token, auth.name, auth.nonce)}\r\n`;
  }
}

function request(side: Side, method: string, target: string, auth: Auth = {kind: 'bearer'}): Buffer {
  return Buffer.from(`${method} ${target} HTTP/1.1\r\nHost: mesh.test\r\n${credentials(auth, side.token)}` +
    (method === 'POST' ? 'Content-Type: application/json\r\nContent-Length: 2\r\n' : '') +
    'Connection: close\r\n\r\n' + (method === 'POST' ? '{}' : ''), 'utf8');
}

type Normal = {status: number; headers: [string, string][]; body: string};

function normalise(response: Parsed, side: Side): Normal {
  // a selector is each server's own: it is never echoed, but a leak would be masked out of a comparison
  let body = response.body.toString('latin1');
  for (const selector of side.selectors.values()) body = body.split(selector).join('<SELECTOR>');
  return {status: response.status,
    headers: response.headers.filter(([name]) => !VOLATILE.has(name))
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    body};
}

// ---------------------------------------------------------------- the scenario

async function startFront(side: Side, staticDir: string): Promise<void> {
  let output = '';
  const child = spawn(FRONT_LISTING_WEB, [staticDir], {env: side.where.env, stdio: ['ignore', 'pipe', 'pipe']});
  child.stdout!.on('data', chunk => { output += chunk; });
  child.stderr!.on('data', chunk => { output += chunk; });
  side.front = child;
  side.output = () => output;
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (child.exitCode !== null) break;
    if (output.includes('mesh-web on') && await accepts(side.where.port)) return;
    await sleep(25);
  }
  throw new Error(`front_listing_web did not listen:\n${output}`);
}

async function stopFront(side: Side): Promise<void> {
  const child = side.front;
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const closed = new Promise(resolve => child.on('close', resolve));
  child.kill('SIGTERM');
  await closed;
}

type Session = {name: string; created: number; pid: number; cwd: string; meta: Record<string, unknown>};

function item(s: Session): Record<string, unknown> {
  return {name: s.name, pid: s.pid, cwd: s.cwd, created: s.created, activity: s.created + 1, attached: 0, meta: s.meta};
}

const nonce = (c: string): string => c.repeat(32);

test('GET /api/portfolio/diff/{selector} answers as server.py does', {timeout: 600_000}, async () => {
  const children: ChildProcess[] = [];
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'portfolio-diff-work-'));
  const sides: Side[] = [];
  try {
    const dirA = path.join(work, 'alpha');
    const dirB = path.join(work, 'beta');
    for (const dir of [dirA, dirB]) fs.mkdirSync(dir);
    const leader = (cwd: string): number => {
      const child = spawn('sleep', ['1000'], {cwd, detached: true, stdio: 'ignore', env: {PATH: '/usr/bin:/bin'}});
      children.push(child);
      return child.pid!;
    };
    const base = 1_700_000_000;
    const all: Session[] = [
      {name: 'a1', created: base + 0.5, pid: leader(dirA), cwd: dirA, meta: {nonce: nonce('a'), agent: 'shell'}},
      {name: 'a2', created: base + 1, pid: leader(dirA), cwd: dirA, meta: {nonce: nonce('b'), agent: 'shell'}},
      {name: 'b1', created: base + 2, pid: leader(dirB), cwd: dirB, meta: {nonce: nonce('c'), agent: 'shell'}},
    ];
    const control = path.join(work, 'control.json');
    const setHost = (mode: string, list: Session[]): void => {
      fs.writeFileSync(control, JSON.stringify({mode, listing: list.map(item)}));
    };
    setHost('normal', all);
    const modeFile = path.join(work, 'diff-mode');
    const setDiff = (mode: string): void => fs.writeFileSync(modeFile, mode);
    setDiff('observed');
    const root = path.join(work, 'root');
    installRoot(root, modeFile);
    const diffTool = path.join(root, '_opam', 'bin', 'gitwright-contextual-diff');

    for (const name of ['python', 'front']) {
      const where = await scratchHome(`portfolio-diff-${name}-`, {MESH_MESH_HISTORY_CMD: MESH_HISTORY});
      fs.mkdirSync(where.confDir, {recursive: true, mode: 0o700});
      const token = crypto.randomBytes(32).toString('hex');
      fs.writeFileSync(path.join(where.confDir, 'token'), token + '\n', {mode: 0o600});
      fs.writeFileSync(path.join(where.confDir, 'cookie-generation'), '0\n', {mode: 0o600});
      sides.push({name, where, token, output: () => '', selectors: new Map()});
    }
    const [py, fr] = sides as [Side, Side];
    const socketOf = (side: Side): string => path.join(side.where.env.XDG_RUNTIME_DIR!, 'session-mesh', 'ptyhost.sock');
    for (const side of sides) side.host = await startHost(socketOf(side), control);
    const started = await runServer(py.where, root);
    py.python = started.child;
    py.output = started.output;
    assert.equal(started.result.listened, true, started.result.output);
    await startFront(fr, path.join(root, 'static'));

    const failures: string[] = [];
    let compared = 0;
    const one = async (name: string, make: (side: Side) => Buffer, head = false): Promise<Normal[]> => {
      const answers: Normal[] = [];
      for (const side of sides) {
        const {data} = await exchange(side.where.port, make(side), {quiet: 30_000});
        const parsed = parseResponse(data, head);
        if (parsed.rest.length !== 0) failures.push(`${name}: ${side.name} wrote ${parsed.rest.length} bytes after the answer`);
        answers.push(normalise(parsed, side));
      }
      const [a, b] = answers as [Normal, Normal];
      compared += 1;
      if (a.status !== b.status) failures.push(`${name}: status ${a.status} vs ${b.status}`);
      else if (JSON.stringify(a.headers) !== JSON.stringify(b.headers))
        failures.push(`${name}: headers ${JSON.stringify(a.headers)} vs ${JSON.stringify(b.headers)}`);
      else if (a.body !== b.body) failures.push(`${name}: body ${JSON.stringify(a.body)} vs ${JSON.stringify(b.body)}`);
      return answers;
    };
    // each side's listing mints its own selectors, one per directory observed as a repository
    const list = async (): Promise<void> => {
      for (const side of sides) {
        const {data} = await exchange(side.where.port, request(side, 'GET', '/api/sessions'), {quiet: 90_000});
        const answer = JSON.parse(parseResponse(data).body.toString('utf8'));
        side.selectors.clear();
        for (const row of answer.portfolio.mesh_sessions.directories ?? []) {
          if (typeof row.diff_selector === 'string') side.selectors.set(row.cwd, row.diff_selector);
        }
        assert.ok(side.selectors.has(dirA) && side.selectors.has(dirB),
          `${side.name}: a selector for each directory: ${JSON.stringify(answer.portfolio)}`);
      }
    };
    const diff = (cwd: string, suffix = '', method = 'GET', auth: Auth = {kind: 'bearer'}) => (side: Side): Buffer =>
      request(side, method, `/api/portfolio/diff/${side.selectors.get(cwd)}${suffix}`, auth);

    await list();
    // the tool's answers
    const [observed] = await one('observed', diff(dirA));
    assert.equal(observed!.status, 200);
    assert.equal(JSON.parse(observed!.body).state, 'observed');
    assert.ok(JSON.parse(observed!.body).unified.includes(dirA), 'the directory is the argument');
    assert.match(observed!.body, /\\u00e9/, 'non-ASCII written as json.dumps writes it');
    await one('observed, other directory', diff(dirB));
    await one('HEAD', diff(dirA, '', 'HEAD'), true);
    for (const mode of ['clean', 'over', 'extra', 'garbage', 'surrogate', 'fail']) {
      setDiff(mode);
      const [answer] = await one(`tool ${mode}`, diff(dirA));
      assert.equal(answer!.status, 200, mode);
    }
    setDiff('observed');
    fs.chmodSync(diffTool, 0o644);
    const [missing] = await one('tool not executable', diff(dirA));
    assert.equal(JSON.parse(missing!.body).state, 'unavailable');
    fs.renameSync(diffTool, diffTool + '.off');
    await one('tool missing', diff(dirA));
    fs.renameSync(diffTool + '.off', diffTool);
    fs.chmodSync(diffTool, 0o755);

    // a query is refused; an empty one is no query
    await list();
    for (const query of ['?a=1', '?=', '?a', '?%26', '?', '?&', '?&&']) {
      const [answer] = await one(`query ${query}`, diff(dirA, query));
      assert.equal(answer!.status, ['?', '?&', '?&&'].includes(query) ? 200 : 404, query);
    }
    await one('valid after the queries', diff(dirA));

    // unknown, malformed and forged selectors
    const fixed = (selector: string) => (side: Side): Buffer => request(side, 'GET', `/api/portfolio/diff/${selector}`);
    await one('unknown selector', fixed(`${'A'.repeat(32)}.${'B'.repeat(43)}`));
    await one('no dot', fixed('abcdef'));
    await one('two dots', fixed('a.b.c'));
    await one('empty mac', side => fixed(`${side.selectors.get(dirA)!.split('.')[0]}.`)(side));
    await one('truncated mac', side => fixed(side.selectors.get(dirA)!.slice(0, -2))(side));
    await one('padded mac', side => fixed(`${side.selectors.get(dirA)}=`)(side));
    await one('forged mac', side => {
      const [n, mac] = side.selectors.get(dirA)!.split('.') as [string, string];
      // Editing the last base64url character can change only its unused bits.
      const changed = `${mac.startsWith('A') ? 'B' : 'A'}${mac.slice(1)}`;
      return fixed(`${n}.${changed}`)(side);
    });
    await one('selector of the other directory\'s nonce', side => {
      const nA = side.selectors.get(dirA)!.split('.')[0], macB = side.selectors.get(dirB)!.split('.')[1];
      return fixed(`${nA}.${macB}`)(side);
    });
    await one('the other server\'s selector', side => fixed((side === py ? fr : py).selectors.get(dirA)!)(side));

    // authentication and method
    await one('no credential', diff(dirA, '', 'GET', {kind: 'none'}));
    await one('agent token', diff(dirA, '', 'GET', {kind: 'session', name: 'a1', nonce: nonce('a')}));
    await one('POST', diff(dirA, '', 'POST'));

    // revalidation against the host's list, asked at each request
    await list();
    setHost('normal', all.filter(s => s.name !== 'a1'));
    const [gone] = await one('session gone', diff(dirA));
    assert.equal(gone!.status, 404);
    await one('other directory still there', diff(dirB));
    setHost('normal', all.map(s => s.name === 'a1' ? {...s, created: s.created + 10} : s));
    await one('session replaced', diff(dirA));
    setHost('normal', all.map(s => s.name === 'a1' ? {...s, cwd: dirB} : s));
    await one('session moved', diff(dirA));
    for (const mode of ['refused', 'text', 'down']) {
      setHost(mode, all);
      await one(`host ${mode}`, diff(dirA));
    }
    setHost('normal', all);
    const [back] = await one('session back', diff(dirA));
    assert.equal(back!.status, 200);

    assert.deepEqual(failures, [], `${failures.length} of ${compared} differ:\n${failures.join('\n')}\n--- python output\n${py.output().slice(-3000)}\n--- front output\n${fr.output().slice(-3000)}`);
    console.log(`portfolio diff differential: ${compared} compared, 0 differ`);
  } finally {
    for (const side of sides) {
      await stopFront(side);
      if (side.python) await stopServer(side.python);
      await stopHost(side.host);
      removeScratch(side.where.scratch);
    }
    for (const child of children) {
      try { process.kill(-child.pid!, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* gone */ } }
    }
    fs.rmSync(work, {recursive: true, force: true});
  }
});
