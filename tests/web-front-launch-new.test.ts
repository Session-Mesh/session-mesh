// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// POST /api/new answered by the front's launch owner (ocaml/web/lifecycle/launch_owner.ml) against server.py, each on
// its own home and real native PTY host, with fake agent programs in ~/.local/bin (the PATH a session's shell gets).
// Every answer must be equal but for the headers each server writes itself; the statuses are pinned. Then, on each
// side: what the PTY host recorded for each session (command, folder, meta), the identity registry's claims and the
// recent folders, after the per-side values (home, nonce, uuid, token, port) are replaced by placeholders, must be
// equal. Last, the session token each agent received is checked both ways against sessiontoken.py: the front's is
// exactly sessiontoken.issue(name, nonce) of that session (Python verifies it), and a token Python issues for a front
// session is accepted by the front on a session-token route, a forged one refused.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {installFakeClaude, MANAGED} from './claude-wake-lib.ts';
import {removeScratch, REPO, scratchHome} from './mesh-server-lib.ts';
import {waitFor} from './ptyhost-wire-lib.ts';
import {request as hostRequest} from './ptyhost-wire-lib.ts';
import {HOST, http, Side, type Normal} from './web-front-sides-lib.ts';
import {appendFixturePath} from './fixture-login-path.ts';

const PYTHON = process.env.MESH_PYTHON || 'python3';

/** A fake agent: answers --version, else records its environment and waits. */
function fakeAgent(bin: string, name: string, version: string): void {
  fs.writeFileSync(path.join(bin, name), `#!/bin/sh
case "$1" in --version) echo '${version}'; exit 0;; esac
printf '%s\n' "$0" "$@" > "$HOME/agent-argv-$MESH_SESSION"
env > "$HOME/agent-env-$MESH_SESSION"
exec sleep 600
`, {mode: 0o755});
}

function cookieHttp(method: string, target: string, token: string, body: string): Buffer {
  const cookie = crypto.createHmac('sha256', token).update('session-mesh').digest('hex');
  const payload = Buffer.from(body, 'utf8');
  const head = `${method} ${target} HTTP/1.1\r\nHost: ${HOST}\r\nOrigin: http://${HOST}\r\nCookie: mesh_auth=${cookie}\r\n` +
    `Content-Type: application/json\r\nContent-Length: ${payload.length}\r\nConnection: close\r\n\r\n`;
  return Buffer.concat([Buffer.from(head, 'latin1'), payload]);
}

function tokenHttp(target: string, token: string): Buffer {
  return Buffer.from(`GET ${target} HTTP/1.1\r\nHost: ${HOST}\r\nAuthorization: MeshSession ${token}\r\nConnection: close\r\n\r\n`, 'latin1');
}

/** The side's own values replaced by placeholders, in every string of a JSON value. */
function placeholders(side: Side, value: unknown): unknown {
  const text = JSON.stringify(value)
    .replaceAll(side.where.confDir, '<CONF>').replaceAll(side.where.home, '<HOME>').replaceAll(side.where.scratch, '<SCRATCH>')
    .replace(/ms1\.[A-Za-z0-9_-]+\.[0-9a-f]{32}\.[0-9a-f]{64}/g, '<TOKEN>')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/g, '<UUID>')
    .replace(/[0-9a-f]{32}/g, '<NONCE>')
    .replaceAll(`MESH_PORT=${side.where.port}`, 'MESH_PORT=<PORT>').replaceAll(`"${side.where.port}"`, '"<PORT>"');
  return JSON.parse(text);
}

function pythonToken(confDir: string, name: string, nonce: string): string {
  return execFileSync(PYTHON, ['-I', '-c', `
import pathlib, sys
sys.path.insert(0, ${JSON.stringify(REPO)})
import sessiontoken
sessiontoken.configure(pathlib.Path(sys.argv[1], "token").read_text().strip())
print(sessiontoken.issue(sys.argv[2], sys.argv[3]))
`, confDir, name, nonce], {encoding: 'utf8'}).trim();
}

function pythonSigned(confDir: string, token: string): unknown {
  return JSON.parse(execFileSync(PYTHON, ['-I', '-c', `
import json, pathlib, sys
sys.path.insert(0, ${JSON.stringify(REPO)})
import sessiontoken
sessiontoken.configure(pathlib.Path(sys.argv[1], "token").read_text().strip())
print(json.dumps(sessiontoken.signed(sys.argv[2])))
`, confDir, token], {encoding: 'utf8'}));
}

type Listed = {name: string; created: number; cwd: string; meta: Record<string, unknown>; [key: string]: unknown};

test('the front starts sessions as server.py does (POST /api/new), on a real PTY host', {timeout: 600_000}, async () => {
  const python = new Side('python', await scratchHome('front-new-py-'));
  const front = new Side('front', await scratchHome('front-new-oc-'));
  const sides = [python, front];
  let compared = 0;
  const statuses: [string, number][] = [];
  const failures: string[] = [];
  const both = async (name: string, make: (side: Side) => Buffer): Promise<Normal[]> => {
    const answers: Normal[] = [];
    for (const side of sides) answers.push(placeholders(side, await side.send(make(side))) as Normal);
    compared += 1;
    statuses.push([name, answers[0]!.status]);
    try { assert.deepEqual(answers[1], answers[0]); } catch {
      failures.push(`${name}:\n  python ${JSON.stringify(answers[0])}\n  front  ${JSON.stringify(answers[1])}`);
    }
    return answers;
  };
  const post = (name: string, body: string | ((side: Side) => string)) =>
    both(name, side => http('POST', '/api/new', side.token, typeof body === 'string' ? body : body(side)));
  try {
    for (const side of sides) {
      const bin = path.join(side.where.home, '.local', 'bin');
      fs.mkdirSync(bin, {recursive: true});
      fakeAgent(bin, 'claude', '2.1.100 (Claude Code)');
      fakeAgent(bin, 'codex', 'codex-cli 0.140.0');
      fakeAgent(bin, 'copilot', '1.0.0');
      fakeAgent(bin, 'gemini', '0.9.0');
      fs.mkdirSync(path.join(side.where.home, 'work', 'proj'), {recursive: true});
      fs.writeFileSync(path.join(side.where.home, 'work', 'a-file'), '');
      // the workspace roots: the home only (a folder outside it is refused, 403)
      const settings = path.join(side.where.scratch, 'launch-settings.json');
      fs.writeFileSync(settings, JSON.stringify({v: 1, workspace_roots: [side.where.home],
        enabled_agents: ['claude', 'codex', 'codex-yolo', 'opencode', 'agy', 'copilot', 'gemini', 'pi', 'vibe']}));
      side.where.env.MESH_LAUNCH_SETTINGS = settings;
      // one alias, "work", with a Claude folder, from a fake mesh-platform (accounts list and prepare)
      const folder = path.join(side.where.home, 'accounts', 'work-claude');
      const alias = JSON.stringify({id: 'work', label: 'Work', claude_config_dir: folder});
      const platform = path.join(side.where.scratch, 'mesh-platform');
      fs.writeFileSync(platform, `#!/bin/sh
case "$2" in
list) echo '{"accounts": [${alias}]}';;
prepare) [ "$4" = work ] && echo '{"account": ${alias}}' && exit 0; echo '{"error": "unknown alias"}'; exit 2;;
*) echo '{"error": "unsupported"}'; exit 2;;
esac
`, {mode: 0o755});
      side.where.env.MESH_MESH_PLATFORM_CMD = platform;
      fs.mkdirSync(side.where.confDir, {recursive: true, mode: 0o700});
      fs.writeFileSync(path.join(side.where.confDir, 'accounts.json'), '{}', {mode: 0o600});
      // a credential the login shell exports: an alias launch must unset it
      fs.writeFileSync(path.join(side.where.home, '.profile'), 'export ANTHROPIC_API_KEY=ambient-key\n');
      appendFixturePath(side.where.home, `${bin}:/usr/bin:/bin`);
      await side.startHost();
    }
    await python.startServer();
    fs.writeFileSync(path.join(front.where.confDir, 'token'), python.token + '\n', {mode: 0o600});
    fs.writeFileSync(path.join(front.where.confDir, 'cookie-generation'), '0\n', {mode: 0o600});
    await front.startServer();
    front.token = python.token;
    const cwd = (side: Side, rel = 'work/proj') => path.join(side.where.home, rel);

    // refusals
    await post('empty body', '');
    await post('not json', '{"cwd":');
    await post('array', '[]');
    await post('folder not found', side => JSON.stringify({cwd: cwd(side, 'nowhere')}));
    await post('outside the workspace roots', JSON.stringify({cwd: '/', name: 'root'}));
    await post('cwd with NUL', side => JSON.stringify({cwd: cwd(side) + '\u0000x'}));
    await post('cwd a file', side => JSON.stringify({cwd: cwd(side, 'work/a-file')}));
    await post('name of 300 characters', side => JSON.stringify({cwd: cwd(side), name: 'n'.repeat(300)}));
    await post('name ../x', side => JSON.stringify({cwd: cwd(side), name: '../x'}));
    await post('shell with account', side => JSON.stringify({cwd: cwd(side), account: 'work'}));
    await post('custom command with account', side => JSON.stringify({cwd: cwd(side), preset: 'custom', command: 'true', account: 'work'}));
    for (const [preset, options] of [['claude', '--session-id x'], ['claude', '--resume'], ['claude', '--permission-mode=bypassPermissions'],
      ['codex', '--dangerously-bypass-hook-trust'], ['codex', '-c approval_policy=never'], ['codex', 'resume'],
      ['gemini', '-y'], ['copilot', '--allow-all']])
      await post(`refused option: ${preset} ${options}`, side => JSON.stringify({cwd: cwd(side), preset, options}));
    const managed = {backend: 'codex', id: 'm1', context_revision: 'a'.repeat(64)};
    await post('managed profile with options', side => JSON.stringify({cwd: cwd(side), preset: 'codex', managed_profile: managed, options: '--x'}));
    await post('managed profile with account', side => JSON.stringify({cwd: cwd(side), preset: 'codex', managed_profile: managed, account: 'work'}));
    await post('unknown codex alias', side => JSON.stringify({cwd: cwd(side), preset: 'codex', account: 'nobody'}));
    await post('numeric account', side => JSON.stringify({cwd: cwd(side), preset: 'claude', account: 7}));
    await post('unknown preset', side => JSON.stringify({cwd: cwd(side), preset: 'nope'}));
    await post('invalid name', side => JSON.stringify({cwd: cwd(side), name: 'a b'}));
    await post('options not a string', side => JSON.stringify({cwd: cwd(side), preset: 'claude', options: 3}));
    await post('options for the shell', side => JSON.stringify({cwd: cwd(side), options: '--x'}));
    await post('options on two lines', side => JSON.stringify({cwd: cwd(side), preset: 'claude', options: 'a\nb'}));
    await post('a refused option', side => JSON.stringify({cwd: cwd(side), preset: 'claude', options: '--dangerously-skip-permissions'}));
    await post('a refused codex option', side => JSON.stringify({cwd: cwd(side), preset: 'codex', options: '--yolo'}));
    await post('account not an id', side => JSON.stringify({cwd: cwd(side), preset: 'claude', account: 'a b'}));
    await post('unknown account', side => JSON.stringify({cwd: cwd(side), preset: 'claude', account: 'nobody'}));
    await post('managed profile not a reference', side => JSON.stringify({cwd: cwd(side), preset: 'codex', managed_profile: {}}));
    await post('managed profile for claude', side => JSON.stringify({cwd: cwd(side), preset: 'claude',
      managed_profile: {id: 'codex/a', context_revision: 'a'.repeat(64)}}));
    await both('GET', side => http('GET', '/api/new', side.token));
    await both('no credential', () => Buffer.from(`POST /api/new HTTP/1.1\r\nHost: ${HOST}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`));
    await post('over 1 MiB', side => JSON.stringify({cwd: cwd(side), pad: 'x'.repeat(1 << 20)}));

    // starts
    await post('shell, named', side => JSON.stringify({cwd: cwd(side), name: 'sh1'}));
    await post('shell, same name again', side => JSON.stringify({cwd: cwd(side), name: 'sh1'}));
    await post('shell, default name', side => JSON.stringify({cwd: cwd(side)}));
    await post('custom command', side => JSON.stringify({cwd: cwd(side), preset: 'custom', command: '  echo hi  ', name: 'cmd1'}));
    await post('claude', side => JSON.stringify({cwd: cwd(side), preset: 'claude', name: 'c1'}));
    await post('claude with options', side => JSON.stringify({cwd: cwd(side), preset: 'claude', name: 'c2', options: "--model 'x y'"}));
    await post('codex', side => JSON.stringify({cwd: cwd(side), preset: 'codex', name: 'x1'}));
    await post('gemini', side => JSON.stringify({cwd: cwd(side), preset: 'gemini', name: 'g1'}));
    await post('copilot', side => JSON.stringify({cwd: cwd(side), preset: 'copilot', name: 'p1'}));
    await post('gemini in the home', side => JSON.stringify({cwd: side.where.home, preset: 'gemini', name: 'g2'}));
    await post('tilde folder', () => JSON.stringify({cwd: '~/work', name: 'tilde'}));
    await post('options null', side => JSON.stringify({cwd: cwd(side), preset: 'claude', name: 'c3', options: null}));
    await post('blank options on the shell', side => JSON.stringify({cwd: cwd(side), name: 'sh3', options: '   '}));
    await post('claude under the alias', side => JSON.stringify({cwd: cwd(side), preset: 'claude', name: 'a1', account: 'work'}));
    await both('from the browser', side => cookieHttp('POST', '/api/new', side.token, JSON.stringify({cwd: cwd(side, 'work'), name: 'b1'})));

    const expectedStatus: Record<string, number> = {
      'managed profile not a reference': 409, 'managed profile for claude': 409,
      'GET': 405, 'no credential': 401, 'over 1 MiB': 413, 'outside the workspace roots': 403,
      'managed profile with options': 409, 'managed profile with account': 409,
      'options null': 200, 'blank options on the shell': 200, 'claude under the alias': 200,
      'shell, named': 200, 'shell, same name again': 200, 'shell, default name': 200, 'custom command': 200,
      'claude': 200, 'claude with options': 200, 'codex': 200, 'gemini': 200, 'copilot': 200, 'tilde folder': 200,
      'from the browser': 200,
    };
    if (process.env.NEW_DEBUG) console.log(JSON.stringify(statuses), failures.join('\n'));
    assert.deepEqual(statuses, statuses.map(([name]) => [name, expectedStatus[name] ?? 400]), 'the statuses');
    assert.deepEqual(failures, [], `${failures.length} of ${compared} differ:\n${failures.join('\n')}`);

    // what each PTY host recorded
    const recorded = async (side: Side) => {
      const listed = await hostRequest(side.socket, {op: 'list'}) as Listed[];
      return listed.map(({created: _c, pid: _p, activity: _a, last_input: _l, ...rest}) => placeholders(side, rest))
        .sort((a, b) => String((a as Listed).name).localeCompare(String((b as Listed).name)));
    };
    assert.deepEqual(await recorded(front), await recorded(python), 'the sessions the PTY hosts run');
    // what each agent was started with: its words and the Mesh part of its environment
    const started = async (side: Side) => {
      const out: Record<string, unknown> = {};
      for (const name of ['c1', 'c2', 'c3', 'a1', 'x1', 'g1', 'p1']) {
        const argv = path.join(side.where.home, `agent-argv-${name}`), env = path.join(side.where.home, `agent-env-${name}`);
        await waitFor(`${side.label}: ${name} started`, 15000, async () => fs.existsSync(env) && fs.statSync(env).size > 0);
        out[name] = placeholders(side, {
          argv: fs.readFileSync(argv, 'utf8').split('\n'),
          env: fs.readFileSync(env, 'utf8').split('\n').filter(line => /^(MESH_|CODEX_|CLAUDE_|GEMINI_|OPENCODE_|COPILOT_|ANTHROPIC_)/.test(line)).sort(),
        });
      }
      return out;
    };
    const startedFront = await started(front);
    // the alias launch: the alias's folder, no ambient credential; a default launch keeps the ambient one
    const envOf = (name: string) => (startedFront[name] as {env: string[]}).env;
    assert.ok(envOf('a1').includes('CLAUDE_CONFIG_DIR=<HOME>/accounts/work-claude'), JSON.stringify(envOf('a1')));
    assert.ok(!envOf('a1').some(line => line.startsWith('ANTHROPIC_API_KEY=')), JSON.stringify(envOf('a1')));
    assert.ok(envOf('c1').includes('ANTHROPIC_API_KEY=ambient-key'), 'the ambient credential reaches a default launch');
    if (process.env.NEW_DEBUG) console.log(JSON.stringify(startedFront, null, 1));
    assert.deepEqual(startedFront, await started(python), 'the agents\' words and environment');
    // the identity registry: the conversation each Claude launch claimed
    const claims = (side: Side) => {
      const registry = JSON.parse(fs.readFileSync(path.join(side.where.confDir, 'session-identities.json'), 'utf8')) as
        {entries: Record<string, unknown>[]};
      return registry.entries.map(({observed_at: _o, session, ...rest}) => {
        // the creation time is each host's own, filled in by the listing round that records it
        const {created, ...incarnation} = session as Record<string, unknown>;
        return placeholders(side, {...rest, session: {...incarnation, created: created === null ? null : 'known'}});
      });
    };
    assert.deepEqual(claims(front), claims(python), 'the identity claims');
    assert.equal((claims(front) as unknown[]).length, 4, 'c1, c2, c3 and a1 claimed');
    // the recent folders: only the browser's start records one
    const recent = (side: Side) => placeholders(side,
      (JSON.parse(fs.readFileSync(path.join(side.where.confDir, 'settings.json'), 'utf8')) as {recent_folders?: unknown}).recent_folders);
    assert.deepEqual(recent(front), recent(python), 'the recent folders');
    assert.deepEqual(recent(front), ['<HOME>/work'], 'only the browser\'s start is recorded');

    // the session token, both ways
    for (const side of sides) {
      const listed = await hostRequest(side.socket, {op: 'list'}) as Listed[];
      const c1 = listed.find(item => item.name === 'c1')!;
      const nonce = String(c1.meta.nonce);
      const dump = path.join(side.where.home, 'agent-env-c1');
      await waitFor(`${side.label}: the agent's environment`, 15000, async () => fs.existsSync(dump) && fs.statSync(dump).size > 0);
      const env = new Map(fs.readFileSync(dump, 'utf8').split('\n').map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
      const token = env.get('MESH_SESSION_TOKEN')!;
      assert.equal(env.get('MESH_SESSION'), 'c1');
      assert.equal(token, pythonToken(side.where.confDir, 'c1', nonce), `${side.label}: the token is sessiontoken.issue(name, nonce)`);
      assert.deepEqual(pythonSigned(side.where.confDir, token), ['c1', nonce], `${side.label}: sessiontoken.signed accepts it`);
    }
    const c1 = (await hostRequest(front.socket, {op: 'list'}) as Listed[]).find(item => item.name === 'c1')!;
    const issued = pythonToken(front.where.confDir, 'c1', String(c1.meta.nonce));
    const accepted = await front.send(tokenHttp('/api/board/@self', issued));
    assert.equal(accepted.status, 200, `the front accepts a token Python issued: ${JSON.stringify(accepted)}`);
    assert.deepEqual(JSON.parse(accepted.body), {elements: [], appState: {}, files: {}, version: 0}, 'the session\'s own board');
    const forged = issued.slice(0, -1) + (issued.endsWith('0') ? '1' : '0');
    assert.equal((await front.send(tokenHttp('/api/board/@self', forged))).status, 401, 'a forged token is refused');

    for (const side of sides)
      assert.doesNotMatch(side.output(), /handler failed|Traceback|not recorded/, `${side.label}: a failure was logged`);
    console.log(`new: ${compared} requests compared, 0 differ`);
  } finally {
    for (const side of sides) {
      await side.stopServer().catch(() => undefined);
      await side.stopHost().catch(() => undefined);
      removeScratch(side.where.scratch);
    }
  }
});

test('native Claude launches get the wake socket of their own incarnation', {
  timeout: 60_000, skip: MANAGED.length > 0 && 'managed Claude settings affect socket delivery',
}, async () => {
  const {bin, PATH, MESH_BIN_DIR} = installFakeClaude();
  let front: Side | undefined;
  try {
    const where = await scratchHome('cw-', {PATH, MESH_BIN_DIR});
    const side = new Side('front', where);
    front = side;
    const localBin = path.join(where.home, '.local', 'bin');
    fs.mkdirSync(localBin, {recursive: true});
    fs.symlinkSync(path.join(bin, 'claude'), path.join(localBin, 'claude'));
    fs.writeFileSync(path.join(where.home, '.profile'), 'export PATH="$HOME/.local/bin:$PATH"\n', {mode: 0o600});
    side.token = crypto.randomBytes(32).toString('hex');
    fs.mkdirSync(where.confDir, {recursive: true, mode: 0o700});
    fs.writeFileSync(path.join(where.confDir, 'token'), `${side.token}\n`, {mode: 0o600});
    fs.writeFileSync(path.join(where.confDir, 'cookie-generation'), '0\n', {mode: 0o600});
    const settings = path.join(where.scratch, 'launch-settings.json');
    fs.writeFileSync(settings, JSON.stringify({v: 1, workspace_roots: [where.home], enabled_agents: ['claude']}));
    where.env.MESH_LAUNCH_SETTINGS = settings;
    await side.startHost();
    await side.startServer();

    const sockets: string[] = [];
    for (const name of ['wake-one', 'wake-two']) {
      const cwd = path.join(where.home, name);
      fs.mkdirSync(cwd);
      const response = await side.send(http('POST', '/api/new', side.token, JSON.stringify({cwd, name, preset: 'claude'})));
      assert.equal(response.status, 200, response.body);
      await waitFor(`${name} recorded its launch`, 10_000, () => fs.existsSync(path.join(cwd, 'token')));
      const listing = await hostRequest(side.socket, {op: 'list'}) as Listed[];
      const nonce = listing.find(item => item.name === name)?.meta.nonce;
      assert.ok(typeof nonce === 'string' && /^[0-9a-f]{32}$/.test(nonce), `${name} has a native incarnation nonce`);
      const nameHash = crypto.createHash('sha256').update('session-mesh/claude-wake\0' + nonce).digest('hex').slice(0, 20);
      const socket = path.join(path.dirname(side.socket), 'claude-wake', `${nameHash}.sock`);
      const argv = JSON.parse(fs.readFileSync(path.join(cwd, 'argv.json'), 'utf8')) as string[];
      const flag = '--messaging-socket-path';
      assert.equal(argv.filter(word => word === flag || word.startsWith(`${flag}=`)).length, 1);
      assert.deepEqual(argv.slice(-2), [flag, socket], `${name} uses the socket for its own nonce`);
      assert.ok(argv.every(word => !word.includes('crossSessionInbound')), 'the launch leaves Claude policy to its settings');
      await waitFor(`${name} bound its socket`, 5_000, () => fs.existsSync(socket));
      assert.ok(fs.lstatSync(socket).isSocket());
      sockets.push(socket);
    }
    assert.equal(new Set(sockets).size, 2, 'Claude sessions have distinct sockets');
  } finally {
    if (front) {
      await front.stopServer().catch(() => undefined);
      await front.stopHost().catch(() => undefined);
      removeScratch(front.where.scratch);
    }
    removeScratch(bin);
  }
});
