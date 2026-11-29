// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The whiteboard store is the native `mesh-history --board-store`. When it is missing or fails,
// stopping a session and discarding a restore offer still forget the session's signals and open
// requests, and an earlier error of the stop is the one reported. A restore, which can be
// retried, stops before it drops the offer, so the board is not left behind at the old identity.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

const repo = path.resolve(import.meta.dirname, '..');
const helper = process.env.MESH_MESH_HISTORY_CMD || path.join(repo, 'ocaml/_build/default/bin/mesh_history_main.exe');

const script = `
import asyncio, json, sys
sys.path.insert(0, ${JSON.stringify(repo)})
import board, fsutil, opens, respawn, server, signalbus

calls = []
class Original(Exception):
    pass

def fresh_signals():
    registry = signalbus.Registry()
    for name in ('alpha', 'old', 'older'):
        registry.publish(board.updated_envelope(name, 1, 1.0), identity=1.0)
    server.SIGNALS = registry
    return registry

async def host(message, **kwargs):
    if message['op'] == 'list':
        return [{'name': 'alpha', 'created': 1.0}]
    if message['op'] == 'kill_if':
        return {'ok': True}
    raise AssertionError(message)

server.host = host
server._describe_with_hooks = lambda listed: {'mesh': []}
server._observe_names = lambda *args, **kwargs: None
respawn.forget_live = lambda name, created: calls.append(('forget_live', name))
respawn.drop_lost = lambda names, **kwargs: calls.append(('drop_lost', list(names)))
opens.discard_board_open = lambda name, created=None: calls.append(('board_open', name))
opens.discard_demo_scene_open = lambda name, created=None: calls.append(('demo_open', name))
async def organisation(*args): calls.append(('organisation', args[0]))
server.restore_organisation = organisation
async def no_mail(*args, **kwargs): return None
server._transfer_restored_mail = no_mail

class Request:
    def __init__(self, name=None, body=None):
        self.match_info = {'name': name}
        self.app = {'organisation_lock': asyncio.Lock()}
        self._body = body
    async def json(self):
        return self._body

async def stop(close):
    fsutil.conversation_optional = close
    registry = fresh_signals()
    del calls[:]
    try:
        response = await server.api_kill(Request('alpha', {'created': 1.0}))
        outcome = response.status
    except Exception as exc:
        outcome = type(exc).__name__
    return {'outcome': outcome, 'calls': sorted(set(c for c, _ in calls)),
            'signals': sorted(s['source'] for s in registry.snapshot())}

async def main():
    report = {}
    def close_ok(*args, **kwargs): return None
    def close_fails(*args, **kwargs): raise Original('registry')
    report['stop'] = await stop(close_ok)
    report['stop_original_error'] = await stop(close_fails)
    registry = fresh_signals()
    del calls[:]
    entry = {'name': 'old', 'created': 22.0, 'org': None}
    warnings = []
    try:
        await server._settle_restored('old', 'old', entry, {'created': 23.0}, warnings, True)
        outcome = 'ok'
    except Exception as exc:
        outcome = type(exc).__name__
    report['settle'] = {'outcome': outcome, 'calls': sorted(set(c for c, _ in calls)),
                        'signals': sorted(s['source'] for s in registry.snapshot())}
    registry = fresh_signals()
    del calls[:]
    try:
        await server._finish_exact('old', entry, 23.0, [], None)
        outcome = 'ok'
    except Exception as exc:
        outcome = type(exc).__name__
    report['finish_exact'] = {'outcome': outcome, 'calls': sorted(set(c for c, _ in calls)),
                              'signals': sorted(s['source'] for s in registry.snapshot())}
    registry = fresh_signals()
    del calls[:]
    respawn.lost_entry = lambda name: {'name': name, 'created': 22.0}
    async def names(request): return ['old', 'older']
    server.names_body = names
    try:
        response = await server.api_restore_discard(Request())
        outcome = response.status
    except Exception as exc:
        outcome = type(exc).__name__
    report['discard'] = {'outcome': outcome, 'calls': sorted(set(c for c, _ in calls)),
                         'signals': sorted(s['source'] for s in registry.snapshot())}
    print(json.dumps(report))

asyncio.run(main())
`;

function run(command: string): Record<string, {outcome: unknown; calls: string[]; signals: string[]}> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-board-helper-'));
  try {
    const out = execFileSync(process.env.MESH_PYTHON || 'python3', ['-I', '-c', script], {
      cwd: repo, encoding: 'utf8', timeout: 30_000,
      env: {PATH: process.env.PATH, HOME: root, MESH_CONF_DIR: root, XDG_RUNTIME_DIR: root, TMPDIR: root,
        MESH_MESH_HISTORY_CMD: command},
    });
    return JSON.parse(out.trim().split('\n').at(-1)!);
  } finally {fs.rmSync(root, {recursive: true, force: true});}
}

function failingHelper(body: string): {command: string; cleanup: () => void} {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-board-fake-'));
  const command = path.join(dir, 'mesh-history');
  fs.writeFileSync(command, `#!/bin/sh\n${body}\n`, {mode: 0o700});
  return {command, cleanup: () => fs.rmSync(dir, {recursive: true, force: true})};
}

const cases: [string, string | null][] = [
  ['missing', null],
  ['refusing the frame (exit 64)', 'exit 64'],
  ['without lifetime signal (exit 75)', 'exit 75'],
  ['crashing', 'kill -SEGV $$'],
];

for (const [label, body] of cases) {
  test(`a board helper ${label} does not skip the cleanup of a stop or a discard`, () => {
    const fake = body === null ? null : failingHelper(body);
    try {
      const report = run(fake ? fake.command : path.join(os.tmpdir(), 'mesh-no-such-helper', 'mesh-history'));
      assert.deepEqual(report.stop, {outcome: 200, calls: ['board_open', 'demo_open', 'forget_live'],
        signals: ['old', 'older']});
      // the stop's own error is the one raised, after the same cleanup
      assert.deepEqual(report.stop_original_error, {outcome: 'Original',
        calls: ['board_open', 'demo_open', 'forget_live'], signals: ['old', 'older']});
      // a restore stops before the offer is dropped: the board stays with the offer, and the
      // caller holds the offer (page) or answers completion-failed (exact), so a retry moves it
      assert.deepEqual(report.settle, {outcome: 'BoardStorageError', calls: [],
        signals: ['alpha', 'old', 'older']});
      assert.deepEqual(report.finish_exact, {outcome: 'BoardStorageError', calls: [],
        signals: ['alpha', 'old', 'older']});
      assert.deepEqual(report.discard, {outcome: 200, calls: ['board_open', 'drop_lost'], signals: ['alpha']});
    } finally {fake?.cleanup();}
  });
}

test('the board helper environment has no HOME, cache or history database', () => {
  // A mesh-history older than --board-store treats the flag as its history protocol, which opens
  // the SQLite index under HOME, MESH_CACHE_DIR or MESH_HISTORY_DB. Without them it exits 78 at
  // once, so the server answers 503 and nothing is opened.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-board-env-'));
  try {
    const seen = path.join(dir, 'env');
    const wrapper = path.join(dir, 'mesh-history');
    fs.writeFileSync(wrapper, `#!/bin/sh\nenv > ${JSON.stringify(seen)}\nexec ${JSON.stringify(helper)} "$@"\n`,
      {mode: 0o700});
    const probe = `
import sys
sys.path.insert(0, ${JSON.stringify(repo)})
import board
print(board.get('alpha', [{'name': 'alpha', 'created': 1.0}])['version'])
`;
    const out = execFileSync(process.env.MESH_PYTHON || 'python3', ['-I', '-c', probe], {
      cwd: repo, encoding: 'utf8', timeout: 30_000,
      env: {PATH: process.env.PATH, HOME: dir, MESH_CONF_DIR: dir, XDG_RUNTIME_DIR: dir, TMPDIR: dir,
        MESH_CACHE_DIR: dir, MESH_HISTORY_DB: path.join(dir, 'history.sqlite'), MESH_MESH_HISTORY_CMD: wrapper},
    });
    assert.equal(out.trim(), '0');
    const names = fs.readFileSync(seen, 'utf8').split('\n').map(line => line.split('=')[0]);
    for (const name of ['HOME', 'MESH_CACHE_DIR', 'MESH_HISTORY_DB']) assert.ok(!names.includes(name), name);
    assert.ok(!fs.existsSync(path.join(dir, 'history.sqlite')));
  } finally {fs.rmSync(dir, {recursive: true, force: true});}
});
