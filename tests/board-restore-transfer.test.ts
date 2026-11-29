// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// A page restore needs the native board store (`mesh-history --board-store`) to move the offered
// session's board to the restored one. While the store is missing or failing, the page restore is
// refused before any session is created, and the offer keeps its board: whatever the owner does
// once the store works again (draw on a restored session, discard the offer, or restore it again),
// no live session holds an empty board while the drawing sits under the old identity, no second
// shell is created for the offer, and the drawing is lost only by an explicit discard. With a
// working store the page restore moves the board as it always did.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

const repo = path.resolve(import.meta.dirname, '..');
const helper = process.env.MESH_MESH_HISTORY_CMD || path.join(repo, 'ocaml/_build/default/bin/mesh_history_main.exe');

const script = (then: string) => `
import asyncio, json, os, sys, time
sys.path.insert(0, ${JSON.stringify(repo)})
import board, respawn, server

broken = os.environ['FLAG']
entry = {'name': 'old', 'created': 22.0, 'agent': None, 'cwd': '/', 'org': None}
listed = []
created = []
dropped = []

async def host(message, **kwargs):
    if message['op'] == 'list':
        return list(listed)
    raise AssertionError(message)

async def new_session(name, *args, **kwargs):
    created.append(name)
    listed[:] = [{'name': name, 'created': 22.0 + len(created)}]
    return name

server.host = host
server.new_session = new_session
respawn.lost_entry = lambda name: dict(entry)
respawn.drop_lost = lambda names, **kwargs: dropped.extend(names)
respawn.restore_identity = lambda e: (e, None)
server._restore_identity = lambda e: (e, None)
async def nothing(*args, **kwargs): return None
server._transfer_restored_mail = nothing
server.restore_organisation = nothing

drawing = {'version': 0, 'elements': [{'id': 'a', 'version': 1}], 'appState': {}, 'files': {}}
board.replace('old', drawing, [{'name': 'old', 'created': 22.0}])

async def main():
    if os.environ['BROKEN_FIRST'] == '1':
        open(broken, 'w').close()
    try:
        first = await server.restore_one('old', set(), asyncio.Lock())
    except Exception as exc:
        first = type(exc).__name__
    if os.path.exists(broken):
        os.remove(broken)
    after_first = {'created': len(created), 'dropped': list(dropped), 'held': bool(server.HELD_OFFERS)}
    for key in list(server.HELD_OFFERS):
        server.HELD_OFFERS[key] = time.monotonic() - 3600
${then}
    found = {s['name'] + '@' + str(s['created']): [e['id'] for e in board.get(s['name'], [s])['elements']]
             for s in listed}
    print(json.dumps({'first': first, 'after_first': after_first, 'created': len(created), 'boards': found}))

asyncio.run(main())
`;

const run = (then: string, brokenFirst: boolean) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-board-restore-'));
  try {
    const wrapper = path.join(root, 'mesh-history');
    const flag = path.join(root, 'broken');
    fs.writeFileSync(wrapper, `#!/bin/sh\n[ -e ${JSON.stringify(flag)} ] && exit 75\nexec ${JSON.stringify(helper)} "$@"\n`,
      {mode: 0o700});
    const out = execFileSync(process.env.MESH_PYTHON || 'python3', ['-I', '-c', script(then)], {
      cwd: repo, encoding: 'utf8', timeout: 30_000,
      env: {PATH: process.env.PATH, HOME: root, MESH_CONF_DIR: root, XDG_RUNTIME_DIR: root, TMPDIR: root,
        MESH_MESH_HISTORY_CMD: wrapper, FLAG: flag, BROKEN_FIRST: brokenFirst ? '1' : '0'},
    });
    const lines = out.trim().split('\n');
    const stored = fs.readFileSync(path.join(root, 'board.json'), 'utf8');
    return {out, report: JSON.parse(lines[lines.length - 1]), stored: /"id": ?"a"/.test(stored)};
  } finally {fs.rmSync(root, {recursive: true, force: true});}
};

const THEN: Record<string, {then: string, discards: boolean, boards: Record<string, string[]>}> = {
  'draws on the restored session': {discards: false, boards: {}, then: `
    for s in list(listed):
        current = board.get(s['name'], [s])
        board.replace(s['name'], {**drawing, 'version': current['version'],
                                  'elements': current['elements'] + [{'id': 'b', 'version': 1}]}, [s])`},
  'discards the offer': {discards: true, boards: {}, then: `
    class Request:
        app = {'organisation_lock': asyncio.Lock()}
    async def names(request): return ['old']
    server.names_body = names
    await server.api_restore_discard(Request())`},
  'retries the restore': {discards: false, boards: {'old@23.0': ['a']}, then: `
    await server.restore_one('old', set(), asyncio.Lock())`},
};

for (const [label, {then, discards, boards}] of Object.entries(THEN)) {
  test(`a board whose restore found the store unavailable survives when the owner then ${label}`, () => {
    const {out, report, stored} = run(then, true);
    // No session was given the offer's place with an empty board while the drawing sat elsewhere.
    for (const [session, elements] of Object.entries(report.boards as Record<string, string[]>)) {
      assert.ok(elements.includes('a'), `${session} does not hold the drawing made before the loss: ${out}`);
    }
    assert.ok(report.created <= 1, `the offer was restored into more than one session: ${out}`);
    if (!discards) assert.ok(stored, `the drawing made before the loss is no longer stored: ${out}`);
    // The refusal created nothing and kept the offer, without holding it: a retry can follow at once.
    assert.deepEqual(report.first, {ok: false, error: 'Whiteboard storage unavailable: nothing was restored and the offer is kept. Try again once the whiteboard storage works'});
    assert.deepEqual(report.after_first, {created: 0, dropped: [], held: false});
    // A retry once the store works restores the offer with its board.
    assert.deepEqual(report.boards, boards, out);
  });
}

test('with a working board store the page restore moves the board as before', () => {
  const {out, report, stored} = run('', false);
  assert.deepEqual(report.first, {ok: true, id: 'old', resumed: false}, out);
  assert.deepEqual(report.after_first, {created: 1, dropped: ['old'], held: false});
  assert.deepEqual(report.boards, {'old@23.0': ['a']});
  assert.ok(stored);
});
