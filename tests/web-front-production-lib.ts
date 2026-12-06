// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The fixture of tests/web-front-production-ordering.test.ts, as tests/web-front-production-composition.test.ts builds
// its own: mesh-web's own body with the session-request store's owner opted in
// (ocaml/web/lifecycle/test/front_production_web.exe), with no server.py behind it, on a real native PTY host running
// fake Codex agents (tests/fake-codex-lib.ts): cx1 in the home folder, cx2 in a folder whose agent ignores SIGHUP
// (only SIGKILL ends it) and logs each hang-up its group gets.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {installFakeCodex, launchesIn} from './fake-codex-lib.ts';
import {removeScratch, scratchHome, type Scratch} from './mesh-server-lib.ts';
import {request as hostRequest, waitFor} from './ptyhost-wire-lib.ts';
import {HOST, Side, type Normal} from './web-front-sides-lib.ts';

export const PROBE = 'MESH_FRONT_PRODUCTION_WEB';
export const REFUSED = /^session-mesh: refusing to start: another process owns the session-request store \(lock .*session-requests\.sqlite3\.lock is held\)$/;
export const NONCE = (c: string): string => c.repeat(32);
export const SESSIONS = [
  {name: 'cx1', folder: '', nonce: NONCE('a')},
  {name: 'cx2', folder: 'stubborn', nonce: NONCE('d')},
];
export const REQUEST = '/api/session-actions/@self/request';
export const actions = (id: string, what: string): string => `/api/session-actions/${id}/${what}`;

export function credentials(auth: string, token: string): string {
  const session = SESSIONS.find(s => s.name === auth);
  if (session) {
    const key = crypto.createHmac('sha256', token).update('session-mesh/session-token/v1').digest();
    const mac = crypto.createHmac('sha256', key).update(`ms1\0${session.name}\0${session.nonce}`).digest('hex');
    return `Authorization: MeshSession ms1.${session.name}.${session.nonce}.${mac}\r\n`;
  }
  const cookie = crypto.createHmac('sha256', token).update('session-mesh').digest('hex');
  switch (auth) {
    case 'bearer': return `Authorization: Bearer ${token}\r\n`;
    case 'cookie-origin': return `Cookie: mesh_auth=${cookie}\r\nOrigin: http://${HOST}\r\n`;
    default: throw new Error(`unknown auth ${auth}`);
  }
}

export function http(method: string, target: string, token: string, auth: string, body?: string): Buffer {
  const payload = Buffer.from(body ?? '', 'utf8');
  return Buffer.concat([Buffer.from(`${method} ${target} HTTP/1.1\r\nHost: ${HOST}\r\n${credentials(auth, token)}` +
    (body === undefined ? '' : 'Content-Type: application/json\r\n') +
    `Content-Length: ${payload.length}\r\nConnection: close\r\n\r\n`, 'latin1'), payload]);
}

/** A live (not zombie) process. */
export function alive(pid: number): boolean {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) !== 'Z';
  } catch { return false; }
}

/** The live fake Codex processes holding the rollout of conversation ``sid`` open (/proc). */
export function agentsOf(sid: string): number[] {
  const found: number[] = [];
  for (const entry of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(entry) || !alive(Number(entry))) continue;
    try { if (fs.readlinkSync(`/proc/${entry}/fd/3`).includes(sid)) found.push(Number(entry)); } catch { /* not ours */ }
  }
  return found;
}

export type Production = {
  where: Scratch;
  side: Side;
  log: string;
  database: string;
  sids: Map<string, string>;
  launches: (session: string) => string[][];
  agentPid: (session: string) => number;
  send: (method: string, target: string, auth: string, body?: string) => Promise<Normal>;
  row: (id: string) => {state: string; claim_nonce: string | null};
  /** The agent asks, the owner claims: the request id and its claim nonce. */
  askAndClaim: (session: string, body: object) => Promise<{id: string; claim: string}>;
  /** The owner's approval, sent without waiting for its answer (the execution it starts may outlive the server). */
  approve: (id: string, claim: string) => Promise<Normal | Error>;
  /** The store's decision statement for an approval of a restart (sessionrequests.py, Requests.decide), written
   * while the server is down: approved, not begun. */
  approveOffline: (id: string, claim: string) => void;
  /** ``session``'s agent started ``count`` times, alone on its conversation. */
  settled: (session: string, count: number) => Promise<number>;
  restartServer: () => Promise<void>;
  cleanup: () => Promise<void>;
};

/** The PTY host, its two agents with their conversations named in the registry, and the server started. */
export async function production(prefix: string, {probe = PROBE, beforeServer}: {probe?: string; beforeServer?: (where: Scratch) => Promise<void>} = {}): Promise<Production> {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}bin-`));
  const {PATH, log} = installFakeCodex(bin);
  const where = await scratchHome(prefix, {PATH, CODEX_HOME: undefined, CLAUDE_CONFIG_DIR: undefined});
  const side = new Side('front', where, probe);
  const database = path.join(where.confDir, 'session-requests.sqlite3');
  const sids = new Map<string, string>();
  const launches = (session: string): string[][] => launchesIn(log).filter(l => l[2] === session);
  const agentPid = (session: string): number => Number(fs.readFileSync(`${log}.${session}`, 'utf8').trim());
  const send = (method: string, target: string, auth: string, body?: string): Promise<Normal> =>
    side.send(http(method, target, side.token, auth, body));
  const row = (id: string): {state: string; claim_nonce: string | null} => {
    const db = new DatabaseSync(database, {readOnly: true});
    try {
      return db.prepare('SELECT state, claim_nonce FROM session_requests WHERE id = ?').get(id) as {state: string; claim_nonce: string | null};
    } finally { db.close(); }
  };
  const askAndClaim = async (session: string, body: object): Promise<{id: string; claim: string}> => {
    const asked = await send('POST', REQUEST, session, JSON.stringify(body));
    assert.equal(asked.status, 202, `${session} asks: ${asked.body}`);
    const id = (JSON.parse(asked.body) as {request: {id: string}}).request.id;
    const claimed = await send('POST', actions(id, 'claim'), 'cookie-origin', JSON.stringify({tab_nonce: NONCE('e')}));
    assert.equal(claimed.status, 200, `the claim: ${claimed.body}`);
    return {id, claim: (JSON.parse(claimed.body) as {claim_nonce: string}).claim_nonce};
  };
  const approve = (id: string, claim: string): Promise<Normal | Error> =>
    send('POST', actions(id, 'decision'), 'cookie-origin', JSON.stringify({approve: true, claim_nonce: claim}))
      .catch((error: unknown) => error as Error);
  const approveOffline = (id: string, claim: string): void => {
    const db = new DatabaseSync(database);
    try {
      db.prepare('UPDATE session_requests SET state = ?, decision = ?, decided_claim_nonce = ?, terminal_at = ?, ' +
        'approved_options_json = ?, approved_options_revision = ? WHERE id = ?')
        .run('approved', 1, claim, null, null, null, id);
    } finally { db.close(); }
  };
  const settled = (session: string, count: number): Promise<number> =>
    waitFor(`${session} started ${count} times, alone on its conversation`, 30000, () =>
      launches(session).length === count && agentsOf(sids.get(session)!).join() === String(agentPid(session)));
  const restartServer = async (): Promise<void> => {
    await side.startServer();
    side.token = fs.readFileSync(path.join(where.confDir, 'token'), 'utf8').trim();
  };
  const cleanup = async (): Promise<void> => {
    await side.stopServer().catch(() => undefined);
    await side.stopHost();
    await side.endSessions();
    removeScratch(where.scratch);
    fs.rmSync(bin, {recursive: true, force: true});
  };

  try {
    fs.chmodSync(where.home, 0o700);
    fs.mkdirSync(where.confDir, {recursive: true, mode: 0o700});
    fs.writeFileSync(path.join(where.confDir, 'token'), crypto.randomBytes(32).toString('hex') + '\n', {mode: 0o600});
    fs.writeFileSync(path.join(where.confDir, 'cookie-generation'), '0\n', {mode: 0o600});
    fs.mkdirSync(path.join(where.home, 'stubborn'), {mode: 0o700});
    fs.writeFileSync(path.join(where.home, 'stubborn', '.stubborn'), '');
    fs.writeFileSync(path.join(where.home, 'stubborn', '.hup-log'), '');
    await side.startHost();
    for (const {name, folder, nonce} of SESSIONS) {
      const reply = await hostRequest(side.socket, {op: 'new', name, cwd: path.join(where.home, folder), command: 'codex',
        env: {MESH_SESSION: name}, meta: {agent: 'codex', known_agent: 'codex', nonce}}) as Record<string, unknown>;
      assert.equal(reply.ok, true, JSON.stringify(reply));
    }
    if (beforeServer) await beforeServer(where);
    await restartServer();
    const rollouts = path.join(where.home, '.codex', 'sessions', '2026', '11', '20');
    for (const {name} of SESSIONS) {
      await waitFor(`${name} listed with its conversation`, 30000, async () => {
        if (launches(name).length !== 1) return false;
        const sid = (fs.existsSync(rollouts) ? fs.readdirSync(rollouts) : [])
          .map(n => n.replace(/^rollout-2026-11-20T10-00-00-/, '').replace(/\.jsonl$/, ''))
          .find(id => ![...sids.values()].includes(id) && agentsOf(id).join() === String(agentPid(name)));
        if (!sid) return false;
        const control = await send('GET', `${REQUEST}?view=control`, name);
        if (control.status !== 200 || JSON.parse(control.body).control.state === null) return false;
        sids.set(name, sid);
        return true;
      });
    }
    // the registry names each conversation, as a hook of its agent would have reported it
    const entries = [];
    for (const {name, nonce} of SESSIONS)
      entries.push({session: {name, created: (await side.listed()).get(name), nonce}, agent: 'codex', id: sids.get(name),
        source: 'hook', evidence: 'hook:session-start', agent_started: null, observed_at: Date.now() / 1000,
        generation: 1, state: 'active', holds_open: false});
    const registry = path.join(where.confDir, 'session-identities.json');
    fs.writeFileSync(`${registry}.new`, JSON.stringify({version: 1, generation: 1, entries}), {mode: 0o600});
    fs.renameSync(`${registry}.new`, registry);
  } catch (error) {
    const output = side.output();
    await cleanup();
    throw new Error(`${(error as Error).message}\n--- server output ---\n${output}`, {cause: error});
  }
  return {where, side, log, database, sids, launches, agentPid, send, row, askAndClaim, approve, approveOffline, settled,
    restartServer, cleanup};
}
