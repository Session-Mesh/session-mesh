// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The owner's account switch from the terminal's badge (POST /api/session-actions/operator/switch) answered by the
// front against mesh-web itself (MESH_WEB_CMD, the production composition): the checks of the browser's snapshot
// against the PTY host's list, the listing, the foreground process (discover.proc_start) and the profile helper's
// public listing (mesh-profile --http profiles.list), then the
// request created, claimed and approved at once and run by the execution of an approved switch
// (ocaml/web/lifecycle/session_action_effects.ml). The front is the test server with every native group
// (ocaml/web/lifecycle/test/front_all_web.exe), with no backend behind it.
//
// Each side has its own home, configuration directory, request store and real native PTY host, three Codex profiles
// (work, travel, and off, disabled) and the same fake Codex sessions, launched by POST /api/new under work. A fake
// Codex is busy for 20 s after it last wrote its rollout: the test sets the rollouts' times to make it idle or busy.
// The profile helper runs behind a wrapper that records its arguments and the names of its environment, and answers
// a line that is not an envelope while a flag file exists. The browser's body is built on each side from that side's
// own answers (GET /api/sessions and GET /api/accounts/profiles), as the page builds it.
//
// Every answer must be equal byte for byte on both sides, but for the headers each server writes for itself and for
// what differs by side (request ids, claim nonces, times, the home folder, the conversation ids). Then: the receipts
// read until the switch ended, the agents' launches (the conversation resumed under the target, never two agents), the
// helper's invocations. Last, a switch whose server is killed while it stops an agent that ignores SIGHUP: the receipt
// reads execution_unknown, the fence evidence stays, and the owner's recovery releases it.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {switchSource, switchTargets} from '../static/account-switch-picker.ts';
import {installFakeCodex, launchesIn} from './fake-codex-lib.ts';
import {removeScratch, REPO, scratchHome} from './mesh-server-lib.ts';
import {request as hostRequest, waitFor} from './ptyhost-wire-lib.ts';
import {HOST, normalise, Side, type Normal} from './web-front-sides-lib.ts';
import {exchange, parseResponse} from './web-front-lib.ts';

const PLATFORM = process.env.MESH_MESH_PLATFORM_CMD
  || path.join(REPO, 'ocaml', '_build', 'default', 'platform', 'cli', 'mesh_platform_main.exe');
const PROFILE = process.env.MESH_PROFILE_CMD || path.join(REPO, 'ocaml', '_build', 'default', 'bin', 'mesh_profile_main.exe');
const SWITCH = '/api/session-actions/operator/switch';
const REQUEST = '/api/session-actions/@self/request';
const actions = (id: string, what: string): string => `/api/session-actions/${id}/${what}`;
const PROFILES = ['work', 'travel', 'off'];
// the sessions, launched under work: cx2 in a folder whose agent ignores SIGHUP
const SESSIONS: [string, string][] = [['cx1', 'plain'], ['cx2', 'stubborn'], ['cx3', 'plain']];

function sessionToken(master: string, name: string, n: string): string {
  const key = crypto.createHmac('sha256', master).update('session-mesh/session-token/v1').digest();
  const mac = crypto.createHmac('sha256', key).update(`ms1\0${name}\0${n}`).digest('hex');
  return `ms1.${name}.${n}.${mac}`;
}

type Fixture = {side: Side; bin: string; log: string; record: string; garble: string; nonces: Map<string, string>;
  sids: Map<string, string>; ids: string[]};

function credentials(f: Fixture, auth: string): string {
  const token = f.side.token;
  const nonce = f.nonces.get(auth);
  if (nonce) return `Authorization: MeshSession ${sessionToken(token, auth, nonce)}\r\n`;
  const cookie = `Cookie: mesh_auth=${crypto.createHmac('sha256', token).update('session-mesh').digest('hex')}\r\n`;
  const origin = `Origin: http://${HOST}\r\n`;
  switch (auth) {
    case 'none': return '';
    case 'bearer': return `Authorization: Bearer ${token}\r\n`;
    case 'cookie': return cookie;
    case 'cookie-origin': return cookie + origin;
    case 'cookie-bearer': return cookie + origin + `Authorization: Bearer ${token}\r\n`;
    case 'cookie-foreign': return cookie + 'Origin: http://elsewhere.test\r\n';
    case 'cookie-cross-site': return cookie + origin + 'Sec-Fetch-Site: cross-site\r\n';
    case 'cookie-fetch-none': return cookie + origin + 'Sec-Fetch-Site: none\r\n';
    default: throw new Error(`unknown auth ${auth}`);
  }
}

function http(f: Fixture, method: string, target: string, auth: string, body?: string,
  contentType = 'application/json'): Buffer {
  const payload = Buffer.from(body ?? '', 'utf8');
  return Buffer.concat([Buffer.from(`${method} ${target} HTTP/1.1\r\nHost: ${HOST}\r\n${credentials(f, auth)}` +
    (body === undefined ? '' : `Content-Type: ${contentType}\r\n`) +
    `Content-Length: ${payload.length}\r\nConnection: close\r\n\r\n`, 'latin1'), payload]);
}

async function send(f: Fixture, raw: Buffer): Promise<Normal> {
  const {data} = await exchange(f.side.where.port, raw, {quiet: 8000, first: 180_000});
  return normalise(parseResponse(data, false));
}

/** What differs by side, replaced by a name in the raw text: the rest is compared byte for byte. */
function mask(f: Fixture, answer: Normal): Normal {
  let body = answer.body.split(f.side.where.home).join('<home>');
  for (const [name, sid] of f.sids) body = body.split(sid).join(`<conversation ${name}>`);
  body = body.replace(/"id": "([A-Za-z0-9_-]{16,64})"/g, (_whole, id: string) => {
    if (!f.ids.includes(id)) f.ids.push(id);
    return '"id": "<request>"';
  });
  body = body.replace(/"claim_nonce": "[^"]*"/g, '"claim_nonce": "<claim>"');
  body = body.replace(/"(created_at|lease_expires_at|created)": (-?[0-9][0-9.eE+-]*)/g, (_whole, key: string) =>
    `"${key}": "<time>"`);
  const headers = answer.headers.filter(([name]) => name !== 'content-length');
  return {...answer, headers, body};
}

const profileRoot = (f: Fixture, profile: string, role: string): string =>
  path.join(fs.realpathSync(f.side.where.home), 'profiles', profile, role);
const folderOf = (f: Fixture, kind: string): string => path.join(f.side.where.home, kind);
const fencePath = (f: Fixture, id: string): string =>
  path.join(f.side.where.confDir, 'switch-fences', `${crypto.createHash('sha256').update(id).digest('hex')}.json`);

/** The rollouts of every profile and of the default Codex home. */
function rollouts(f: Fixture): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    if (!fs.existsSync(dir)) return;
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      if (fs.lstatSync(full).isDirectory()) walk(full);
      else if (name.startsWith('rollout-') && name.endsWith('.jsonl')) out.push(full);
    }
  };
  walk(path.join(f.side.where.home, 'profiles'));
  walk(path.join(f.side.where.home, '.codex'));
  return out;
}

/** A fake Codex is busy while its rollout was written less than 20 s ago: idle, every rollout two minutes old;
 * busy, ``sid``'s rollout written now. */
function age(f: Fixture, busy?: string): void {
  const old = Date.now() / 1000 - 120;
  for (const file of rollouts(f)) {
    const when = busy && file.includes(busy) ? Date.now() / 1000 : old;
    fs.utimesSync(file, when, when);
  }
}

/** The live (not zombie) fake Codex processes holding the rollout of conversation ``sid`` open. */
function agentsOf(sid: string): number[] {
  const found: number[] = [];
  for (const entry of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const stat = fs.readFileSync(`/proc/${entry}/stat`, 'utf8');
      if (stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) === 'Z') continue;
      if (fs.readlinkSync(`/proc/${entry}/fd/3`).includes(sid)) found.push(Number(entry));
    } catch { /* gone meanwhile, or not ours */ }
  }
  return found;
}

function alive(pid: number): boolean {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) !== 'Z';
  } catch { return false; }
}

test('the front answers the owner\'s account switch as mesh-web does, on real PTY hosts', {
  timeout: 900_000, skip: process.platform === 'linux' ? false : 'reads /proc'}, async () => {
  assert.ok(fs.existsSync(PLATFORM), `mesh-platform is required: ${PLATFORM}`);
  assert.ok(fs.existsSync(PROFILE), `mesh-profile is required: ${PROFILE}`);
  const fixtures: Fixture[] = [];
  for (const label of ['mesh-web', 'front']) {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), `front-opswitch-bin-${label}-`));
    const {PATH, log} = installFakeCodex(bin);
    const record = path.join(bin, 'profile-calls.log');
    const garble = path.join(bin, 'garble');
    const helper = path.join(bin, 'mesh-profile');
    // the helper's arguments and the names of its environment; a line that is not an envelope while ``garble`` exists
    fs.writeFileSync(helper, ['#!/bin/sh',
      `printf '%s|%s\\n' "$*" "$(env | cut -d= -f1 | grep -v '^_$' | sort | tr '\\n' ' ')" >> '${record}'`,
      `if [ -e '${garble}' ] && [ "$*" = '--http profiles.list' ]; then cat >/dev/null; echo '{"version": 1}'; exit 0; fi`,
      `exec '${PROFILE}' "$@"`, ''].join('\n'), {mode: 0o700});
    const where = await scratchHome(`front-opswitch-${label}-`, {MESH_MESH_PLATFORM_CMD: PLATFORM,
      MESH_MESH_PROFILE_CMD: helper, PATH, SHELL: '/bin/sh', CODEX_HOME: undefined, CLAUDE_CONFIG_DIR: undefined,
      OPENAI_API_KEY: 'sk-ambient'});
    fixtures.push({side: new Side(label, where, label === 'mesh-web' ? 'MESH_WEB_CMD' : undefined), bin, log, record, garble, nonces: new Map(), sids: new Map(), ids: []});
  }
  const [web, front] = fixtures.map(f => f.side) as [Side, Side];
  let compared = 0;
  const statuses: [string, number][] = [];
  const failures: string[] = [];
  const both = async (name: string, method: string, target: string | ((f: Fixture) => string), auth: string,
    body?: string | ((f: Fixture) => string), contentType?: string): Promise<{raw: Normal[]; masked: Normal[]}> => {
    const raw: Normal[] = [], masked: Normal[] = [];
    for (const f of fixtures) {
      const answer = await send(f, http(f, method, typeof target === 'string' ? target : target(f), auth,
        typeof body === 'function' ? body(f) : body, contentType));
      raw.push(answer);
      masked.push(mask(f, answer));
    }
    compared += 1;
    statuses.push([name, masked[0]!.status]);
    if (process.env.REQ_DEBUG) console.log(name, JSON.stringify(masked[0]).slice(0, 1200), '\n  front:', JSON.stringify(masked[1]).slice(0, 1200));
    try { assert.deepEqual(masked[1], masked[0]); } catch {
      failures.push(`${name}:\n  mesh-web ${JSON.stringify(masked[0])}\n  front  ${JSON.stringify(masked[1])}`);
    }
    return {raw, masked};
  };
  const launches = (f: Fixture, session: string): string[][] => launchesIn(f.log).filter(l => l[2] === session);
  const launchShape = (f: Fixture, session: string, from: number): string[][] =>
    launches(f, session).slice(from).map(([agent, home, name, args, token, overlap]) => [agent!,
      home!.split(fs.realpathSync(f.side.where.home)).join('<home>').split(f.side.where.home).join('<home>'), name!,
      args!.split(f.sids.get(session) ?? '\0').join('<conversation>'), token ? '<token>' : '', overlap!]);
  const agentPid = (f: Fixture, session: string): number => Number(fs.readFileSync(`${f.log}.${session}`, 'utf8').trim());
  /** The browser's view of a session on one side: GET /api/sessions. */
  const sessionOf = async (f: Fixture, name: string): Promise<Record<string, any> | undefined> => {
    const answer = await send(f, http(f, 'GET', '/api/sessions', 'cookie-origin'));
    assert.equal(answer.status, 200, `${f.side.label}: GET /api/sessions ${answer.body}`);
    return (JSON.parse(answer.body) as {mesh: Record<string, any>[]}).mesh.find(s => s.id === name);
  };
  const profilesOf = async (f: Fixture): Promise<Record<string, unknown>[]> => {
    const answer = await send(f, http(f, 'GET', '/api/accounts/profiles', 'cookie-origin'));
    assert.equal(answer.status, 200, `${f.side.label}: GET /api/accounts/profiles ${answer.body}`);
    return (JSON.parse(answer.body) as {data: {profiles: Record<string, unknown>[]}}).data.profiles;
  };
  /** Each side's body, as the page builds it from that side's answers, the source idle. */
  type Pick = {source: Record<string, unknown>; target: Record<string, unknown>; all: Record<string, unknown>[]};
  const picks = new Map<string, Map<Fixture, Pick>>();
  const pick = async (session: string): Promise<Map<Fixture, Pick>> => {
    const out = new Map<Fixture, Pick>();
    for (const f of fixtures) {
      age(f);
      let source: ReturnType<typeof switchSource> = null;
      await waitFor(`${f.side.label}: ${session} offered for a switch`, 60000, async () => {
        source = switchSource(await sessionOf(f, session) as never, true);
        return source !== null;
      });
      const profiles = await profilesOf(f);
      const targets = switchTargets(source!, profiles as never);
      assert.deepEqual(targets.map(t => t.id), ['travel'], `${f.side.label}: the targets offered`);
      out.set(f, {source: source! as never, target: targets[0]! as never, all: profiles});
    }
    picks.set(session, out);
    return out;
  };
  const body = (session: string, change: (p: Pick) => unknown = p => ({source: p.source, target: p.target})) =>
    (f: Fixture): string => JSON.stringify(change(picks.get(session)!.get(f)!));
  const receipts = new Map<string, string[]>();
  const operator = async (name: string, session: string, change?: (p: Pick) => unknown, auth = 'cookie-origin') => {
    const {raw} = await both(name, 'POST', SWITCH, auth, body(session, change));
    receipts.set(name, raw.map(r => r.status === 202 ? (JSON.parse(r.body) as {request: {id: string}}).request.id : ''));
    return raw;
  };
  const receiptOf = (name: string) => (f: Fixture): string => receipts.get(name)![fixtures.indexOf(f)]!;
  /** The receipt read on each side until its switch ended, then compared. */
  const ended = async (step: string, name: string): Promise<string> => {
    for (const f of fixtures)
      await waitFor(`${f.side.label}: ${name} ended`, 60000, async () => {
        const r = await send(f, http(f, 'GET', `${SWITCH}/${receiptOf(name)(f)}`, 'cookie-origin'));
        return r.status === 200 && !/"state": "(approved|executing)"/.test(r.body);
      });
    const {raw} = await both(step, 'GET', f => `${SWITCH}/${receiptOf(name)(f)}`, 'cookie-origin');
    return (JSON.parse(raw[0]!.body) as {request: {state: string}}).request.state;
  };
  const settled = async (session: string, profile: string, count: (f: Fixture) => number): Promise<void> => {
    for (const f of fixtures) {
      await waitFor(`${f.side.label}: ${session} started ${count(f)} times under ${profile}`, 60000, async () => {
        if (launches(f, session).length !== count(f)) return false;
        const last = launches(f, session).at(-1)!;
        if (last[1] !== profileRoot(f, profile, 'config') && fs.realpathSync(last[1]!) !== profileRoot(f, profile, 'config'))
          return false;
        const sid = f.sids.get(session);
        return sid === undefined || agentsOf(sid).join() === String(agentPid(f, session));
      });
    }
  };

  try {
    for (const f of fixtures) {
      const side = f.side;
      fs.chmodSync(side.where.home, 0o700);
      fs.mkdirSync(side.where.confDir, {recursive: true, mode: 0o700});
      fs.mkdirSync(folderOf(f, 'plain'), {mode: 0o700});
      fs.mkdirSync(folderOf(f, 'stubborn'), {mode: 0o700});
      fs.writeFileSync(path.join(folderOf(f, 'stubborn'), '.stubborn'), '');
      fs.writeFileSync(path.join(folderOf(f, 'stubborn'), '.hup-log'), '');
      const profiles = PROFILES.map(id => {
        const roots = Object.fromEntries(['config', 'state'].map(role => {
          fs.mkdirSync(profileRoot(f, id, role), {recursive: true, mode: 0o700});
          return [role, profileRoot(f, id, role)];
        }));
        return {backend: 'codex', id, label: id[0]!.toUpperCase() + id.slice(1), enabled: id !== 'off', roots};
      });
      fs.chmodSync(path.join(side.where.home, 'profiles'), 0o700);
      fs.writeFileSync(path.join(side.where.confDir, 'backend-profiles.json'), JSON.stringify({version: 1, profiles}),
        {mode: 0o600});
      await side.startHost();
    }
    // one token for both servers: the requests built for one side are the other's too
    web.writeToken();
    fs.writeFileSync(path.join(front.where.confDir, 'token'), web.token + '\n', {mode: 0o600});
    fs.writeFileSync(path.join(front.where.confDir, 'cookie-generation'), '0\n', {mode: 0o600});
    await web.startServer();
    await front.startServer();
    front.token = web.token;
    const restart = async (f: Fixture): Promise<void> => {
      await f.side.startServer();
      if (f.side === front) front.token = web.token;
    };

    for (const [name, folder] of SESSIONS)
      await both(`new ${name}`, 'POST', '/api/new', 'cookie-origin', f => JSON.stringify({preset: 'codex', name,
        cwd: folderOf(f, folder), account: 'work'}));
    for (const f of fixtures) {
      const listed = await hostRequest(f.side.socket, {op: 'list'}) as {name: string; meta: {nonce: string}}[];
      for (const item of listed) f.nonces.set(item.name, item.meta.nonce);
      for (const [name] of SESSIONS) {
        await waitFor(`${f.side.label}: ${name} listed with its conversation`, 60000, async () => {
          if (launches(f, name).length !== 1) return false;
          const session = await sessionOf(f, name);
          const sid = session?.agent?.session_id;
          if (typeof sid !== 'string' || agentsOf(sid).join() !== String(agentPid(f, name))) return false;
          f.sids.set(name, sid);
          return true;
        });
      }
    }
    await pick('cx1');

    // who may switch: the owner's browser only, from this server's page
    for (const auth of ['none', 'bearer', 'cx1', 'cookie-bearer', 'cookie-foreign', 'cookie-cross-site'])
      await operator(`auth ${auth}`, 'cx1', undefined, auth);
    // a cookie with no Origin header, and Sec-Fetch-Site none: past the browser's checks, on a body refused later
    for (const auth of ['cookie', 'cookie-fetch-none'])
      await operator(`auth ${auth}, target default`, 'cx1', p => ({source: p.source, target: {...p.target, id: 'default'}}), auth);
    // the request itself
    await both('a query', 'POST', `${SWITCH}?x=1`, 'cookie-origin', body('cx1'));
    await both('not JSON', 'POST', SWITCH, 'cookie-origin', body('cx1'), 'text/plain');
    await both('too large', 'POST', SWITCH, 'cookie-origin', `{"pad": "${'x'.repeat(16400)}"}`);
    await both('not an object', 'POST', SWITCH, 'cookie-origin', '[]');
    await both('invalid JSON', 'POST', SWITCH, 'cookie-origin', '{"source":');
    await both('a repeated key', 'POST', SWITCH, 'cookie-origin',
      f => body('cx1')(f).replace('{"source":', '{"target": {}, "source":'));
    const selection: [string, (p: Pick) => unknown][] = [
      ['no target', p => ({source: p.source})],
      ['an extra field', p => ({source: p.source, target: p.target, x: 1})],
      ['interrupt type', p => ({source: {...p.source, interrupt: 'true'}, target: p.target})],
      ['source extra field', p => ({source: {...p.source, x: 1}, target: p.target})],
      ['bad session name', p => ({source: {...p.source, id: 'a b'}, target: p.target})],
      ['created zero', p => ({source: {...p.source, created: 0}, target: p.target})],
      ['created a string', p => ({source: {...p.source, created: '1'}, target: p.target})],
      ['unknown agent', p => ({source: {...p.source, agent: 'gemini'}, target: p.target})],
      ['bad account', p => ({source: {...p.source, account: 'Work!'}, target: p.target})],
      ['bad revision', p => ({source: {...p.source, context_revision: 'abc'}, target: p.target})],
      ['bad conversation', p => ({source: {...p.source, conversation: 'x'}, target: p.target})],
      ['pid a float', p => ({source: {...p.source, agent_pid: 1.5}, target: p.target})],
      ['pid a bool', p => ({source: {...p.source, agent_pid: true}, target: p.target})],
      ['started negative', p => ({source: {...p.source, agent_started: -1}, target: p.target})],
      ['empty label', p => ({source: p.source, target: {...p.target, label: ''}})],
      ['long label', p => ({source: p.source, target: {...p.target, label: 'x'.repeat(65)}})],
      ['target revision null', p => ({source: p.source, target: {...p.target, context_revision: null}})],
    ];
    for (const [name, change] of selection) await operator(`selection ${name}`, 'cx1', change);
    // refused before anything is read: the default account or the current one as target
    await operator('target default', 'cx1', p => ({source: p.source, target: {...p.target, id: 'default'}}));
    await operator('target the current account', 'cx1', p => ({source: p.source, target: {...p.target, id: 'work'}}));
    // no native profiles: the registry moved away
    for (const f of fixtures)
      fs.renameSync(path.join(f.side.where.confDir, 'backend-profiles.json'), path.join(f.side.where.confDir, 'profiles.away'));
    await operator('no native profiles', 'cx1');
    for (const f of fixtures)
      fs.renameSync(path.join(f.side.where.confDir, 'profiles.away'), path.join(f.side.where.confDir, 'backend-profiles.json'));
    // a stale snapshot: the session, its account, its context, its process, its conversation
    await operator('another incarnation', 'cx1', p => ({source: {...p.source, created: (p.source.created as number) + 1}, target: p.target}));
    await operator('unknown session', 'cx1', p => ({source: {...p.source, id: 'nobody'}, target: p.target}));
    await operator('another agent', 'cx1', p => ({source: {...p.source, agent: 'claude'}, target: p.target}));
    await operator('another account', 'cx1', p => ({source: {...p.source, account: 'travel'}, target: {...p.target, id: 'off'}}));
    await operator('another source context', 'cx1', p => ({source: {...p.source, context_revision: 'f'.repeat(64)}, target: p.target}));
    await operator('another process', 'cx1', p => ({source: {...p.source, agent_pid: (p.source.agent_pid as number) + 100000}, target: p.target}));
    await operator('another start', 'cx1', p => ({source: {...p.source, agent_started: (p.source.agent_started as number) + 1}, target: p.target}));
    await operator('another conversation', 'cx1', p => ({source: {...p.source, conversation: '0'.repeat(8) + '-0000-0000-0000-' + '0'.repeat(12)}, target: p.target}));
    // the target as the helper lists it: unknown, renamed, another context, disabled; no valid answer
    await operator('unknown target', 'cx1', p => ({source: p.source, target: {...p.target, id: 'nowhere'}}));
    await operator('renamed target', 'cx1', p => ({source: p.source, target: {...p.target, label: 'Renamed'}}));
    await operator('another target context', 'cx1', p => ({source: p.source, target: {...p.target, context_revision: 'c'.repeat(64)}}));
    await operator('disabled target', 'cx1', p => ({source: p.source,
      target: {id: 'off', label: 'Off', context_revision: p.all.find(q => q.id === 'off')!.context_revision}}));
    for (const f of fixtures) fs.writeFileSync(f.garble, '');
    await operator('no envelope from the helper', 'cx1');
    for (const f of fixtures) fs.rmSync(f.garble);
    const stale = await operator('interrupt stale', 'cx1', p => ({source: {...p.source, interrupt: true}, target: p.target}));
    for (const response of stale) {
      assert.equal(response.status, 409);
      assert.deepEqual(JSON.parse(response.body), {refused: 'foreground_unavailable'});
    }
    // a busy agent: the refusal the page shows as such
    for (const f of fixtures) age(f, f.sids.get('cx1'));
    await operator('busy', 'cx1');
    for (const f of fixtures) age(f);
    // an agent's own switch request pending for cx3: the owner's switch of cx3 is refused
    await pick('cx3');
    const asked = await both('cx3 asks to switch', 'POST', REQUEST, 'cx3', JSON.stringify({action: 'switch_account', account: 'travel'}));
    const agentRequest = asked.raw.map(r => (JSON.parse(r.body) as {request: {id: string}}).request.id);
    await operator('a switch already pending', 'cx3');
    // an agent's request is not an owner's receipt
    await both('an agent\'s request as a receipt', 'GET', f => `${SWITCH}/${agentRequest[fixtures.indexOf(f)]}`, 'cookie-origin');

    // the switch: approved at once, run, the conversation resumed under travel
    const cx1Before = fixtures.map(f => launches(f, 'cx1').length);
    // An ordinary stale selection was refused above. The owner now explicitly interrupts.
    for (const f of fixtures) age(f, f.sids.get('cx1'));
    await operator('switch cx1', 'cx1', p => ({source: {...p.source, interrupt: true}, target: p.target}));
    await both('the receipt, without the cookie', 'GET', f => `${SWITCH}/${receiptOf('switch cx1')(f)}`, 'bearer');
    const state = await ended('the receipt of switch cx1', 'switch cx1');
    assert.equal(state, 'completed');
    await settled('cx1', 'travel', f => cx1Before[fixtures.indexOf(f)]! + 1);
    assert.deepEqual(launchShape(fixtures[1]!, 'cx1', cx1Before[1]!), launchShape(fixtures[0]!, 'cx1', cx1Before[0]!),
      'the switched agent\'s launch');
    const [, home, , args, , overlap] = launchShape(fixtures[1]!, 'cx1', cx1Before[1]!)[0]!;
    assert.equal(home, '<home>/profiles/travel/config');
    assert.match(args!, /^resume <conversation>/);
    assert.equal(overlap, 'no', 'the source agent was gone before the target started');
    await operator('the same snapshot again', 'cx1');

    // a switch whose server is killed while it stops an agent that ignores SIGHUP: execution_unknown, the fence
    // evidence kept, then released by the owner's recovery
    await pick('cx2');
    const cx2Before = fixtures.map(f => launches(f, 'cx2').length);
    const cx2Pids = new Map(fixtures.map(f => [f, agentPid(f, 'cx2')]));
    const cx2Created = new Map(await Promise.all(fixtures.map(async f => [f, (await f.side.listed()).get('cx2')] as const)));
    await operator('switch cx2', 'cx2', undefined, 'cookie-fetch-none');
    // each side's server killed as soon as its own host has begun the stop (the agent's group got a SIGHUP), so that
    // neither host finishes its grace (3 s) before its server is gone
    await Promise.all(fixtures.map(async f => {
      const hup = `${f.log}.cx2.hup`;
      await waitFor(`${f.side.label}: the stop of cx2's agent begun`, 60000, () =>
        fs.existsSync(hup) && fs.readFileSync(hup, 'utf8').split('\n').includes(String(cx2Pids.get(f))));
      await f.side.killServer();
    }));
    for (const f of fixtures)
      assert.ok(fs.existsSync(fencePath(f, receiptOf('switch cx2')(f))), `${f.side.label}: the switch of cx2 fenced`);
    for (const f of fixtures) await restart(f);
    for (const f of fixtures)
      await waitFor(`${f.side.label}: the stop of cx2's agent finished`, 40000, async () =>
        !alive(cx2Pids.get(f)!) && (await f.side.listed()).get('cx2') !== cx2Created.get(f));
    const killed = await both('the killed switch\'s receipt', 'GET', f => `${SWITCH}/${receiptOf('switch cx2')(f)}`, 'cookie-origin');
    for (const r of killed.raw)
      assert.equal((JSON.parse(r.body) as {request: {state: string}}).request.state, 'execution_unknown');
    await both('the killed switch released', 'POST', f => actions(receiptOf('switch cx2')(f), 'recover-fence'), 'bearer',
      '{"action":"release_fence"}');
    for (const f of fixtures) {
      assert.ok(!fs.existsSync(fencePath(f, receiptOf('switch cx2')(f))), `${f.side.label}: the fence evidence removed`);
      assert.equal(launches(f, 'cx2').length, cx2Before[fixtures.indexOf(f)], `${f.side.label}: cx2 not started again`);
    }

    // the helper ran on both sides alike: the same invocations, the same environment's names
    const calls = (f: Fixture): string[] => fs.readFileSync(f.record, 'utf8').split('\n').filter(Boolean)
      .filter(line => line.startsWith('--http profiles.list|'));
    assert.deepEqual(calls(fixtures[1]!), calls(fixtures[0]!), 'the profile helper\'s listings');
    assert.match(calls(fixtures[0]!)[0]!, /^--http profiles\.list\|LANG MESH_CONF_DIR PATH PWD (SHLVL )?$/);

    for (const f of fixtures)
      assert.doesNotMatch(f.side.output(), /handler failed|Traceback|not wired natively/, `${f.side.label}: a handler failed`);
    if (process.env.REQ_STATUSES) console.log(JSON.stringify(Object.fromEntries(statuses)));
    assert.deepEqual(failures, [], `${failures.length} of ${compared} answers differ:\n${failures.join('\n')}`);
    assert.deepEqual(Object.fromEntries(statuses), EXPECTED, 'the statuses');
  } finally {
    for (const f of fixtures) {
      if (process.env.REQ_DEBUG) console.log(`--- ${f.side.label} output\n${f.side.output()}`);
      await f.side.stopServer();
      await f.side.stopHost();
      spawnSync('pkill', ['-KILL', '-f', path.join(f.bin, 'real', 'codex')]);
      fs.rmSync(f.bin, {recursive: true, force: true});
      removeScratch(f.side.where.scratch);
    }
  }
});

const EXPECTED: Record<string, number> = {
  'new cx1': 200, 'new cx2': 200, 'new cx3': 200,
  'auth none': 401, 'auth bearer': 401, 'auth cx1': 401, 'auth cookie-bearer': 401, 'auth cookie-foreign': 403,
  'auth cookie-cross-site': 403, 'auth cookie, target default': 409, 'auth cookie-fetch-none, target default': 409,
  'a query': 400, 'not JSON': 415, 'too large': 413, 'not an object': 400,
  'invalid JSON': 400, 'a repeated key': 400, 'selection no target': 400, 'selection an extra field': 400,
  'selection interrupt type': 400, 'selection source extra field': 400, 'selection bad session name': 400, 'selection created zero': 400,
  'selection created a string': 400, 'selection unknown agent': 400, 'selection bad account': 400,
  'selection bad revision': 400, 'selection bad conversation': 400, 'selection pid a float': 400,
  'selection pid a bool': 400, 'selection started negative': 400, 'selection empty label': 400,
  'selection long label': 400, 'selection target revision null': 400,
  'target default': 409, 'target the current account': 409, 'no native profiles': 409,
  'another incarnation': 409, 'unknown session': 409, 'another agent': 409, 'another account': 409,
  'another source context': 409, 'another process': 409, 'another start': 409, 'another conversation': 409,
  'unknown target': 409, 'renamed target': 409, 'another target context': 409, 'disabled target': 409,
  'no envelope from the helper': 409, 'interrupt stale': 409, 'busy': 409, 'cx3 asks to switch': 202, 'a switch already pending': 409,
  "an agent's request as a receipt": 404, 'switch cx1': 202, 'the receipt, without the cookie': 401,
  'the receipt of switch cx1': 200, 'the same snapshot again': 409, 'switch cx2': 202,
  "the killed switch's receipt": 200, 'the killed switch released': 200,
};
