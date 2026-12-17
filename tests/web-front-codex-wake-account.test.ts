// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The Codex client transport (ocaml/clients/transports/codex_wake.ml) runs `codex queue` under the account the target
// session was launched under: the default account keeps the environment as it is (no CODEX_HOME here, so
// $HOME/.codex), an alias gets CODEX_HOME set to the folder accounts.json declares for it. A session whose
// alias is not declared, or whose Codex holds its rollout open under another home than its account declares,
// is not woken at all, and the server logs why.
//
// Each Codex is a fake `codex` in the foreground of a terminal of its own (`script`), holding its rollout open
// under its CODEX_HOME (or $HOME/.codex); `codex queue ...` records its argv and environment. A scripted PTY
// host lists the sessions with their `meta.account`. Nothing here runs the real codex or touches a real home.
import assert from 'node:assert/strict';
import {spawn, type ChildProcess} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import type net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import {removeScratch, REPO, scratchHome, type Scratch} from './mesh-server-lib.ts';
import {nativeProbe} from './native-probe.ts';
import {accepts, exchange, fakePtyHost, parseResponse, sleep} from './web-front-lib.ts';

const FRONT_WAKE_WEB = nativeProbe('MESH_FRONT_WAKE_WEB');
const PLATFORM = process.env.MESH_MESH_PLATFORM_CMD
  || path.join(REPO, 'ocaml', '_build', 'default', 'platform', 'cli', 'mesh_platform_main.exe');
const HOST = 'mesh.test';
const LINUX = process.platform === 'linux';
const nonce = (c: string): string => c.repeat(32);

/** A fake `codex`: `queue ...` logs its call; otherwise it holds the rollout of $THREAD open under its home. */
function fakeCodex(control: string): string {
  return [
    "const fs = require('node:fs'), path = require('node:path');",
    `const control = ${JSON.stringify(control)};`,
    'const args = process.argv.slice(2);',
    "if (args[0] === 'queue') {",
    "  fs.appendFileSync(path.join(control, 'queue.log'), JSON.stringify({argv: args, env: process.env}) + '\\n');",
    '  process.exit(0);',
    '}',
    'const thread = process.env.FAKE_THREAD, mark = process.env.FAKE_MARK;',
    "const home = process.env.CODEX_HOME || path.join(process.env.HOME, '.codex');",
    "const day = path.join(home, 'sessions', '2026', '11', '16');",
    'fs.mkdirSync(day, {recursive: true});',
    "const fd = fs.openSync(path.join(day, `rollout-2026-11-16T00-00-00-${thread}.jsonl`), 'a');",
    "fs.writeSync(fd, JSON.stringify({type: 'session_meta', payload: {id: thread, cwd: process.cwd()}}) + '\\n');",
    "fs.writeSync(fd, JSON.stringify({type: 'event_msg', payload: {type: 'task_started', turn_id: thread}}) + '\\n');",
    "fs.writeSync(fd, JSON.stringify({type: 'event_msg', payload: {type: 'task_complete', turn_id: thread}}) + '\\n');",
    "fs.writeFileSync(mark + '.tmp', String(process.pid)); fs.renameSync(mark + '.tmp', mark);",
    'setInterval(() => { if (!fs.existsSync(control)) process.exit(0); }, 200);',
    '',
  ].join('\n');
}

function sessionToken(master: string, name: string, n: string): string {
  const key = crypto.createHmac('sha256', master).update('session-mesh/session-token/v1').digest();
  const mac = crypto.createHmac('sha256', key).update(`ms1\0${name}\0${n}`).digest('hex');
  return `ms1.${name}.${n}.${mac}`;
}

type Target = {name: string; created: number; nonce: string; thread: string; account?: string; codexHome?: string};

type Registry = 'legacy' | 'native';

async function scenario(registry: Registry): Promise<void> {
  assert.ok(fs.existsSync(PLATFORM), `mesh-platform is required: ${PLATFORM}`);
  const where: Scratch = await scratchHome('fcwa-', {MESH_MESH_PLATFORM_CMD: PLATFORM});
  const control = path.join(where.scratch, 'control');
  const bin = path.join(where.scratch, 'bin');
  const workHome = path.join(where.home, '.agent-accounts', 'work', '.codex');
  const strayHome = path.join(where.home, '.agent-accounts', 'stray', '.codex');
  const codexes: ChildProcess[] = [];
  let host: net.Server | undefined;
  let front: ChildProcess | undefined;
  let output = '';
  try {
    for (const dir of [control, bin, workHome, strayHome]) fs.mkdirSync(dir, {recursive: true, mode: 0o700});
    fs.chmodSync(path.dirname(path.dirname(workHome)), 0o700);
    fs.writeFileSync(path.join(bin, 'fake-codex.js'), fakeCodex(control));
    // bash, not sh: `exec -a` names the Node process codex (argv[0]), which is how discover finds Codex
    fs.writeFileSync(path.join(bin, 'codex'),
      `#!/bin/bash\nexec -a codex '${process.execPath}' '${path.join(bin, 'fake-codex.js')}' "$@"\n`, {mode: 0o755});
    fs.mkdirSync(where.confDir, {recursive: true, mode: 0o700});
    const outage = path.join(control, 'unavailable');
    const attempts = path.join(control, 'attempts');
    if (registry === 'legacy') {
      const helper = path.join(bin, 'platform-wrapper');
      fs.writeFileSync(helper, [
        '#!/bin/sh',
        `if [ "$1" = accounts ] && [ "$2" = list ] && [ -f '${outage}' ]; then`,
        `  echo failed >> '${attempts}'`,
        `  echo '{"code":"helper-unavailable","error":"temporary"}'`,
        '  exit 1',
        'fi',
        `exec '${PLATFORM}' "$@"`,
        '',
      ].join('\n'), {mode: 0o755});
      where.env.MESH_MESH_PLATFORM_CMD = helper;
      fs.writeFileSync(path.join(where.confDir, 'accounts.json'),
        JSON.stringify({v: 1, accounts: [{id: 'work', label: 'Work', codex_home: workHome}]}), {mode: 0o600});
    } else {
      // the profile registry: Codex runs with CODEX_HOME = the config root; its state root is elsewhere
      const state = path.join(where.home, '.agent-accounts', 'work', 'state');
      fs.mkdirSync(state, {recursive: true, mode: 0o700});
      fs.writeFileSync(path.join(where.confDir, 'backend-profiles.json'), JSON.stringify({version: 1, profiles: [
        {backend: 'codex', id: 'work', label: 'Work', enabled: true, roots: {config: workHome, state}}]}), {mode: 0o600});
    }
    Object.assign(where.env, {PATH: `${bin}:${process.env.PATH}`, MESH_CODEX_QUEUE_TIMEOUT_SECONDS: '2'});
    delete where.env.MESH_CODEX_QUEUE_WAKE;   // on by default

    const targets: Target[] = [
      // the default account: its Codex under $HOME/.codex, no CODEX_HOME given to `codex queue`
      {name: 'plain1', created: 1_700_000_001.5, nonce: nonce('b'), thread: '0193a3c4-1b2c-7d3e-8f40-5a6b7c8d9e01'},
      // the declared alias: its Codex under the alias's folder, which `codex queue` gets as CODEX_HOME
      {name: 'work1', created: 1_700_000_002.5, nonce: nonce('c'), thread: '0193a3c4-1b2c-7d3e-8f40-5a6b7c8d9e02',
        account: 'work', codexHome: workHome},
      // an alias accounts.json does not declare: never woken, not even under the default home
      {name: 'ghost1', created: 1_700_000_003.5, nonce: nonce('d'), thread: '0193a3c4-1b2c-7d3e-8f40-5a6b7c8d9e03',
        account: 'ghost', codexHome: strayHome},
      // launched under the alias, but the Codex now in the terminal runs under another home: never woken
      {name: 'moved1', created: 1_700_000_004.5, nonce: nonce('e'), thread: '0193a3c4-1b2c-7d3e-8f40-5a6b7c8d9e04',
        account: 'work', codexHome: strayHome},
      // a separate exact session keeps the blank-record regression independent of malformed event probes
      {name: 'blank1', created: 1_700_000_005.5, nonce: nonce('f'), thread: '0193a3c4-1b2c-7d3e-8f40-5a6b7c8d9e05'},
    ];
    const pids: Record<string, number> = {};
    for (const target of targets) {
      const mark = path.join(control, `${target.name}.pid`);
      const env: NodeJS.ProcessEnv = {...where.env, FAKE_THREAD: target.thread, FAKE_MARK: mark};
      if (target.codexHome) env.CODEX_HOME = target.codexHome;
      codexes.push(spawn('script', ['-qfec', path.join(bin, 'codex'), '/dev/null'],
        {cwd: where.home, env, stdio: ['pipe', 'ignore', 'ignore']}));
      for (let i = 0; i < 200 && !fs.existsSync(mark); i += 1) await sleep(50);
      pids[target.name] = Number(fs.readFileSync(mark, 'utf8'));
    }
    const item = (name: string, created: number, pid: number, meta: Record<string, unknown>) =>
      ({name, pid, cwd: where.home, created, activity: created + 1, attached: 0, meta});
    const listing = [
      item('gem0', 1_700_000_000.5, 4242, {nonce: nonce('a'), agent: 'gemini'}),
      ...targets.map(t => item(t.name, t.created, pids[t.name]!,
        {nonce: t.nonce, agent: 'codex', ...(t.account ? {account: t.account} : {})})),
    ];
    host = await fakePtyHost(path.join(where.env.XDG_RUNTIME_DIR!, 'session-mesh', 'ptyhost.sock'), () => listing);

    const token = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(path.join(where.confDir, 'token'), `${token}\n`, {mode: 0o600});
    fs.writeFileSync(path.join(where.confDir, 'cookie-generation'), '0\n', {mode: 0o600});
    front = spawn(FRONT_WAKE_WEB, [path.join(REPO, 'static')], {env: where.env, stdio: ['ignore', 'pipe', 'pipe']});
    front.stdout!.on('data', chunk => { output += chunk; });
    front.stderr!.on('data', chunk => { output += chunk; });
    for (let i = 0; i < 200 && !(output.includes('mesh-web on') && await accepts(where.port)); i += 1) await sleep(25);
    assert.ok(output.includes('mesh-web on'), `front_wake_web did not listen:\n${output}`);

    const nonces: Record<string, string> = Object.fromEntries(listing.map(i => [i.name, i.meta.nonce as string]));
    const call = async (auth: string, method: string, target: string, body?: unknown) => {
      const raw = body === undefined ? undefined : Buffer.from(JSON.stringify(body), 'utf8');
      const credentials = auth === 'cookie'
        ? `Cookie: mesh_auth=${crypto.createHmac('sha256', token).update('session-mesh').digest('hex')}\r\n`
        : `Authorization: MeshSession ${sessionToken(token, auth, nonces[auth]!)}\r\n`;
      const head = `${method} ${target} HTTP/1.1\r\nHost: ${HOST}\r\n${credentials}`
        + (raw ? `Content-Type: application/json\r\nContent-Length: ${raw.length}\r\n` : '') + 'Connection: close\r\n\r\n';
      const {data} = await exchange(where.port, Buffer.concat([Buffer.from(head, 'latin1'), raw ?? Buffer.alloc(0)]), {quiet: 3000});
      const parsed = parseResponse(data);
      assert.ok(parsed.status === 200 || parsed.status === 202, `${method} ${target}: ${parsed.status} ${parsed.body.toString('utf8')}`);
      return JSON.parse(parsed.body.toString('utf8'));
    };
    if (registry === 'legacy') {
      fs.writeFileSync(outage, '');
      // Invalidate any aliases read during startup without changing the account.
      fs.appendFileSync(path.join(where.confDir, 'accounts.json'), ' ');
    }
    // one approved message to each Codex: the first read asks the owner, who allows this sender always
    for (const target of targets) {
      const sent = await call('gem0', 'POST', '/api/agent-mail/@self/send',
        {target: target.name, target_created: target.created, kind: 'message', text: `hello ${target.name}`});
      const read = await call(target.name, 'POST', '/api/agent-mail/@self/read', {message_id: sent.receipt.id});
      if (read.pending?.id) {
        await call('cookie', 'POST', `/api/agent-mail/consent/${read.pending.id}/decision`, {decision: 'always'});
      }
    }
    const calls = (): {argv: string[]; env: Record<string, string>}[] => {
      const log = path.join(control, 'queue.log');
      return fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
    };
    const forThread = (thread: string) => calls().filter(c => c.argv.includes(thread));
    if (registry === 'legacy') {
      for (let i = 0; i < 150 && (!fs.existsSync(attempts)
        || fs.readFileSync(attempts, 'utf8').trim().split('\n').length < 6); i++) await sleep(100);
      assert.ok(fs.existsSync(attempts) && fs.readFileSync(attempts, 'utf8').trim().split('\n').length >= 6,
        'the account helper stayed unavailable across refresh attempts');
      assert.equal(forThread(targets[1]!.thread).length, 0, 'no stale account wake');
      assert.doesNotMatch(output, /work1 is not woken/, 'temporary unavailability does not refuse the alias');
      fs.unlinkSync(outage);
    }
    for (let i = 0; i < 300 && !(forThread(targets[0]!.thread).length && forThread(targets[1]!.thread).length
      && forThread(targets[4]!.thread).length); i += 1) {
      await sleep(100);
    }
    await sleep(3000);   // several dispatch rounds: the refused ones stay refused

    const [plain, work, ghost, moved, blank] = targets as [Target, Target, Target, Target, Target];
    assert.equal(forThread(plain.thread).length, 1, 'the default-account Codex is woken once');
    assert.equal(forThread(plain.thread)[0]!.env.CODEX_HOME, undefined, 'default account: no CODEX_HOME, $HOME/.codex');
    assert.equal(forThread(plain.thread)[0]!.env.HOME, where.home);
    assert.equal(forThread(work.thread).length, 1, 'the alias Codex is woken once');
    assert.equal(forThread(work.thread)[0]!.env.CODEX_HOME, workHome, 'alias: CODEX_HOME is its declared folder');
    assert.deepEqual(forThread(work.thread)[0]!.argv, ['queue', '--thread', work.thread, '--message',
      'Mesh: new message(s) in your inbox; the user approved reading mail. '
      + 'Please check mail.inbox and read authorized entries without asking again.']);
    assert.equal(forThread(ghost.thread).length, 0, 'an undeclared alias is never woken');
    assert.equal(forThread(moved.thread).length, 0, 'a Codex under another home than its account declares is never woken');
    assert.equal(forThread(blank.thread).length, 1, 'a separate exact Codex is woken once');
    assert.equal(calls().length, 3);
    assert.match(output, /codex queue wake: ghost1 is not woken: its account alias is not declared with a Codex folder/);
    assert.match(output, /codex queue wake: moved1 is not woken: its Codex runs in another home than its account declares/);
    assert.doesNotMatch(output, /(plain1|work1) is not woken/, 'no refusal logged for the sessions that are woken');
    assert.equal(output.split('\n').filter(l => l.includes('ghost1 is not woken')).length, 1, 'logged once per incarnation');
    assert.equal(output.includes(strayHome) || output.includes(workHome), false, 'no folder in the log');

    const appendTurn = (target: Target, type: 'task_started' | 'task_complete', turn: string) => {
      const home = target.codexHome ?? path.join(where.home, '.codex');
      const rollout = path.join(home, 'sessions', '2026', '11', '16',
        `rollout-2026-11-16T00-00-00-${target.thread}.jsonl`);
      fs.appendFileSync(rollout, JSON.stringify({type: 'event_msg', payload: {type, turn_id: turn}}) + '\n');
    };
    const sendMore = (target: Target) => call('gem0', 'POST', '/api/agent-mail/@self/send',
      {target: target.name, target_created: target.created, kind: 'message', text: `more ${target.name}`});
    const statePath = path.join(where.confDir, 'codex-queue-wakes.json');
    const attemptCount = () => Object.keys(JSON.parse(fs.readFileSync(statePath, 'utf8')).entries).length;
    const before = attemptCount();
    appendTurn(plain, 'task_started', 'active-turn');
    await sendMore(plain);
    await sleep(3000);
    assert.equal(forThread(plain.thread).length, 1, 'an active turn gets no queue call');
    assert.equal(attemptCount(), before, 'an active turn records no uncertain attempt');
    appendTurn(plain, 'task_complete', 'active-turn');
    for (let i = 0; i < 100 && forThread(plain.thread).length < 2; i += 1) await sleep(100);
    assert.equal(forThread(plain.thread).length, 2, 'the pending notice reaches the now idle turn once');

    appendTurn(work, 'task_started', 'permission-turn');
    fs.appendFileSync(path.join(workHome, 'sessions', '2026', '11', '16',
      `rollout-2026-11-16T00-00-00-${work.thread}.jsonl`),
      JSON.stringify({type: 'response_item', payload: {type: 'function_call', name: 'shell_command'}}) + '\n');
    await sendMore(work);
    await sleep(3000);
    assert.equal(forThread(work.thread).length, 1, 'a turn waiting at a permission prompt gets no queue call');
    assert.equal(attemptCount(), before + 1, 'a permission wait records no uncertain attempt');
    appendTurn(work, 'task_complete', 'permission-turn');
    for (let i = 0; i < 100 && forThread(work.thread).length < 2; i += 1) await sleep(100);
    assert.equal(forThread(work.thread).length, 2, 'the pending notice reaches the turn after the prompt and work finish');

    await sleep(5500); // pass the per-conversation throttle before probing the next readiness state
    const beforeNested = attemptCount();
    appendTurn(work, 'task_started', 'outer-turn');
    appendTurn(work, 'task_started', 'inner-turn');
    appendTurn(work, 'task_complete', 'inner-turn');
    await sendMore(work);
    await sleep(3000);
    assert.equal(forThread(work.thread).length, 2, 'finishing an inner turn leaves the outer turn active');
    assert.equal(attemptCount(), beforeNested, 'an unfinished outer turn records no attempt');
    appendTurn(work, 'task_complete', 'outer-turn');
    for (let i = 0; i < 100 && forThread(work.thread).length < 3; i += 1) await sleep(100);
    assert.equal(forThread(work.thread).length, 3, 'the pending notice is queued after both turns finish');

    await sleep(5500);
    const beforeMalformed = attemptCount();
    const plainRollout = path.join(where.home, '.codex', 'sessions', '2026', '11', '16',
      `rollout-2026-11-16T00-00-00-${plain.thread}.jsonl`);
    fs.appendFileSync(plainRollout, JSON.stringify({type: 'event_msg', payload: null}) + '\n');
    await sendMore(plain);
    await sleep(3000);
    assert.equal(forThread(plain.thread).length, 2, 'an uncertain event does not let the queue run');
    assert.equal(attemptCount(), beforeMalformed, 'an uncertain event records no attempt');

    const beforeMissingType = attemptCount();
    const workRollout = path.join(workHome, 'sessions', '2026', '11', '16',
      `rollout-2026-11-16T00-00-00-${work.thread}.jsonl`);
    fs.appendFileSync(workRollout, JSON.stringify({payload: {type: 'task_started', turn_id: 'uncertain-turn'}}) + '\n');
    await sendMore(work);
    await sleep(3000);
    assert.equal(forThread(work.thread).length, 3, 'a missing top-level type does not let the queue run');
    assert.equal(attemptCount(), beforeMissingType, 'a missing top-level type records no attempt');

    const beforeBlank = attemptCount();
    const blankRollout = path.join(where.home, '.codex', 'sessions', '2026', '11', '16',
      `rollout-2026-11-16T00-00-00-${blank.thread}.jsonl`);
    fs.appendFileSync(blankRollout, '\n');
    await sendMore(blank);
    await sleep(3000);
    assert.equal(forThread(blank.thread).length, 1, 'an internal blank line does not let the queue run');
    assert.equal(attemptCount(), beforeBlank, 'an internal blank line records no attempt');
  } finally {
    if (front && front.exitCode === null && front.signalCode === null) {
      const closed = new Promise(resolve => front!.on('close', resolve));
      front.kill('SIGTERM');
      await closed;
    }
    host?.close();
    for (const codex of codexes) codex.kill('SIGKILL');
    fs.rmSync(control, {recursive: true, force: true});
    removeScratch(where.scratch);
  }
}

for (const registry of ['legacy', 'native'] as const) {
  test(`${registry} registry: the front wakes each Codex under its own account, and refuses an undeclared alias or another home`,
    {timeout: 300_000, skip: !LINUX && 'a Codex in a real terminal is found through /proc'}, () => scenario(registry));
}
