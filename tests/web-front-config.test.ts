// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The configuration routes (GET /api/config, POST /api/config/elevate, /elevate/revoke, /launch, /launch-options,
// GET /api/dirs, POST /api/dirs/recent) answered by mesh-web's configuration owner (ocaml/front_state/config,
// ocaml/web/config_routes.ml). The server has a PTY host stand-in on its socket (this process, answering what its
// mode names) and a mesh-platform stand-in declaring an account alias, so the report's host facts and the aliases'
// login files in the deny list are checked too. One sequence of requests runs in turn, with the elevation cookie the
// server gave. Each answer (status, headers with the elevation nonce written <nonce>, body) and the three files the
// routes write (launch settings, agent options, runner settings) must equal those recorded in
// tests/fixtures/golden/web-front-config.json, server.py's, with the home, scratch and checkout directories written <home>,
// <scratch> and <repo> and the revisions, which hash file bytes holding those paths, written <rev>. MESH_WRITE_VECTORS=1
// rewrites the file from the server the harness starts.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import {isDeepStrictEqual} from 'node:util';
import {GOLDEN_DIR} from './helpers/golden.ts';
import {REPO, removeScratch, runServer, scratchHome, stopServer, type Scratch} from './mesh-server-lib.ts';
import {exchange, parseResponse, sleep} from './web-front-lib.ts';

const GOLDEN = path.join(GOLDEN_DIR, 'web-front-config.json');
const WRITE = process.env.MESH_WRITE_VECTORS === '1';
const VOLATILE = new Set(['date', 'connection', 'keep-alive', 'server']);
const HOST = 'mesh.test';
const NONCE = 'ab'.repeat(16);

type Auth = 'cookie' | 'bearer' | 'none' | 'session-token' | 'cookie-and-authorization';

type HostMode = 'list' | 'not-a-list' | 'refused' | 'not-json' | 'other-kind' | 'close' | 'absent';

type Side = {scratch: Scratch; settings: string; options: string; runner: string; elevation: string | null; token: string;
  host: {mode: HostMode; server: net.Server | null; socket: string; connections: Set<net.Socket>}; platform: string};

type Vector = {
  name: string;
  path: string;
  method?: string;
  body?: string | ((side: Side) => string);
  contentType?: string | null;
  auth?: Auth;
  elevated?: boolean;          // send this side's elevation cookie (default: true)
  headers?: string[];
  setup?: (side: Side) => void | Promise<void>;
};

function sessionToken(master: string): string {
  const key = crypto.createHmac('sha256', master).update('session-mesh/session-token/v1').digest();
  const mac = crypto.createHmac('sha256', key).update(`ms1\0agent1\0${NONCE}`).digest('hex');
  return `ms1.agent1.${NONCE}.${mac}`;
}

const sha = (file: string): string | null => {
  try { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); } catch { return null; }
};

function requestOf(v: Vector, side: Side): Buffer {
  const cookie = crypto.createHmac('sha256', side.token).update('session-mesh').digest('hex');
  const cookies = [`mesh_auth=${cookie}`];
  if (v.elevated !== false && side.elevation) cookies.push(`mesh_elev=${side.elevation}`);
  let auth = '';
  switch (v.auth ?? 'cookie') {
    case 'cookie': auth = `Cookie: ${cookies.join('; ')}\r\n`; break;
    case 'cookie-and-authorization': auth = `Cookie: ${cookies.join('; ')}\r\nAuthorization: Bearer ${side.token}\r\n`; break;
    case 'bearer': auth = `Authorization: Bearer ${side.token}\r\n`; break;
    case 'none': auth = ''; break;
    case 'session-token': auth = `Authorization: MeshSession ${sessionToken(side.token)}\r\n`; break;
  }
  const text = typeof v.body === 'function' ? v.body(side) : v.body ?? '';
  const body = Buffer.from(text, 'utf8');
  const type = v.contentType === undefined ? 'application/json' : v.contentType;
  const head = `${v.method ?? 'POST'} ${v.path} HTTP/1.1\r\nHost: ${HOST}\r\n${auth}` + (type ? `Content-Type: ${type}\r\n` : '')
    + (v.headers ?? []).map(h => `${h}\r\n`).join('') + `Content-Length: ${body.length}\r\nConnection: close\r\n\r\n`;
  return Buffer.concat([Buffer.from(head, 'latin1'), body]);
}

const elevate = (side: Side): string => JSON.stringify({token: side.token});
const launchBody = (agents: unknown, roots: (side: Side) => unknown) => (side: Side): string =>
  JSON.stringify({revision: sha(side.settings), enabled_agents: agents, workspace_roots: roots(side)});
const options = (agentOptions: unknown, revision: (side: Side) => string = side => sha(side.options) ?? '') =>
  (side: Side): string => JSON.stringify({revision: revision(side), agent_options: agentOptions});
const home = (side: Side, rel = ''): string => path.join(side.scratch.home, rel);
const C = '/api/config';
const get = (name: string, p: string, more: Partial<Vector> = {}): Vector => ({name, path: p, method: 'GET', body: '', contentType: null, ...more});
const hostMode = (mode: HostMode) => (side: Side): void => { side.host.mode = mode; };
const platformMode = (mode: string) => (side: Side): void => { fs.writeFileSync(path.join(side.platform, 'mode'), mode); };

/** The PTY host stand-in: one C frame in, the reply the side's mode names. */
function startHost(side: Side): Promise<void> {
  const reply = (socket: net.Socket): void => {
    const frame = (kind: string, payload: string): Buffer => {
      const body = Buffer.from(payload, 'utf8');
      const head = Buffer.alloc(5);
      head.write(kind, 0, 'latin1');
      head.writeUInt32BE(body.length, 1);
      return Buffer.concat([head, body]);
    };
    switch (side.host.mode) {
      case 'list': socket.end(frame('C', JSON.stringify([{name: 'a', pty_capabilities: ['zeta', 'alpha', 'x'.repeat(65), 3]},
        {name: 'b', pty_capabilities: ['beta', 'alpha']}, 'odd']))); break;
      case 'not-a-list': socket.end(frame('C', '{"sessions": []}')); break;
      case 'refused': socket.end(frame('C', '{"error": "busy"}')); break;
      case 'not-json': socket.end(frame('C', '[1, 2')); break;
      case 'other-kind': socket.end(frame('O', '[]')); break;
      case 'close': socket.end(); break;
      case 'absent': socket.destroy(); break;
    }
  };
  const server = net.createServer(socket => {
    let data = Buffer.alloc(0);
    side.host.connections.add(socket);
    socket.on('close', () => side.host.connections.delete(socket));
    socket.on('error', () => {});
    socket.on('data', chunk => {
      data = Buffer.concat([data, chunk]);
      if (data.length >= 5 && data.length >= 5 + data.readUInt32BE(1)) reply(socket);
    });
  });
  side.host.server = server;
  fs.mkdirSync(path.dirname(side.host.socket), {recursive: true, mode: 0o700});
  return new Promise((resolve, reject) => { server.once('error', reject); server.listen(side.host.socket, () => resolve()); });
}

/** Stop listening (no process on the socket: server.py's HostNotReached), or listen again. */
async function hostPresent(side: Side, present: boolean): Promise<void> {
  if (!present) {
    const closed = new Promise(resolve => side.host.server ? side.host.server.close(resolve) : resolve(undefined));
    for (const socket of side.host.connections) socket.destroy();
    await closed;
    side.host.server = null;
    fs.rmSync(side.host.socket, {force: true});
  } else if (!side.host.server) await startHost(side);
}

/** mesh-profile: profiles.provision-capabilities answers what ./profile-mode names (no file: the helper is absent). */
function fakeProfile(side: Side): void {
  const managed = {id: 'cloud', label: 'Cloud', backend: 'codex', enabled: true, context_revision: 'a'.repeat(64),
    switch_qualified: false, managed: true};
  const envelope = (value: unknown, exit = 0): string => `printf '%s\\n' '${JSON.stringify(value)}'; exit ${exit}`;
  const answers: Record<string, string> = {
    offers: envelope({http_status: 200, version: 1, ok: true, data: {backends: ['codex'], profiles: [managed]}}),
    'not-managed': envelope({http_status: 200, version: 1, ok: true, data: {backends: ['codex'], profiles: [{...managed, managed: false}]}}),
    refused: envelope({http_status: 503, version: 1, ok: false, code: 'backend-store-busy'}, 1),
  };
  const cases = Object.entries(answers).map(([mode, action]) => `  ${mode}) ${action};;`).join('\n');
  const script = path.join(side.platform, 'mesh-profile');
  fs.writeFileSync(script, `#!/bin/sh\nd='${side.platform}'\nprintf '%s\\n' "$@" > "$d/profile-argv"\ncat > /dev/null\n`
    + `case "$(cat "$d/profile-mode")" in\n${cases}\nesac\nexit 3\n`, {mode: 0o700});
  fs.writeFileSync(path.join(side.platform, 'profile-mode'), 'none');
  side.scratch.env.MESH_MESH_PROFILE_CMD = script;
}
const profileMode = (mode: string) => (side: Side): void => { fs.writeFileSync(path.join(side.platform, 'profile-mode'), mode); };

/** mesh-platform: answers what ./mode names; the alias's Codex home is <home>/acct. */
function fakePlatform(side: Side): void {
  fs.mkdirSync(side.platform, {recursive: true, mode: 0o700});
  const alias = (more: object = {}) => JSON.stringify({accounts: [{id: 'work', label: 'Work', claude_config_dir: null,
    codex_home: home(side, 'acct'), ...more}]});
  const answers: Record<string, string> = {
    none: `printf '%s\\n' '{"accounts": []}'; exit 0`,
    alias: `printf '%s\\n' '${alias()}'; exit 0`,
    second: `printf '%s\\n' '${JSON.stringify({accounts: [{id: 'work', label: 'Work', claude_config_dir: null, codex_home: home(side, 'acct')},
      {id: 'late', label: 'Late', claude_config_dir: home(side, 'late'), codex_home: null}]})}'; exit 0`,
    refuse: `printf '%s\\n' '{"error":"refused"}'; exit 1`,
  };
  const cases = Object.entries(answers).map(([mode, action]) => `  ${mode}) ${action};;`).join('\n');
  const script = path.join(side.platform, 'mesh-platform');
  fs.writeFileSync(script, `#!/bin/sh\nd='${side.platform}'\ncase "$(cat "$d/mode")" in\n${cases}\nesac\nexit 3\n`, {mode: 0o700});
  fs.writeFileSync(path.join(side.platform, 'mode'), 'alias');
  side.scratch.env.MESH_MESH_PLATFORM_CMD = script;
}

function vectors(): Vector[] {
  const E = '/api/config/elevate';
  const R = '/api/config/elevate/revoke';
  const L = '/api/config/launch';
  const O = '/api/config/launch-options';
  const touchAccounts = (s: Side): void => {
    const file = path.join(s.scratch.confDir, 'accounts.json');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8') + ' ');
  };
  return [
    get('config, not elevated', C),
    get('config, legacy Claude file only', C, {setup: s => {
      fs.mkdirSync(home(s, '.claude'), {recursive: true});
      fs.writeFileSync(home(s, '.claude.json'), 'PRIVATE-CLAUDE-LEGACY', {mode: 0o600});
    }}),
    get('config, split Claude global files', C, {setup: s => {
      fs.writeFileSync(home(s, '.claude/.claude.json'), 'PRIVATE-CLAUDE-REDIRECTED', {mode: 0o600});
    }}),
    get('config, same Claude global file', C, {setup: s => {
      fs.unlinkSync(home(s, '.claude/.claude.json'));
      fs.symlinkSync('../.claude.json', home(s, '.claude/.claude.json'));
    }}),
    get('config, Claude layout cleaned up', C, {setup: s => {
      fs.unlinkSync(home(s, '.claude/.claude.json'));
      fs.unlinkSync(home(s, '.claude.json'));
    }}),
    get('config, a query', `${C}?a=1`),
    get('config, an empty query', `${C}?`),
    get('config, bearer', C, {auth: 'bearer'}),
    get('config, a session token', C, {auth: 'session-token'}),
    get('config, no credential', C, {auth: 'none'}),
    {name: 'launch, not elevated', path: L, body: launchBody(['claude'], s => [home(s, 'dev')])},
    {name: 'options, not elevated', path: O, body: options({claude: '--model opus'})},
    {name: 'elevate, a wrong token', path: E, body: JSON.stringify({token: 'x'.repeat(40)})},
    {name: 'elevate, the token not a string', path: E, body: '{"token": 1}'},
    {name: 'elevate, an extra field', path: E, body: side => JSON.stringify({token: side.token, more: 1})},
    {name: 'elevate, no field', path: E, body: '{}'},
    {name: 'elevate, not an object', path: E, body: '[]'},
    {name: 'elevate, not JSON', path: E, body: 'token'},
    {name: 'elevate, text content type', path: E, body: elevate, contentType: 'text/plain'},
    {name: 'elevate, no content type', path: E, body: elevate, contentType: null},
    {name: 'elevate, JSON with a charset', path: E, body: elevate, contentType: 'Application/JSON; charset=utf-8'},
    {name: 'elevate, a query', path: `${E}?a=1`, body: elevate},
    {name: 'elevate, 4097 bytes', path: E, body: '{' + ' '.repeat(4095) + '}'},
    {name: 'elevate, bearer', path: E, body: elevate, auth: 'bearer'},
    {name: 'elevate, cookie and Authorization', path: E, body: elevate, auth: 'cookie-and-authorization'},
    {name: 'elevate, no credential', path: E, body: elevate, auth: 'none'},
    {name: 'elevate, a session token', path: E, body: elevate, auth: 'session-token'},
    {name: 'elevate, foreign origin', path: E, body: elevate, headers: ['Origin: https://evil.test']},
    {name: 'elevate', path: E, body: elevate},
    {name: 'elevate again', path: E, body: elevate},
    {name: 'elevate behind an HTTPS proxy', path: E, body: elevate, headers: ['X-Forwarded-Proto: https', `X-Forwarded-Host: ${HOST}`]},
    get('config, elevated', C),
    get('config, behind an HTTPS proxy', C, {headers: ['X-Forwarded-Proto: https', `X-Forwarded-Host: ${HOST}`]}),
    get('config, a forwarded host repeated', C, {headers: ['X-Forwarded-Proto: https', `X-Forwarded-Host: ${HOST}`, 'X-Forwarded-Host: other.test']}),
    get('config, the PTY host answers no list', C, {setup: hostMode('not-a-list')}),
    get('config, the PTY host refuses', C, {setup: hostMode('refused')}),
    get('config, the PTY host answers no JSON', C, {setup: hostMode('not-json')}),
    get('config, the PTY host answers another frame', C, {setup: hostMode('other-kind')}),
    get('config, the PTY host closes', C, {setup: hostMode('close')}),
    get('config, no PTY host', C, {setup: s => hostPresent(s, false)}),
    get('config, the PTY host back', C, {setup: async s => { await hostPresent(s, true); s.host.mode = 'list'; }}),
    get('config, push subscriptions and a VAPID key', C, {setup: s => {
      fs.writeFileSync(path.join(s.scratch.confDir, 'push.json'), JSON.stringify([
        {endpoint: 'https://fcm.googleapis.com/fcm/send/abc', p256dh: 'k', auth: 'a'}, {endpoint: 'http://evil.test/x'}, 5]));
      fs.writeFileSync(path.join(s.scratch.confDir, 'vapid.pem'), 'not read here\n', {mode: 0o600});
    }}),
    get('config, managed offers', C, {setup: profileMode('offers')}),
    get('config, an offer not managed', C, {setup: profileMode('not-managed')}),
    get('config, the helper refuses', C, {setup: profileMode('refused')}),
    get('config, the helper answers nothing', C, {setup: profileMode('none')}),
    get('config, the aliases refused', C, {setup: s => { platformMode('refuse')(s); touchAccounts(s); }}),
    get('config, the aliases back', C, {setup: s => { platformMode('alias')(s); touchAccounts(s); }}),
    {name: 'launch, not elevated by this cookie', path: L, body: launchBody(['claude'], s => [home(s, 'dev')]), elevated: false},
    {name: 'launch, wrong fields', path: L, body: '{"revision": "x"}'},
    {name: 'launch, revision not a string', path: L, body: s => JSON.stringify({revision: 1, enabled_agents: ['claude'], workspace_roots: [home(s, 'dev')]})},
    {name: 'launch, a stale revision', path: L, body: s => JSON.stringify({revision: 'f'.repeat(64), enabled_agents: ['claude'], workspace_roots: [home(s, 'dev')]})},
    {name: 'launch, an unknown agent', path: L, body: launchBody(['claude', 'nope'], s => [home(s, 'dev')])},
    {name: 'launch, no agent', path: L, body: launchBody([], s => [home(s, 'dev')])},
    {name: 'launch, a root outside the home', path: L, body: launchBody(['claude'], () => ['/etc'])},
    {name: 'launch, a missing root', path: L, body: launchBody(['claude'], s => [home(s, 'missing')])},
    {name: 'launch, a relative root', path: L, body: launchBody(['claude'], () => ['dev'])},
    {name: 'launch, the configuration folder', path: L, body: launchBody(['claude'], s => [s.scratch.confDir])},
    {name: 'launch, a repeated root', path: L, body: launchBody(['claude'], s => [home(s, 'dev'), home(s, 'dev')])},
    {name: 'launch, roots not a list', path: L, body: launchBody(['claude'], () => 'x')},
    {name: 'launch, 32769 bytes', path: L, body: '{' + ' '.repeat(32767) + '}'},
    {name: 'launch', path: L, body: launchBody(['claude', 'codex'], s => [home(s, 'dev'), home(s, 'work')])},
    // the alias's login entry <home>/acct/auth.json (a folder here): never a root, never listed, never a recent
    // folder, though no document was viewed (the front read the aliases only on /view and /api/ls before)
    {name: 'launch, the alias\'s folder as a root', path: L, body: launchBody(['claude'], s => [home(s, 'dev'), home(s, 'acct')])},
    get('dirs, the alias\'s folder a root', '/api/dirs'),
    {name: 'recent folders, the alias\'s login entry', path: '/api/dirs/recent', body: s => JSON.stringify({folders: [home(s, 'acct/auth.json'), home(s, 'acct/sub')]})},
    {name: 'launch, the alias\'s login entry as a root', path: L, body: launchBody(['claude'], s => [home(s, 'acct/auth.json')])},
    {name: 'launch, through a link to it', path: L, body: launchBody(['claude'], s => [home(s, 'to-login')])},
    // an alias declared after start
    {name: 'launch, an alias declared since', path: L, body: launchBody(['claude'], s => [home(s, 'late/.claude.json')]),
      setup: s => { platformMode('second')(s); touchAccounts(s); }},
    get('config, two aliases', C),
    {name: 'launch, back to two roots', path: L, body: launchBody(['claude', 'codex'], s => [home(s, 'dev'), home(s, 'work')])},
    {name: 'dirs', path: '/api/dirs', method: 'GET', body: '', contentType: null, setup: s => {
      for (const [dir, age] of [['dev/p1', 50], ['dev/zz', 10], ['dev/aa', 30], ['work/w1', 20], ['dev/.hidden', 5]] as const) {
        fs.mkdirSync(home(s, dir), {recursive: true});
        const at = Date.now() / 1000 - age * 3600;
        fs.utimesSync(home(s, dir), at, at);
      }
      fs.writeFileSync(home(s, 'dev/a-file'), 'x');
      fs.rmSync(home(s, 'dev/to-etc'), {force: true});
      fs.symlinkSync('/etc', home(s, 'dev/to-etc'));
      fs.rmSync(home(s, 'dev/to-conf'), {force: true});
      fs.symlinkSync(s.scratch.confDir, home(s, 'dev/to-conf'));
      fs.rmSync(home(s, 'dev/loop'), {force: true});
      fs.symlinkSync(home(s, 'dev/loop'), home(s, 'dev/loop'));
    }},
    {name: 'dirs, bearer', path: '/api/dirs', method: 'GET', body: '', contentType: null, auth: 'bearer'},
    {name: 'dirs, a session token', path: '/api/dirs', method: 'GET', body: '', contentType: null, auth: 'session-token'},
    {name: 'recent folders', path: '/api/dirs/recent', body: s => JSON.stringify({folders: [home(s, 'dev/zz'), '/etc', home(s, 'dev/to-etc'), 1, home(s, 'dev/p1'), home(s, 'dev/zz'), home(s, 'link-to-dev')]})},
    {name: 'recent folders, nine', path: '/api/dirs/recent', body: JSON.stringify({folders: Array(9).fill('/x')})},
    {name: 'recent folders, not a list', path: '/api/dirs/recent', body: '{"folders": "x"}'},
    {name: 'recent folders, another field', path: '/api/dirs/recent', body: '{"folders": [], "x": 1}'},
    {name: 'recent folders, bearer', path: '/api/dirs/recent', body: '{"folders": []}', auth: 'bearer'},
    {name: 'recent folders, a broken settings file', path: '/api/dirs/recent', body: s => JSON.stringify({folders: [home(s, 'dev/aa')]}), setup: s => {
      fs.copyFileSync(s.runner, s.runner + '.kept');
      fs.writeFileSync(s.runner, '{broken');
    }},
    {name: 'recent folders, after the repair', path: '/api/dirs/recent', body: s => JSON.stringify({folders: [home(s, 'dev/aa')]}), setup: s => {
      fs.renameSync(s.runner + '.kept', s.runner);
    }},
    {name: 'launch, again with the old revision', path: L, body: s => JSON.stringify({revision: 'e'.repeat(64), enabled_agents: ['pi'], workspace_roots: [home(s, 'dev')]})},
    {name: 'launch, a root through a link', path: L, body: launchBody(['pi'], s => [home(s, 'link-to-dev')])},
    {name: 'runner settings, the operator name', path: L, body: '{"settings": {"operator_name": "  Ada  "}}'},
    {name: 'runner settings, NFC', path: L, body: '{"settings": {"operator_name": "Rene\\u0301"}}'},
    {name: 'runner settings, too long', path: L, body: JSON.stringify({settings: {operator_name: 'x'.repeat(41)}})},
    {name: 'runner settings, a bidi control', path: L, body: '{"settings": {"operator_name": "a\\u202eb"}}'},
    {name: 'runner settings, four combining marks', path: L, body: '{"settings": {"operator_name": "a\\u0300\\u0301\\u0302\\u0303"}}'},
    {name: 'runner settings, an invisible mark', path: L, body: '{"settings": {"operator_name": "a\\u2800"}}'},
    {name: 'runner settings, a letter of Unicode 16', path: L, body: '{"settings": {"operator_name": "a\\u1c89"}}'},
    {name: 'runner settings, not a string', path: L, body: '{"settings": {"operator_name": 1}}'},
    {name: 'runner settings, an unknown key', path: L, body: '{"settings": {"recent_folders": []}}'},
    {name: 'runner settings, empty', path: L, body: '{"settings": {}}'},
    {name: 'runner settings, not an object', path: L, body: '{"settings": []}'},
    {name: 'runner settings, recent folders filtered', path: L, body: '{"settings": {"operator_name": "Bo"}}', setup: s => {
      fs.writeFileSync(s.runner, JSON.stringify({v: 1, operator_name: 'old', extra: [1, 2.5, 'é'],
        recent_folders: [home(s, 'dev/p1'), '/etc', home(s, 'dev/missing'), home(s, 'dev/p1'), 'relative', home(s, 'link-to-dev'), home(s, 'work')]}));
    }},
    {name: 'runner settings, another version', path: L, body: '{"settings": {"operator_name": "Cy"}}', setup: s => {
      fs.writeFileSync(s.runner, '{"v": 2, "operator_name": "kept"}');
    }},
    {name: 'runner settings, a broken file is replaced', path: L, body: '{"settings": {"operator_name": "Di"}}', setup: s => {
      fs.writeFileSync(s.runner, '{not json');
    }},
    {name: 'options', path: O, body: options({claude: '--model opus', codex: '-m gpt'})},
    {name: 'options, the old revision', path: O, body: options({claude: '--model sonnet'}, () => 'd'.repeat(64))},
    {name: 'options, no revision while a file exists', path: O, body: options({claude: '--model sonnet'}, () => '')},
    {name: 'options, a refused option', path: O, body: options({claude: '--dangerously-skip-permissions'})},
    {name: 'options, codex approvals off', path: O, body: options({codex: '-a never'})},
    {name: 'options, an unknown preset', path: O, body: options({nope: '-x'})},
    {name: 'options, not a string', path: O, body: options({claude: 1})},
    {name: 'options, an open quote', path: O, body: options({claude: '"abc'})},
    {name: 'options, a trailing backslash', path: O, body: options({claude: 'abc\\'})},
    {name: 'options, a newline', path: O, body: options({claude: 'a\nb'})},
    {name: 'options, an empty argument', path: O, body: options({claude: 'a ""'})},
    {name: 'options, 33 tokens', path: O, body: options({claude: Array(33).fill('a').join(' ')})},
    {name: 'options, a token of 513 characters', path: O, body: options({claude: 'é'.repeat(513)})},
    {name: 'options, 2049 characters', path: O, body: options({claude: 'a '.repeat(1024) + 'b'})},
    {name: 'options, blank removes', path: O, body: options({codex: '   '})},
    {name: 'options, null removes', path: O, body: options({claude: null})},
    {name: 'options, not a map', path: O, body: options(['claude'])},
    {name: 'options, wrong fields', path: O, body: '{"agent_options": {}}'},
    {name: 'options, revision not a string', path: O, body: '{"revision": null, "agent_options": {}}'},
    {name: 'revoke, a field', path: R, body: '{"x": 1}'},
    {name: 'revoke, not JSON', path: R, body: 'x'},
    {name: 'revoke', path: R, body: '{}'},
    {name: 'launch, after revoke', path: L, body: launchBody(['claude'], s => [home(s, 'dev')])},
    {name: 'revoke, again', path: R, body: '{}'},
    ...[1, 2, 3, 4, 5].map(i => ({name: `elevate, wrong token ${i}`, path: E, body: JSON.stringify({token: `wrong-${i}`})})),
    {name: 'elevate, rate limited', path: E, body: JSON.stringify({token: 'wrong-6'})},
    {name: 'elevate, the right token while limited', path: E, body: elevate},
  ];
}

// The only additive field excluded from the frozen legacy oracle below. Check
// the entire independently specified catalogue before preserving all old bytes.
let presentationBytesReported = false;
function withoutClientCapabilities(text: string): string {
  const value = JSON.parse(text) as Record<string, unknown>;
  const fullscreen = (name: string, key: string) => ({operation: 'fullscreen-mouse', text: {
    menu: `menu.restore${name}Scroll`, mobile: `mobile.${key}Scroll`,
    replaced: `terminal.${key}Replaced`, restored: `terminal.${key}ScrollRestored`,
  }});
  const policies = [
    ['claude', 'observable', 'ordinary', null],
    ['codex', 'observable', 'line-feed', {operation: 'raw-scrollback-on', text: {
      menu: 'paneActions.action.raw', mobile: 'mobile.rawScrollback',
      replaced: 'terminal.codexRawRequested', restored: 'terminal.codexRawRequested',
    }}],
    ['opencode', 'observable', 'ordinary', fullscreen('OpenCode', 'openCode')],
    ['agy', 'unavailable', 'ordinary', fullscreen('Agy', 'agy')],
    ['copilot', 'unavailable', 'ordinary', fullscreen('Copilot', 'copilot')],
    ['gemini', 'unavailable', 'ordinary', null],
    ['pi', 'unreliable', 'ordinary', fullscreen('Pi', 'pi')],
    ['vibe', 'unavailable', 'ordinary', null],
  ];
const manual = new Map<string, Record<string, unknown>[]>([
  ['claude', [{literal: 'claude'}, {literal: '--resume'}, {conversation: true}]],
  ['codex', [{literal: 'codex'}, {literal: 'resume'}, {conversation: true}]],
  ['opencode', [{literal: 'opencode'}, {literal: '--session'}, {conversation: true}]],
  ['agy', [{literal: 'agy'}, {literal: '--conversation'}, {conversation: true}]],
  ['copilot', [{literal: 'copilot'}, {conversation_prefix: '--resume='}]],
  ['gemini', [{literal: 'gemini'}, {literal: '--resume'}, {conversation: true}]],
  ['pi', [{literal: 'pi'}, {literal: '--session'}, {conversation: true}]],
  ['vibe', [{literal: 'vibe'}, {literal: '--resume'}, {conversation: true}]],
]);
  const accounts = new Map<string, {presets: string[]; account: {profile_policy: null | {mode: string; backend: string; label: string}; managed_launch: boolean}}>([
    ['claude', {presets: ['claude'], account: {profile_policy: {mode: 'configuration', backend: 'claude', label: 'Claude'}, managed_launch: false}}],
    ['codex', {presets: ['codex', 'codex-yolo'], account: {profile_policy: {mode: 'configuration', backend: 'codex', label: 'Codex'}, managed_launch: true}}],
    ['opencode', {presets: ['opencode'], account: {profile_policy: {mode: 'receipt', backend: 'opencode-v2', label: 'OpenCode'}, managed_launch: false}}],
    ['agy', {presets: ['agy'], account: {profile_policy: null, managed_launch: false}}],
    ['copilot', {presets: ['copilot'], account: {profile_policy: null, managed_launch: false}}],
    ['gemini', {presets: ['gemini'], account: {profile_policy: null, managed_launch: false}}],
    ['pi', {presets: ['pi'], account: {profile_policy: {mode: 'prepared', backend: 'pi', label: 'Pi'}, managed_launch: false}}],
    ['vibe', {presets: ['vibe'], account: {profile_policy: null, managed_launch: false}}],
  ]);
  const expected = {version: 1, clients: policies.map(([name, idle_support, newline, scroll_recovery]) =>
    ({name, mailbox: {owner_panel: ['claude', 'codex', 'pi'].includes(name as string)}, activity: {idle_support}, terminal: {newline, scroll_recovery},
      history: {support: 'supported', manual_resume: manual.get(name as string)},
      ...accounts.get(name as string)!,
      observation: {notices: name === 'opencode' ? [
        {code: 'opencode-unsupported', message_key: 'list.opencodeUnsupportedNotice'},
        {code: 'opencode-unreadable', message_key: 'list.opencodeUnreadableNotice'},
      ] : []}}))};
  assert.deepEqual(value.client_capabilities, expected, 'complete declared client presentation catalogue');
  // All descriptor strings are plain keys/operation names; assert the exact
  // serialized field rather than reformatting the historical response body.
  const field = '"client_capabilities": ' + JSON.stringify(expected).replace(/[:,]/g, '$& ') + ', ';
  assert.equal(text.split(field).length, 2, 'exactly one canonical additive field');
  if (!presentationBytesReported) {
    presentationBytesReported = true;
    const start = text.indexOf(field) + '"client_capabilities": '.length;
    console.log('validated client_capabilities value UTF-8 bytes:', Buffer.byteLength(text.slice(start, start + field.length - '"client_capabilities": '.length - 2)));
  }
  return text.replace(field, '');
}

type Observed = {response: unknown; files: Record<string, string | null>};

function normalise(text: string, side: Side, revisions: string[]): string {
  let out = text.replaceAll(side.scratch.home, '<home>').replaceAll(side.scratch.scratch, '<scratch>')
    .replaceAll(REPO, '<repo>').replaceAll(`"install_name": ${JSON.stringify(path.basename(REPO))}`, '"install_name": "<repo name>"')
    // the client version digests the static files, which change with every front-end change
    .replace(/"client": "[0-9a-f]{12}"/g, '"client": "<client>"');
  for (const r of revisions) if (r) out = out.replaceAll(r, '<rev>');
  // each side listens on its own port; an elevation's seconds left depend on when each side granted it
  out = out.replaceAll(`"port": ${side.scratch.port},`, '"port": <port>,')
    .replace(/"active": true, "seconds_left": [1-9][0-9]*/g, '"active": true, "seconds_left": <left>');
  return out.replace(/mesh_elev=[A-Za-z0-9_-]{43};/g, 'mesh_elev=<nonce>;');
}

async function observe(side: Side, v: Vector): Promise<Observed> {
  await v.setup?.(side);
  const before = [sha(side.settings), sha(side.options)].filter((x): x is string => x !== null);
  const {data} = await exchange(side.scratch.port, requestOf(v, side), {quiet: 3000});
  const revisions = [...before, sha(side.settings), sha(side.options)].filter((x): x is string => x !== null);
  let response: unknown;
  let parsed: ReturnType<typeof parseResponse> | undefined;
  try {
    parsed = parseResponse(data);
    let reportBody = parsed.body.toString('latin1');
    let json: Record<string, unknown> | undefined;
    try { json = JSON.parse(reportBody); } catch { /* non-JSON responses retain the old comparison */ }
    if (parsed.status === 200 && json && Array.isArray(json.agents) && 'paths' in json)
      reportBody = withoutClientCapabilities(reportBody);
    const nonce = parsed.headers.find(([n, value]) => n === 'set-cookie' && value.startsWith('mesh_elev='));
    const value = nonce?.[1].slice('mesh_elev='.length).split(';')[0];
    // a deleted cookie (Max-Age=0) is no longer sent, as a browser drops it
    if (value) side.elevation = value === '""' ? null : value;
    response = {status: parsed.status,
      headers: parsed.headers.filter(([n]) => !VOLATILE.has(n))
        // the body holds the checkout and scratch paths: a Content-Length that counts it exactly is recorded as such
        .map(([n, h]) => [n, n === 'content-length' && Number(h) === parsed!.body.length ? '<length of the body>' : normalise(h, side, revisions)])
        .sort(([a], [b]) => (a! < b! ? -1 : a! > b! ? 1 : 0)),
      body: normalise(reportBody, side, revisions)};
  } catch (error) { response = `unparsed (${(error as Error).message}): ${JSON.stringify(data.toString('latin1').slice(0, 200))}`; }
  assert.ok(!data.includes('PRIVATE-CLAUDE-'), 'config contents never enter the response');
  if (v.name === 'config, split Claude global files') {
    assert.ok(parsed, 'the split-layout response parses');
    assert.deepEqual(JSON.parse(parsed.body.toString()).claude_config_layout,
      {state: 'split', default_layout: 'legacy'});
  }
  const read = (file: string): string | null => {
    try { return normalise(fs.readFileSync(file, 'utf8'), side, revisions); } catch { return null; }
  };
  return {response, files: {settings: read(side.settings), options: read(side.options), runner: read(side.runner),
    protected: read(path.join(side.scratch.confDir, 'accounts-protected.json'))}};
}

async function prepare(prefix: string, configured: boolean): Promise<Side> {
  const scratch = await scratchHome(prefix, {CLAUDE_CONFIG_DIR: undefined});
  fs.mkdirSync(scratch.confDir, {recursive: true, mode: 0o700});
  // the report names the agents and mesh-open found on PATH: a directory with only the tools the stand-ins run keeps
  // the machine's own out of it
  const bin = path.join(scratch.scratch, 'bin');
  fs.mkdirSync(bin, {mode: 0o700});
  for (const tool of ['cat']) {
    const found = ['/usr/bin', '/bin'].map(dir => path.join(dir, tool)).find(file => fs.existsSync(file));
    assert.ok(found, `${tool} is installed`);
    fs.symlinkSync(found, path.join(bin, tool));
  }
  scratch.env.PATH = bin;
  // and the native programs it names come from a directory of the scratch, not from the machine's install
  scratch.env.MESH_BIN_DIR = path.join(scratch.scratch, 'native-bin');
  fs.mkdirSync(scratch.env.MESH_BIN_DIR, {mode: 0o700});
  for (const dir of ['dev/p1', 'work', 'other', 'acct/auth.json', 'acct/sub', 'late/.claude.json']) {
    fs.mkdirSync(path.join(scratch.home, dir), {recursive: true});
  }
  fs.symlinkSync(path.join(scratch.home, 'dev'), path.join(scratch.home, 'link-to-dev'));
  fs.symlinkSync(path.join(scratch.home, 'acct', 'auth.json'), path.join(scratch.home, 'to-login'));
  fs.writeFileSync(path.join(scratch.confDir, 'accounts.json'), '{}\n', {mode: 0o600});
  const settings = path.join(scratch.home, 'launch-settings.json');
  const options = path.join(scratch.confDir, 'agent-launch-options.json');
  if (configured) {
    fs.writeFileSync(settings, JSON.stringify({v: 1, workspace_roots: [path.join(scratch.home, 'dev')],
      enabled_agents: ['claude', 'codex', 'pi']}, null, 2) + '\n', {mode: 0o600});
    scratch.env.MESH_LAUNCH_SETTINGS = settings;
  } else {
    // no launch settings, and agent options that cannot be read: every launch refuses
    delete scratch.env.MESH_LAUNCH_SETTINGS;
    fs.writeFileSync(options, '{"v": 1, "options": {"claude": "not a list"}}\n', {mode: 0o600});
  }
  const side: Side = {scratch, settings, options, runner: path.join(scratch.confDir, 'settings.json'), elevation: null, token: '',
    host: {mode: 'list', server: null, socket: path.join(scratch.home, 'run', 'session-mesh', 'ptyhost.sock'), connections: new Set()},
    platform: path.join(scratch.scratch, 'platform')};
  fakePlatform(side);
  fakeProfile(side);
  await startHost(side);
  return side;
}

/** The vectors in turn on the server the harness starts, checked against (or recorded in) the file under [key];
 * the bodies, by vector name. */
async function compare(key: string, configured: boolean, all: Vector[], statusesSeen: number[]): Promise<Map<string, string>> {
  const side = await prepare(`front-config-${configured ? 'c' : 'u'}-`, configured);
  let started: Awaited<ReturnType<typeof runServer>> | undefined;
  const bodies = new Map<string, string>();
  try {
    started = await runServer(side.scratch);
    assert.equal(started.result.listened, true, started.result.output);
    side.token = fs.readFileSync(path.join(side.scratch.confDir, 'token'), 'utf8').trim();
    // the start refresh, before any request: the alias's folder in the history the server writes
    const file = path.join(side.scratch.confDir, 'accounts-protected.json');
    for (let attempt = 0; ; attempt += 1) {
      let text = '';
      try { text = fs.readFileSync(file, 'utf8'); } catch {}
      if (text.includes(home(side, 'acct'))) break;
      assert.ok(attempt < 400, 'the server refreshed the aliases at start');
      await sleep(25);
    }
    const observed: Record<string, Observed> = {};
    const statuses = new Set<number>();
    for (const v of all) {
      const seen = await observe(side, v);
      statuses.add((seen.response as {status?: number}).status ?? 0);
      bodies.set(v.name, (seen.response as {body?: string}).body ?? '');
      observed[v.name] = seen;
    }
    for (const status of statusesSeen) assert.ok(statuses.has(status), `a ${status} was seen`);
    const recorded = WRITE ? {} : JSON.parse(fs.readFileSync(GOLDEN, 'utf8')) as Record<string, Record<string, Observed>>;
    if (WRITE) {
      const all = fs.existsSync(GOLDEN) ? JSON.parse(fs.readFileSync(GOLDEN, 'utf8')) : {};
      all[key] = observed;
      fs.writeFileSync(GOLDEN, `${JSON.stringify(all, null, 1)}\n`);
    } else {
      const expected = recorded[key]!;
      assert.deepEqual(Object.keys(observed), Object.keys(expected), 'the requests are the recorded ones');
      const failures = Object.keys(expected).filter(name => !isDeepStrictEqual(observed[name], expected[name]))
        .map(name => `${name}:\n  recorded ${JSON.stringify(expected[name]).slice(0, 2000)}\n  mesh-web ${JSON.stringify(observed[name]).slice(0, 2000)}`);
      assert.deepEqual(failures, [], failures.join('\n') + '\n' + started.output().slice(0, 4000));
    }
  } finally {
    if (started) await stopServer(started.child);
    await hostPresent(side, false);
    removeScratch(side.scratch.scratch);
  }
  return bodies;
}

test('mesh-web answers the configuration writes as recorded', {timeout: 300_000}, async () => {
  const all = vectors();
  const bodies = await compare('configured', true, all, [200, 400, 401, 403, 409, 413, 415, 429]);
  assert.match(bodies.get('dirs')!, /^\["<home>\/dev", "<home>\/work", "<home>\/dev\/zz", "<home>\/dev\/aa", "<home>\/dev\/p1"/,
    'the folders are listed newest first');
  assert.match(bodies.get('elevate behind an HTTPS proxy')!, /seconds_left/);
  // what the server answered, so that a comparison of two empty or failed answers cannot pass
  assert.match(bodies.get('dirs, the alias\'s folder a root')!, /^\["<home>\/dev", "<home>\/acct", "<home>\/dev\/p1", "<home>\/acct\/sub"\]$/,
    'the alias\'s login entry is not listed');
  assert.match(bodies.get('recent folders, the alias\'s login entry')!, /^\{"recent_folders": \["<home>\/acct\/sub"\]\}$/);
  for (const name of ['launch, the alias\'s login entry as a root', 'launch, through a link to it', 'launch, an alias declared since']) {
    assert.match(bodies.get(name)!, /cannot be a work folder/, name);
  }
  const config = (name: string): string => bodies.get(name)!;
  assert.match(config('config, not elevated'), /"host": \{"running": true, "reply_valid": true, "kind": "other", "executable": "[^"]+", "version": null, "capabilities": \["alpha", "beta", "zeta"\]\}/);
  assert.match(config('config, not elevated'), /"accounts": \[\{"id": "work", "label": "Work", "claude": false, "codex": true\}\], "accounts_available": true/);
  assert.match(config('config, not elevated'), /"elevation": \{"active": false, "seconds_left": 0, "duration": 600\}/);
  assert.match(config('config, elevated'), /"elevation": \{"active": true, "seconds_left": <left>/);
  assert.match(config('config, behind an HTTPS proxy'), /"request_scheme": "https", "request_host": "mesh.test"/);
  assert.match(config('config, the PTY host answers no list'), /"running": true, "reply_valid": false/);
  assert.match(config('config, the PTY host refuses'), /"running": true, "reply_valid": true, "kind": "other", "executable": "[^"]+", "version": null, "capabilities": \[\]/);
  assert.match(config('config, no PTY host'), /"host_socket_present": false[^]*"host": \{"running": false, "reply_valid": true, "kind": null/);
  assert.match(config('config, push subscriptions and a VAPID key'), /"notifications": \{"vapid_key_present": true, "subscriptions": 1\}/);
  assert.match(config('config, managed offers'), /"capabilities": \{"account_settings": true, "profile_provision": \["codex"\]\}[^]*"managed_profile_offers": \[\{"id": "cloud"/);
  assert.doesNotMatch(config('config, an offer not managed'), /profile_provision|managed_profile_offers/);
  assert.match(config('config, the aliases refused'), /"accounts": \[\], "accounts_available": false/);
  assert.match(config('config, two aliases'), /"id": "late", "label": "Late", "claude": true, "codex": false/);
  });

test('without launch settings, and with agent options that cannot be read', {timeout: 300_000}, async () => {
  const E = '/api/config/elevate';
  const all: Vector[] = [
    get('config', C),
    {name: 'elevate', path: E, body: elevate},
    get('config, elevated', C),
    {name: 'dirs', path: '/api/dirs', method: 'GET', body: '', contentType: null, setup: s => {
      for (const [dir, age] of [['dev/p1', 50], ['dev/zz', 10], ['other/o1', 5]] as const) {
        fs.mkdirSync(home(s, dir), {recursive: true});
        const at = Date.now() / 1000 - age * 3600;
        fs.utimesSync(home(s, dir), at, at);
      }
    }},
    {name: 'launch, not configured', path: '/api/config/launch', body: s => JSON.stringify({revision: '', enabled_agents: ['claude'], workspace_roots: [home(s, 'dev')]})},
    {name: 'options, refused while the file cannot be read', path: '/api/config/launch-options', body: options({claude: '--model opus'}, () => '')},
    {name: 'options, with the broken file\'s revision', path: '/api/config/launch-options', body: options({claude: '--model opus'})},
    {name: 'runner settings', path: '/api/config/launch', body: '{"settings": {"operator_name": "Ed"}}'},
    {name: 'recent folders', path: '/api/dirs/recent', body: s => JSON.stringify({folders: [home(s, 'other/o1'), home(s, 'dev/p1')]})},
  ];
  const bodies = await compare('not configured', false, all, [200]);
  assert.match(bodies.get('config')!, /"launch_settings": null[^]*"agent_options_error": "[^"]+"/);
  assert.match(bodies.get('dirs')!, /^\["<home>", "<home>\/dev\/zz", "<home>\/dev\/p1"\]$/);
  });
