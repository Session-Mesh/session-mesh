// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// POST /api/kill/{name} and POST /api/restore/discard answered by the front (ocaml/front_lifecycle/lifecycle_ends.ml).
// They need the state hub and the native listing producer, so the front is the test server with every native group
// (ocaml/web/lifecycle/test/front_all_web.exe), on its own home, configuration directory and real native PTY host
// running shell sessions. Every answer's status and body is pinned. After them, the PTY host and the recovery
// snapshot must show the killed shell gone and never offered, the discarded offer gone, the others kept.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {removeScratch, scratchHome} from './mesh-server-lib.ts';
import {waitFor} from './ptyhost-wire-lib.ts';
import {HISTORY, HOST, http, Side, type Normal} from './web-front-sides-lib.ts';

const SESSIONS = ['s1', 's2', 's3'];
const EMPTY_BOARD = {elements: [], appState: {}, files: {}, version: 0};
/** The body of each answer, by request. */
const BODIES: Record<string, string> = {
  'kill, invalid name': '400: Bad Request',
  'kill, name with a trailing newline': '400: Bad Request',
  'kill, name too long': '400: Bad Request',
  'kill, empty body': 'created required',
  'kill, not json': 'created required',
  'kill, array': 'created required',
  'kill, no created': 'created required',
  'kill, created true': 'created required',
  'kill, created null': 'created required',
  'kill, created "1"': 'created required',
  'kill, created [1]': 'created required',
  'kill, created NaN': 'created required',
  'kill, created Infinity': 'created required',
  'kill, created 1e999': 'created required',
  'kill, over 1 MiB': 'Maximum request body size 1048576 exceeded.',
  'kill, unknown session': 'Session replaced or missing',
  'kill, another incarnation': 'Session replaced or missing',
  'kill, GET': '405: Method Not Allowed',
  'kill, no credential': '401: Unauthorized',
  'kill s1': '{"ok": true}',
  'kill s1 again': 'Session replaced or missing',
  'discard, empty body': 'JSON object expected',
  'discard, not json': 'JSON object expected',
  'discard, array': 'JSON object expected',
  'discard, names missing': 'names: a list of at most 50 session names',
  'discard, names not a list': 'names: a list of at most 50 session names',
  'discard, a name not a string': 'names: a list of at most 50 session names',
  'discard, an invalid name': 'names: a list of at most 50 session names',
  'discard, empty list': '{"ok": true}',
  'discard, unknown': '{"ok": true}',
  'discard, folder gone': '{"ok": true}',
  'discard old3': '{"ok": true}',
  'discard, bad utf-8': 'JSON object expected',
};

/** Lost sessions of the recovery snapshot: offers to discard, one whose folder is gone. */
function seededSnapshot(cwd: string, missing: string): string {
  const now = Date.now() / 1000;
  const lost = (name: string, created: number, where = cwd) =>
    ({name, cwd: where, created, agent: null, cmd: null, lost_at: now - 60, org: {label: null, folder: null, rank: null}});
  return JSON.stringify({version: 1, host: null, live: [], lost: [
    lost('old1', 1_700_000_000.25), lost('old2', 1_700_000_001), lost('old3', 1_700_000_002),
    lost('old4', 1_700_000_003, missing),
  ]}, null, 1);
}

test('the front kills a session and discards an offer, on a real PTY host', {timeout: 600_000}, async () => {
  // a kill closes the session's conversation in the conversation-name registry through mesh-history
  assert.ok(fs.existsSync(HISTORY), `mesh-history is required: ${HISTORY} (set MESH_MESH_HISTORY_CMD or build bin/mesh_history_main.exe)`);
  const front = new Side('front', await scratchHome('front-ends-oc-', {MESH_MESH_HISTORY_CMD: HISTORY}));
  const sides = [front];
  const answers: [string, number, string][] = [];
  const shared = fs.mkdtempSync(path.join(os.tmpdir(), 'front-ends-cwd-'));
  /** One request to the front; its status and body are recorded for the pinned table below. */
  const both = async (name: string, make: (side: Side) => Buffer | Promise<Buffer>): Promise<Normal[]> => {
    const answer = await front.send(await make(front));
    answers.push([name, answer.status, answer.body]);
    return [answer];
  };
  const kill = (name: string, target: string, body: (created: number | undefined) => string) =>
    both(name, async side => http('POST', target, side.token, body((await side.listed()).get('s1'))));
  const discard = (name: string, body: string | Buffer) =>
    both(name, side => http('POST', '/api/restore/discard', side.token, body));
  try {
    const seeded = seededSnapshot(shared, path.join(shared, 'gone'));   // one text: the same lost_at on both sides
    for (const side of sides) {
      await side.startHost();
      await side.newSessions(SESSIONS);
      fs.mkdirSync(side.where.confDir, {recursive: true, mode: 0o700});
      fs.writeFileSync(path.join(side.where.confDir, 'sessions-snapshot.json'), seeded, {mode: 0o600});
      // a board for a live shell, one for another of its incarnations, one for an offer: a kill and a discard
      // remove exactly the board of the incarnation they end
      const listed = await side.listed();
      fs.writeFileSync(path.join(side.where.confDir, 'board.json'), JSON.stringify({version: 1, boards: {
        s1: {created: listed.get('s1'), document: EMPTY_BOARD}, s2: {created: listed.get('s2'), document: EMPTY_BOARD},
        old3: {created: 1_700_000_002, document: EMPTY_BOARD}, old1: {created: 1_600_000_000, document: EMPTY_BOARD},
      }}), {mode: 0o600});
    }
    front.writeToken();
    await front.startServer();

    // POST /api/kill/{name}: the name, the body, the incarnation
    await kill('kill, invalid name', '/api/kill/a%20b', created => JSON.stringify({created}));
    const [newline] = await kill('kill, name with a trailing newline', '/api/kill/s1%0A', created => JSON.stringify({created}));
    assert.equal(newline!.body, '400: Bad Request');
    await kill('kill, name too long', `/api/kill/${'n'.repeat(80)}`, created => JSON.stringify({created}));
    await kill('kill, empty body', '/api/kill/s1', () => '');
    await kill('kill, not json', '/api/kill/s1', () => '{"created":');
    await kill('kill, array', '/api/kill/s1', () => '[1]');
    await kill('kill, no created', '/api/kill/s1', () => '{}');
    for (const value of ['true', 'null', '"1"', '[1]', 'NaN', 'Infinity', '1e999'])
      await kill(`kill, created ${value}`, '/api/kill/s1', () => `{"created":${value}}`);
    await kill('kill, over 1 MiB', '/api/kill/s1', created => JSON.stringify({created, pad: 'x'.repeat(1 << 20)}));
    await kill('kill, unknown session', '/api/kill/nobody', created => JSON.stringify({created}));
    await kill('kill, another incarnation', '/api/kill/s1', created => JSON.stringify({created: (created ?? 0) + 1}));
    await both('kill, GET', side => http('GET', '/api/kill/s1', side.token));
    await both('kill, no credential', () => Buffer.from(`POST /api/kill/s1 HTTP/1.1\r\nHost: ${HOST}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`));
    const [stopped] = await kill('kill s1', '/api/kill/s1', created => JSON.stringify({created}));
    assert.equal(stopped!.status, 200, JSON.stringify(stopped));
    for (const side of sides)
      await waitFor(`${side.label}: s1 stopped`, 10000, async () => !(await side.listed()).has('s1'));
    await both('kill s1 again', side => http('POST', '/api/kill/s1', side.token, '{"created":1}'));

    // POST /api/restore/discard: the body, the names
    await discard('discard, empty body', '');
    await discard('discard, not json', '{"names":');
    await discard('discard, array', '[]');
    await discard('discard, names missing', '{}');
    await discard('discard, names not a list', '{"names":"old1"}');
    await discard('discard, a name not a string', '{"names":["old1",3]}');
    await discard('discard, an invalid name', '{"names":["a b"]}');
    await discard('discard, empty list', '{"names":[]}');
    await discard('discard, unknown', '{"names":["nobody"]}');
    await discard('discard, folder gone', '{"names":["old4"]}');
    await discard('discard old3', '{"names":["old3","old3"]}');
    await discard('discard, bad utf-8', Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d]));

    // the files: the killed shell is never offered, the discarded offers are gone, the others kept
    for (const side of sides) {
      await waitFor(`${side.label}: the snapshot without s1 live`, 15000, async () =>
        !side.snapshot().live.some(entry => entry.name === 's1'));
      const snapshot = side.snapshot();
      assert.deepEqual(snapshot.lost.map(entry => entry.name).sort(), ['old1', 'old2'], `${side.label}: the offers left`);
      assert.deepEqual([...(await side.listed()).keys()].sort(), ['s2', 's3'], `${side.label}: the sessions left`);
      const boards = JSON.parse(fs.readFileSync(path.join(side.where.confDir, 'board.json'), 'utf8')) as {boards: Record<string, unknown>};
      assert.deepEqual(Object.keys(boards.boards).sort(), ['old1', 's2'], `${side.label}: the boards left`);
    }
    for (const side of sides) {
      if (process.env.ENDS_DEBUG) console.log(side.label, side.output());
      assert.doesNotMatch(side.output(), /handler failed|not removed|Traceback/, `${side.label}: a cleanup failed`);
    }
    // the conversation-name registry: s1 closed by the kill, the others open (times are each side's own)
    const names = (side: Side): unknown =>
      (JSON.parse(fs.readFileSync(path.join(side.where.confDir, 'conversation-names.json'), 'utf8')) as Record<string, unknown>[])
        .map(({created: _c, seen: _s, closed_at: closed, ...rest}) => ({...rest, closed: closed !== null}))
        .sort((a, b) => String(a.name).localeCompare(String(b.name)));
    assert.deepEqual((names(front) as {name: string; closed: boolean}[]).map(e => [e.name, e.closed]),
      [['s1', true], ['s2', false], ['s3', false]]);
    // the statuses and the bodies, pinned
    const expected: Record<string, number> = {
      'kill, over 1 MiB': 413, 'kill, unknown session': 409, 'kill, another incarnation': 409, 'kill, GET': 405,
      'kill, no credential': 401, 'kill s1': 200, 'kill s1 again': 409, 'discard, empty list': 200,
      'discard, unknown': 200, 'discard, folder gone': 200, 'discard old3': 200,
    };
    assert.deepEqual(answers.map(([name, status]) => [name, status]), answers.map(([name]) => [name, expected[name] ?? 400]), 'the statuses');
    assert.deepEqual(answers.map(([name, , body]) => [name, body]), answers.map(([name]) => [name, BODIES[name]]), 'the bodies');
  } finally {
    fs.rmSync(shared, {recursive: true, force: true});
    for (const side of sides) {
      await side.stopServer().catch(() => undefined);
      await side.stopHost().catch(() => undefined);
      removeScratch(side.where.scratch);
    }
  }
});
