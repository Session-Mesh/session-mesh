// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {test} from 'node:test';
import {resolveAllowedCandidate, resolveCandidateAddress, type MdnsSocket} from '../backend/readonly-runner/mdns-candidate.ts';
import {candidateAddressAllowed, createRemoteCandidateGuard} from '../static/runner-candidate-policy.ts';

const host = '12345678-1234-1234-1234-123456789abc.local';
const address = '192.168.10.17';

class FakeSocket extends EventEmitter {
  queries = 0;
  destroyed = false;
  query(name: string, type: 'A', callback: (error?: Error | null) => void): void {
    assert.equal(name, host);
    assert.equal(type, 'A');
    this.queries++;
    callback(null);
  }
  destroy(): void { this.destroyed = true; }
}

function fixture() {
  const socket = new FakeSocket();
  const controller = new AbortController();
  const resolve = (value = host, timeoutMs = 100) =>
    resolveCandidateAddress(value, controller.signal, () => socket as MdnsSocket, timeoutMs);
  return {socket, controller, resolve};
}

test('resolves an exact UUID.local A record once and applies the numeric CIDR guard', async () => {
  const f = fixture();
  const pending = f.resolve();
  f.socket.emit('response', {answers: 'untrusted'});
  f.socket.emit('response', {answers: [{name: 'other.local', type: 'A', data: address}]});
  f.socket.emit('response', {answers: [{name: host, type: 'AAAA', data: '::1'}]});
  assert.equal(f.socket.destroyed, false);
  f.socket.emit('response', {answers: [{name: host, type: 'A', data: address}]});
  const pinned = await pending;
  assert.equal(pinned, address);
  assert.equal(f.socket.queries, 1);
  assert.equal(f.socket.destroyed, true);
  assert.equal(candidateAddressAllowed(pinned, []), false);
  assert.equal(createRemoteCandidateGuard([`${address}/32`])(pinned), 'accepted');
  assert.equal(createRemoteCandidateGuard(['192.168.10.18/32'])(pinned), 'address_refused');
  f.socket.emit('response', {answers: [{name: host, type: 'A', data: '192.168.10.18'}]});
  assert.equal(pinned, address, 'a later response cannot rebind the pinned candidate');
});

test('rejects noncanonical A answers and keeps the existing numeric CIDR guard', async () => {
  const f = fixture();
  const pending = f.resolve();
  f.socket.emit('response', {answers: [{name: host, type: 'A', data: '192.168.010.17'}]});
  await assert.rejects(pending, /candidate_address_refused/);
  assert.equal(f.socket.destroyed, true);
  const guard = createRemoteCandidateGuard([`${address}/32`]);
  assert.equal(guard(address), 'accepted');
  assert.equal(guard(address), 'accepted', 'each repeated candidate consumes another bounded slot');
});

test('times out and aborts without retaining multicast sockets', async () => {
  const timed = fixture();
  await assert.rejects(timed.resolve(host, 5), /candidate_address_refused/);
  assert.equal(timed.socket.destroyed, true);
  const aborted = fixture();
  const pending = aborted.resolve();
  aborted.controller.abort();
  await assert.rejects(pending, /candidate_address_refused/);
  assert.equal(aborted.socket.destroyed, true);
});

test('duplicate socket errors during shutdown cannot escape after rejection', async () => {
  const f = fixture();
  const pending = f.resolve();
  f.socket.emit('error', new Error('EADDRINUSE'));
  await assert.rejects(pending, /candidate_address_refused/);
  assert.equal(f.socket.destroyed, true);
  assert.doesNotThrow(() => f.socket.emit('error', new Error('EADDRINUSE')));
});

test('duplicate candidate attempts each require a fresh bounded lookup', async () => {
  const first = fixture();
  const second = fixture();
  const firstPending = first.resolve();
  const secondPending = second.resolve();
  first.socket.emit('response', {answers: [{name: host, type: 'A', data: address}]});
  second.socket.emit('response', {answers: [{name: host, type: 'A', data: address}]});
  assert.equal(await firstPending, address);
  assert.equal(await secondPending, address);
  assert.equal(first.socket.queries, 1);
  assert.equal(second.socket.queries, 1);
  assert.equal(first.socket.destroyed && second.socket.destroyed, true);
});

test('one approved candidate survives an unresolvable or disallowed sibling', async () => {
  const signal = new AbortController().signal;
  const allowed = [`${address}/32`];
  const resolveFirst = async () => address;
  const resolveMissing = async () => { throw new Error('candidate_address_refused'); };
  const resolveBroken = async () => { throw new Error('resolver_broken'); };
  const resolveOther = async () => '192.168.10.18';
  assert.equal(await resolveAllowedCandidate(host, signal, allowed, resolveFirst), address);
  assert.equal(await resolveAllowedCandidate(host, signal, allowed, resolveMissing), null);
  assert.equal(await resolveAllowedCandidate(host, signal, allowed, resolveOther), null);
  await assert.rejects(resolveAllowedCandidate(host, signal, allowed, resolveBroken), /resolver_broken/);
  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(resolveAllowedCandidate(host, aborted.signal, allowed, resolveMissing),
    /candidate_address_refused/);
});

test('refuses arbitrary hostnames and leaves numeric candidates unchanged', async () => {
  const f = fixture();
  await assert.rejects(f.resolve('printer.local'), /candidate_address_refused/);
  await assert.rejects(f.resolve('12345678-1234-1234-1234-123456789abc.local.evil'),
    /candidate_address_refused/);
  assert.equal(f.socket.queries, 0);
  assert.equal(await f.resolve(address), address);
  assert.equal(f.socket.queries, 0);
});
