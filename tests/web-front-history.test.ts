// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The History routes answered by mesh-web's History owner (ocaml/front_history, ocaml/web/history_routes.ml).
//
// The server runs on a HOME rebuilt the same way before each run (same paths, same modification times, same
// conversation-name registry) and gets one script: listings and their deltas, details, searches, rescans after
// appends and removals, deletes (sidecar folders, a symbolic link, busy and unsupported transcripts). Every answer
// (status, fields but date, server and connection, body) must equal the one recorded in
// tests/fixtures/golden/web-front-history.json, which holds server.py's answers to the same script. The generation
// numbers start from the process's clock: they are recorded as offsets from the first one the run gave. HOME is
// recorded as <home>, the scratch folder as <scratch>, the registry's generation as <names_gen>.
//
// Each mode runs with and without the mesh-history database, with ripgrep and with grep only, and with a slow
// ripgrep whose search a newer one replaces. With ripgrep, a second run starts from the cache and database the
// first one wrote, and must give the same answers. Two differences are pinned: the encoded slash in a path
// variable (server.py 400, mesh-web 404) and the compression server.py applies (mesh-web answers uncompressed;
// the inflated body is compared). MESH_WRITE_VECTORS=1 rewrites the file from the server the harness starts
// (MESH_HARNESS_BACKEND=python records server.py's answers while it exists).
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {isDeepStrictEqual} from 'node:util';
import zlib from 'node:zlib';
import {AGY, buildCorpus, CODEX_SID, corpusEnv, COPILOT, GEM_USER, OC_V1, PI_SID, put, SID, SID2, SID_OLD, T0, VIBE, jl} from './history-corpus-lib.ts';
import {GOLDEN_DIR} from './helpers/golden.ts';
import {removeScratch, REPO, runServer, scratchHome, stopServer, type Scratch} from './mesh-server-lib.ts';
import {exchange, fakePtyHost, parseResponse, sleep, type Parsed} from './web-front-lib.ts';

const GOLDEN = path.join(GOLDEN_DIR, 'web-front-history.json');
// lengths in the answers (Content-Length, a transcript's bytes) count the scratch folder's path: it is made under
// /tmp, as when the answers were recorded
process.env.TMPDIR = '/tmp';
const WRITE = process.env.MESH_WRITE_VECTORS === '1';
const HELPER = process.env.MESH_MESH_HISTORY_CMD || path.join(REPO, 'ocaml/_build/default/bin/mesh_history_main.exe');
const VOLATILE = new Set(['date', 'connection', 'keep-alive', 'server']);
const HOST = 'mesh.test';

type Normal = {name: string; status: number; headers: [string, string][]; body: string};

const normalise = (name: string, response: Parsed): Normal => ({
  name,
  status: response.status,
  headers: response.headers.filter(([n]) => !VOLATILE.has(n)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  body: response.body.toString('latin1'),
});

/** The generations as offsets from the first one of the run: each process starts them from its own clock. */
function relative(results: Normal[]): Normal[] {
  const gens = results.flatMap(r => [...r.body.matchAll(/"gen": (\d+)/g)].map(m => BigInt(m[1]!)));
  if (gens.length === 0) return results;
  const base = gens.reduce((a, b) => (a < b ? a : b));
  return results.map(r => ({...r, body: r.body.replace(/"gen": (\d+)/g, (_, n: string) => `"gen": G+${BigInt(n) - base}`)}));
}

type Auth = 'bearer' | 'cookie' | 'none' | 'dead-session';

function credentials(auth: Auth, token: string): string {
  switch (auth) {
    case 'none': return '';
    case 'bearer': return `Authorization: Bearer ${token}\r\n`;
    case 'cookie': return `Cookie: mesh_auth=${crypto.createHmac('sha256', token).update('session-mesh').digest('hex')}\r\n`;
    case 'dead-session': {
      const key = crypto.createHmac('sha256', token).update('session-mesh/session-token/v1').digest();
      const n = 'c'.repeat(32);
      const mac = crypto.createHmac('sha256', key).update(`ms1\0gone1\0${n}`).digest('hex');
      return `Authorization: MeshSession ms1.gone1.${n}.${mac}\r\n`;
    }
  }
}

type Send = (name: string, method: string, target: string, options?: {auth?: Auth; extra?: string}) => Promise<Normal>;
type Ctx = {send: Send; home: string; note: (name: string, value: unknown) => void};

function registryAgents(reply: Normal, id: string): string[] {
  const {mesh_names} = JSON.parse(reply.body) as {mesh_names: {agent: string; sid: string | null}[]};
  return mesh_names.filter(row => row.sid === id).map(row => row.agent).sort();
}

/** The script both servers run, in this order; the requests that carry a generation use the one this server gave. */
async function script({send, home, note}: Ctx, mode: Mode): Promise<void> {
  const at = (...p: string[]): string => path.join(home, ...p);
  const project = at('.claude', 'projects', '-x');
  // authentication: the owner class, as before
  await send('no credential', 'GET', '/api/history', {auth: 'none'});
  await send('dead session token', 'GET', '/api/history', {auth: 'dead-session'});
  await send('detail, no credential', 'GET', `/api/history/claude/${SID}`, {auth: 'none'});
  await send('delete, no credential', 'DELETE', `/api/history/claude/${SID}`, {auth: 'none'});
  const anonymousSearch = await send('search, no credential', 'GET', '/api/history/search?q=needle', {auth: 'none'});
  assert.ok([302, 401].includes(anonymousSearch.status), anonymousSearch.body);
  const foreignDelete = await send('delete, different origin', 'DELETE', `/api/history/claude/${SID_OLD}`,
    {auth: 'cookie', extra: 'Origin: https://unrelated.example\r\n'});
  assert.equal(foreignDelete.status, 403, foreignDelete.body);
  assert.ok(fs.existsSync(path.join(project, `${SID_OLD}.jsonl`)), 'the refused delete keeps the transcript');
  const first = await send('first listing', 'GET', '/api/history');
  assert.equal(first.status, 200, `first listing: ${first.body.slice(0, 2000)}`);
  const listing = JSON.parse(first.body) as {gen: number; names_gen: string; sessions: {agent: string; id: string}[]};
  assert.ok(listing.sessions.length >= 9, `the corpus lists every agent: ${first.body.slice(0, 300)}`);
  assert.ok(first.body.includes('"mesh_names": [{'), 'the registry names conversations');
  assert.deepEqual(registryAgents(first, SID_OLD), ['claude', 'codex'], 'the registry shares an id across agents');
  const gen = String(first.body.match(/"gen": (\d+)/)![1]);
  if (mode.slowRg) {
    // a newer search kills the literal search of the one running: 409 for the first
    const pending = send('search replaced', 'GET', '/api/history/search?q=needle');
    await sleep(1500);
    await send('search replacing', 'GET', '/api/history/search?q=answer');
    await pending;
    return;
  }
  await send('owner cookie', 'GET', '/api/history', {auth: 'cookie'});
  await send('HEAD listing', 'HEAD', '/api/history');
  await send('HEAD detail', 'HEAD', `/api/history/codex/${CODEX_SID}`);
  await send('HEAD search', 'HEAD', '/api/history/search?q=needle');
  await send('unchanged', 'GET', `/api/history?gen=${gen}`);
  await send('unchanged, names unchanged', 'GET', `/api/history?gen=${gen}&names_gen=${listing.names_gen}`);
  await send('names unchanged only', 'GET', `/api/history?names_gen=${listing.names_gen}`);
  await send('names_gen repeated', 'GET', `/api/history?names_gen=x&names_gen=${listing.names_gen}`);
  for (const value of ['abc', '-5', '0', '%2012%20', '99999999999999999999999', '1_000', '', '+7'])
    await send(`gen=${value}`, 'GET', `/api/history?gen=${value}`);
  await send('gen in the future', 'GET', `/api/history?gen=${BigInt(gen) + 1000n}`);
  await send('gen repeated', 'GET', `/api/history?gen=1&gen=${gen}`);
  for (const item of listing.sessions) await send(`detail ${item.agent}`, 'GET', `/api/history/${item.agent}/${item.id}`);
  await send('detail of an unlisted indexed conversation', 'GET', `/api/history/claude/${SID2}`);
  await send('detail, unknown agent', 'GET', `/api/history/nobody/${SID}`);
  await send('detail, short id', 'GET', '/api/history/claude/short');
  for (const method of ['GET', 'DELETE']) {
    const refused = await send(`${method}, id with a trailing newline`, method, `/api/history/claude/${SID}%0A`);
    assert.equal(refused.status, 400);
    assert.equal(refused.body, '400: Bad Request');
  }
  await send('detail, id with a dash first', 'GET', '/api/history/claude/-abcdefgh');
  await send('detail, escaped slash', 'GET', '/api/history/claude/abcd%2Fefghi');
  await send('detail, escaped id', 'GET', `/api/history/claude/${SID.replace('0a', '%30a')}`);
  await send('detail, unknown id', 'GET', '/api/history/claude/ffffffff-0000-0000-0000-000000000000');
  await send('detail, codex sub-agent', 'GET', '/api/history/codex/019a0000-aaaa-bbbb-cccc-000000000001');
  // searches
  // The short query matches the same transcript as the longer positive control.
  const emptyQueries = [null, '', 'he', 'a%0Ab', 'a%0Dbc', '%20%20he%20'];
  for (const q of [...emptyQueries, 'needle', 'Needle', 'NEEDLE', '%C3%BCn%C3%AF', 'codex+prompt',
    'hello%20there', 'v2%20prompt', 'answer', 'zzzz-nothing-here', '%20%20pi%20prompt%20%20', 'the%20opencode', 'sub%20agent', '-e%20x']) {
    const response = await send(`search ${q}`, 'GET', q === null ? '/api/history/search' : `/api/history/search?q=${q}`);
    if (emptyQueries.includes(q)) {
      assert.equal(response.status, 200, response.body);
      assert.deepEqual(JSON.parse(response.body), [], `search ${JSON.stringify(q)}`);
    } else if (q === 'hello%20there') {
      assert.equal(response.status, 200, response.body);
      assert.ok(JSON.parse(response.body).includes(`claude:${SID}`), response.body);
    }
  }
  await send('search, q repeated', 'GET', '/api/history/search?q=ab&q=needle');
  // a rescan: an append, a rewrite and a removal
  const later = new Date(T0.getTime() + 60_000);
  fs.appendFileSync(path.join(project, `${SID}.jsonl`), '"}}\n' + jl([{type: 'user', timestamp: '2026-10-01T11:00:00Z', message: {content: 'appended prompt'}}]));
  fs.utimesSync(path.join(project, `${SID}.jsonl`), later, later);
  put(at('.gemini', 'antigravity-cli', 'brain', AGY, '.system_generated', 'logs', 'transcript.jsonl'),
    jl([{type: 'USER_INPUT', created_at: '2026-10-01T06:10:00Z', content: 'rewritten agy prompt'}]), later);
  fs.rmSync(at('pi'), {recursive: true});
  const delta = await send('delta after changes', 'GET', `/api/history?gen=${gen}`);
  const gen2 = String(delta.body.match(/"gen": (\d+)/)![1]);
  await send('detail after the append', 'GET', `/api/history/claude/${SID}`);
  await send('detail of a removed transcript', 'GET', `/api/history/pi/${PI_SID}`);
  await send('search after the append', 'GET', '/api/history/search?q=appended');
  // deletes
  fs.mkdirSync(path.join(project, SID_OLD, 'subagents'), {recursive: true});
  put(path.join(project, SID_OLD, 'subagents', 'agent-1.jsonl'), 'x\n');
  put(at('.claude', 'file-history', SID_OLD, 'v1'), 'x');
  fs.mkdirSync(at('outside'), {recursive: true});
  put(at('outside', 'kept'), 'x');
  fs.mkdirSync(at('.claude', 'session-env'), {recursive: true});
  fs.symlinkSync(at('outside'), at('.claude', 'session-env', SID_OLD));
  const removed = await send('delete an old claude conversation', 'DELETE', `/api/history/claude/${SID_OLD}`);
  assert.equal(removed.status, 200);
  const after = await send('registry after deleting the Claude conversation', 'GET', '/api/history');
  assert.deepEqual(registryAgents(after, SID_OLD), ['codex'], 'the Codex binding survives Claude deletion');
  note('after delete', {
    transcript: fs.existsSync(path.join(project, `${SID_OLD}.jsonl`)),
    sidecar: fs.existsSync(path.join(project, SID_OLD)),
    fileHistory: fs.existsSync(at('.claude', 'file-history', SID_OLD)),
    link: fs.lstatSync(at('.claude', 'session-env', SID_OLD), {throwIfNoEntry: false})?.isSymbolicLink() ?? false,
    outside: fs.existsSync(at('outside', 'kept')),
  });
  await send('delete it again', 'DELETE', `/api/history/claude/${SID_OLD}`);
  await send('delete an indexed, unlisted conversation', 'DELETE', `/api/history/claude/${SID2}`);
  await send('delete opencode', 'DELETE', `/api/history/opencode/${OC_V1}`);
  await send('delete vibe', 'DELETE', `/api/history/vibe/${VIBE}`);
  await send('delete copilot', 'DELETE', `/api/history/copilot/${COPILOT}`);
  await send('delete agy', 'DELETE', `/api/history/agy/${AGY}`);
  const rollout = at('.codex', 'sessions', '2026', '10', '01', `rollout-2026-10-01T10-00-00-${CODEX_SID}.jsonl`);
  const now = new Date();
  fs.utimesSync(rollout, now, now);
  await send('delete a busy codex transcript', 'DELETE', `/api/history/codex/${CODEX_SID}`);
  fs.utimesSync(rollout, T0, T0);
  await send('delete the codex transcript', 'DELETE', `/api/history/codex/${CODEX_SID}`);
  await send('delete, unknown agent', 'DELETE', `/api/history/nobody/${SID}`);
  await send('delete, short id', 'DELETE', '/api/history/claude/short');
  await send('delete, unknown id', 'DELETE', '/api/history/claude/ffffffff-0000-0000-0000-000000000000');
  await send('delta after the deletes', 'GET', `/api/history?gen=${gen2}`);
  await send('full listing at the end', 'GET', '/api/history');
}

type Mode = {name: string; db: boolean; path: 'rg' | 'grep' | 'slow-rg'; slowRg?: boolean; crossCache?: boolean};

/** The registry both servers start from: closed sessions and a conversation id shared across agents. */
function seedRegistry(confDir: string, scratch: string): {file: string; t: number} {
  const seed = path.join(scratch, 'registry-seed');
  fs.mkdirSync(seed, {recursive: true, mode: 0o700});
  const frame = (request: unknown): void => {
    const run = spawnSync(HELPER, ['--conversation-names'], {input: JSON.stringify({version: 1, ...request as object}) + '\n',
      env: {PATH: '/usr/bin:/bin', MESH_CONF_DIR: seed}, encoding: 'utf8'});
    assert.equal(run.status, 0, run.stderr);
  };
  // an hour ago: the registry keeps closed conversations for a while, not since 1970
  const t = Math.floor(Date.now() / 1000) - 3600;
  frame({op: 'observe', clock_now: t, sessions: [
    {name: 'work', created: 1.5, label: 'Pi label', agent: {type: 'pi', session_id: PI_SID, identity_source: 'unique_pi_transcript'}},
    {name: 'cx', created: 2, label: 'Codex ünï', agent: {type: 'codex', session_id: CODEX_SID, identity_source: 'open_rollout'}},
    {name: 'old-claude', created: 3, label: 'Old Claude', agent: {type: 'claude', session_id: SID_OLD, identity_source: 'pid_metadata'}},
    {name: 'old-codex', created: 4, label: 'Old Codex', agent: {type: 'codex', session_id: SID_OLD, identity_source: 'open_rollout'}},
  ]});
  frame({op: 'rename', now: t + 0.5, name: 'cx', created: 2, old: 'Codex ünï', new: 'Codex renamed'});
  frame({op: 'observe', clock_now: t + 1, sessions: []});
  void confDir;
  const seeded = JSON.parse(fs.readFileSync(path.join(seed, 'conversation-names.json'), 'utf8')) as {sid: string | null}[];
  assert.deepEqual(seeded.map(e => e.sid).sort(), [CODEX_SID, PI_SID, SID_OLD, SID_OLD].sort(), 'the registry binds the fixture sessions');
  return {file: path.join(seed, 'conversation-names.json'), t};
}

const AGENT_DIRS = ['.claude', '.codex', 'pi', '.gemini', '.copilot', '.vibe', 'data', 'work', 'outside'];

function resetHome(where: Scratch, registry: string, cache: string | null): void {
  for (const dir of AGENT_DIRS) fs.rmSync(path.join(where.home, dir), {recursive: true, force: true});
  fs.rmSync(path.join(where.confDir, 'gemini-home'), {recursive: true, force: true});
  buildCorpus(where.home);
  fs.copyFileSync(registry, path.join(where.confDir, 'conversation-names.json'));
  fs.chmodSync(path.join(where.confDir, 'conversation-names.json'), 0o600);
  const cacheDir = where.env.MESH_CACHE_DIR!;
  fs.rmSync(cacheDir, {recursive: true, force: true});
  if (cache) fs.cpSync(cache, cacheDir, {recursive: true});
}

function binDir(scratch: string, kind: Mode['path']): string {
  const bin = path.join(scratch, `bin-${kind}`);
  if (fs.existsSync(bin)) return bin;
  fs.mkdirSync(bin, {recursive: true});
  for (const tool of ['grep', 'sh', 'bash', 'env', 'sleep', 'cat', 'ps', 'git', 'node', 'uname', 'id']) {
    const found = spawnSync('sh', ['-c', `command -v ${tool}`], {encoding: 'utf8'}).stdout.trim();
    if (found && !fs.existsSync(path.join(bin, tool))) fs.symlinkSync(found, path.join(bin, tool));
  }
  const rg = spawnSync('sh', ['-c', 'command -v rg'], {encoding: 'utf8'}).stdout.trim();
  if (kind === 'rg') { assert.ok(rg, 'ripgrep is installed'); fs.symlinkSync(rg, path.join(bin, 'rg')); }
  if (kind === 'slow-rg') fs.writeFileSync(path.join(bin, 'rg'), `#!/bin/sh\nsleep 4\nexec ${rg} "$@"\n`, {mode: 0o755});
  return bin;
}

type Run = {results: Normal[]; cache: string};

async function run(where: Scratch, mode: Mode, registry: string, cache: string | null, label: string): Promise<Run> {
  resetHome(where, registry, cache);
  const env: NodeJS.ProcessEnv = {...where.env, PATH: binDir(where.scratch, mode.path), ...corpusEnv(where.home),
    MESH_MESH_HISTORY_CMD: HELPER,
    ...(mode.db ? {MESH_HISTORY_CMD: HELPER} : {MESH_HISTORY_DB_DISABLE: '1'})};
  const started = await runServer({...where, env});
  assert.equal(started.result.listened, true, started.result.output);
  const results: Normal[] = [];
  try {
    const send: Send = async (name, method, target, options = {}) => {
      const request = `${method} ${target} HTTP/1.1\r\nHost: ${HOST}\r\n${credentials(options.auth ?? 'bearer', token(where))}` +
        `${options.extra ?? ''}Connection: close\r\n\r\n`;
      const {data} = await exchange(where.port, request, {quiet: 30_000});
      let normal: Normal;
      try { normal = normalise(name, parseResponse(data, method === 'HEAD')); }
      catch (error) { normal = {name, status: 0, headers: [], body: `unparsed (${(error as Error).message}): ${data.toString('latin1').slice(0, 200)}`}; }
      results.push(normal);
      return normal;
    };
    const note = (name: string, value: unknown): void => { results.push({name, status: -1, headers: [], body: JSON.stringify(value)}); };
    await script({send, home: where.home, note}, mode);
    if (!mode.slowRg) {
      // aiohttp compresses /api/history when the client accepts it; mesh-web does not (no zlib binding): the
      // inflated body is recorded, and the encoding checked apart
      const compressed = await send('accepts deflate', 'GET', '/api/history', {extra: 'Accept-Encoding: gzip, deflate\r\n'});
      results.pop();
      const encoding = compressed.headers.find(([n]) => n === 'content-encoding')?.[1];
      if (!WRITE) assert.equal(encoding, undefined, 'mesh-web does not compress the listing');
      const body = encoding === 'deflate' ? zlib.inflateSync(Buffer.from(compressed.body, 'latin1')).toString('latin1') : compressed.body;
      results.push({name: 'accepts deflate', status: compressed.status, headers: [], body});
    }
  } finally {
    await stopServer(started.child);
  }
  // the cache, the database and its journal files are private
  const cacheDir = where.env.MESH_CACHE_DIR!;
  const files = fs.readdirSync(cacheDir).filter(n => n.startsWith('history.'));
  results.push({name: 'cache files', status: -1, headers: [], body: JSON.stringify({
    private: files.every(n => (fs.statSync(path.join(cacheDir, n)).mode & 0o777) === 0o600),
    cache: files.includes('history.json'), database: files.includes('history.sqlite')})});
  const saved = path.join(where.scratch, `cache-${label}`);
  fs.rmSync(saved, {recursive: true, force: true});
  fs.cpSync(where.env.MESH_CACHE_DIR!, saved, {recursive: true});
  const relativeResults = relative(results);
  return {results: mode.path === 'grep' ? relativeResults : searchesAsSets(relativeResults), cache: saved};
}

const token = (where: Scratch): string => fs.readFileSync(path.join(where.confDir, 'token'), 'utf8').trim();

/** Differences kept on purpose, by vector: mesh-web's route table refuses an encoded slash in a path variable (no
 * route, 404), where aiohttp matches it and the handler refuses the decoded id (400); the same difference is pinned
 * for the board routes in tests/web-front-g2g6.test.ts. */
const KNOWN: Record<string, {python: number; front: number}> = {'detail, escaped slash': {python: 400, front: 404}};

/** ripgrep lists the files it finds in no fixed order (its walk is parallel): with it, one search's answers differ
 * from run to run. Its searches are compared as sets of ids, grep's in order. */
function searchesAsSets(results: Normal[]): Normal[] {
  return results.map(r => (r.name.startsWith('search') && r.status === 200
    ? {...r, body: JSON.stringify((JSON.parse(r.body) as string[]).sort())} : r));
}

/** The answers of a run by key (`mode: name`, a repeated name numbered), as recorded: a clock of the seeded
 * registry relative to its seeding time `seeded`, a clock of the last hour as <now>. */
function recordedForm(results: Normal[], mode: Mode, where: Scratch, seeded: number): [string, unknown][] {
  const seen = new Map<string, number>();
  return results.map(r => {
    const n = (seen.get(r.name) ?? 0) + 1;
    seen.set(r.name, n);
    const body = r.body.replaceAll(where.home, '<home>').replaceAll(where.scratch, '<scratch>')
      .replace(/"names_gen": "[^"]*"/g, '"names_gen": "<names_gen>"')
      .replace(/(?<![\d.])\d{10}(?:\.\d+)?(?![\d.])/g, clock => (Math.abs(Number(clock) - seeded) <= 5 ? `<seeded${Number(clock) === seeded ? '' : `+${Number(clock) - seeded}`}>`
        : Math.abs(Number(clock) - Date.now() / 1000) <= 3600 ? '<now>' : clock));
    const headers = r.headers.map(([name, value]): [string, string] =>
      [name, name === 'content-length' && Number(value) === Buffer.byteLength(r.body, 'latin1') ? '<the body>' : value]);
    return [`${mode.name}: ${r.name}${n > 1 ? ` #${n}` : ''}`, {status: r.status, headers, body}];
  });
}

/** Failures of a run against the recorded answers; the pinned differences checked apart. */
function compare(observed: [string, unknown][], recorded: Record<string, unknown>, mode: Mode, label: string): string[] {
  const keys = Object.keys(recorded).filter(key => key.startsWith(`${mode.name}: `));
  assert.deepEqual(observed.map(([key]) => key), keys, `${label}: the requests are the recorded ones`);
  const failures: string[] = [];
  for (const [key, value] of observed) {
    const known = KNOWN[key.slice(mode.name.length + 2)];
    if (known) {
      assert.equal((recorded[key] as {status: number}).status, known.python, `${label}: ${key} as recorded`);
      assert.equal((value as {status: number}).status, known.front, `${label}: ${key} on mesh-web`);
      continue;
    }
    if (!isDeepStrictEqual(value, recorded[key]))
      failures.push(`${label}: ${key}\n  recorded ${JSON.stringify(recorded[key]).slice(0, 900)}\n  mesh-web ${JSON.stringify(value).slice(0, 900)}`);
  }
  return failures;
}

const MODES: Mode[] = [
  {name: 'database, ripgrep', db: true, path: 'rg', crossCache: true},
  {name: 'no database, ripgrep', db: false, path: 'rg', crossCache: true},
  {name: 'no database, grep only', db: false, path: 'grep'},
  {name: 'database, grep only', db: true, path: 'grep'},
  {name: 'a slow ripgrep replaced by a newer search', db: false, path: 'slow-rg', slowRg: true},
];

const RIPGREP = spawnSync('sh', ['-c', 'command -v rg'], {encoding: 'utf8'}).stdout.trim();

test('History lists all file-based agents alongside malformed metadata', {timeout: 120_000}, async (t) => {
  const good = [
    `claude:${SID}`, `codex:${CODEX_SID}`, `pi:${PI_SID}`, `gemini:${GEM_USER}`,
    `copilot:${COPILOT}`, `agy:${AGY}`, `vibe:${VIBE}`,
  ];
  const vibe = '.vibe/logs/session/unified/bad';
  const copilotId = '5d3a1c52-0c3e-4f7e-9b61-3a7d8c0f1e22';
  const copilot = `.copilot/session-state/${copilotId}`;
  const geminiId = 'c0ffee00-1111-4222-8333-444455556677';
  const gemini = '.gemini/tmp/bad';
  const cases = [
    {
      name: 'Vibe environment string',
      expected: 'vibe:vibebad00001',
      files: [[`${vibe}/meta.json`, JSON.stringify({session_id: 'vibebad00001', environment: 'oops', title: 'x'})]],
    },
    {
      name: 'Vibe checkpoint list',
      expected: 'vibe:vibebad00001',
      files: [
        [`${vibe}/meta.json`, JSON.stringify({session_id: 'vibebad00001', title: 'x'})],
        [`${vibe}/generations/0000000000000001/manifest.json`, JSON.stringify({checkpoint: ['x']})],
      ],
    },
    {
      name: 'Copilot workspace with invalid UTF-8',
      expected: `copilot:${copilotId}`,
      files: [
        [`${copilot}/events.jsonl`, jl([{type: 'user.message', id: 'm1', data: {content: 'hi'}}])],
        [`${copilot}/workspace.yaml`, Buffer.from('name: \xff\xfe bad\n', 'latin1')],
      ],
    },
    {
      name: 'Gemini project root with invalid UTF-8',
      expected: `gemini:${geminiId}`,
      files: [
        [`${gemini}/chats/session-1.jsonl`, jl([{sessionId: geminiId}, {type: 'user', id: 'u1', content: 'hi gem'}])],
        [`${gemini}/.project_root`, Buffer.from('/w\xff\n', 'latin1')],
      ],
    },
  ] as const;

  for (const {name, expected, files} of cases) await t.test(name, async () => {
    const where = await scratchHome('hist-metadata-');
    const host = await fakePtyHost(path.join(where.env.XDG_RUNTIME_DIR!, 'session-mesh', 'ptyhost.sock'), () => []);
    const env = {...where.env, ...corpusEnv(where.home), MESH_HISTORY_DB_DISABLE: '1', MESH_MESH_HISTORY_CMD: HELPER};
    const started = await runServer({...where, env});
    try {
      assert.equal(started.result.listened, true, started.result.output);
      const secret = token(where);
      const get = async (target: string): Promise<Parsed> =>
        parseResponse((await exchange(where.port, `GET ${target} HTTP/1.1\r\nHost: ${HOST}\r\n` +
          credentials('cookie', secret) + 'Connection: close\r\n\r\n')).data);
      const list = async (): Promise<{agent: string; id: string}[]> => {
        const answer = await get('/api/history');
        assert.equal(answer.status, 200, answer.body.toString('utf8'));
        return JSON.parse(answer.body.toString('utf8')).sessions;
      };
      assert.deepEqual(await list(), [], 'the isolated stores start empty');
      buildCorpus(where.home);
      for (const [file, contents] of files) put(path.join(where.home, file), contents);
      const found = new Set((await list()).map(({agent, id}) => `${agent}:${id}`));
      for (const id of [...good, expected]) assert.ok(found.has(id), `missing ${id}`);
    } finally {
      await stopServer(started.child);
      host.close();
      removeScratch(where.scratch);
    }
  });
});

test('the History routes answer as recorded', {timeout: 1_800_000}, async (t) => {
  const where = await scratchHome('front-history-');
  const host = await fakePtyHost(path.join(where.env.XDG_RUNTIME_DIR!, 'session-mesh', 'ptyhost.sock'), () => []);
  try {
    // the registry is seeded once and copied before each run
    const {file: registry, t: seeded} = seedRegistry(where.confDir, where.scratch);
    const recorded = WRITE ? {} : JSON.parse(fs.readFileSync(GOLDEN, 'utf8')) as Record<string, unknown>;
    const observed: Record<string, unknown> = {};
    const failures: string[] = [];
    let total = 0;
    for (const mode of MODES) {
      await t.test(mode.name, async (sub) => {
        if (mode.path !== 'grep' && !RIPGREP) { sub.skip('ripgrep is not installed: the grep modes run'); return; }
        const fresh = await run(where, mode, registry, null, `${mode.name}-fresh`);
        const answers = recordedForm(fresh.results, mode, where, seeded);
        total += answers.length;
        if (mode.slowRg) {
          const replaced = fresh.results.find(r => r.name === 'search replaced')!;
          assert.equal(replaced.status, 409, replaced.body);
          assert.equal(replaced.body, 'Search replaced by a newer one');
        }
        if (WRITE) { for (const [key, value] of answers) observed[key] = value; return; }
        failures.push(...compare(answers, recorded, mode, mode.name));
        if (mode.crossCache) {
          // the server starts from the cache (and database) it wrote: the same answers as from a fresh index
          const again = await run(where, mode, registry, fresh.cache, `${mode.name}-from-cache`);
          failures.push(...compare(recordedForm(again.results, mode, where, seeded), recorded, mode, `${mode.name}, from its cache`));
          total += again.results.length;
        }
      });
    }
    if (WRITE) {
      fs.writeFileSync(GOLDEN, `${JSON.stringify(observed, null, 1)}\n`);
      return;
    }
    assert.deepEqual(failures, [], failures.join('\n'));
    // Without ripgrep only the two grep-only modes run (about 170 answers): the floor follows the modes that ran.
    assert.ok(total > (RIPGREP ? 300 : 100), `${total} answers checked`);
    t.diagnostic(`${total} answers as recorded; pinned: the encoded slash (404 against 400), no compression (the inflated body is equal)`);
  } finally {
    host.close();
    removeScratch(where.scratch);
  }
});
