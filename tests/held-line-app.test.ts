// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Run the actual heldLineTarget function from app.js against its real held-line helper. This
// covers the app-level identity closure that a helper-only test cannot exercise.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {runInNewContext} from 'node:vm';
import {test} from 'node:test';
import {holdLineForTarget} from '../static/held-line.ts';

const source = fs.readFileSync(new URL('../static/app.js', import.meta.url), 'utf8');
const start = source.indexOf('async function heldLineTarget(pane, pending) {');
const endMarker = '\n}\n// Cancel of a pending line';
const end = source.indexOf(endMarker, start);
assert.ok(start >= 0 && end > start, 'heldLineTarget remains extractable from app.js');
const heldLineTargetSource = `${source.slice(start, end + 2)}\nheldLineTarget`;

type Probe = {id: string; actionView: string; provisional: boolean;
  conn: {name: string; created: number; terminal: {isBound(name: string, created: number): boolean}}};

async function targetAfterReplacement(initialCreated: number, replacementCreated: number): Promise<number | null> {
  const pane: Probe = {id: 'alpha', actionView: 'terminal', provisional: true,
    conn: {name: 'alpha', created: initialCreated, terminal: {isBound: () => false}}};
  const pending = {operation: null, done: false, hold: null as {cancel(): boolean} | null};
  const context = {
    MeshPaneActions: {holdLineForTarget},
    active: pane,
    inventoryLoaded: true,
    paneTargets: {capture: (owner: Probe) => ({name: owner.conn.name, created: owner.conn.created}), release: () => {}},
    observePaneActions: () => {},
    refresh: async () => {},
    window: {setTimeout, clearTimeout},
    LINE_HOLD_MS: 5000,
    linePending: null as unknown,
    renderLineStatus: () => {},
    flash: () => {},
    t: (key: string) => key,
  };
  const getTarget = runInNewContext(heldLineTargetSource, context) as (pane: Probe, pending: typeof pending) => Promise<unknown>;
  const result = getTarget(pane, pending);
  // Match a new connection object while the name-based listing is pending.
  pane.conn = {name: 'alpha', created: replacementCreated, terminal: {isBound: () => true}};
  pane.provisional = false;
  const target = await result;
  return target && typeof target === 'object' && 'created' in target
    ? (target as {created: number}).created : null;
}

test('app held line permits same-incarnation reconnect and refuses a replacement incarnation', async () => {
  assert.equal(await targetAfterReplacement(1, 1), 1, 'a reconnect to alpha/1 keeps its typed line');
  assert.equal(await targetAfterReplacement(1, 2), null, 'a line typed in alpha/1 is not captured for alpha/2');
});
