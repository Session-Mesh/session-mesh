// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {checkTransport, type TerminalEvents, type TerminalOpen} from '../static/transport-contract.ts';
import {createReadOnlyRemoteTransport, type ReadOnlyRemoteSource} from '../static/readonly-remote-transport.ts';

const spec: TerminalOpen = {name: 'sample', created: 1234, rows: 24, cols: 80, inputAck: null, mode: 'output-only'};
const events: TerminalEvents = {opened() {}, frame() {}, closed() {}};

function fixture() {
  const seen: string[] = [];
  const source: ReadOnlyRemoteSource = {
    async open() { seen.push('open'); },
    async request(input) { seen.push(`request:${input}`); return new Response('ok'); },
    openTerminal(open) { seen.push(`terminal:${open.name}:${open.created}`); return {state: 'open', close() { seen.push('close'); }}; },
    onUnavailable() { seen.push('subscribe'); return () => seen.push('unsubscribe'); },
    dispose() { seen.push('dispose'); },
  };
  return {seen, transport: checkTransport(createReadOnlyRemoteTransport(source))};
}

test('the remote adapter offers output and blocks writes, terminal input and uncertain identities', async () => {
  const {seen, transport} = fixture();
  assert.deepEqual(transport.capabilities, {documents: 'unsupported', push: false,
    terminalMode: 'output-only', terminalHistory: 'blocks'});
  const unsubscribe = transport.onUnavailable(() => {});
  await transport.open();
  assert.equal((await transport.request('/api/sessions')).status, 200);
  await assert.rejects(transport.request('/api/sessions', {method: 'POST'}), /remote_write_refused/);
  await assert.rejects(transport.request('/api/sessions', {body: 'payload'}), /remote_write_refused/);
  assert.throws(() => transport.openTerminal({...spec, created: null}, events), /remote_terminal_scope_invalid/);
  assert.throws(() => transport.openTerminal({...spec, created: Number.NaN}, events), /remote_terminal_scope_invalid/);
  assert.throws(() => transport.openTerminal({...spec, inputAck: {version: 1, created: 1234, id: 'x'}}, events),
    /remote_terminal_scope_invalid/);
  const channel = transport.openTerminal(spec, events);
  assert.equal(channel.state, 'open');
  assert.throws(() => channel.send(new Uint8Array([65])), /remote_terminal_input_refused/);
  channel.close();
  unsubscribe();
  transport.dispose();
  transport.dispose();
  assert.deepEqual(seen, ['subscribe', 'open', 'request:/api/sessions', 'terminal:sample:1234',
    'close', 'unsubscribe', 'dispose']);
  await assert.rejects(transport.request('/api/sessions'), {name: 'TransportUnavailableError'});
});
