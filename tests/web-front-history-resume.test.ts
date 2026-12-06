// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// POST /api/history/resume, and the detail's account fields, answered by mesh-web's History owner
// (ocaml/web/history_resume.ml). The test's PTY host refuses every launch ("launch refused by the test host", a
// 400): every check before the launch is covered, and the launch's refusal too. A resume that is started is covered
// by ocaml/web/test/history_resume_test.ml (the guards around a start need a launch that succeeds, which would
// start a real session here).
//
// The server runs on a HOME rebuilt the same way before each run, with the native account profiles off then on (a
// profile "work" whose folder holds some of the conversations, the real mesh-platform program), and gets the same
// script. Every answer (status, fields but date, server and connection, body) must equal the one recorded in
// tests/fixtures/golden/web-front-history-resume.json, which holds server.py's answers to the same script; HOME is
// recorded as <home>, the scratch folder as <scratch>, a generation number as G. MESH_WRITE_VECTORS=1 rewrites the file from
// the server the harness starts (MESH_HARNESS_BACKEND=python records server.py's answers while it exists).
import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import {isDeepStrictEqual} from 'node:util';
import {buildCorpus, CODEX_SID, corpusEnv, jl, PI_SID, put, SID, SID2, T0} from './history-corpus-lib.ts';
import {GOLDEN_DIR} from './helpers/golden.ts';
import {removeScratch, REPO, runServer, scratchHome, stopServer, type Scratch} from './mesh-server-lib.ts';
import {exchange, parseResponse, type Parsed} from './web-front-lib.ts';

const GOLDEN = path.join(GOLDEN_DIR, 'web-front-history-resume.json');
// lengths in the answers (Content-Length, a transcript's bytes) count the scratch folder's path: it is made under
// /tmp, as when the answers were recorded
process.env.TMPDIR = '/tmp';
const WRITE = process.env.MESH_WRITE_VECTORS === '1';
const HELPER = process.env.MESH_MESH_HISTORY_CMD || path.join(REPO, 'ocaml/_build/default/bin/mesh_history_main.exe');
const PLATFORM = process.env.MESH_MESH_PLATFORM_CMD || path.join(REPO, 'ocaml/_build/default/platform/cli/mesh_platform_main.exe');
const VOLATILE = new Set(['date', 'connection', 'keep-alive', 'server']);
const HOST = 'mesh.test';
const LAUNCH_REFUSAL = 'launch refused by the test host';

const SID_GONE = '0a1b2c3d-1111-2222-3333-44445555aaaa';   // a Claude conversation whose folder is gone
const SID_ACCOUNT = '0a1b2c3d-1111-2222-3333-44445555bbbb';   // in the work profile's folder only
const SID_BOTH = '0a1b2c3d-1111-2222-3333-44445555cccc';   // in the default folder and the work profile's
const SID_ACCOUNT_GONE = '0a1b2c3d-1111-2222-3333-44445555dddd';   // in the work profile's folder, its folder gone
const CODEX_ACCOUNT = '019a0000-aaaa-bbbb-cccc-000000000099';   // Codex, in the work profile's folder
const CODEX_GONE = '019a0000-aaaa-bbbb-cccc-000000000098';
const AGY_BARE = 'agy-conv-0002-bbbb';   // Antigravity, its folder unknown: not resumable here
const PI_GONE = '5d3a1c52-0c3e-4f7e-9b61-3a7d8c0f1e99';

type Normal = {name: string; status: number; headers: [string, string][]; body: string};
type Auth = 'bearer' | 'cookie' | 'none';
type Send = (name: string, method: string, target: string, options?: {auth?: Auth; body?: string; origin?: string}) => Promise<Normal>;

const normalise = (name: string, response: Parsed): Normal => ({
  name, status: response.status,
  headers: response.headers.filter(([n]) => !VOLATILE.has(n)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  // the generations start from each process's clock
  body: response.body.toString('latin1').replace(/"gen": \d+/g, '"gen": G'),
});

const token = (where: Scratch): string => fs.readFileSync(path.join(where.confDir, 'token'), 'utf8').trim();

function frame(kind: string, payload: string): Buffer {
  const body = Buffer.from(payload);
  const head = Buffer.alloc(5);
  head.write(kind, 0, 'latin1');
  head.writeUInt32BE(body.length, 1);
  return Buffer.concat([head, body]);
}

/** A PTY host that lists nothing and refuses every launch. */
function refusingHost(socketPath: string): Promise<net.Server> {
  const server = net.createServer(socket => {
    socket.on('error', () => undefined);
    let pending = Buffer.alloc(0);
    socket.on('data', data => {
      pending = Buffer.concat([pending, data]);
      while (pending.length >= 5 && pending.length >= 5 + pending.readUInt32BE(1)) {
        const body = pending.subarray(5, 5 + pending.readUInt32BE(1));
        pending = pending.subarray(5 + body.length);
        let request: Record<string, unknown> = {};
        try { request = JSON.parse(body.toString('utf8')); } catch { /* refused below */ }
        socket.end(frame('C', JSON.stringify(request.op === 'list' ? [] : {error: LAUNCH_REFUSAL})));
      }
    });
  });
  fs.mkdirSync(path.dirname(socketPath), {recursive: true, mode: 0o700});
  return new Promise(resolve => server.listen(socketPath, () => resolve(server)));
}

/** A time of its own for each transcript: conversations that tie are listed in the order the file system gives. */
let minute = 0;
const stamp = (): string => new Date(Date.UTC(2026, 9, 2, 0, minute += 1)).toISOString();

function claudeLines(cwd: string): string {
  return jl([{type: 'user', timestamp: stamp(), cwd, message: {content: 'a prompt'}},
    {type: 'assistant', timestamp: stamp(), message: {id: 'm1', model: 'claude-x', content: 'an answer', usage: {input_tokens: 1, output_tokens: 1}}}]);
}

function codexLines(sid: string, cwd: string): string {
  return jl([{type: 'session_meta', timestamp: stamp(), payload: {id: sid, cwd, cli_version: '0.1', source: 'cli'}},
    {type: 'event_msg', timestamp: stamp(), payload: {type: 'user_message', message: 'codex prompt'}}]);
}

let tick = 0;
/** Distinct modification times: conversations that tie are listed in the order the file system gives. */
const later = (): Date => new Date(T0.getTime() + (tick += 1) * 60_000);

const MISSING = '/nonexistent/mesh-resume-folder';

/** HOME as both servers start from it; `native`: the work profile exists, with its folders. */
function resetHome(where: Scratch, native: boolean): void {
  for (const dir of ['.claude', '.codex', 'pi', '.gemini', '.copilot', '.vibe', 'data', 'work', 'profiles'])
    fs.rmSync(path.join(where.home, dir), {recursive: true, force: true});
  for (const file of ['backend-profiles.json', 'accounts.json', 'accounts-protected.json', 'conversation-names.json'])
    fs.rmSync(path.join(where.confDir, file), {force: true});
  fs.rmSync(path.join(where.confDir, 'gemini-home'), {recursive: true, force: true});
  fs.rmSync(where.env.MESH_CACHE_DIR!, {recursive: true, force: true});
  tick = 0;
  minute = 0;
  buildCorpus(where.home);
  const at = (...p: string[]): string => path.join(where.home, ...p);
  const work = at('work');
  put(at('.claude', 'projects', '-gone', `${SID_GONE}.jsonl`), claudeLines(MISSING), later());
  put(at('.codex', 'sessions', '2026', '10', '01', `rollout-2026-10-01T10-00-02-${CODEX_GONE}.jsonl`), codexLines(CODEX_GONE, MISSING), later());
  put(at('pi', 'sessions', 'a', 'gone.jsonl'), jl([{type: 'session', version: 3, id: PI_GONE, cwd: MISSING, timestamp: stamp()},
    {type: 'message', timestamp: stamp(), message: {role: 'user', content: [{type: 'text', text: 'pi prompt'}]}}]), later());
  put(at('.gemini', 'antigravity-cli', 'brain', AGY_BARE, '.system_generated', 'logs', 'transcript.jsonl'), jl([
    {type: 'USER_INPUT', created_at: stamp(), content: 'bare agy prompt'}]), later());
  put(at('.claude', 'projects', '-both', `${SID_BOTH}.jsonl`), claudeLines(work), later());
  if (!native) return;
  const folders = {config: at('profiles', 'work-config'), history: at('profiles', 'work-history')};
  const codex = {config: at('profiles', 'work-codex'), state: at('profiles', 'work-codex-state')};
  for (const folder of [at('profiles'), ...Object.values(folders), ...Object.values(codex)]) fs.mkdirSync(folder, {recursive: true, mode: 0o700});
  fs.writeFileSync(path.join(where.confDir, 'backend-profiles.json'), JSON.stringify({version: 1, profiles: [
    {backend: 'claude', id: 'work', label: 'Work', enabled: true, roots: folders},
    {backend: 'codex', id: 'work', label: 'Work', enabled: true, roots: codex},
  ]}), {mode: 0o600});
  put(path.join(folders.config, 'projects', '-w', `${SID_ACCOUNT}.jsonl`), claudeLines(work), later());
  put(path.join(folders.config, 'projects', '-w', `${SID_BOTH}.jsonl`), claudeLines(work), later());
  put(path.join(folders.config, 'projects', '-w', `${SID_ACCOUNT_GONE}.jsonl`), claudeLines(MISSING), later());
  put(path.join(codex.config, 'sessions', '2026', '10', '01', `rollout-2026-10-01T10-00-03-${CODEX_ACCOUNT}.jsonl`), codexLines(CODEX_ACCOUNT, work), later());
}

/** The script both servers run, in this order. */
async function script(send: Send, native: boolean): Promise<void> {
  const resume = (name: string, body: string, auth: Auth = 'bearer') => send(name, 'POST', '/api/history/resume', {body, auth});
  const json = (value: unknown): string => JSON.stringify(value);
  await resume('no credential', json({agent: 'claude', id: SID}), 'none');
  const resumeBody = json({agent: 'claude', id: SID});
  const crossOrigin = await send('cross-origin resume', 'POST', '/api/history/resume',
    {auth: 'cookie', body: resumeBody, origin: 'https://other.example'});
  assert.equal(crossOrigin.status, 403, crossOrigin.body);
  const sameOrigin = await send('same-origin resume', 'POST', '/api/history/resume',
    {auth: 'cookie', body: resumeBody, origin: `http://${HOST}`});
  assert.equal(sameOrigin.status, 400, sameOrigin.body);
  assert.ok(sameOrigin.body.includes(LAUNCH_REFUSAL), sameOrigin.body);
  await send('HEAD is not routed', 'HEAD', '/api/history/resume');
  await send('GET is the detail route', 'GET', '/api/history/resume');
  // the request
  for (const [name, body] of [
    ['empty body', ''], ['not JSON', '{'], ['an array', '[]'], ['null', 'null'], ['a string', '"x"'], ['trailing text', '{"agent":"claude"} x'],
    ['no agent', json({id: SID})], ['no id', json({agent: 'claude'})], ['unknown agent', json({agent: 'nobody', id: SID})],
    ['agent of the wrong type', json({agent: ['claude'], id: SID})], ['short id', json({agent: 'claude', id: 'short'})],
    ['id with a dash first', json({agent: 'claude', id: '-abcdefgh'})], ['id with a slash', json({agent: 'claude', id: 'abcd/efghi'})],
    ['id with a newline', json({agent: 'claude', id: `${SID}\n`})], ['id too long', json({agent: 'claude', id: 'a'.repeat(65)})],
    ['boolean id', '{"agent":"claude","id":true}'], ['float id', '{"agent":"claude","id":12345678.5}'],
    ['integer id', '{"agent":"claude","id":12345678}'], ['big integer id', '{"agent":"claude","id":123456789012345678901234567890}'],
    ['null id', '{"agent":"claude","id":null}'], ['unindexed', json({agent: 'claude', id: 'ffffffff-0000-0000-0000-000000000000'})],
    ['duplicate key', `{"agent":"nobody","agent":"claude","id":"${SID}"}`],
    ['account of the wrong type', json({agent: 'claude', id: SID, account: 5})], ['account true', json({agent: 'claude', id: SID, account: true})],
    ['account list', json({agent: 'claude', id: SID, account: ['work']})], ['empty account', json({agent: 'claude', id: SID, account: ''})],
    ['account in capitals', json({agent: 'claude', id: SID, account: 'Work'})], ['account too long', json({agent: 'claude', id: SID, account: 'a'.repeat(33)})],
    ['account with a dot', json({agent: 'claude', id: SID, account: 'a.b'})],
  ] as const) await resume(name, body);
  // the conversation
  await resume('claude, not indexed as claude', json({agent: 'codex', id: SID}));
  await resume('claude, folder gone', json({agent: 'claude', id: SID_GONE}));
  await resume('codex, folder gone', json({agent: 'codex', id: CODEX_GONE}));
  await resume('pi, folder gone', json({agent: 'pi', id: PI_GONE}));
  await resume('antigravity, not resumable here', json({agent: 'agy', id: AGY_BARE}));
  await resume('the launch is refused (claude)', json({agent: 'claude', id: SID}));
  await resume('the launch is refused again', json({agent: 'claude', id: SID}));
  await resume('the launch is refused (claude, account null)', json({agent: 'claude', id: SID, account: null}));
  await resume('the launch is refused (codex)', json({agent: 'codex', id: CODEX_SID}));
  await resume('the launch is refused (copilot)', json({agent: 'copilot', id: '6e4b2d63-1d4f-4a8f-8c72-4b8e9d1a2f33'}));
  await resume('an unindexed conversation is not looked for in the profile', json({agent: 'claude', id: SID2}));
  // accounts
  await resume('account for opencode', json({agent: 'opencode', id: 'ses_v1root00001', account: 'work'}));
  await resume('account for gemini', json({agent: 'gemini', id: 'c0ffee00-1111-4222-8333-444455556666', account: 'work'}));
  await resume('account for claude', json({agent: 'claude', id: SID, account: 'work'}));
  await resume('account for claude, unknown alias', json({agent: 'claude', id: SID, account: 'nope'}));
  await resume('account for codex', json({agent: 'codex', id: CODEX_SID, account: 'work'}));
  await resume('account for pi', json({agent: 'pi', id: PI_GONE, account: 'work'}));
  await resume('the default account is the alias "default"', json({agent: 'claude', id: SID, account: 'default'}));
  if (native) {
    await resume('claude, in the profile only', json({agent: 'claude', id: SID_ACCOUNT, account: 'work'}));
    await resume('claude, in the profile and the default', json({agent: 'claude', id: SID_BOTH, account: 'work'}));
    await resume('claude, in the profile, its folder gone', json({agent: 'claude', id: SID_ACCOUNT_GONE, account: 'work'}));
    await resume('claude, in the profile only, resumed as the default', json({agent: 'claude', id: SID_ACCOUNT}));
    await resume('claude, not in the profile', json({agent: 'claude', id: SID_GONE, account: 'work'}));
    await resume('codex, in the profile', json({agent: 'codex', id: CODEX_ACCOUNT, account: 'work'}));
    await resume('codex, not in the profile', json({agent: 'codex', id: CODEX_SID, account: 'work'}));
    await resume('pi, a profile with no pi', json({agent: 'pi', id: PI_GONE, account: 'work'}));
  }
  // the detail
  for (const [agent, id] of [['claude', SID], ['claude', SID_BOTH], ['claude', SID_ACCOUNT], ['claude', SID_ACCOUNT_GONE], ['codex', CODEX_SID], ['codex', CODEX_ACCOUNT],
    ['pi', PI_SID], ['agy', AGY_BARE]] as const) await send(`detail ${agent} ${id}`, 'GET', `/api/history/${agent}/${id}`);
  const listing = await send('listing', 'GET', '/api/history');
  assert.equal(listing.status, 200, listing.body.slice(0, 500));
  await send('detail after the listing', 'GET', `/api/history/claude/${SID_ACCOUNT}`);
}
async function run(where: Scratch, native: boolean): Promise<Normal[]> {
  resetHome(where, native);
  const env: NodeJS.ProcessEnv = {...where.env, ...corpusEnv(where.home), MESH_HISTORY_DB_DISABLE: '1',
    MESH_MESH_HISTORY_CMD: HELPER, MESH_MESH_PLATFORM_CMD: PLATFORM, PATH: process.env.PATH};
  const started = await runServer({...where, env});
  assert.equal(started.result.listened, true, started.result.output);
  const results: Normal[] = [];
  try {
    const send: Send = async (name, method, target, options = {}) => {
      let credentials = '';
      if (options.auth === 'cookie')
        credentials = `Cookie: mesh_auth=${createHmac('sha256', token(where)).update('session-mesh').digest('hex')}\r\n`;
      else if (options.auth !== 'none') credentials = `Authorization: Bearer ${token(where)}\r\n`;
      const payload = options.body === undefined ? '' : options.body;
      const request = `${method} ${target} HTTP/1.1\r\nHost: ${HOST}\r\n${credentials}` +
        (options.origin === undefined ? '' : `Origin: ${options.origin}\r\n`) +
        (options.body === undefined ? '' : `Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(payload)}\r\n`) +
        `Connection: close\r\n\r\n${payload}`;
      const {data} = await exchange(where.port, request, {quiet: 30_000});
      let normal: Normal;
      try { normal = normalise(name, parseResponse(data, method === 'HEAD')); }
      catch (error) { normal = {name, status: 0, headers: [], body: `unparsed (${(error as Error).message}): ${data.toString('latin1').slice(0, 200)}`}; }
      results.push(normal);
      return normal;
    };
    await script(send, native);
  } finally {
    await stopServer(started.child);
  }
  return results;
}

/** An answer as recorded: HOME as <home>, the scratch folder as <scratch>, a length that is the body's as such. */
function stable(answer: Normal, where: Scratch): Normal {
  const body = answer.body.replaceAll(where.home, '<home>').replaceAll(where.scratch, '<scratch>');
  const headers = answer.headers.map(([name, value]): [string, string] =>
    [name, name === 'content-length' && Number(value) === Buffer.byteLength(answer.body, 'latin1') ? '<the body>' : value]);
  return {...answer, headers, body};
}

test('POST /api/history/resume answers as recorded', {timeout: 900_000}, async (t) => {
  assert.ok(fs.existsSync(PLATFORM), `mesh-platform at ${PLATFORM}`);
  const where = await scratchHome('front-history-resume-');
  const host = await refusingHost(path.join(where.env.XDG_RUNTIME_DIR!, 'session-mesh', 'ptyhost.sock'));
  const observed: Record<string, unknown> = {};
  try {
    let total = 0;
    for (const native of [false, true]) {
      await t.test(native ? 'native account profiles on' : 'native account profiles off', async () => {
        const answers = await run(where, native);
        for (const answer of answers) {
          const key = `${native ? 'profiles on' : 'profiles off'}: ${answer.name}`;
          assert.ok(!Object.hasOwn(observed, key), `two answers named ${key}`);
          observed[key] = stable(answer, where);
        }
        total += answers.length;
        // the answers carry what they are recorded for
        const body = (name: string): string => answers.find(r => r.name === name)!.body;
        const offered = '"accounts": [{"id": "work", "label": "Work"}]';
        assert.equal(body(`detail claude ${SID_ACCOUNT}`).includes(offered), native, 'the profile holding it is offered');
        assert.equal(body(`detail claude ${SID_ACCOUNT}`).includes('"in_default_account": false'), native);
        assert.equal(body(`detail claude ${SID_BOTH}`).includes('"in_default_account": true'), native);
        assert.ok(!body(`detail claude ${SID}`).includes('"accounts"'), 'a conversation no profile holds: no field');
        const status = (name: string): number => answers.find(r => r.name === name)!.status;
        if (native) {
          assert.equal(status('claude, not in the profile'), 409);
          assert.equal(status('codex, in the profile'), 400, 'the profile holds it: the launch is reached');
          assert.ok(body('codex, in the profile').includes(LAUNCH_REFUSAL));
        } else assert.equal(status('account for claude'), 409);
        const refused = answers.find(r => r.name === 'the launch is refused (claude)')!;
        assert.equal(refused.status, 400, refused.body);
        assert.ok(refused.body.includes(LAUNCH_REFUSAL), refused.body);
      });
    }
    assert.ok(total > 100, `${total} answers`);
    if (WRITE) {
      fs.writeFileSync(GOLDEN, `${JSON.stringify(observed, null, 1)}\n`);
      return;
    }
    const recorded = JSON.parse(fs.readFileSync(GOLDEN, 'utf8')) as Record<string, unknown>;
    assert.deepEqual(Object.keys(observed), Object.keys(recorded), 'the requests are the recorded ones');
    const failures = Object.keys(recorded).filter(key => !isDeepStrictEqual(observed[key], recorded[key]))
      .map(key => `${key}:\n  recorded ${JSON.stringify(recorded[key]).slice(0, 400)}\n  mesh-web ${JSON.stringify(observed[key]).slice(0, 400)}`);
    assert.deepEqual(failures, [], failures.join('\n'));
    t.diagnostic(`${total} answers as recorded`);
  } finally {
    host.close();
    removeScratch(where.scratch);
  }
});
