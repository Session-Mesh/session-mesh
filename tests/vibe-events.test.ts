// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// What `mesh-event vibe` (the native program, MESH_EVENT_CMD) sends for the hook payloads Mistral Vibe 3.1.2
// writes on a hook's standard input (the payload fields were captured from a real run: session_start, pre_agent,
// post_agent, notification). A local HTTP server stands in for the mesh; no Vibe and no model. The hooks
// directory Mesh hands to Vibe is checked by the dune tests of ocaml/launch_helpers (test_launch_helpers.ml)
// and ocaml/web (vibe_sweeper_test.ml).
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import http from 'node:http';
import {after, before, describe, test} from 'node:test';
import {nativeProbe} from './native-probe.ts';

const MESH_EVENT = nativeProbe('MESH_EVENT_CMD');
const SESSION = 'e98ebb44-7316-c2a7-62cf-582ea59f42f6';
const TOKEN = 'ms1.vibe-test.nonce000000000000.0123456789abcdef';
type Seen = {authorization?: string; body: {type: string; at: number; id?: string; detail: Record<string, string>}};
const seen: Seen[] = [];
let server: http.Server;
let port: number;

before(async () => {
  server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', chunk => chunks.push(chunk));
    request.on('end', () => {
      seen.push({authorization: request.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString())});
      response.end('{}');
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as {port: number}).port;
});
after(() => { server.close(); });

// Asynchronous: the mock server lives in this process, which must keep serving while the hook runs.
async function hook(payload: object | string, env: NodeJS.ProcessEnv = {}): Promise<Seen | undefined> {
  const before = seen.length;
  const child = spawn(MESH_EVENT, ['vibe'], {
    env: {PATH: process.env.PATH, MESH_PORT: String(port), MESH_SESSION_TOKEN: TOKEN, ...env}});
  const exit = new Promise<number | null>(resolve => child.on('close', resolve));
  const input = new Promise<void>((resolve, reject) => {
    const finished = (error?: Error | null) => {
      // Rejected hooks may exit before reading stdin. EPIPE then describes the
      // test writer, not a hook failure; the exit code remains authoritative.
      if (!error || (error as NodeJS.ErrnoException).code === 'EPIPE') resolve();
      else reject(error);
    };
    child.stdin.on('error', finished);
    child.stdin.end(typeof payload === 'string' ? payload : JSON.stringify(payload), finished);
  });
  const [code] = await Promise.all([exit, input]);
  assert.equal(code, 0, 'a hook always exits successfully');
  return seen.length > before ? seen[seen.length - 1] : undefined;
}

const base = (hook_event_name: string, extra: object = {}) => ({hook_event_name, session_id: SESSION,
  transcript_path: '/x', cwd: '/work', parent_session_id: null, agent_name: 'accept-edits', ...extra});
const notification = (notification_type: string) => base('notification', {notification_type, message: 'm'});

describe('mesh-event vibe', () => {
  test('a prompt and the tools are work, and carry the conversation to resume', async () => {
    for (const name of ['pre_agent', 'pre_tool', 'post_tool']) {
      const event = await hook(base(name, name === 'pre_agent' ? {turn_id: 'turn-1', prompt: 'secret prompt text'} : {tool_name: 'bash'}));
      assert.equal(event?.authorization, `MeshSession ${TOKEN}`);
      assert.equal(event?.body.type, 'working');
      assert.equal(event?.body.detail.source, 'vibe');
      assert.equal(event?.body.detail.session, SESSION);
      assert.ok(!JSON.stringify(event?.body).includes('secret prompt text'), 'the prompt is never forwarded');
    }
  });

  test('the notifications give the idle, permission and question states', async () => {
    assert.equal((await hook(notification('turn_completed')))?.body.type, 'done');
    assert.equal((await hook(notification('approval_requested')))?.body.type, 'waiting_permission');
    assert.equal((await hook(notification('question_asked')))?.body.type, 'waiting_question');
    assert.equal((await hook(notification('turn_failed')))?.body.type, 'error');
    assert.equal((await hook(notification('something_new'))), undefined, 'an unknown notification is not a state');
  });

  test('a new session is idle, and a stop that is not a notification says nothing', async () => {
    assert.equal((await hook(base('session_start', {source: 'startup', model: 'm'})))?.body.type, 'done');
    assert.equal((await hook(base('post_agent'))), undefined);
    assert.equal((await hook(base('session_end'))), undefined);
  });

  test('a sub-agent never speaks for the terminal', async () => {
    assert.equal((await hook(base('pre_agent', {parent_session_id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'}))), undefined);
    assert.equal((await hook({...notification('turn_completed'), parent_session_id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'})), undefined);
  });

  test('an id that is not a Vibe conversation id is not reported; no token or a bad port sends nothing', async () => {
    assert.equal((await hook({...base('pre_agent'), session_id: '../../x'}))?.body.detail.session, undefined);
    assert.equal((await hook(base('pre_agent'), {MESH_SESSION_TOKEN: ''})), undefined);
    assert.equal((await hook(base('pre_agent'), {MESH_PORT: '80:81'})), undefined);
  });

  test('garbage on standard input is silent and successful', async () => {
    assert.equal(await hook('not json'), undefined);
  });
});
