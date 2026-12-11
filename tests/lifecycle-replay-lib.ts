// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The request-level replay of the session lifecycle model (specs/lifecycle/lifecycle.qnt, "Request-level
// replay"): the OCaml front with every native group (ocaml/web/lifecycle/test/front_all_web.exe),
// with its own home, configuration directory, real native PTY
// host and fake Claude program, driven one model action at a time through HTTP, then observed from outside as the
// model's `view`: the live sessions and the offers by name, where each board and each agent-mail message sits
// relative to its name, and the outcome class of each request. Never an incarnation number, a token, a path or a
// conversation id: conversations are named by the model's names, bound when the session that started them was
// created. Used by tests/lifecycle-replay.test.ts and tests/lifecycle-replay-impl.ts (for
// the ocaml-quint-connect replay in ocaml/web/lifecycle/test/lifecycle_replay_itf.ml).
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {removeScratch, REPO, scratchHome} from './mesh-server-lib.ts';
import {request as hostRequest, waitFor} from './ptyhost-wire-lib.ts';
import {HISTORY, http, Side} from './web-front-sides-lib.ts';

export const FIXTURE = path.join(REPO, 'specs', 'lifecycle', 'traces', 'replay-scenario.itf.json');
const PEER = {id: 'peer', created: 1_700_000_100, agent: 'claude'};   // the other end of every message
const EMPTY_BOARD = {elements: [{id: 'kept'}], appState: {}, files: {}, version: 0};

type Json = unknown;
type Listed = {name: string; created: number; meta?: Record<string, unknown>};
type Entry = {name: string; created: number; cwd: string; agent: {type: string; session_id: string | null} | null;
  restoring?: unknown};

/** What the model's view holds, in plain values (encoded to ITF by `itf`). */
export type View = {
  live: Record<string, {conv: string; labelled: boolean}>;
  offers: Record<string, {conv: string; marked: boolean}>;
  boards: Record<string, string>;
  mail: [string, string][];
  outcome: string[];
};

/** A pick of `mbt::nondetPicks`: `{tag: "Some", value}` or `{tag: "None"}`. */
export function picked(picks: Record<string, Json>, name: string): Json {
  const pick = picks[name] as {tag?: string; value?: Json} | undefined;
  if (!pick || pick.tag !== 'Some') throw new Error(`the step has no pick ${name}`);
  return pick.value;
}

/** The ITF encoding of a view (records as objects, maps as #map, sets as #set, tuples as #tup), in a canonical
 * order so that it compares equal to the model's state of the same value. */
export function itf(view: View): Json {
  const sorted = <T>(entries: [string, T][]) => entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return {
    boards: {'#map': sorted(Object.entries(view.boards))},
    live: {'#map': sorted(Object.entries(view.live)).map(([name, v]) => [name, {conv: v.conv, labelled: v.labelled}])},
    mail: {'#set': [...new Set(view.mail.map(pair => JSON.stringify(pair)))].sort()
      .map(text => ({'#tup': JSON.parse(text) as [string, string]}))},
    offers: {'#map': sorted(Object.entries(view.offers)).map(([name, v]) => [name, {conv: v.conv, marked: v.marked}])},
    outcome: view.outcome,
  };
}

/** A JSON value with object keys and #map/#set entries in one order: the comparison of an ITF value. */
export function canonical(value: Json): string {
  const walk = (v: Json): Json => {
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') {
      const o = v as Record<string, Json>;
      if ('#set' in o) return {'#set': (o['#set'] as Json[]).map(walk).map(x => JSON.stringify(x)).sort().map(x => JSON.parse(x))};
      if ('#map' in o) return {'#map': (o['#map'] as [Json, Json][]).map(([k, x]) => [walk(k), walk(x)])
        .sort((a, b) => (JSON.stringify(a[0]) < JSON.stringify(b[0]) ? -1 : 1))};
      return Object.fromEntries(Object.keys(o).sort().map(k => [k, walk(o[k])]));
    }
    return v;
  };
  return JSON.stringify(walk(value));
}

/** A fake Claude: answers --version, else waits, its process named as the agent (argv[0]). */
function fakeClaude(bin: string): void {
  fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/bash
case "$1" in --version) echo '2.1.100 (Claude Code)'; exit 0;; esac
exec -a "$0" bash -c 'sleep 600; :' "$0" "$@"
`, {mode: 0o755});
}

const readJson = (file: string, fallback: Json): Json => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : fallback);

/** The class of a page restore result (api_restore's {results: {name: result}}). */
function pageClass(status: number, body: string, name: string): string {
  if (status !== 200) return `status_${status}`;
  const result = (JSON.parse(body) as {results: Record<string, {ok: boolean; resumed?: boolean; error?: string; code?: string}>}).results[name];
  if (!result) return 'no_result';
  if (result.ok) return result.resumed ? 'restored' : 'restored_shell';
  if (result.code) return result.code.replaceAll('-', '_');
  const error = result.error ?? '';
  if (error.startsWith('Not found')) return 'not_found';
  if (error.includes('already running')) return 'conversation_running';
  if (error.startsWith('An exact restore is in progress')) return 'in_progress';
  return 'refused';
}

export class ReplaySide {
  readonly kind = 'front' as const;
  side!: Side;
  /** Real conversation id -> the model's name, bound when rNew created the session. */
  private readonly convs = new Map<string, string>();
  /** Every `created` each name had, in order: an "earlier" kill names the one before the current. */
  private readonly history = new Map<string, number[]>();
  private outcome: string[] = ['initial'];

  private get where() { return this.side.where; }
  private get conf() { return this.where.confDir; }
  private get proj() { return path.join(this.where.home, 'work', 'proj'); }

  async start(): Promise<void> {
    // The conformance runner nests this home under its own temporary directory.
    // Keep the resulting PTY socket below macOS's 103-byte pathname limit.
    const where = await scratchHome('lrf-', {MESH_MESH_HISTORY_CMD: HISTORY});
    if (Buffer.byteLength(path.join(where.home, 'run', 'session-mesh', 'ptyhost.sock')) > 103) {
      removeScratch(where.scratch);
      assert.fail('lifecycle replay PTY socket path exceeds the macOS limit');
    }
    this.side = new Side('front', where);
    const bin = path.join(where.home, '.local', 'bin');
    fs.mkdirSync(bin, {recursive: true});
    fakeClaude(bin);
    fs.mkdirSync(this.proj, {recursive: true});
    fs.mkdirSync(path.join(where.home, '.claude', 'projects', 'proj'), {recursive: true});
    const settings = path.join(where.scratch, 'launch-settings.json');
    fs.writeFileSync(settings, JSON.stringify({v: 1, workspace_roots: [where.home], enabled_agents: ['claude']}));
    where.env.MESH_LAUNCH_SETTINGS = settings;
    const platform = path.join(where.scratch, 'mesh-platform');
    fs.writeFileSync(platform, `#!/bin/sh
case "$2" in
list) echo '{"accounts": []}';;
*) echo '{"error": "unsupported"}'; exit 2;;
esac
`, {mode: 0o755});
    where.env.MESH_MESH_PLATFORM_CMD = platform;
    fs.mkdirSync(this.conf, {recursive: true, mode: 0o700});
    fs.writeFileSync(path.join(this.conf, 'accounts.json'), '{}', {mode: 0o600});
    fs.writeFileSync(path.join(this.conf, 'token'), randomBytes(24).toString('hex') + '\n', {mode: 0o600});
    fs.writeFileSync(path.join(this.conf, 'cookie-generation'), '0\n', {mode: 0o600});
    await this.side.startHost();
    await this.side.startServer();
    this.side.token = fs.readFileSync(path.join(this.conf, 'token'), 'utf8').trim();
  }

  async stop(): Promise<void> {
    if (!this.side) return;
    await this.side.stopServer().catch(() => undefined);
    await this.side.stopHost().catch(() => undefined);
    await this.side.endSessions().catch(() => undefined);
    removeScratch(this.where.scratch);
  }

  output(): string { return this.side?.output() ?? ''; }

  private async send(method: string, target: string, body?: Json): Promise<{status: number; body: string}> {
    const answer = await this.side.send(http(method, target, this.side.token, body === undefined ? undefined : JSON.stringify(body)));
    return {status: answer.status, body: answer.body};
  }

  private async listed(): Promise<Listed[]> {
    return await hostRequest(this.side.socket, {op: 'list'}) as Listed[];
  }

  private snapshot(): {live: Entry[]; lost: Entry[]} {
    return readJson(path.join(this.conf, 'sessions-snapshot.json'), {live: [], lost: []}) as {live: Entry[]; lost: Entry[]};
  }

  private registry(): {session: {name: string; created: number | null; nonce?: string | null}; id: string | null; state: string}[] {
    return (readJson(path.join(this.conf, 'session-identities.json'), {entries: []}) as {entries: []}).entries;
  }

  /** The conversation the identity registry binds to this listed incarnation, or undefined. */
  private claimed(session: Listed, active = true): string | undefined {
    const nonce = session.meta?.nonce;
    const entry = this.registry().find(e => (!active || e.state === 'active') && e.session.name === session.name
      && (e.session.created === session.created || (e.session.created == null && nonce != null && e.session.nonce === nonce)));
    return entry?.id ?? undefined;
  }

  private remember(name: string, created: number): void {
    const list = this.history.get(name) ?? [];
    if (list[list.length - 1] !== created) list.push(created);
    this.history.set(name, list);
  }

  /** A listing round: the snapshot and the offers follow the PTY host. */
  private async round(): Promise<Json> {
    const answer = await this.send('GET', '/api/sessions');
    assert.equal(answer.status, 200, answer.body);
    return JSON.parse(answer.body);
  }

  private async rNew(name: string, conv: string): Promise<string> {
    const answer = await this.send('POST', '/api/new', {cwd: this.proj, preset: 'claude', name});
    if (answer.status !== 200) return `status_${answer.status}`;
    const session = (await this.listed()).find(s => s.name === name);
    assert.ok(session, `${this.kind}: ${name} created and not listed`);
    this.remember(name, session.created);
    let id: string | undefined;
    await waitFor(`${this.kind}: the launch claim of ${name}`, 15000, async () => (id = this.claimed(session)) !== undefined);
    this.convs.set(id!, conv);
    // its transcript: the conversation a restore resumes
    fs.writeFileSync(path.join(this.where.home, '.claude', 'projects', 'proj', `${id}.jsonl`), '{}\n');
    return 'created';
  }

  private async killRequest(name: string, created: number): Promise<string> {
    const answer = await this.send('POST', `/api/kill/${name}`, {created});
    if (answer.status === 200) {
      await waitFor(`${this.kind}: ${name} stopped`, 10000, async () => !(await this.listed()).some(s => s.name === name && s.created === created));
      return 'killed';
    }
    return answer.status === 409 ? 'kill_refused' : `status_${answer.status}`;
  }

  private async rKill(name: string, which: string): Promise<string> {
    const live = (await this.listed()).find(s => s.name === name);
    assert.ok(live, `${this.kind}: no live ${name} to kill`);
    const history = this.history.get(name) ?? [];
    const earlier = history.filter(c => c !== live.created).pop() ?? live.created - 1;
    return this.killRequest(name, which === 'current' ? live.created : earlier);
  }

  private async rRestartHost(): Promise<string> {
    const live = (await this.listed()).filter(s => s.name === 'n1' || s.name === 'n2');
    // the snapshot records the agents before the host goes
    await waitFor(`${this.kind}: the sessions recorded live`, 30000, async () => {
      await this.round();
      const recorded = new Map(this.snapshot().live.map(e => [`${e.name}@${e.created}`, e.agent?.type ?? null]));
      return live.every(s => recorded.get(`${s.name}@${s.created}`) === 'claude');
    });
    await this.side.stopHost();
    await this.side.startHost();
    await waitFor(`${this.kind}: the offers recorded`, 30000, async () => {
      await this.round();
      const lost = this.snapshot().lost;
      return live.every(s => lost.some(e => e.name === s.name && e.created === s.created));
    });
    return 'restarted';
  }

  private async rMail(name: string): Promise<string> {
    const live = (await this.listed()).find(s => s.name === name)!;
    const file = path.join(this.conf, 'agent-mail.json');
    const mail = readJson(file, {version: 4, next_seq: 1, messages: [], wakes: [], consent_requests: [], always_policies: []}) as
      {next_seq: number; messages: Json[]};
    const n = mail.next_seq;
    mail.messages.push({id: randomBytes(16).toString('hex'), conversation_id: randomBytes(16).toString('hex'),
      source: PEER, target: {id: name, created: live.created, agent: 'claude'}, kind: 'message', text: `hello ${n}`,
      created: 1_700_000_200 + n, seq: n});
    mail.next_seq = n + 1;
    fs.writeFileSync(file, JSON.stringify(mail), {mode: 0o600});
    return 'mail';
  }

  private async rBoard(name: string): Promise<string> {
    const live = (await this.listed()).find(s => s.name === name)!;
    const file = path.join(this.conf, 'board.json');
    const board = readJson(file, {version: 1, boards: {}}) as {boards: Record<string, Json>};
    board.boards[name] = {created: live.created, document: EMPTY_BOARD};
    fs.writeFileSync(file, JSON.stringify(board), {mode: 0o600});
    return 'board';
  }

  private async organizeRequest(name: string): Promise<string> {
    const answer = await this.send('POST', '/api/organize', {op: 'rename', id: name, label: `Label ${name}`});
    return answer.status === 200 ? 'organized' : `status_${answer.status}`;
  }

  private async pageRequest(name: string): Promise<string> {
    const answer = await this.send('POST', '/api/restore', {names: [name]});
    const outcome = pageClass(answer.status, answer.body, name);
    if (outcome.startsWith('restored')) this.remember(name, (await this.listed()).find(s => s.name === name)!.created);
    return outcome;
  }

  private async rExact(name: string, stale: boolean): Promise<string> {
    const entry = this.snapshot().lost.find(e => e.name === name);
    assert.ok(entry, `${this.kind}: no offer ${name}`);
    const expected = {name, created: stale ? entry.created + 0.5 : entry.created,
      agent_kind: entry.agent ? entry.agent.type : 'shell',
      // the conversation the restore resumes: the identity registry's for the offered incarnation first
      resume_id: entry.agent ? this.claimed({name, created: entry.created}, false) ?? entry.agent.session_id : null, cwd: entry.cwd};
    const answer = await this.send('POST', '/api/restore', {names: [name], expected});
    const outcome = pageClass(answer.status, answer.body, name);
    if (outcome.startsWith('restored')) this.remember(name, (await this.listed()).find(s => s.name === name)!.created);
    return outcome;
  }

  private async rDiscard(name: string): Promise<string> {
    const answer = await this.send('POST', '/api/restore/discard', {names: [name]});
    return answer.status === 200 ? 'discarded' : `status_${answer.status}`;
  }

  /** Two page restores of one offer at once; the one that restored first, as the restore lock orders them. */
  private async rRestoreTwice(name: string): Promise<string[]> {
    const outcomes = await Promise.all([this.pageRequest(name), this.pageRequest(name)]);
    return outcomes.sort((a, b) => Number(a === 'not_found') - Number(b === 'not_found'));
  }

  private async rRestoreKill(name: string): Promise<string[]> {
    const offered = this.snapshot().lost.find(e => e.name === name)!.created;
    return Promise.all([this.pageRequest(name), this.killRequest(name, offered)]);
  }

  private async rRestoreOrganize(name: string, other: string): Promise<string[]> {
    return Promise.all([this.pageRequest(name), this.organizeRequest(other)]);
  }

  /** One model action, with the step's picks. */
  async step(action: string, picks: Record<string, Json>): Promise<void> {
    const n = () => picked(picks, 'n') as string;
    switch (action) {
      case 'initReplay': this.outcome = ['initial']; return;
      case 'rNew': this.outcome = [await this.rNew(n(), picked(picks, 'c') as string)]; return;
      case 'rKill': this.outcome = [await this.rKill(n(), picked(picks, 'which') as string)]; return;
      case 'rRestartHost': this.outcome = [await this.rRestartHost()]; return;
      case 'rMail': this.outcome = [await this.rMail(n())]; return;
      case 'rBoard': this.outcome = [await this.rBoard(n())]; return;
      case 'rOrganize': this.outcome = [await this.organizeRequest(n())]; return;
      case 'rPage': this.outcome = [await this.pageRequest(n())]; return;
      case 'rExact': this.outcome = [await this.rExact(n(), picked(picks, 'stale') as boolean)]; return;
      case 'rDiscard': this.outcome = [await this.rDiscard(n())]; return;
      case 'rRestoreTwice': this.outcome = await this.rRestoreTwice(n()); return;
      case 'rRestoreKill': this.outcome = await this.rRestoreKill(n()); return;
      case 'rRestoreOrganize': this.outcome = await this.rRestoreOrganize(n(), picked(picks, 'm') as string); return;
      default: throw new Error(`unknown replay action ${action}`);
    }
  }

  private convName(id: string | null | undefined): string {
    if (!id) return '';
    return this.convs.get(id) ?? 'unknown';
  }

  /** The model's view of this side, now. */
  async view(): Promise<View> {
    const listed = (await this.listed()).filter(s => s.name === 'n1' || s.name === 'n2');
    // a restored session's claim is written by its launch; give it a moment
    for (const session of listed)
      await waitFor(`${this.kind}: the claim of ${session.name}`, 5000, async () => this.claimed(session) !== undefined).catch(() => undefined);
    const mesh = readJson(path.join(this.conf, 'mesh.json'), {sessions: {}}) as {sessions: Record<string, {label?: string | null; created?: number}>};
    const lost = this.snapshot().lost.filter(e => e.name === 'n1' || e.name === 'n2');
    const place = (name: string, created: number): string =>
      listed.some(s => s.name === name && s.created === created) ? 'live'
        : lost.some(e => e.name === name && e.created === created) ? 'offer' : 'other';
    const board = readJson(path.join(this.conf, 'board.json'), {boards: {}}) as {boards: Record<string, {created: number}>};
    const mail = readJson(path.join(this.conf, 'agent-mail.json'), {messages: []}) as
      {messages: {source: {id: string}; target: {id: string; created: number}}[]};
    return {
      live: Object.fromEntries(listed.map(s => [s.name, {conv: this.convName(this.claimed(s)),
        labelled: Boolean(mesh.sessions[s.name]?.label) && mesh.sessions[s.name]?.created === s.created}])),
      // the offer's conversation: the identity registry's for that incarnation first, as respawn.restore_identity
      offers: Object.fromEntries(lost.map(e => [e.name, {conv: this.convName(this.claimed({name: e.name, created: e.created}, false)
        ?? e.agent?.session_id), marked: e.restoring !== undefined}])),
      boards: Object.fromEntries(Object.entries(board.boards).filter(([name]) => name === 'n1' || name === 'n2')
        .map(([name, b]) => [name, place(name, b.created)])),
      mail: mail.messages.filter(m => m.source.id === PEER.id).map(m => [m.target.id, place(m.target.id, m.target.created)]),
      outcome: this.outcome,
    };
  }
}

/** The checked-in scenario: each state's action, picks and the model's view (ITF). */
export function scenario(): {action: string; picks: Record<string, Json>; view: Json}[] {
  const trace = JSON.parse(fs.readFileSync(FIXTURE, 'utf8')) as {states: Record<string, Json>[]};
  return trace.states.map(state => ({action: state['mbt::actionTaken'] as string,
    picks: state['mbt::nondetPicks'] as Record<string, Json>, view: (state.s as {view: Json}).view}));
}
