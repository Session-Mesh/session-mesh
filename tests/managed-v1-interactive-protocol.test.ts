// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import {test} from 'node:test';
import {parseInteractiveMessage} from '../backend/readonly-runner/managed-v1-interactive-protocol.ts';

test('interactive controls have exact bounded shapes and native sequence range', () => {
  assert.deepEqual(parseInteractiveMessage(JSON.stringify({v: 3, t: 'interactive_request',
    name: 'one', created: 12})), {v: 3, t: 'interactive_request', name: 'one', created: 12});
  assert.deepEqual(parseInteractiveMessage(JSON.stringify({v: 3, t: 'resize', seq: 1,
    rows: 24, cols: 80})), {v: 3, t: 'resize', seq: 1, rows: 24, cols: 80});
  const input = parseInteractiveMessage(JSON.stringify({v: 3, t: 'input', seq: 0x7fffffff,
    data: Buffer.from([0, 255, 13]).toString('base64url')}));
  assert.equal(input.t, 'input');
  if (input.t === 'input') assert.deepEqual(input.bytes, Buffer.from([0, 255, 13]));
  for (const value of [
    {v: 3, t: 'input', seq: 0, data: 'YQ'},
    {v: 3, t: 'input', seq: 0x80000000, data: 'YQ'},
    {v: 3, t: 'input', seq: 1, data: 'YQ=='},
    {v: 3, t: 'input', seq: 1, data: '_'},
    {v: 3, t: 'input', seq: 1, data: Buffer.alloc(8193).toString('base64url')},
    {v: 3, t: 'resize', seq: 1, rows: 1, cols: 80},
    {v: 3, t: 'resize', seq: 1, rows: 24, cols: 1001},
    {v: 3, t: 'interactive_request', name: 'one', created: 12, extra: true},
  ]) assert.throws(() => parseInteractiveMessage(JSON.stringify(value)), /interactive_frame_invalid/);
  assert.throws(() => parseInteractiveMessage(Buffer.from('not text')), /interactive_frame_invalid/);
});
