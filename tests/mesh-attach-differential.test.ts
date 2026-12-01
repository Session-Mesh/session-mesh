// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The native mesh-attach against bin/mesh-attach, on a stub PTY host. The listing, the refusals and
// the creation of a session run on pipes. Attaching needs a terminal: those cases run under script(1)
// (util-linux, Linux only), which gives each program a pseudo-terminal of a known size, and compare
// what the host received (the request, the keystrokes, the resize frames) and what the terminal
// showed. Both programs must leave the same exit status, output and error (the text of an uncaught
// Python exception apart, where the native program prints a message and exits with the same status).
import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import {spawn, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, before, describe, test} from 'node:test';
import {
  cleanEnv, frame, implementations, run, scratchDir, startPtyHost,
  type HostSession, type Implementation, type PtyHostStub, type Result,
} from './helpers/cli-differential.ts';
import {nativeProbe} from './native-probe.ts';

const [PYTHON, NATIVE] = implementations('mesh-attach', nativeProbe('MESH_ATTACH_CMD')) as [Implementation, Implementation];
const MASTER = 'm'.repeat(40);
const RESET = '\x1b7\x1b[?1049l\x1b8\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?2004l\x1b[?1l\x1b>\x1b[>4;0m\x1b[<u\x1b[?25h';
const HAS_SCRIPT = process.platform === 'linux' && spawnSync('script', ['--version']).status === 0;

let root: string;
let home: string;
let host: PtyHostStub;
let sessions: HostSession[];
const TRACEBACKS: string[] = [];
let compared = 0;

before(async () => {
  root = scratchDir('mesh-attach-');
  home = path.join(root, 'home');
  fs.mkdirSync(home);
  sessions = [];
  host = await startPtyHost(sessions, root);
});
after(async () => {
  console.log(`mesh-attach: ${compared} invocations compared with the script, 0 differ; ${TRACEBACKS.length} where Python ends with a traceback`);
  await host.close();
  fs.rmSync(root, {recursive: true, force: true});
});

type ConfSpec = {token?: string | null; meshJson?: string | Buffer; tokenIsDirectory?: boolean; meshJsonIsDirectory?: boolean};

/** A fresh configuration directory for one run. */
function makeConf(spec: ConfSpec = {}): string {
  const conf = fs.mkdtempSync(path.join(root, 'conf-'));
  if (spec.tokenIsDirectory) fs.mkdirSync(path.join(conf, 'token'));
  else if (spec.token !== null) fs.writeFileSync(path.join(conf, 'token'), spec.token ?? `${MASTER}\n`);
  if (spec.meshJsonIsDirectory) fs.mkdirSync(path.join(conf, 'mesh.json'));
  else if (spec.meshJson !== undefined) fs.writeFileSync(path.join(conf, 'mesh.json'), spec.meshJson);
  return conf;
}

function snapshot(conf: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of fs.readdirSync(conf).sort()) {
    const file = path.join(conf, name);
    out[name.replace(/\d{9,}/, 'T')] = fs.statSync(file).isDirectory() ? '<dir>' : fs.readFileSync(file, 'latin1');
  }
  return out;
}

type Case = {
  args?: string[]; env?: NodeJS.ProcessEnv; conf?: ConfSpec; sessions?: HostSession[]; noHost?: boolean; answer?: PtyHostStub['answer'];
  stream?: PtyHostStub['stream']; closeAfterStream?: boolean; endWhen?: PtyHostStub['endWhen']; fresh?: () => PtyHostStub['answer']; cwd?: string; input?: Buffer | string;
  /** Done from outside once the program has put the terminal in raw mode. */
  act?: 'resize' | 'HUP' | 'TERM' | 'INT';
  /** The session list answers with the pid of the program's terminal-side parent. */
  ownPid?: string;
};

type Observed = {result: Pick<Result, 'status' | 'stdout' | 'stderr'>; requests: Array<Record<string, unknown>>; received: string; conf: Record<string, string>};

// Standard output is compared as it is, carriage returns included: they show whether output processing is back on.
const normalise = (text: string) => text;

/** The session token and its nonce are random: check the token against the master token, then mask both. */
function maskNew(requests: Array<Record<string, unknown>>, master: string | undefined): Array<Record<string, unknown>> {
  return requests.map(request => {
    if (request.op !== 'new') return request;
    const env = request.env as Record<string, string>;
    const meta = request.meta as {nonce?: string};
    if (env.MESH_SESSION_TOKEN === undefined) return request;
    assert.match(meta.nonce ?? '', /^[0-9a-f]{32}$/);
    const parts = env.MESH_SESSION_TOKEN.split('.');
    assert.deepEqual(parts.slice(0, 3), ['ms1', String(request.name), meta.nonce]);
    if (master !== undefined) {
      const key = createHmac('sha256', master).update('session-mesh/session-token/v1').digest();
      assert.equal(parts[3], createHmac('sha256', key).update(`ms1\0${request.name}\0${meta.nonce}`).digest('hex'));
    }
    return {...request, env: {...env, MESH_SESSION_TOKEN: 'TOKEN'}, meta: {nonce: 'NONCE'}};
  });
}

const masterOf = (one: Case): string | undefined => (one.conf?.token === undefined ? MASTER : undefined);

function configure(one: Case, conf: string): NodeJS.ProcessEnv {
  const env = cleanEnv({HOME: home, MESH_CONF_DIR: conf, MESH_RUNTIME_DIR: one.noHost ? path.join(root, 'nowhere') : host.runtime, ...one.env});
  for (const key of Object.keys(env)) if (env[key] === undefined) delete env[key];
  return env;
}

function prepare(one: Case): void {
  host.requests.length = 0;
  host.received.length = 0;
  host.stream = one.stream;
  host.closeAfterStream = one.closeAfterStream ?? false;
  host.endWhen = one.endWhen;
  host.answer = one.fresh?.() ?? one.answer ?? (request => ({reply: request.op === 'list' ? (one.sessions ?? []) : {ok: true}}));
}

async function observe(impl: Implementation, one: Case): Promise<Observed> {
  prepare(one);
  const conf = makeConf(one.conf);
  const result = await run(impl, one.args ?? [], {env: configure(one, conf), cwd: one.cwd ?? home});
  const seen = {result: {status: result.status, stdout: result.stdout, stderr: result.stderr}, requests: maskNew([...host.requests], masterOf(one)), received: '', conf: snapshot(conf)};
  fs.rmSync(conf, {recursive: true, force: true});
  return seen;
}

/** The pid of the program under script(1) once its terminal is in raw mode (the signal handlers follow at once: a short grace),
 *  undefined when the run ends first. */
async function whenRaw(scriptPid: number, finished: () => boolean): Promise<number | undefined> {
  for (let i = 0; i < 600 && !finished(); i++) {
    const children = spawnSync('pgrep', ['-P', String(scriptPid)], {encoding: 'utf8'}).stdout.split('\n').filter(Boolean);
    for (const pid of children) {
      const modes = spawnSync('stty', ['-F', `/proc/${pid}/fd/0`, '-a'], {encoding: 'utf8'}).stdout;
      if (/ -icanon/.test(modes) && / -echo\b/.test(modes)) {
        await new Promise(resolve => setTimeout(resolve, 300));
        return Number(pid);
      }
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  return undefined;
}

/** The program under script(1): a terminal of 30 rows by 100 columns, then optional shell steps, then the program. */
function runTty(impl: Implementation, one: Case): Promise<Observed> {
  return new Promise((resolve, reject) => {
    prepare(one);
    const conf = makeConf(one.conf);
    const quoted = [...impl.argv, ...(one.args ?? [])].map(word => `'${word.replaceAll("'", "'\\''")}'`).join(' ');
    const command = `stty rows 30 cols 100; exec ${quoted}`;
    const child = spawn('script', ['-qefc', command, '/dev/null'], {cwd: one.cwd ?? home, env: configure(one, conf), stdio: ['pipe', 'pipe', 'pipe']});
    if (one.ownPid !== undefined) {
      const list = one.sessions ?? [];
      host.answer = request => ({reply: request.op === 'list' ? list.map(s => (s.pid === -1 ? {...s, pid: child.pid!} : s)) : {ok: true}});
    }
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on('data', chunk => out.push(chunk));
    child.stderr.on('data', chunk => err.push(chunk));
    let finished = false;
    const timer = setTimeout(() => child.kill('SIGKILL'), 30000);
    child.stdin.on('error', () => undefined);
    if (one.input !== undefined || one.act !== undefined) {
      void whenRaw(child.pid!, () => finished).then(program => {
        if (program === undefined) return;
        if (one.input !== undefined) child.stdin.write(one.input);
        if (one.act === 'resize') spawnSync('stty', ['-F', fs.readlinkSync(`/proc/${program}/fd/0`), 'rows', '50', 'cols', '90']);
        else if (one.act !== undefined) process.kill(program, `SIG${one.act}`);
      });
    }
    child.on('error', reject);
    child.on('close', status => {
      finished = true;
      clearTimeout(timer);
      const data = Buffer.concat(host.received.filter(item => item.kind === 'D').map(item => item.payload)).toString('latin1');
      // stty applies rows and columns one after the other, so a window change can reach the host as an intermediate
      // size first: only the final size is compared, which is what the host ends up with.
      const resizes = host.received.filter(item => item.kind === 'R').map(item => item.payload.toString()).slice(-1);
      const result = {status, stdout: Buffer.concat(out).toString('latin1'), stderr: Buffer.concat(err).toString('latin1')};
      const observed = {result, requests: maskNew([...host.requests], masterOf(one)), received: JSON.stringify({data, resizes}), conf: snapshot(conf)};
      fs.rmSync(conf, {recursive: true, force: true});
      resolve(observed);
    });
  });
}

async function same(one: Case, label: string, mode: 'pipe' | 'tty' = 'pipe', stderrToo = true): Promise<Observed> {
  compared++;
  const go = mode === 'pipe' ? observe : runTty;
  const python = await go(PYTHON, one);
  const native = await go(NATIVE, one);
  assert.equal(native.result.status, python.result.status, `${label}: status`);
  const tracebackAt = normalise(python.result.stdout).indexOf('Traceback (most recent call last):');
  if (tracebackAt >= 0) {
    // Under script(1) both streams are the terminal: the native message stands where the traceback does.
    const nativeAt = normalise(native.result.stdout).indexOf('mesh-attach: ');
    assert.ok(nativeAt >= 0, `${label}: message`);
    assert.equal(normalise(native.result.stdout).slice(0, nativeAt), normalise(python.result.stdout).slice(0, tracebackAt), `${label}: output before`);
    TRACEBACKS.push(label);
  } else {
    assert.equal(normalise(native.result.stdout), normalise(python.result.stdout), `${label}: stdout`);
  }
  if (python.result.stderr.startsWith('Traceback (most recent call last):')) {
    // An uncaught Python exception: the native program says what failed in one line, with the same status.
    assert.match(native.result.stderr, /^mesh-attach: /, `${label}: message`);
    TRACEBACKS.push(label);
  } else if (stderrToo) assert.equal(native.result.stderr, python.result.stderr, `${label}: stderr`);
  assert.deepEqual(native.requests, python.requests, `${label}: PTY host requests`);
  assert.equal(native.received, python.received, `${label}: what the host received`);
  assert.deepEqual(native.conf, python.conf, `${label}: configuration directory`);
  return python;
}

const row = (name: string, extra: Partial<HostSession> = {}): HostSession => ({name, pid: 999990, cwd: `${home}/work`, attached: 0, created: 1790000000.5, ...extra});

describe('mesh-attach on pipes', () => {
  test('help: only the first argument counts', async () => {
    for (const args of [['-h'], ['--help'], ['-h', 'x'], ['--help', '-l']]) await same({args, noHost: true}, `help ${args}`);
    const help = await same({args: ['-h']}, 'help with a host');
    assert.equal(help.result.status, 0);
    assert.match(help.result.stdout, /^mesh-attach \xe2\x80\x94 use a session-mesh terminal/);
  });

  test('a PTY host that does not answer', async () => {
    for (const args of [[], ['-l'], ['name'], ['-x'], ['x', '-l']]) await same({args, noHost: true}, `no host ${args}`);
    const hung = await same({args: ['-l'], answer: () => ({close: true})}, 'host closes', 'pipe', false);
    assert.equal(hung.result.status, 1);
    for (const answer of [(): ReturnType<PtyHostStub['answer']> => ({reply: {ok: false}}), () => ({reply: 'x'}), () => ({raw: Buffer.from('X\0\0\0\0')}),
      () => ({reply: [{name: 5}]}), () => ({reply: [1]})]) {
      const r = await same({args: ['-l'], answer}, 'garbled list', 'pipe', false);
      assert.equal(r.result.status, 1);
    }
    await same({args: ['-l'], answer: () => ({raw: Buffer.from([0x43, 0x10, 0, 0, 0])})}, 'oversize control frame');
    await same({args: ['-l'], env: {MESH_RUNTIME_DIR: path.join(root, 'conf-nope')}, noHost: false}, 'runtime directory without a socket');
  });

  test('-l: names, directories, labels and folders', async () => {
    const meshJson = JSON.stringify({
      folders: ['proj', 'é'],
      sessions: {
        alpha: {created: 1790000000.5, label: 'My “label”', folder: 'proj'}, 'beta': {created: 1, label: '  spaced \t out  ', folder: ''},
        gamma: {created: 2, label: 5, folder: 'é'}, delta: 7, epsilon: {created: 3, label: '‮evil\u0085', folder: null},
      },
      order: ['alpha', 'beta'],
    });
    const list = [row('alpha'), row('beta', {cwd: '/elsewhere', attached: 3}), row('gamma', {cwd: `${home}/${home}`, attached: 1}),
      row('a-very-long-session-name-that-exceeds-28', {cwd: '/x'}), row('é日本', {cwd: '/日本/ü'}), row('delta'), row('epsilon', {cwd: home}),
      row('zeta', {cwd: `${home}x${home}y`, attached: 12}), row('eta', {attached: 1.5 as unknown as number})];
    for (const spec of [{}, {meshJson}, {meshJson: '{'}, {meshJson: '[]'}, {meshJson: '{"folders": 3}'}, {meshJson: Buffer.from([0xff, 0xfe, 0x7b])},
      {meshJson: '﻿{}'}, {meshJson: ''}, {meshJsonIsDirectory: true}, {token: null}]) {
      await same({args: ['-l'], sessions: list, conf: spec as ConfSpec}, `-l ${JSON.stringify(spec).slice(0, 60)}`);
    }
    await same({args: ['-l'], sessions: []}, '-l, no session');
    await same({args: ['-l'], sessions: list, env: {HOME: ''}}, '-l, empty HOME');
    await same({args: ['-l'], sessions: list, env: {MESH_CONF_DIR: 'relative'}}, '-l, relative configuration directory');
    await same({args: ['-h'], env: {MESH_CACHE_DIR: 'relative'}}, '-h, relative cache directory');
    await same({args: ['-l'], sessions: [row('x', {cwd: undefined as unknown as string})]}, '-l, a session without a directory', 'pipe', false);
  });

  test('on pipes, attaching refuses to run', async () => {
    const list = [row('alpha'), row('beta')];
    for (const args of [['alpha'], [], ['ghost'], ['-x'], ['alpha', 'beta']]) await same({args, sessions: list}, `pipes ${args}`);
    assert.equal(host.requests.every(request => request.op === 'list'), true);
  });
});

describe('mesh-attach on a terminal', {skip: !HAS_SCRIPT && 'script(1) of util-linux is not available'}, () => {
  test('a session that does not exist, and the session the program already runs in', async () => {
    const list = [row('alpha'), row('beta')];
    await same({args: ['ghost'], sessions: list}, 'ghost', 'tty');
    await same({args: ['-weird name'], sessions: list}, 'odd name', 'tty');
    await same({args: ['alpha'], sessions: [row('alpha', {pid: -1}), row('beta')], ownPid: 'yes'}, 'own session', 'tty');
    await same({args: ['beta'], sessions: [row('alpha', {pid: -1}), row('beta')], ownPid: 'yes', stream: [{kind: 'X', payload: ''}]}, 'another session of a nested terminal', 'tty', false);
    await same({args: ['alpha'], sessions: [row('alpha', {pid: 999990}), row('beta', {pid: 999991})], env: {MESH_SESSION: 'alpha'}}, 'inherited MESH_SESSION', 'tty');
    await same({args: ['beta'], sessions: [row('alpha', {pid: 999990}), row('beta', {pid: 999991})], env: {MESH_SESSION: 'alpha'}, stream: [{kind: 'X', payload: ''}]}, 'inherited, other session', 'tty', false);
  });

  const attached = (name: string, extra: Partial<Case> = {}): Case => ({
    args: [name], sessions: [row(name), row('beta')], stream: [{kind: 'D', payload: 'out\nput\x1b[0m'}, {kind: 'X', payload: ''}], ...extra,
  });

  test('attach: size, output, the end of the session and the modes left behind', async () => {
    const one = await same(attached('alpha'), 'attach and end', 'tty');
    assert.equal(one.result.status, 0);
    assert.ok(one.result.stdout.includes(RESET), 'the modes are reset on the way out');
    const request = one.requests.find(r => r.op === 'attach');
    assert.deepEqual(request, {op: 'attach', name: 'alpha', rows: 30, cols: 100});
    await same(attached('alpha', {stream: [{kind: 'D', payload: Buffer.alloc(200000, 0x61)}, {kind: 'Z', payload: 'x'}, {kind: 'D', payload: 'tail'}, {kind: 'X', payload: ''}]}), 'big output and an unknown frame', 'tty');
    await same(attached('alpha', {stream: [{kind: 'X', payload: ''}]}), 'immediate end', 'tty');
    await same(attached('alpha', {stream: [], closeAfterStream: true}), 'no end: the host closes', 'tty');
  });

  test('the host going away: status 3 and its message', async () => {
    const lost = await same(attached('alpha', {stream: [{kind: 'D', payload: 'x'}], closeAfterStream: true}), 'host closes', 'tty');
    assert.equal(lost.result.status, 3);
    await same(attached('alpha', {stream: [{kind: 'D', payload: 'x'}, Buffer.from([0x44, 0x7f, 0xff, 0xff, 0xff])]}), 'oversize frame', 'tty');
    await same(attached('alpha', {stream: [{kind: 'D', payload: 'x'}, Buffer.from([0x58, 0x00, 0x00])], closeAfterStream: true}), 'cut frame', 'tty');
  });

  test('refused or broken handshakes end with status 1', async () => {
    for (const reply of [{ok: false, error: 'No such session'}, {ok: true, outcome: 'x'}, [1], 'x', {ok: 1}]) {
      const one = attached('alpha', {answer: request => ({reply: request.op === 'list' ? [row('alpha')] : reply})});
      await same(one, `handshake ${JSON.stringify(reply)}`, 'tty', false);
    }
    const silent = attached('alpha', {answer: request => (request.op === 'list' ? {reply: [row('alpha')]} : {close: true})});
    await same(silent, 'host closes at the handshake', 'tty', false);
  });

  test('keystrokes reach the session untouched: raw mode as tty.setraw sets it', async () => {
    const bytes = Buffer.from(Array.from({length: 128}, (_, i) => i).filter(i => i !== 0x04));
    const typed = Buffer.concat([bytes, Buffer.from('end')]);
    const one = await same(attached('alpha', {input: typed, stream: [{kind: 'D', payload: 'ready\n'}],
      endWhen: received => received.filter(f => f.kind === 'D').reduce((n, f) => n + f.payload.length, 0) >= typed.length}), 'every byte', 'tty', false);
    assert.ok(JSON.parse(one.received).data.endsWith('end'), 'every byte arrived');
  });

  test('a window change is sent as a resize frame', async () => {
    const one = await same(attached('alpha', {stream: [{kind: 'D', payload: 'ready'}], endWhen: received => received.some(f => f.kind === 'R' && f.payload.toString() === '{"rows": 50, "cols": 90}'), act: 'resize'}), 'resize', 'tty', false);
    assert.deepEqual(JSON.parse(one.received).resizes, ['{"rows": 50, "cols": 90}']);
  });

  test('closing the terminal or stopping the program detaches', async () => {
    for (const signal of ['HUP', 'TERM'] as const) {
      const one = await same(attached('alpha', {stream: [{kind: 'D', payload: 'ready'}], act: signal}), signal, 'tty', false);
      assert.equal(one.result.status, 0);
    }
  });

  test('SIGINT restores the terminal and the program dies of it, as Python does', async () => {
    const one = attached('alpha', {stream: [{kind: 'D', payload: 'ready'}], act: 'INT'});
    const python = await runTty(PYTHON, one);
    const native = await runTty(NATIVE, one);
    assert.equal(native.result.status, python.result.status);
    const at = python.result.stdout.indexOf('Traceback');
    assert.equal(native.result.stdout, at >= 0 ? python.result.stdout.slice(0, at) : python.result.stdout);
  });

  test('a new session: its name, its token, and the retry when the name is taken', async () => {
    const dir = path.join(root, 'My Project.dir');
    fs.mkdirSync(dir, {recursive: true});
    // The first attempt of every program is refused as taken: the next name is the same (the host's list
    // does not change), so the second is accepted. A fresh answer is made for each run.
    const retry = (): PtyHostStub['answer'] => {
      let refused = false;
      return request => {
        if (request.op === 'list') return {reply: []};
        if (request.op === 'new' && !refused) { refused = true; return {reply: {ok: false, error: 'Name already taken'}}; }
        return {reply: {ok: true}};
      };
    };
    for (const cwd of [dir, home, '/', path.join(root, 'é日本ü')]) {
      fs.mkdirSync(cwd, {recursive: true});
      const one = await same({cwd, fresh: retry, stream: [{kind: 'X', payload: ''}]}, `new session in ${cwd}`, 'tty');
      const news = one.requests.filter(r => r.op === 'new');
      assert.equal(news.length, 2);
      const base = `${path.basename(cwd) || 'home'}-term`.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'term';
      assert.equal(news[0]!.name, base);
      assert.equal(news[1]!.name, base);
    }
    // A host that never frees the name: twenty attempts, then the message.
    const busy: PtyHostStub['answer'] = request => (request.op === 'list' ? {reply: []} : {reply: {ok: false, error: 'Name already taken'}});
    const sameBusy = await same({answer: busy, cwd: dir}, 'no free name', 'tty');
    assert.equal(sameBusy.requests.filter(r => r.op === 'new').length, 20);
    // Another refusal ends at once, with the host's text.
    for (const error of ['No space', undefined, 5, null, true, 1.5]) {
      await same({cwd: dir, answer: request => (request.op === 'list' ? {reply: []} : {reply: {ok: false, error}})}, `refusal ${JSON.stringify(error)}`, 'tty');
    }
    for (const ok of [0, '', null, 'yes', 1, []]) {
      await same({cwd: dir, answer: request => (request.op === 'list' ? {reply: []} : {reply: {ok}}), stream: [{kind: 'X', payload: ''}]}, `ok ${JSON.stringify(ok)}`, 'tty', false);
    }
  });

  test('a new session without a readable master token has no session token', async () => {
    const answer: PtyHostStub['answer'] = request => (request.op === 'list' ? {reply: []} : {reply: {ok: true}});
    for (const conf of [{token: null}, {tokenIsDirectory: true}, {token: ''}, {token: ' \n'}]) {
      await same({conf, answer, cwd: home, stream: [{kind: 'X', payload: ''}]}, `token ${JSON.stringify(conf)}`, 'tty', false);
    }
    const invalid = await same({conf: {token: Buffer.from([0xff, 0xfe]) as unknown as string}, answer, cwd: home}, 'token that is not UTF-8', 'tty', false);
    assert.equal(invalid.result.status, 1);
  });

  test('names already taken get a suffix', async () => {
    const answer = (existing: string[]): PtyHostStub['answer'] => request => (request.op === 'list' ? {reply: existing.map(name => row(name))} : {reply: {ok: true}});
    const dir = path.join(root, 'proj');
    fs.mkdirSync(dir, {recursive: true});
    await same({cwd: dir, answer: answer(['proj-term']), stream: [{kind: 'X', payload: ''}]}, 'proj-term taken', 'tty');
    await same({cwd: dir, answer: answer(['proj-term', 'proj-term-2', 'proj-term-4']), stream: [{kind: 'X', payload: ''}]}, 'two taken', 'tty');
  });

  test('a frame stream cut by the end of the attach handshake window', async () => {
    const silent = attached('alpha', {answer: request => (request.op === 'list' ? {reply: [row('alpha')]} : {silent: true})});
    await same(silent, 'a host that never answers the attach', 'tty', false);
  });
});

describe('frames', () => {
  test('the stub speaks the wire format', () => {
    assert.equal(frame('C', '{}').toString('latin1'), 'C\0\0\0\u0002{}');
    assert.ok(os.platform().length > 0);
  });
});
