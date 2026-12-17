// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Experimental end-to-end test. All accounts, transcripts and processes are fixtures.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, before, describe, test} from 'node:test';
import type {Page} from 'playwright-core';
import {installFakeCodex, launchesIn, rolloutIn} from './fake-codex-lib.ts';
import {appendFixturePath} from './fixture-login-path.ts';
import {request, waitFor} from './ptyhost-wire-lib.ts';
import {REPO, settle, skip, TerminalMesh} from './terminal-browser-lib.ts';

type Row = {id: string; pid: number; created: number; agent: {pid: number; session_id: string} | null};
type Bound = {name: string; created: number; creation_receipt: string};
// The socket of a terminal handle (static/app.js, local adapter diagnostics).
declare const localTerminalSockets: WeakMap<object, any>;
declare const active: {
  conn?: {created: number; terminal?: object; v2AwaitingCapability?: boolean};
  inputAck?: {state: string; version: number};
};

async function openPrimary(page: Page, phone: boolean): Promise<void> {
  if (phone) await page.locator('#btn-menu').click();
  const entry = page.locator('#list .loose .item[data-id="fenced-account"]');
  await entry.waitFor({state: 'visible', timeout: 30_000});
  assert.equal(await entry.count(), 1, 'one primary row in the unfiled sessions list');
  await entry.click();
  await page.waitForFunction(() => localTerminalSockets.get(active?.conn?.terminal)?.readyState === 1, undefined, {timeout: 30_000});
  await settle(page);
}

describe('fenced native switch with desktop and phone', {skip}, () => {
  let bin: string, fake: ReturnType<typeof installFakeCodex>, mesh: TerminalMesh, marker: string, release: string;
  before(async () => {
    bin = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-switch-browser-bin-'));
    fake = installFakeCodex(bin);
    marker = path.join(bin, 'carry-entered');
    release = path.join(bin, 'release-carry');
    const platform = process.env.MESH_MESH_PLATFORM_CMD || path.join(REPO, 'ocaml/_build/default/platform/cli/mesh_platform_main.exe');
    const wrapper = path.join(bin, 'platform-wrapper');
    fs.writeFileSync(wrapper, `#!/bin/sh\nif [ "$1" = accounts ] && [ "$2" = carry ]; then\n  : > '${marker}'\n  count=0\n  while [ ! -e '${release}' ]; do\n    [ "$count" -lt 150 ] || exit 124\n    sleep .1\n    count=$((count+1))\n  done\nfi\nexec '${platform}' "$@"\n`, {mode: 0o700});
    mesh = new TerminalMesh({PATH: fake.PATH, EIO_BACKEND: 'posix',
      MESH_MESH_PLATFORM_CMD: wrapper,
      MESH_MESH_PROFILE_CMD: process.env.MESH_PROFILE_CMD || path.join(REPO, 'ocaml/_build/default/bin/mesh_profile_main.exe')});
    await mesh.start(); appendFixturePath(mesh.home, fake.PATH);
  });
  after(async () => {
    spawnSync('pkill', ['-KILL', '-f', path.join(bin, 'real', 'codex')]);
    await mesh.stop();
    fs.rmSync(bin, {recursive: true, force: true});
  });

  test('input during carry remains retained while switch keeps the PTY and conversation', {timeout: 90_000}, async () => {
    const conf = path.join(mesh.home, '.config/session-mesh');
    const target = path.join(mesh.home, 'work-codex'), state = path.join(mesh.home, 'work-state');
    for (const dir of [conf, target, state]) fs.mkdirSync(dir, {recursive: true, mode: 0o700});
    fs.chmodSync(path.dirname(conf), 0o700); fs.chmodSync(conf, 0o700);
    fs.writeFileSync(path.join(conf, 'backend-profiles.json'), JSON.stringify({version: 1, profiles: [
      {backend: 'codex', id: 'work', label: 'Work', enabled: true, roots: {config: target, state}},
    ]}), {mode: 0o600});
    const auth = {Authorization: `Bearer ${mesh.token()}`, Origin: mesh.base, 'Content-Type': 'application/json'};
    const created = await fetch(`${mesh.base}/api/new`, {method: 'POST', headers: auth,
      body: JSON.stringify({preset: 'codex', cwd: mesh.home, name: 'fenced-account'})});
    assert.equal(created.status, 200, await created.clone().text());
    const listing = async (): Promise<Row | undefined> => {
      const response = await fetch(`${mesh.base}/api/sessions`, {headers: auth});
      return ((await response.json()) as {mesh: Row[]}).mesh.find(row => row.id === 'fenced-account');
    };
    await waitFor('fixture conversation and token', 30_000, async () =>
      Boolean((await listing())?.agent?.session_id && launchesIn(fake.log).find(row => row[2] === 'fenced-account')?.[4]));
    const before = (await listing())!;
    const launchesBefore = launchesIn(fake.log);
    const token = launchesBefore.find(row => row[2] === 'fenced-account')![4]!;
    const sid = before.agent!.session_id;
    const transcript = rolloutIn(path.join(mesh.home, '.codex'), sid);
    const original = fs.readFileSync(transcript);
    const desktop = await mesh.signIn({width: 1200, height: 720}, () => {
      Object.defineProperty(navigator, 'clipboard', {value: {writeText: async (value: string) => { (window as any).__copiedDraft = value; }}, configurable: true});
    });
    let phone: Page | undefined;
    let decision: Promise<Response> | undefined;
    let decisionSettled: Promise<unknown> | undefined;
    const decisionObserved: {status?: number; body?: string; error?: string} = {};
    try {
      await openPrimary(desktop, false);
      phone = await mesh.signIn({width: 390, height: 780}, () => {
        Object.defineProperty(navigator, 'clipboard', {value: {writeText: async (value: string) => { (window as any).__copiedDraft = value; }}, configurable: true});
        const send = WebSocket.prototype.send;
        (window as any).__inputFrames = [];
        WebSocket.prototype.send = function(data) {
          if (data instanceof Uint8Array && data.length >= 4)
            (window as any).__inputFrames.push(new TextDecoder().decode(data.subarray(4)));
          return send.call(this, data);
        };
      }, undefined, {phone: true});
      await openPrimary(phone, true);
      for (const page of [desktop, phone]) await page.waitForFunction(() => active?.inputAck?.state === 'ready');
      const bound = (await request(mesh.socketPath, {op: 'list_bound'}) as Bound[]).find(row => row.name === 'fenced-account')!;
      assert.ok(bound);
      assert.equal(bound.created, before.created);
      const cookie = (await desktop.context().cookies()).map(item => `${item.name}=${item.value}`).join('; ');
      const owner = {Cookie: cookie, Origin: mesh.base, 'Content-Type': 'application/json'};
      const asked = await fetch(`${mesh.base}/api/session-actions/@self/request`, {method: 'POST',
        headers: {Authorization: `MeshSession ${token}`, 'Content-Type': 'application/json'},
        body: JSON.stringify({action: 'switch_account', account: 'work'})});
      assert.equal(asked.status, 202, await asked.clone().text());
      const item = (await asked.json() as {request: {id: string}}).request;
      const claim = await fetch(`${mesh.base}/api/session-actions/${item.id}/claim`, {method: 'POST', headers: owner,
        body: JSON.stringify({tab_nonce: 'b'.repeat(32)})});
      assert.equal(claim.status, 200, await claim.clone().text());
      const {claim_nonce} = await claim.json() as {claim_nonce: string};
      const approvalDeadline = performance.now() + 25_000;
      decision = fetch(`${mesh.base}/api/session-actions/${item.id}/decision`, {method: 'POST', headers: owner,
        body: JSON.stringify({approve: true, claim_nonce}), signal: AbortSignal.timeout(25_000)});
      decisionSettled = decision.then(response => {
        decisionObserved.status = response.status;
        return response.clone().text().then(body => { decisionObserved.body = body; },
          error => { decisionObserved.error = String(error); });
      }, error => { decisionObserved.error = String(error); });
      const checkApproval = () => {
        if (decisionObserved.error) throw new Error('Switch approval failed or aborted before carry');
        if (decisionObserved.status !== undefined && decisionObserved.status !== 200)
          throw new Error('Switch approval was refused before carry');
        if (decisionObserved.body !== undefined) {
          let answer: {request?: {state?: string}};
          try { answer = JSON.parse(decisionObserved.body); }
          catch { throw new Error('Switch approval returned an invalid result'); }
          if (answer?.request?.state !== 'completed') throw new Error('Switch decision failed before carry');
          if (!fs.existsSync(marker)) throw new Error('Switch approval completed without the held carry');
        }
      };
      const remaining = (budget: number) => {
        checkApproval();
        const milliseconds = Math.min(budget, approvalDeadline - performance.now());
        assert.ok(milliseconds > 0, 'switch approval deadline has not expired');
        return milliseconds;
      };
      try {
        // Stop is a separate native phase (15s); carry gets its own 7s only after it.
        // Both readiness checks stay within the original approval deadline.
        const stopDeadline = Math.min(performance.now() + 15_000, approvalDeadline);
        await waitFor('source incarnation retired before carry', remaining(15_000), async () => {
          checkApproval();
          const entries = await request(mesh.socketPath, {op: 'list_bound'}) as Bound[];
          checkApproval();
          assert.ok(performance.now() < stopDeadline, 'native stop phase exceeded its deadline');
          const current = entries.find(row => row.name === bound.name);
          assert.ok(current && current.creation_receipt === bound.creation_receipt,
            'the same PTY must remain bound through stop');
          assert.ok(Number.isFinite(current.created), 'the stopped incarnation is finite');
          return current.created > bound.created;
        });
        await waitFor('carry helper entered', remaining(7000), () => {
          checkApproval();
          assert.ok(performance.now() < approvalDeadline, 'switch approval deadline has not expired');
          return fs.existsSync(marker);
        });
        checkApproval();
      } catch (error) {
        const observations = await Promise.allSettled([
          request(mesh.socketPath, {op: 'list_bound'}),
          Promise.resolve().then(() => ({launches: launchesIn(fake.log),
            profile: JSON.parse(fs.readFileSync(path.join(conf, 'backend-profiles.json'), 'utf8')),
            targetIdentity: {dev: fs.statSync(target).dev, ino: fs.statSync(target).ino},
            marker: fs.existsSync(marker), release: fs.existsSync(release),
            helpers: [path.join(bin, 'platform-wrapper'),
              process.env.MESH_MESH_PLATFORM_CMD || path.join(REPO, 'ocaml/_build/default/platform/cli/mesh_platform_main.exe'),
              process.env.MESH_PROFILE_CMD || path.join(REPO, 'ocaml/_build/default/bin/mesh_profile_main.exe')]
              .map(file => ({file, exists: fs.existsSync(file)}))})),
        ]);
        console.error('carry deadline diagnostics:', JSON.stringify({decision: decisionObserved, boundBefore: bound,
          observations, server: mesh.output}));
        throw error;
      }
      assert.equal(await phone.evaluate(() => active.inputAck?.state), 'ready');
      // The pane may move to the new incarnation (created advances while the carry is held)
      // just before or just after this write, and then drops the copy of the incarnation that is
      // gone at once: follow the actor that took the bytes, and record each state it reports
      // (every state change re-renders the pane), instead of polling the map entry, which can
      // be replaced or removed between two polls.
      const sent = await phone.evaluate(() => {
        const pane = active as any, input = pane.inputAck, seen: string[] = [];
        const render = pane.renderRetainedInput;
        pane.renderRetainedInput = function(...args: unknown[]) { seen.push(input.state); return render.apply(this, args); };
        Object.assign(window as any, {__carryInput: input, __carryStates: seen});
        return {created:pane.conn.created, before:input.state, accepted:pane.sendRaw(new TextEncoder().encode('phone-during-switch')), pending:input.pendingBytes};
      });
      assert.deepEqual({before:sent.before, accepted:sent.accepted, pending:sent.pending}, {before: 'ready', accepted: true, pending: 19});
      await phone.waitForFunction(() => (window as any).__carryStates.some((state: string) =>
        ['review', 'uncertain', 'halted'].includes(state)), undefined, {timeout: 15_000});
      // The fenced copy is dropped by itself: never sent, never shown in a panel.
      await phone.waitForFunction(() => (window as any).__carryInput.pendingBytes === 0, undefined, {timeout: 15_000});
      assert.equal(await phone.locator('.pane.active .p-input-review').count(), 0);
      assert.deepEqual(launchesIn(fake.log), launchesBefore, 'target has not launched while carry is held');
      assert.deepEqual(fs.readFileSync(transcript), original);
      assert.equal(fs.existsSync(rolloutIn(target, sid)), false);
      fs.writeFileSync(release, 'release');
      const response = await decision;
      assert.equal(response.status, 200, await response.clone().text());
      const outcome = await response.json() as {request: {state: string; result: {id?: string}}};
      assert.equal(outcome.request.state, 'completed', JSON.stringify(outcome));
      assert.equal(outcome.request.result.id, before.id);
      await waitFor('switched conversation listed', 15_000, async () => {
        const row = await listing();
        return Boolean(row && row.created !== before.created && row.agent?.session_id === sid);
      });
      const after = (await listing())!;
      assert.equal(after.pid, before.pid, 'the PTY shell remains the same');
      assert.notEqual(after.created, before.created, 'the session incarnation advances');
      assert.equal(after.agent?.session_id, sid, 'the same conversation is resumed');
      assert.ok(sent.created === before.created || sent.created === after.created, 'input stays tied to an observed incarnation');
      const calls = launchesIn(fake.log).filter(row => row[2] === 'fenced-account');
      assert.equal(calls.length, 2);
      assert.equal(calls[1]![1], target, 'the resumed agent uses the target account');
      assert.match(calls[1]![3]!, new RegExp(`^resume ${sid}(?:\\s|$)`));
      assert.equal(fs.existsSync(rolloutIn(target, sid)), true);
      const attempted = await phone.evaluate(() => (window as any).__inputFrames);
      assert.ok(attempted.length <= 1 && attempted.every((frame: string) => frame === 'phone-during-switch'),
        'the text is never replayed automatically');
      // Wait for this incarnation's ACK-v2 handshake before testing its reconnection.
      await phone.waitForFunction(created => {
        const connection = active?.conn;
        const socket = localTerminalSockets.get(connection?.terminal);
        if (connection?.created !== created || socket?.readyState !== WebSocket.OPEN ||
            connection.v2AwaitingCapability !== false ||
            active?.inputAck?.version !== 2 || active.inputAck.state !== 'ready') return false;
        const state = window as Window & {__switchSocketBeforeReconnect?: WebSocket};
        if (state.__switchSocketBeforeReconnect) return socket !== state.__switchSocketBeforeReconnect;
        state.__switchSocketBeforeReconnect = socket;
        socket.close();
        return false;
      }, after.created, {timeout: 15_000});
      assert.equal(await phone.locator('#line-text').inputValue(), '', 'the dropped text is not put into the new incarnation');
      assert.equal(await phone.locator('.pane.active .p-input-review').count(), 0, 'no retained-input panel');
      assert.deepEqual(await phone.evaluate(() => (window as any).__inputFrames), attempted, 'reconnection does not resend input');
      // A never-sent copy of a session that is gone is dropped without sending anything.
      await phone.evaluate(() => {
        const pane = active as any;
        const input = {pendingBytes: 6, pendingHumanBytes: 6, retainedText: 'secret', state: 'review', deliveryUncertain: false,
          incompleteHumanInput: false, discard() { this.pendingBytes = 0; this.pendingHumanBytes = 0; return true; }};
        (window as any).__goneInput = input;
        pane.inputAcks.set('another-session\0fixture', {input});
        pane.renderRetainedInput();
      });
      await phone.waitForFunction(() => (window as any).__goneInput.pendingBytes === 0);
      assert.equal(await phone.locator('.pane.active .p-input-review').count(), 0);
      assert.deepEqual(await phone.evaluate(() => (window as any).__inputFrames), attempted, 'dropping never sends a frame');
    } finally {
      try {
        fs.writeFileSync(release, 'release');
      } finally {
        await decisionSettled;
        await desktop.context().close();
        await phone?.context().close();
      }
    }
  });
});
