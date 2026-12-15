// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>
import assert from 'node:assert/strict';
import test from 'node:test';
import {createRunnerInteractiveControl} from '../static/runner-interactive-v3.ts';
import type {InteractiveWireChannel} from '../static/runner-interactive-v3.ts';

const session = {name: 'shell', created: 42};
function fixture() {
  const sent: string[] = [];
  let closed = 0, readyState: RTCDataChannelState = 'open';
  const channel = {get readyState() { return readyState; }, send(data: string) { sent.push(data); },
    close() { closed++; readyState = 'closed'; }} as InteractiveWireChannel;
  const abort = new AbortController();
  const control = createRunnerInteractiveControl(channel, session, abort.signal);
  return {sent, get closed() { return closed; }, channel, abort, control};
}
const last = (sent: string[]) => JSON.parse(sent.at(-1)!);

test('one verified request grants bounded input and resize only after exact native acknowledgments', async () => {
  const item = fixture();
  const requested = item.control.request();
  assert.deepEqual(last(item.sent), {v: 3, t: 'interactive_request', ...session});
  assert.throws(() => item.control.input(new Uint8Array([65])), /not_granted/);
  assert.equal(item.control.receive(JSON.stringify({v: 3, t: 'interactive_granted', ...session})), true);
  assert.equal(await requested, true);
  assert.throws(() => item.control.request(), /already_requested/);
  const input = item.control.input(new Uint8Array([0, 255]));
  assert.deepEqual(last(item.sent), {v: 3, t: 'input', seq: 1, data: 'AP8'});
  assert.throws(() => item.control.resize(24, 80), /unavailable/, 'only one control is in flight');
  assert.equal(item.control.receive(JSON.stringify({v: 3, t: 'input_ack', seq: 1, accepted: true})), true);
  assert.equal(await input, true);
  const resize = item.control.resize(24, 80);
  assert.deepEqual(last(item.sent), {v: 3, t: 'resize', seq: 1, rows: 24, cols: 80});
  assert.equal(item.control.receive(JSON.stringify({v: 3, t: 'resize_ack', seq: 1,
    rows: 24, cols: 80, accepted: true})), true);
  assert.deepEqual(await resize, {accepted: true, rows: 24, cols: 80, owner: 'you'});
  assert.equal(item.control.receive('{"t":"history_end"}'), false);
  item.control.close();
  assert.equal(item.closed, 1);
});

test('authenticated size reports update the listener independently of a pending resize ACK', async () => {
  const item = fixture();
  const requested = item.control.request();
  item.control.receive(JSON.stringify({v: 3, t: 'interactive_granted', ...session}));
  assert.equal(await requested, true);
  const reports: unknown[] = [];
  item.control.setSizeListener(size => reports.push(size));
  const pending = item.control.resize(24, 80);
  assert.equal(item.control.receive(JSON.stringify({v: 3, t: 'size_report', ...session,
    rows: 30, cols: 90, owner: 'other'})), true);
  item.control.receive(JSON.stringify({v: 3, t: 'resize_ack', seq: 1,
    rows: 24, cols: 80, accepted: true}));
  assert.deepEqual(await pending, {accepted: true, rows: 24, cols: 80, owner: 'you'});
  assert.deepEqual(reports, [{rows: 30, cols: 90, owner: 'other'}]);
  assert.throws(() => item.control.receive(JSON.stringify({v: 3, t: 'size_report',
    ...session, rows: 40, cols: 120, owner: 'other', extra: true})), /frame_invalid/);
  assert.equal(item.closed, 1);
});

test('native metadata through 65535 is accepted while outgoing resize remains capped at 1000', async () => {
  const item = fixture();
  const requested = item.control.request();
  item.control.receive(JSON.stringify({v: 3, t: 'interactive_granted', ...session}));
  assert.equal(await requested, true);
  const reports: unknown[] = [];
  item.control.setSizeListener((size, beforeAck) => reports.push({size, beforeAck}));
  assert.equal(item.control.receive(JSON.stringify({v: 3, t: 'size_report', ...session,
    rows: 65535, cols: 1001, owner: 'other'})), true);
  assert.deepEqual(reports, [{size: {rows: 65535, cols: 1001, owner: 'other'}, beforeAck: false}]);
  assert.throws(() => item.control.resize(1001, 80), /size_invalid/);
  const pending = item.control.resize(24, 80);
  item.control.receive(JSON.stringify({v: 3, t: 'size_report', ...session,
    rows: 3000, cols: 4000, owner: 'other'}));
  item.control.receive(JSON.stringify({v: 3, t: 'resize_ack', seq: 1,
    rows: 24, cols: 80, accepted: false, actual_rows: 65535, actual_cols: 1001,
    owner: 'other'}));
  item.control.receive(JSON.stringify({v: 3, t: 'size_report', ...session,
    rows: 5000, cols: 6000, owner: 'other'}));
  assert.deepEqual(await pending, {accepted: false, rows: 65535, cols: 1001, owner: 'other'});
  assert.deepEqual(reports[1], {size: {rows: 3000, cols: 4000, owner: 'other'}, beforeAck: true});
  assert.deepEqual(reports[2], {size: {rows: 5000, cols: 6000, owner: 'other'}, beforeAck: false});
  item.control.close();
});

test('refusal, wrong incarnation and unexpected ACK close without replay', async () => {
  const refused = fixture();
  const first = refused.control.request();
  refused.control.receive(JSON.stringify({v: 3, t: 'interactive_refused', reason: 'denied'}));
  assert.equal(await first, false);
  assert.equal(refused.closed, 1);
  const wrong = fixture();
  const request = wrong.control.request();
  assert.throws(() => wrong.control.receive(JSON.stringify({v: 3, t: 'interactive_granted',
    name: 'other', created: 42})), /frame_invalid/);
  await assert.rejects(request, /unavailable/);
  assert.equal(wrong.sent.length, 1);
  const ack = fixture();
  const grant = ack.control.request();
  ack.control.receive(JSON.stringify({v: 3, t: 'interactive_granted', ...session}));
  await grant;
  const input = ack.control.input(new Uint8Array([65]));
  assert.throws(() => ack.control.receive(JSON.stringify({v: 3, t: 'input_ack',
    seq: 99, accepted: true})), /frame_invalid/);
  await assert.rejects(input, /unavailable/);
  assert.equal(ack.sent.length, 2);
});

test('limits and abort prevent an uncertain send from being retried', async () => {
  const item = fixture();
  const requested = item.control.request();
  item.control.receive(JSON.stringify({v: 3, t: 'interactive_granted', ...session}));
  await requested;
  assert.throws(() => item.control.input(new Uint8Array(0)), /input_invalid/);
  assert.throws(() => item.control.input(new Uint8Array(8193)), /input_invalid/);
  assert.throws(() => item.control.resize(1, 80), /size_invalid/);
  assert.throws(() => item.control.resize(24, 1001), /size_invalid/);
  const input = item.control.input(new Uint8Array([65]));
  item.abort.abort();
  await assert.rejects(input, /unavailable/);
  assert.equal(item.sent.length, 2);
  assert.equal(item.closed, 1);
});

test('native resize contention preserves the verified channel and allows a later claim', async () => {
  const item = fixture();
  const grant = item.control.request();
  item.control.receive(JSON.stringify({v: 3, t: 'interactive_granted', ...session}));
  await grant;
  const denied = item.control.resize(24, 80);
  item.control.receive(JSON.stringify({v: 3, t: 'resize_ack', seq: 1,
    rows: 24, cols: 80, accepted: false, actual_rows: 40, actual_cols: 120, owner: 'other'}));
  assert.deepEqual(await denied, {accepted: false, rows: 40, cols: 120, owner: 'other'});
  assert.equal(item.closed, 0);
  const retry = item.control.resize(25, 81);
  assert.deepEqual(last(item.sent), {v: 3, t: 'resize', seq: 2, rows: 25, cols: 81});
  item.control.receive(JSON.stringify({v: 3, t: 'resize_ack', seq: 2,
    rows: 25, cols: 81, accepted: true}));
  assert.deepEqual(await retry, {accepted: true, rows: 25, cols: 81, owner: 'you'});
  item.control.close();
});

test('resize ACK with substituted dimensions closes without publishing a size', async () => {
  const item = fixture();
  const grant = item.control.request();
  item.control.receive(JSON.stringify({v: 3, t: 'interactive_granted', ...session}));
  await grant;
  const pending = item.control.resize(24, 80);
  assert.throws(() => item.control.receive(JSON.stringify({v: 3, t: 'resize_ack', seq: 1,
    rows: 25, cols: 80, accepted: true})), /frame_invalid/);
  await assert.rejects(pending, /unavailable/);
  assert.equal(item.closed, 1);
});

test('a refused resize without trustworthy actual geometry closes the channel', async () => {
  for (const extra of [{actual_rows: 40, actual_cols: 120},
    {actual_rows: 1, actual_cols: 120, owner: 'other'},
    {actual_rows: 65536, actual_cols: 120, owner: 'other'},
    {actual_rows: 40, actual_cols: 120, owner: 'foreign'}]) {
    const item = fixture();
    const grant = item.control.request();
    item.control.receive(JSON.stringify({v: 3, t: 'interactive_granted', ...session}));
    await grant;
    const pending = item.control.resize(24, 80);
    assert.throws(() => item.control.receive(JSON.stringify({v: 3, t: 'resize_ack', seq: 1,
      rows: 24, cols: 80, accepted: false, ...extra})), /frame_invalid/);
    await assert.rejects(pending, /unavailable/);
    assert.equal(item.closed, 1);
  }
});

test('the full 8 KiB input budget survives base64url framing', async () => {
  const item = fixture();
  const grant = item.control.request();
  item.control.receive(JSON.stringify({v: 3, t: 'interactive_granted', ...session}));
  await grant;
  const input = item.control.input(new Uint8Array(8192));
  assert.equal(last(item.sent).data.length, Math.ceil(8192 * 8 / 6));
  item.control.receive(JSON.stringify({v: 3, t: 'input_ack', seq: 1, accepted: true}));
  assert.equal(await input, true);
  item.control.close();
});
