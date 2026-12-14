// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import {createRequire} from 'node:module';
import test from 'node:test';
import {awaitBrowserPairingProof} from '../static/browser-pairing-v1.ts';
import {decodeBase64url32} from '../static/local-pairing-v1.ts';
import {HISTORY_END_FRAME} from '../static/transport-contract.ts';

const vector = JSON.parse(fs.readFileSync(new URL('./vectors/local-device-pairing-v1.json', import.meta.url),
  'utf8'));
// Signed fixture has a fixed expiry. This test file runs in its own Node worker.
Date.now = () => vector.context.now * 1000;

test('browser pairing accepts the actual RTCDataChannel type', () => {
  const compiler = createRequire(import.meta.url).resolve('typescript/bin/tsc');
  const result = spawnSync(process.execPath, [compiler, '--noEmit', '--target', 'es2022',
    '--module', 'nodenext', '--moduleResolution', 'nodenext', '--allowImportingTsExtensions',
    '--skipLibCheck', 'tests/fixtures/browser-pairing-channel-types.ts'],
  {cwd: new URL('..', import.meta.url), encoding: 'utf8', timeout: 15_000});
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
});
const frame = (kind: string, value: {input: string; signature: string}): string =>
  JSON.stringify({kind, input: value.input, signature: value.signature});
const approval = frame('pairing_approval_v1', vector.approval);
const attestation = frame('pairing_attestation_v1', vector.attestation);
const expected = () => ({runnerPublicKey: Uint8Array.from(vector.runner_key_bytes),
  account: vector.context.account, registration: vector.context.registration, runner: vector.context.runner,
  browserFingerprint: decodeBase64url32(vector.context.browser_fingerprint),
  runnerFingerprint: decodeBase64url32(vector.context.runner_fingerprint),
  pairingChallenge: decodeBase64url32(vector.context.pairing_challenge),
  attemptNonce: decodeBase64url32(vector.context.attempt_nonce),
  offerSdp: vector.context.offer, answerSdp: vector.context.answer,
  nowSeconds: vector.context.now, certificateExpiresMs: (vector.context.expires + 1) * 1000});

class Channel {
  readyState: RTCDataChannelState = 'open';
  ordered = true;
  maxRetransmits = null;
  maxPacketLifeTime = null;
  label = 'terminal-output';
  binaryType: BinaryType = 'arraybuffer';
  events = new EventTarget();
  onmessage: ((event: {data: unknown}) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  sent: string[] = [];
  onSend: ((value: string) => void) | null = null;
  send(value: string) {
    if (this.readyState !== 'open') throw new Error('closed');
    this.sent.push(value); this.onSend?.(value);
  }
  addEventListener(type: string, listener: EventListener) { this.events.addEventListener(type, listener); }
  removeEventListener(type: string, listener: EventListener) { this.events.removeEventListener(type, listener); }
  receive(value: unknown) { this.onmessage?.({data: value}); }
  close() {
    if (this.readyState === 'closed') return;
    this.readyState = 'closed'; this.onclose?.(); this.events.dispatchEvent(new Event('close'));
  }
}

test('browser withholds inventory until signed proof, ready and one handoff', async () => {
  const channel = new Channel();
  const inventory = '{"v":2,"t":"inventory","sessions":[{"name":"shell","created":42}]}';
  channel.onSend = value => {
    if (JSON.parse(value).kind === 'pairing_ready_v1') channel.receive(inventory); // synchronous runner
    else queueMicrotask(() => channel.receive('{"v":2,"t":"history_end"}'));
  };
  const pending = awaitBrowserPairingProof({channel, expected: expected()});
  channel.receive(approval);
  assert.equal(channel.sent.length, 0);
  channel.receive(attestation);
  const ready = await pending;
  assert.deepEqual(JSON.parse(channel.sent[0]!), {kind: 'pairing_ready_v1',
    attempt_nonce: vector.context.attempt_nonce});
  const source = ready.attachOutput({protocol: 'inventory-v2',
    chooseSession: async sessions => sessions[0]!, signal: new AbortController().signal},
  async () => new Response(null, {status: 200}));
  assert.deepEqual(await source.ready, {name: 'shell', created: 42});
  assert.equal(channel.sent.filter(value => JSON.parse(value).t === 'select').length, 1);
  const frames: Array<string | ArrayBuffer> = [];
  source.openTerminal({name: 'shell', created: 42, rows: 24, cols: 80,
    inputAck: null, mode: 'output-only'},
  {opened() {}, frame(value) { frames.push(value); }, closed() {}});
  await Promise.resolve();
  const terminal = Uint8Array.of(1, 2, 3).buffer;
  channel.receive(terminal);
  assert.deepEqual(frames, [HISTORY_END_FRAME, terminal]);
  assert.equal(ready.approvalEnvelope, approval);
  assert.throws(() => ready.attachOutput({protocol: 'inventory-v2',
    chooseSession: async () => null, signal: new AbortController().signal},
  async () => new Response(null, {status: 200})), /browser_pairing_handoff_invalid/);
  assert.equal(channel.readyState, 'closed');
});

test('cached local approval permits attestation-only reconnect', async () => {
  const channel = new Channel();
  const pending = awaitBrowserPairingProof({channel, expected: expected(), retainedApproval: approval});
  channel.receive(attestation);
  const ready = await pending;
  assert.equal(ready.approval.account, vector.context.account);
  assert.equal(channel.sent.length, 1);
  const source = ready.attachOutput({protocol: 'inventory-v2',
    chooseSession: async () => null, signal: new AbortController().signal},
  async () => new Response(null, {status: 200}));
  source.dispose();
});

test('early inventory and mismatched attestation close without ready', async () => {
  const early = new Channel();
  const denied = awaitBrowserPairingProof({channel: early, expected: expected()});
  early.receive('{"v":2,"t":"inventory","sessions":[]}');
  await assert.rejects(denied, /browser_pairing_proof_invalid/);
  assert.equal(early.readyState, 'closed'); assert.deepEqual(early.sent, []);

  const wrong = new Channel();
  const pending = awaitBrowserPairingProof({channel: wrong,
    expected: {...expected(), runner: 'different-runner'}});
  wrong.receive(approval); wrong.receive(attestation);
  await assert.rejects(pending, /browser_pairing_proof_invalid/);
  assert.equal(wrong.readyState, 'closed'); assert.deepEqual(wrong.sent, []);

  const premature = new Channel();
  const racing = awaitBrowserPairingProof({channel: premature, expected: expected()});
  premature.receive(approval); premature.receive(attestation);
  premature.receive('{"v":2,"t":"inventory","sessions":[]}');
  await assert.rejects(racing, /browser_pairing_order_invalid/);
  assert.equal(premature.readyState, 'closed'); assert.deepEqual(premature.sent, []);
});

test('duplicate proof, abort and timeout fail closed', async () => {
  const duplicate = new Channel();
  const pending = awaitBrowserPairingProof({channel: duplicate, expected: expected()});
  duplicate.receive(approval); duplicate.receive(attestation);
  await pending;
  duplicate.receive(attestation);
  assert.equal(duplicate.readyState, 'closed');

  const cancelled = new Channel(), controller = new AbortController();
  const cancelledPromise = awaitBrowserPairingProof({channel: cancelled, expected: expected(),
    signal: controller.signal});
  controller.abort();
  await assert.rejects(cancelledPromise, /browser_pairing_cancelled/);
  assert.deepEqual(cancelled.sent, []);

  const expired = new Channel();
  await assert.rejects(awaitBrowserPairingProof({channel: expired, expected: expected(), timeoutMs: 1}),
    /browser_pairing_timeout/);
  assert.equal(expired.readyState, 'closed');
});

test('expectation byte mutation cannot change a pending pairing', async () => {
  const channel = new Channel(), witness = expected();
  const pending = awaitBrowserPairingProof({channel, expected: witness});
  witness.runnerPublicKey.fill(0);
  witness.pairingChallenge.fill(0);
  channel.receive(approval); channel.receive(attestation);
  const ready = await pending;
  assert.equal(ready.approval.runner, vector.context.runner);
  assert.equal(channel.sent.length, 1);
});

test('abort after ready but before handoff closes the guarded channel', async () => {
  const channel = new Channel(), controller = new AbortController();
  const pending = awaitBrowserPairingProof({channel, expected: expected(), signal: controller.signal});
  channel.receive(approval); channel.receive(attestation);
  await pending;
  controller.abort();
  assert.equal(channel.readyState, 'closed');
});

test('a closing data channel rejects a pending pairing without ready', async () => {
  const channel = new Channel();
  const pending = awaitBrowserPairingProof({channel, expected: expected()});
  channel.receive(approval);
  channel.close();
  await assert.rejects(pending, /browser_pairing_channel_closed/);
  assert.deepEqual(channel.sent, []);
});

test('oversized retained approval is rejected before receiving runner frames', async () => {
  const channel = new Channel();
  await assert.rejects(awaitBrowserPairingProof({channel, expected: expected(),
    retainedApproval: 'x'.repeat(2049)}), /browser_pairing_invalid/);
  assert.equal(channel.readyState, 'closed');
  assert.deepEqual(channel.sent, []);
  const nonText = new Channel();
  await assert.rejects(awaitBrowserPairingProof({channel: nonText, expected: expected(),
    retainedApproval: 42 as unknown as string}), /browser_pairing_invalid/);
  assert.equal(nonText.readyState, 'closed');
});

test('binary before handoff and oversized binary afterward fail closed', async () => {
  const premature = new Channel();
  const first = awaitBrowserPairingProof({channel: premature, expected: expected()});
  premature.receive(approval); premature.receive(attestation);
  await first;
  premature.receive(Uint8Array.of(1).buffer);
  assert.equal(premature.readyState, 'closed');

  const oversized = new Channel();
  const second = awaitBrowserPairingProof({channel: oversized, expected: expected()});
  oversized.receive(approval); oversized.receive(attestation);
  const ready = await second;
  ready.attachOutput({protocol: 'inventory-v2', chooseSession: async () => null,
    signal: new AbortController().signal}, async () => new Response(null, {status: 200}));
  oversized.receive(new ArrayBuffer(65_537));
  assert.equal(oversized.readyState, 'closed');
});

test('v1 pairing rejects legacy-exact output protocol', async () => {
  const channel = new Channel();
  const pending = awaitBrowserPairingProof({channel, expected: expected()});
  channel.receive(approval); channel.receive(attestation);
  const ready = await pending;
  assert.throws(() => ready.attachOutput({protocol: 'legacy-exact', session: {name: 'shell', created: 42}},
    async () => new Response(null, {status: 200})), /browser_pairing_protocol_invalid/);
  assert.equal(channel.readyState, 'closed');
});
