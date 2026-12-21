// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>
// Controlled native editor evidence, NOT actual Claude/Codex/Pi or physical-device acceptance.
// MESH_CHROMIUM: required by the real-browser/native fixture and discovered by browser shards.
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {createServer} from 'node:http';
import {promisify} from 'node:util';
import {NativeEditorBuffer} from '../checks/dictation-native-editor.ts';
import {
  nativeTest, withNativeEditor, record, expectBuffer, expectNoSubmission, expectPaste,
  expectDirtyWithoutClean, pasteSocket, manualKey, typeNative, waitRetired, waitMode, type NativeFixture,
} from '../checks/dictation-inline-native-fixture.ts';
type TestConnection = {
  terminal: {isBound(name: string, created: number): boolean; isOpen(): boolean; dispose(): void};
  v2AwaitingCapability: boolean;
  replayPending: boolean;
  replaying: boolean;
  draining: boolean;
  queuedHumanInput?: unknown[];
};
type TestActor = ReturnType<typeof import('../static/pane-actions.ts').createAcknowledgedInput> & {
  retainedConnection?: TestConnection | null;
};
type TestPane = {
  term: {rows: number; cols: number};
  conn: TestConnection;
  inputLease: {dirty: boolean};
  inputAck: TestActor;
  inputAcks: Map<string, {input: TestActor; lease: TestPane['inputLease']}>;
  attach(name: string): void;
  show(id: string): void;
  sendRaw(bytes: Uint8Array, complete: boolean): boolean;
  flushReplayInput(connection: TestConnection): void;
};
// The socket of a terminal handle (static/app.js, local adapter diagnostics).
declare const localTerminalSockets: WeakMap<object, any>;
declare const active: TestPane;
declare function setActive(pane: TestPane): void;
declare const inlineContexts: WeakMap<object, object>;
declare function inlineContext(pane: object): object;
declare function retainInlineChannel(session: object): any;
declare function openCompose(): void;
declare const inlineDictation: any;
declare const dictation: any;
declare function composeDictationSession(): any;

async function observedInputBaseline(f: NativeFixture, socket: NativeFixture['sockets'][number], text: string): Promise<number> {
  // The editor can read a write before the CDP observer has recorded it.
  // Freeze the baseline only after both independent views agree on its bytes.
  const prefix = Buffer.from(text);
  assert.deepEqual(f.raw(), prefix);
  const frames = () => socket.sent.filter(Buffer.isBuffer);
  await f.wait('original wire observer has captured the entire editable prefix', () =>
    Buffer.concat(frames().map(frame => frame.subarray(4))).equals(prefix));
  await f.page.waitForFunction(() => active.inputAck.state === 'ready' && active.inputAck.pendingBytes === 0);
  return frames().length;
}

async function componentChecks(file: string, pattern: string, expected: number): Promise<void> {
  const env = {...process.env};
  // A test child must be a new runner, not Node's internal runner IPC child.
  for (const key of Object.keys(env)) if (key.startsWith('NODE_TEST_')) delete env[key];
  const result = await promisify(execFile)(process.execPath, ['--experimental-strip-types', '--test', '--test-reporter=tap',
    '--test-name-pattern=' + pattern, file], {env, cwd: import.meta.dirname + '/..'});
  assert.ok(result.stdout.length, 'independent component runner emitted TAP');
  for (const [key, count] of Object.entries({tests: expected, pass: expected, fail: 0, cancelled: 0, skipped: 0, todo: 0})) {
    assert.match(result.stdout, new RegExp('^# ' + key + ' ' + count + '$', 'm'), 'component runner exact ' + key + ' count');
  }
  const executed = result.stdout.match(/^ok \d+ - /gm) || [];
  assert.equal(executed.length, expected, 'all selected component checks really executed');
  assert.doesNotMatch(result.stdout, /^(?:not ok |ok \d+ - .* # (?:SKIP|TODO)\b)/im);
  console.log(`Component checks executed: ${file}: ${expected} passed, 0 failed/skipped/todo`);
}

nativeTest('native fixture retains the primary failure when cleanup also fails', async () => {
  const primary = new Error('controlled body failure');
  let entered = false;
  await assert.rejects(withNativeEditor(async f => {
    entered = true;
    const socket = path.join(f.mesh.home, 'run/session-mesh/ptyhost.sock');
    assert.ok(fs.lstatSync(socket).isSocket(), 'only this fixture owns the socket being removed');
    fs.unlinkSync(socket);
    throw primary;
  }), error => {
    assert.equal(entered, true, 'the controlled body ran before the cleanup failed');
    assert.ok(error instanceof AggregateError);
    assert.equal(error.cause, primary);
    assert.equal(error.errors[0], primary);
    assert.ok(error.errors.slice(1).some(value => value?.code === 'ENOENT'), 'cleanup failure remains visible');
    return true;
  });
});

nativeTest('AC-1: paste mode and control safety', async () => {
  // Deterministic validation and write-boundary checks use the shipped
  // channel. The native/browser assertions below remain separate.
  await componentChecks('tests/dictation-input-inline.test.ts',
    '^inline channel: (disabled/invalid|late encoder|encoder loss|reentrant H|native mode|pre-frame|complete encoder|real xterm)', 8);
  await withNativeEditor(async f => {
    await record(f, 'alpha\r\nbeta\ttab');
    await expectBuffer(f, 'alpha\nbeta\ttab');
    await expectPaste(f, 'alpha\nbeta\ttab');
    expectNoSubmission(f);
    await waitRetired(f);
    // Actual native mode output, not a browser-side assignment of mode evidence.
    await f.mode(false); await waitMode(f, false);
    const before = f.raw();
    assert.equal(await f.page.locator('.pane.active [data-act="dictate"]').isDisabled(), true);
    assert.ok((await f.page.locator('.pane.active .p-inline-dictation-status').textContent())?.trim());
    assert.deepEqual(f.raw(), before, 'disabled mode never falls back to raw input');
    await f.mode(true); await waitMode(f, true);
    await record(f, 'must not arrive', {beforeResult: async () => {await f.mode(false); await waitMode(f, false);}});
    await waitRetired(f);
    assert.deepEqual(f.raw(), before, 'mode revoked during recognition refuses before any payload');
    expectNoSubmission(f);
  });
  for (const forbidden of ['escape\x1b[201~\r', 'nul\x00', 'control\x03', 'c1\x85']) {
    await withNativeEditor(async f => {
      await record(f, forbidden);
      await waitRetired(f);
      assert.equal(f.raw().length, 0, 'forbidden ESC/C0/C1 text never reaches the native PTY');
      await expectBuffer(f, ''); expectNoSubmission(f);
      assert.ok((await f.page.locator('.pane.active .p-inline-dictation-status').textContent())?.trim(), 'inline rejection reason');
      assert.equal(f.binary().length, 0, 'no plain fallback or terminal replay');
    });
  }
});

nativeTest('AC-3: native insertion and manual submission oracles', async () => {
  const wire = Buffer.from('\x1b[200~alpha\r\nbêta\ttab\x1b[201~');
  for (let split = 0; split <= wire.length; split++) {
    const events: unknown[] = [], editor = new NativeEditorBuffer(event => events.push(event));
    editor.feed(wire.subarray(0, split)); editor.feed(wire.subarray(split));
    assert.equal(editor.text.join(''), 'alpha\nbêta\ttab'); assert.equal(editor.cursor, 14);
    assert.deepEqual(events, [], 'split framing/UTF8/CRLF cannot submit the native oracle');
  }
  await withNativeEditor(async f => {
    await record(f, 'alpha\nbeta\ttab');
    await expectBuffer(f, 'alpha\nbeta\ttab');
    await expectPaste(f, 'alpha\nbeta\ttab'); expectNoSubmission(f);
    await waitRetired(f);
    assert.deepEqual(f.settlements.map(s => s.outcome), ['inserted'], 'real worker retirement is insertion, not submission');
    const inputSocket = pasteSocket(f);
    expectDirtyWithoutClean(f, inputSocket);
    await manualKey(f, 'Backspace'); await typeNative(f, 'B');
    await expectBuffer(f, 'alpha\nbeta\ttaB'); expectNoSubmission(f);
    await manualKey(f, 'Enter');
    await f.wait('separate manual submission event', () => f.submissions().length === 1);
    assert.deepEqual(f.submissions().map(s => s.text), ['alpha\nbeta\ttaB']);
    await expectBuffer(f, '');
    assert.equal(f.raw().toString(), '\x1b[200~alpha\rbeta\ttab\x1b[201~\x7fB\r');
    await f.wait('ordinary manual Enter emits clean H', () => {
      const h = inputSocket.sent.filter(value => typeof value === 'string')
        .map(value => JSON.parse(value as string)).filter(value => value.t === 'h');
      return h.slice(h.findIndex(value => value.dirty === true) + 1).some(value => value.dirty === false);
    });
  });
});

nativeTest('AC-7: conditional incarnation binding acknowledgement', async () => {
  // The sibling producer tests reject missing/duplicate/malformed/late acknowledgements
  // in the actual browser-handle code. Do not manufacture a permissive socket here.
  await componentChecks('tests/dictation-binding.test.ts', '^(bound authority|missing, late|retained original)', 3);
  await withNativeEditor(async f => {
    const initial = f.created;
    const incoming = f.sockets.flatMap(s => s.received);
    const bound = incoming.filter(e => typeof e === 'string' && JSON.parse(e).t === 'bound');
    assert.equal(bound.length, 1);
    assert.deepEqual(JSON.parse(bound[0] as string), {t: 'bound', name: f.name, created: initial});
    const boundAt = incoming.findIndex(value => typeof value === 'string' && JSON.parse(value).t === 'bound');
    const binaryAt = incoming.findIndex(Buffer.isBuffer);
    assert.ok(boundAt >= 0 && binaryAt > boundAt, 'bound precedes the first binary replay');
    assert.ok(incoming.some(Buffer.isBuffer));
    await f.page.close(); // no old page may resize/reconnect while the replacement is measured
    const replacement = await f.replace();
    assert.notEqual(replacement, initial);
    const before = f.snapshot();
    // A context-owned API request performs the authenticated real upgrade attempt;
    // its failure is decided by native attach_if, not inventory or an invented WS.
    const stale = await f.context.request.get(`${f.mesh.base}/ws/${encodeURIComponent(f.name)}?created=${initial}&rows=33&cols=93&replay_geometry=1`, {
      headers: {Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': Buffer.alloc(16, 7).toString('base64')},
    });
    assert.equal(stale.status(), 404);
    assert.deepEqual(f.snapshot(), before, 'no replacement resize or data from the stale conditional attachment');
    assert.equal(f.raw().length, 0); expectNoSubmission(f);
  });
});

nativeTest('AC-10: record edit and manually submit native prompt', async () => {
  for (const touch of [false, true]) await withNativeEditor(async f => {
    await record(f, 'bonjour A', {gesture: touch ? 'pointer' : 'Enter'});
    if (touch) {
      await f.page.waitForFunction(() => (document.querySelector('#line-text') as HTMLTextAreaElement)?.value === 'bonjour A');
      await expectBuffer(f, '');
      assert.equal(f.raw().length, 0, 'phone recognition has not typed into the native editor');
      assert.equal(await f.page.locator('#line-direct').isVisible(), false);
    } else {
      await expectBuffer(f, 'bonjour A'); await expectPaste(f, 'bonjour A');
      expectDirtyWithoutClean(f, pasteSocket(f));
    }
    expectNoSubmission(f); await waitRetired(f);
    assert.equal(await f.page.locator('dialog[open]').count(), 0, 'main-page capture never opens a modal');
    const mic = f.page.locator(f.touch ? '#line-mic' : '.pane.active [data-act="dictate"]');
    assert.ok(await mic.getAttribute('aria-label'), 'main-page microphone has an accessible name');
    const status = f.page.locator(f.touch ? '#mobile-mic-status' : '.pane.active .p-inline-dictation-status');
    assert.ok(await status.getAttribute('aria-live') || await status.getAttribute('role'), 'status is accessible');
    assert.equal(await f.page.evaluate(key => localStorage.getItem(key), f.preferenceKey), 'true', 'stored auto-send remains preserved but unused');
    assert.equal(await f.page.locator('#compose-text').inputValue(), '', 'no browser-owned shadow prompt');
    if (touch) {
      const field = f.page.locator('#line-text');
      assert.equal(await field.inputValue(), 'bonjour A');
      await field.fill('bonjour B');
      await expectBuffer(f, ''); expectNoSubmission(f);
      await field.press('Enter');
    } else {
      await manualKey(f, 'ArrowLeft'); await manualKey(f, 'Delete'); await typeNative(f, 'B');
      await expectBuffer(f, 'bonjour B'); expectNoSubmission(f);
      await manualKey(f, 'Enter');
    }
    await f.wait('edited manual submission', () => f.submissions().length === 1);
    assert.deepEqual(f.submissions().map(s => s.text), ['bonjour B']);
  }, {touch});
  await withNativeEditor(async f => {
    const c = await f.addEditor('native-C');
    let before: ReturnType<typeof c.snapshot>, focus: string | null, geometry: unknown, observations = 0;
    await record(f, 'bonjour A', {beforeResult: async () => {
      await f.select(c.name); await typeNative(f, 'C untouched');
      const earlyDimensions = await f.page.evaluate(() => ({rows: active.term.rows, cols: active.term.cols}));
      await f.wait('C reaches the former early native baseline', () => c.snapshot().text === 'C untouched'
        && c.snapshot().rows === earlyDimensions.rows && c.snapshot().cols === earlyDimensions.cols);
      console.log('C former early baseline readiness:', JSON.stringify({browser: await f.initialAttachState(),
        native: c.snapshot(), wire: f.resizeTrace(c.name)}));
      await f.settleInitialAttach(c.name);
      const size = await f.page.locator('.pane.active .xterm').boundingBox(); assert.ok(size);
      const dimensions = await f.page.evaluate(() => ({rows: active.term.rows, cols: active.term.cols}));
      await f.wait('C native input/geometry settled', () => c.snapshot().text === 'C untouched'
        && c.snapshot().rows === dimensions.rows && c.snapshot().cols === dimensions.cols);
      before = c.snapshot();
      observations = c.observations().length;
      focus = await f.page.evaluate(() => document.activeElement?.outerHTML ?? null);
      geometry = await f.page.locator('.pane.active .xterm').boundingBox();
      console.log('C settled initial-attach baseline readiness:', JSON.stringify({browser: await f.initialAttachState(),
        native: before, wire: f.resizeTrace(c.name)}));
    }});
    await expectBuffer(f, 'bonjour A'); await waitRetired(f);
    await expectPaste(f, 'bonjour A'); expectNoSubmission(f);
    console.log('C native observations after late-result baseline:', JSON.stringify(c.observations().slice(observations)));
    console.log('C after late result readiness:', JSON.stringify({browser: await f.initialAttachState(), wire: f.resizeTrace(c.name)}));
    assert.deepEqual(c.snapshot(), before!, 'late original insertion never changes C buffer/cursor/native geometry');
    assert.equal(c.raw().toString(), 'C untouched'); assert.deepEqual(c.submissions(), []);
    assert.equal(await f.page.evaluate(() => document.activeElement?.outerHTML ?? null), focus!);
    assert.deepEqual(await f.page.locator('.pane.active .xterm').boundingBox(), geometry);
    assert.equal(f.sockets.filter(s => new URL(s.url).pathname === '/ws/' + f.name).length, 1, 'released original uses no replacement socket');
  });
});

for (const dirty of [false, true]) nativeTest(`ACK-v2 A→B→A retains the ${dirty ? 'own-dirty' : 'clean'} original actor and receipt`, async () => {
  await withNativeEditor(async f => {
    const b = await f.addEditor('native-B');
    const originalSocket = f.sockets.find(s => new URL(s.url).pathname === '/ws/' + f.name);
    assert.ok(originalSocket);
    assert.ok(new URL(originalSocket.url).searchParams.has('input_ack'), 'the real attachment negotiated ACK input');
    assert.ok(originalSocket.received.some(value => typeof value === 'string' &&
      JSON.parse(value).t === 'input_capability' && JSON.parse(value).version === 2));
    await f.settleInitialAttach(f.name);
    if (dirty) {await typeNative(f, 'own '); await expectBuffer(f, 'own ');}
    const frameList = () => originalSocket.sent.filter(Buffer.isBuffer);
    const originalFrameCount = await observedInputBaseline(f, originalSocket, dirty ? 'own ' : '');
    await f.page.evaluate(({name, created}) => {
      const entry = active.inputAcks.get(`${name}\0${created}`);
      if (!entry) throw Error('missing original actor');
      (window as any).originalAck = {input: entry.input, lease: entry.lease, connection: active.conn};
    }, {name: f.name, created: f.created});
    await record(f, 'late', {beforeResult: async () => {
      await f.select(b.name);
      assert.equal(await f.page.evaluate(({name, created}) => {
        const old = (window as any).originalAck;
        const entry = [...active.inputAcks].find(([key, entry]) =>
          key.startsWith(`${name}\0${created}\0`) && entry.input === old.input)?.[1];
        return entry?.input === old.input && entry?.lease === old.lease;
      }, {name: f.name, created: f.created}), true, 'switching to B preserves the retained original actor and lease');
      await f.select(f.name);
      assert.deepEqual(await f.page.evaluate(({name, created}) => {
        const old = (window as any).originalAck;
        const entry = active.inputAcks.get(`${name}\0${created}`);
        const retained = [...active.inputAcks].find(([key, value]) =>
          key.startsWith(`${name}\0${created}\0`) && value.input === old.input)?.[1];
        return {input: retained?.input === old.input, lease: retained?.lease === old.lease,
          freshActor: entry?.input === active.inputAck && entry?.input !== old.input,
          originalRoute: old.input.retainedConnection === old.connection,
          currentConnection: active.conn !== old.connection,
          awaitingCapability: active.conn.v2AwaitingCapability};
      }, {name: f.name, created: f.created}), {
        input: true, lease: true, freshActor: true, originalRoute: true,
        currentConnection: true, awaitingCapability: false,
      }, 'returning to A must retain the old actor alongside a separately bound new socket');
    }});
    await expectBuffer(f, dirty ? 'own late' : 'late');
    await waitRetired(f);
    await f.wait('original wire observer has captured the late paste', () => frameList().length > originalFrameCount);
    const originalFrames = frameList();
    assert.equal(originalFrames.length, originalFrameCount + 1, 'only the original socket carries the late insertion');
    const paste = originalFrames[originalFrameCount]!;
    assert.deepEqual(paste.subarray(4), Buffer.from('\x1b[200~late\x1b[201~'));
    const seq = paste.readUInt32BE(0);
    const binding = await f.page.evaluate(() => (window as any).originalAck.input.binding);
    assert.ok(binding, 'original actor remains bound for its late receipt');
    await f.wait('late original socket receipt', () => originalSocket.received.some(value =>
      typeof value === 'string' && (() => {
        const receipt = JSON.parse(value);
        return receipt.t === 'input_ack' && receipt.input_ack === true && receipt.seq === seq &&
          receipt.created === f.created && receipt.slot === binding.slot &&
          receipt.generation === binding.generation;
      })()));
    const currentSocket = f.sockets.filter(s => new URL(s.url).pathname === '/ws/' + f.name).at(-1)!;
    assert.notEqual(currentSocket, originalSocket);
    assert.equal(currentSocket.sent.filter(Buffer.isBuffer).length, 0);
    expectNoSubmission(f);
    assert.deepEqual(await f.page.evaluate(({name, created}) => {
      const old = (window as any).originalAck;
      const retained = [...active.inputAcks].find(([key, entry]) =>
        key.startsWith(`${name}\0${created}\0`) && entry.input === old.input)?.[1];
      return {dirty: retained?.lease.dirty, retained: !!retained,
        reason: inlineDictation.reason(inlineDictation.session(name, created))};
    }, {name: f.name, created: f.created}), {
      dirty: true, retained: true, reason: 'ineligible',
    }, 'the old dirty actor stays reviewable and fences a new A actor');
    assert.equal(await f.page.locator('.pane.active .p-input-review').count(), 0,
      'the same-incarnation old lease is kept in memory, without a panel');
    await f.select(b.name);
    const fresh = {...f, name: b.name, created: b.created, snapshot: b.snapshot, submissions: b.submissions};
    await record(fresh, 'fresh'); await expectBuffer(fresh, 'fresh'); await waitRetired(fresh);
    assert.equal(originalSocket.sent.filter(Buffer.isBuffer).length, originalFrameCount + 1, 'fresh capture cannot replay on the old socket');
    assert.equal(currentSocket.sent.filter(Buffer.isBuffer).length, 0, 'fresh B capture cannot redirect to reopened A');
    assert.equal(f.sockets.filter(s => new URL(s.url).pathname === '/ws/' + b.name)
      .flatMap(s => s.sent.filter(Buffer.isBuffer)).length, 1, 'fresh B paste uses only B actor');
    assert.deepEqual(b.submissions(), []);
    await f.wait('released original socket', () => originalSocket.isClosed());
    await f.select(f.name);
    assert.equal(await f.page.evaluate(({name, created}) =>
      active.inputAcks.get(`${name}\0${created}`)?.input === (window as any).originalAck.input &&
      active.inputLease === (window as any).originalAck.lease, {name: f.name, created: f.created}), true,
    'after original socket retirement the original dirty actor can resume on A');
    await record(f, 'again'); await expectBuffer(f, dirty ? 'own lateagain' : 'lateagain'); await waitRetired(f);
    assert.equal(originalSocket.sent.filter(Buffer.isBuffer).length, originalFrameCount + 1,
      'a new A capture cannot replay on the old socket');
    expectNoSubmission(f);
  });
});

nativeTest('ACK-v2 occupied terminal report refuses before H and settles its receipt', async () => {
  await withNativeEditor(async f => {
    await f.settleInitialAttach(f.name);
    await f.page.waitForFunction(() => active.inputAck?.state === 'ready' &&
      active.inputAck.pendingBytes === 0);
    const socket = f.sockets.find(s => new URL(s.url).pathname === `/ws/${f.name}`)!;
    const before = socket.sent.length, receivedBefore = socket.received.length;
    const nativeBefore = f.snapshot(), rawBefore = f.raw().length;
    const result = await f.page.evaluate(({name, created}) => {
      const pane = active as any, session = inlineDictation.session(name, created);
      const actor = pane.inputAck, ack = actor.ackV2.bind(actor);
      const held: unknown[][] = [];
      (window as any).reportActor = actor;
      (window as any).reportConnection = pane.conn;
      inlineContexts.set(session, inlineContext(pane));
      const channel = retainInlineChannel(session);
      if (!channel?.claim()) throw Error('bound native channel did not claim');
      (window as any).heldChannel = channel;
      // Encoder setup is asynchronous. Hold the real callback until the
      // insertion has observed a busy actor; never substitute a receipt.
      actor.ackV2 = (...args: unknown[]) => {held.push(args);};
      (window as any).heldReportAcks = held;
      (window as any).releaseReportAck = () => {
        actor.ackV2 = ack;
        ack(...held.splice(0, 1)[0]!);
      };
      if (!actor.write(new TextEncoder().encode('\x1b[1;1R'))) throw Error('report did not enter actor');
      (window as any).reportOutcome = '';
      channel.deliver('must not insert', (value: {kind: string}) => {(window as any).reportOutcome = value.kind;}, () => true);
      return {state: actor.state, dirty: pane.inputLease.dirty, binding: actor.binding};
    }, {name: f.name, created: f.created});
    assert.equal(result.state, 'sending');
    assert.equal(result.dirty, false);
    assert.ok(result.binding, 'the report uses the native-bound original actor');
    await f.page.waitForFunction(() => (window as any).reportOutcome === 'refused' &&
      (window as any).heldReportAcks.length > 0);
    await f.wait('report D observed on the original socket', () => socket.sent.slice(before).some(Buffer.isBuffer));
    const reports = socket.sent.slice(before).filter(Buffer.isBuffer);
    assert.equal(reports.length, 1, 'only the report sends D');
    const seq = reports[0]!.readUInt32BE(0);
    assert.ok(seq > 0, 'the report carries an ACK sequence');
    assert.deepEqual(reports[0]!.subarray(4), Buffer.from('\x1b[1;1R'));
    const reportReceipt = (value: string | Buffer) => {
      if (typeof value !== 'string') return false;
      const receipt = JSON.parse(value);
      return receipt.t === 'input_ack' && receipt.input_ack === true && receipt.seq === seq &&
        receipt.created === f.created && receipt.slot === result.binding.slot &&
        receipt.generation === result.binding.generation;
    };
    await f.wait('exact native report receipt on the original socket', () =>
      socket.received.slice(receivedBefore).some(reportReceipt));
    assert.deepEqual(await f.page.evaluate(() => (window as any).heldReportAcks
      .map((args: unknown[]) => args.slice(0, 5))),
    [[f.created, result.binding.slot, result.binding.generation, seq, true]]);
    await f.page.evaluate(() => (window as any).releaseReportAck());
    assert.equal(socket.received.slice(receivedBefore).filter(value => typeof value === 'string' &&
      JSON.parse(value).t === 'input_ack').length, 1, 'only the report is acknowledged after the baseline');
    await f.page.waitForFunction(() => (window as any).reportActor.state === 'ready' &&
      (window as any).reportActor.pendingBytes === 0);
    await f.wait('controlled editor consumes the native report', () =>
      f.snapshot().revision > nativeBefore.revision && f.raw().length >= rawBefore + Buffer.byteLength('\x1b[1;1R'));
    assert.equal(f.snapshot().pid, nativeBefore.pid, 'the controlled editor stays alive after the report');
    assert.equal(f.snapshot().text, nativeBefore.text, 'the report does not edit native text');
    assert.equal(f.snapshot().cursor, nativeBefore.cursor, 'the report does not move the native cursor');
    assert.deepEqual(f.raw().subarray(rawBefore), Buffer.from('\x1b[1;1R'),
      'the controlled editor reads the exact native report');
    assert.equal(await f.page.evaluate(() => active.inputAck === (window as any).reportActor &&
      active.conn === (window as any).reportConnection), true, 'the original actor drains on its own connection');
    assert.equal(f.sockets.filter(s => new URL(s.url).pathname === `/ws/${f.name}`).length, 1,
      'the report does not reattach or reroute the editor');
    assert.equal(await f.page.evaluate(() => active.inputLease.dirty), false);
    assert.deepEqual(socket.sent.slice(before).filter(frame => typeof frame === 'string' &&
      JSON.parse(frame).t === 'h'), [], 'unavailable tracked insertion sends no H');
    assert.deepEqual(socket.sent.slice(before).filter(Buffer.isBuffer), reports, 'no other D follows the report');
    expectNoSubmission(f);
    await f.page.evaluate(() => (window as any).heldChannel.release());
    assert.equal(await f.page.evaluate(() => active.inputLease.dirty), false, 'release cannot create a reload hold');
  });
});

nativeTest('ACK-v2 resumes the retained dirty actor in place by itself without replaying input', async () => {
  await withNativeEditor(async f => {
    const b = await f.addEditor('native-B');
    const original = f.sockets.find(s => new URL(s.url).pathname === `/ws/${f.name}`)!;
    const originalFrames = original.sent.filter(Buffer.isBuffer).length;
    const actor = await f.page.evaluate(() => active.inputAck.binding);
    assert.ok(actor, 'the original socket has a native ACK binding');
    await record(f, 'late', {beforeResult: async () => {
      await f.select(b.name);
      await f.select(f.name);
    }});
    await expectBuffer(f, 'late');
    await waitRetired(f);
    await f.wait('released original socket', () => original.isClosed());
    const opened = f.sockets.filter(s => new URL(s.url).pathname === `/ws/${f.name}`).at(-1)!;
    assert.notEqual(opened, original);
    const hold = original.sent.flatMap(frame => typeof frame === 'string' ? [JSON.parse(frame)] : [])
      .findLast(frame => frame.t === 'h' && frame.dirty);
    assert.deepEqual(hold, {t: 'h', slot: actor.slot, generation: actor.generation, dirty: true},
      'the late hold binds the original actor, not the temporary view');
    // Once the original socket is closed, the pane resumes the original actor by itself.
    await f.wait('in-place ACK reconnect', () => f.sockets.some(s =>
      s !== opened && s !== original && new URL(s.url).pathname === `/ws/${f.name}`));
    await f.page.waitForFunction(({name, created}) => active.conn?.terminal?.isBound(name, created)
      && !active.conn.v2AwaitingCapability && !active.conn.replayPending && !active.conn.replaying &&
      !active.conn.draining, {name: f.name, created: f.created});
    assert.deepEqual(await f.page.evaluate(() => active.inputAck.binding), actor);
    assert.equal(opened.sent.filter(Buffer.isBuffer).length, 0);
    const resumed = f.sockets.filter(s => new URL(s.url).pathname === `/ws/${f.name}`).at(-1)!;
    assert.equal(resumed.sent.filter(Buffer.isBuffer).length, 0, 'reconnect does not replay the old paste');
    await record(f, 'again'); await expectBuffer(f, 'lateagain'); await waitRetired(f);
    assert.equal(original.sent.filter(Buffer.isBuffer).length, originalFrames + 1);
    assert.equal(resumed.sent.filter(Buffer.isBuffer).length, 1);
    expectNoSubmission(f);
  });
});

nativeTest('ACK-v2 reconnect leaves replay-deferred typing on the current socket', async () => {
  await withNativeEditor(async f => {
    const b = await f.addEditor('native-B');
    const original = f.sockets.find(s => new URL(s.url).pathname === `/ws/${f.name}`)!;
    await record(f, 'late', {beforeResult: async () => {
      await f.select(b.name);
      await f.select(f.name);
    }});
    await expectBuffer(f, 'late'); await waitRetired(f);
    await f.wait('released original socket', () => original.isClosed());
    await f.page.waitForFunction(() => active.inputAck?.attached &&
      !active.conn.v2AwaitingCapability && !!active.inputAck.binding);
    // This pane may get a new actor when it returns after the original socket retires. Assert that the deferred
    // byte stays on the binding that is current after reconnect, rather than assuming the retired binding survives.
    const binding = await f.page.evaluate(() => active.inputAck.binding);
    assert.ok(binding, 'the current resumed ACK actor has a host-confirmed binding');
    const resumed = f.sockets.filter(s => new URL(s.url).pathname === `/ws/${f.name}`).at(-1)!;
    assert.ok(resumed && resumed !== original, 'the current socket owns the resumed ACK actor');
    const queued = await f.page.evaluate(() => {
      const c = active.conn;
      (window as any).queuedReconnectConnection = c;
      c.replayPending = true;
      const retained = active.sendRaw(new TextEncoder().encode('kept'), false);
      return {retained, length: c.queuedHumanInput?.length, dirty: active.inputLease.dirty,
        pending: active.inputAck.pendingBytes};
    });
    assert.deepEqual(queued, {retained: true, length: 1, dirty: false, pending: 0});
    await f.page.evaluate(() => active.renderRetainedInput());
    await f.page.waitForTimeout(50);
    const afterResume = await f.page.evaluate(() => {
      const c = (window as any).queuedReconnectConnection;
      return {same: active.conn === c, length: c.queuedHumanInput?.length, binding: active.inputAck?.binding};
    });
    assert.equal(afterResume.same, true, 'the automatic resume keeps the original current connection');
    assert.deepEqual(afterResume.binding, binding, 'the deferred byte stays on the current resumed ACK actor');
    if (afterResume.length === 1) {
      // The replay barrier is still active; release it explicitly to prove the queued byte reaches this socket.
      await f.page.evaluate(() => {
        active.conn.replayPending = false;
        active.flushReplayInput(active.conn);
      });
    }
    // A fast replay may complete during the observation window. In either case, verify the exact payload crossed
    // the resumed socket; an empty queue alone is not evidence that it was discarded or rerouted.
    await f.wait('deferred byte sent on the resumed socket', () => resumed.sent.some(frame =>
      Buffer.isBuffer(frame) && frame.subarray(4).equals(Buffer.from('kept'))));
    await expectBuffer(f, 'latekept');
    expectNoSubmission(f);
  });
});

nativeTest('ACK-v2 automatic rebind waits for the original socket to close', async () => {
  await withNativeEditor(async f => {
    const b = await f.addEditor('native-B');
    const original = f.sockets.find(s => new URL(s.url).pathname === `/ws/${f.name}`)!;
    await f.page.evaluate(() => {
      const socket = localTerminalSockets.get(active.conn.terminal);
      const close = socket.close.bind(socket);
      (window as any).closingAck = active.inputAck;
      // Delay the real handshake, while exposing the state seen during it.
      socket.close = (...args: [number?, string?]) => {
        Object.defineProperty(socket, 'readyState', {configurable: true, value: WebSocket.CLOSING});
        (window as any).finishRetainedClose = () => {
          Reflect.deleteProperty(socket, 'readyState');
          socket.close = close;
          close(...args);
        };
      };
    });
    try {
      await record(f, 'late', {beforeResult: () => f.select(b.name)});
      await expectBuffer(f, 'late'); await waitRetired(f);
      await f.page.waitForFunction(() => !!(window as any).finishRetainedClose);
      assert.equal(original.isClosed(), false, 'the original native socket is still connected');
      const rebound = await f.page.evaluate(name => {
        active.show(name); setActive(active);
        return active.inputAck === (window as any).closingAck;
      }, f.name);
      assert.equal(rebound, false, 'a CLOSING socket must not lend its actor to a new attachment');
    } finally {
      await f.page.evaluate(() => (window as any).finishRetainedClose?.());
    }
    await f.wait('original socket closed', () => original.isClosed());
    await f.select(f.name);
    await f.select(b.name);
    await f.select(f.name);
    assert.equal(await f.page.evaluate(() => active.inputAck === (window as any).closingAck), true,
      'the exact old actor is resumable after its socket closes');
    await expectBuffer(f, 'late');
    expectNoSubmission(f);
  });
});

nativeTest('ACK-v2 intentional retirement of retained A rejects the late line without a fallback', async () => {
  await withNativeEditor(async f => {
    const b = await f.addEditor('native-B');
    const original = f.sockets.find(s => new URL(s.url).pathname === `/ws/${f.name}`)!;
    await record(f, 'must not arrive', {beforeResult: async () => {
      await f.select(b.name);
      await f.page.evaluate(({name, created}) => {
        const retained = [...active.inputAcks].find(([key, entry]) =>
          key.startsWith(`${name}\0${created}\0`) && entry.input.retainedConnection)?.[1];
        const connection = retained?.input.retainedConnection;
        if (!connection) throw Error('missing retained actor');
        connection.terminal.dispose();
      }, {name: f.name, created: f.created});
      await f.wait('intentional socket retirement', () => original.isClosed());
    }});
    await waitRetired(f);
    await expectBuffer(f, '');
    assert.equal(original.sent.filter(Buffer.isBuffer).length, 0, 'no late bytes after retirement');
    expectNoSubmission(f);
    await f.select(f.name);
    await record(f, 'fresh'); await expectBuffer(f, 'fresh'); await waitRetired(f);
    assert.equal(original.sent.filter(Buffer.isBuffer).length, 0, 'fresh input never replays on retired socket');
    expectNoSubmission(f);
  });
});

nativeTest('ACK-v2 same-A reattachment keeps its retained original socket independently bound', async () => {
  await withNativeEditor(async f => {
    const original = f.sockets.find(s => new URL(s.url).pathname === `/ws/${f.name}`)!;
    await f.page.evaluate(({name, created}) => {
      const entry = active.inputAcks.get(`${name}\0${created}`);
      if (!entry) throw Error('missing original actor');
      (window as any).originalActor = entry.input;
    }, {name: f.name, created: f.created});
    await record(f, 'late', {beforeResult: async () => {
      await f.page.evaluate(name => active.attach(name), f.name);
      await f.page.waitForFunction(({name, created}) => active.conn?.terminal?.isBound(name, created) &&
        !active.conn.v2AwaitingCapability, {name: f.name, created: f.created});
      assert.equal(await f.page.evaluate(({name, created}) => {
        const old = (window as any).originalActor;
        return [...active.inputAcks].some(([key, entry]) =>
          key.startsWith(`${name}\0${created}\0`) && entry.input === old) &&
          active.inputAck !== old && !!old.retainedConnection;
      }, {name: f.name, created: f.created}), true);
    }});
    await expectBuffer(f, 'late'); await waitRetired(f);
    assert.equal(original.sent.filter(Buffer.isBuffer).length, 1, 'late receipt and input remain on original socket');
    const replacement = f.sockets.filter(s => new URL(s.url).pathname === `/ws/${f.name}`).at(-1)!;
    assert.notEqual(original, replacement);
    assert.equal(replacement.sent.filter(Buffer.isBuffer).length, 0);
    expectNoSubmission(f);
  });
});

nativeTest('AC-11: native deletion and fresh dictation without Discard', async () => {
  await withNativeEditor(async f => {
    await record(f, 'bonjour A'); await expectBuffer(f, 'bonjour A'); await waitRetired(f);
    const firstRequest = f.uploads[0]!.requestId;
    await manualKey(f, 'Backspace'); await expectBuffer(f, 'bonjour ');
    await manualKey(f, 'Control+u'); await expectBuffer(f, '');
    expectNoSubmission(f); expectDirtyWithoutClean(f, pasteSocket(f));
    await record(f, 'suite A'); await expectBuffer(f, 'suite A'); await waitRetired(f);
    assert.equal(f.uploads.length, 2); assert.notEqual(f.uploads[1]!.requestId, firstRequest);
    expectDirtyWithoutClean(f, pasteSocket(f)); expectNoSubmission(f);
    // Native text/cursor is a test-only private file, never a browser draft oracle.
    await manualKey(f, 'Control+u'); await typeNative(f, 'preexisting suffix');
    for (let i = 0; i < ' suffix'.length; i++) await manualKey(f, 'ArrowLeft');
    await record(f, '+spoken');
    await expectBuffer(f, 'preexisting+spoken suffix'); await waitRetired(f);
    assert.equal(f.snapshot().cursor, 'preexisting+spoken'.length);
    expectDirtyWithoutClean(f, pasteSocket(f)); expectNoSubmission(f);
    assert.equal(f.uploads.length, 3);
    assert.deepEqual(f.settlements.map(s => s.outcome), ['inserted', 'inserted', 'inserted']);
    assert.equal(await f.page.locator('dialog[open]').count(), 0);
    assert.equal(await f.page.locator('#compose-text').inputValue(), '');
    const wire = Buffer.concat(f.binary()).toString();
    assert.equal(wire.split('\x1b[200~').length - 1, 3);
    assert.equal(wire.split('\x1b[201~').length - 1, 3);
  });
});

nativeTest('ACK-v2 composer paste and Enter after A→B→A use the resumed actor and its receipts', async () => {
  await withNativeEditor(async f => {
    const b = await f.addEditor('native-B');
    await f.settleInitialAttach(f.name);
    await typeNative(f, 'own '); await expectBuffer(f, 'own ');
    const original = f.sockets.find(s => new URL(s.url).pathname === `/ws/${f.name}`)!;
    const oldFrames = await observedInputBaseline(f, original, 'own ');
    await f.select(b.name);
    await f.select(f.name);
    const current = f.sockets.filter(s => new URL(s.url).pathname === `/ws/${f.name}`).at(-1)!;
    assert.notEqual(current, original);
    assert.ok(new URL(current.url).searchParams.has('input_ack'), 'the reopened socket negotiates native ACK');
    const capability = current.received.filter(v => typeof v === 'string')
      .map(v => JSON.parse(v as string)).find(v => v.t === 'input_capability');
    assert.equal(capability?.version, 2);
    await f.page.evaluate(() => openCompose());
    await f.page.locator('#compose-text').fill('compose');
    await f.page.locator('#compose-send').click();
    await f.wait('native composer submission after two ACKs', () => f.submissions().length === 1);
    assert.deepEqual(f.submissions().map(s => s.text), ['own compose']);
    await f.wait('two native ACK receipts', () => current.received.filter(v =>
      typeof v === 'string' && JSON.parse(v).t === 'input_ack').length === 2);
    const ack = current.received.filter(v => typeof v === 'string')
      .map(v => JSON.parse(v as string)).filter(v => v.t === 'input_ack');
    assert.ok(ack.every(v => v.version === 2 && v.input_ack === true &&
      v.slot === capability.slot && v.generation === capability.generation));
    assert.deepEqual(current.sent.filter(Buffer.isBuffer).map(v => v.subarray(4).toString()),
      ['\x1b[200~compose\x1b[201~', '\r']);
    assert.equal(original.sent.filter(Buffer.isBuffer).length, oldFrames,
      'composer cannot redirect the new recording onto the old socket');
  });
});

nativeTest('ACK-v2 auto-send composer result survives A→B→A on its original actor', async () => {
  await withNativeEditor(async f => {
    const b = await f.addEditor('native-B');
    const original = f.sockets.find(s => new URL(s.url).pathname === `/ws/${f.name}`)!;
    assert.ok(new URL(original.url).searchParams.has('input_ack'));
    await f.page.evaluate(() => openCompose());
    const optIn = f.page.locator('#dictation-auto-send');
    await optIn.uncheck();
    await optIn.check();
    assert.equal(await f.page.evaluate(() => dictation.autoSend), true, 'explicit opt-in precedes recording');
    await f.page.evaluate(({name, created}) => {
      const entry = active.inputAcks.get(`${name}\0${created}`);
      if (!entry) throw Error('missing original actor');
      (window as any).composerOriginal = {input: entry.input,
        lease: active.inputLease, connection: active.conn};
    }, {name: f.name, created: f.created});
    const mic = f.page.locator('#compose-mic');
    await mic.focus(); await f.page.keyboard.down('Space');
    await f.page.waitForFunction(() => composeDictationSession()?.state === 'recording');
    await f.page.waitForTimeout(350);
    await f.page.keyboard.up('Space');
    await f.wait('held synthetic composer upload', () => f.upstream.calls === 1 && f.upstream.pending.length === 1);
    assert.equal(f.uploads[0]?.session, f.name);
    assert.equal(f.uploads[0]?.created, f.created);
    await f.select(b.name);
    await f.select(f.name);
    const replacement = f.sockets.filter(s => new URL(s.url).pathname === `/ws/${f.name}`).at(-1)!;
    assert.notEqual(replacement, original, 'A acquired a new live socket');
    assert.deepEqual(await f.page.evaluate(({name, created}) => {
      const old = (window as any).composerOriginal;
      const retained = [...active.inputAcks].find(([key, entry]) =>
        key.startsWith(`${name}\0${created}\0`) && entry.input === old.input)?.[1];
      return {actor: retained?.input === old.input, lease: retained?.lease === old.lease,
        socket: old.input.retainedConnection === old.connection && old.connection.terminal.isOpen(),
        newActor: active.inputAck !== old.input};
    }, {name: f.name, created: f.created}), {actor: true, lease: true, socket: true, newActor: true},
    'original A actor and lease remain on its live socket, separate from reopened A');
    const response = f.upstream.pending.shift()!;
    response.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify({text: 'auto line'}));
    await f.wait('one submitted line from the held composer recording', () => f.submissions().length === 1);
    assert.deepEqual(f.submissions().map(s => s.text), ['auto line']);
    await f.wait('two original native ACK receipts', () => original.received.filter(value =>
      typeof value === 'string' && JSON.parse(value).t === 'input_ack').length === 2);
    const capability = original.received.filter(value => typeof value === 'string')
      .map(value => JSON.parse(value as string)).find(value => value.t === 'input_capability');
    const receipts = original.received.filter(value => typeof value === 'string')
      .map(value => JSON.parse(value as string)).filter(value => value.t === 'input_ack');
    assert.equal(capability?.version, 2);
    assert.ok(receipts.every(value => value.version === 2 && value.input_ack === true &&
      value.slot === capability.slot && value.generation === capability.generation));
    const frames = original.sent.filter(Buffer.isBuffer);
    assert.deepEqual(frames.map(frame => frame.subarray(4).toString()),
      ['\x1b[200~auto line\x1b[201~', '\r'], 'only the original A socket carries the paste and Enter');
    assert.equal(frames[1]!.readUInt32BE(0), frames[0]!.readUInt32BE(0) + 1);
    assert.equal(replacement.sent.filter(Buffer.isBuffer).length, 0, 'new A actor receives no replay or redirect');
    assert.equal(f.sockets.filter(s => new URL(s.url).pathname === `/ws/${b.name}`)
      .flatMap(s => s.sent.filter(Buffer.isBuffer)).length, 0, 'B actor receives no composer input');
    await f.wait('one server settlement', () => f.settlements.length === 1);
    assert.deepEqual(f.settlements.map(value => value.outcome), ['submitted']);
    await f.wait('original A socket retired after the composer result', () => original.isClosed());
    assert.equal(await f.page.evaluate(() => (window as any).composerOriginal.input.retainedConnection), null);
  });
});

nativeTest('ACK-v2 held composer result does not auto-send after a human draft edit', async () => {
  await withNativeEditor(async f => {
    const b = await f.addEditor('native-B');
    const original = f.sockets.find(s => new URL(s.url).pathname === `/ws/${f.name}`)!;
    await f.page.evaluate(() => { (window as any).composerEditedActor = active.inputAck; });
    await f.page.evaluate(() => openCompose());
    const optIn = f.page.locator('#dictation-auto-send');
    await optIn.uncheck(); await optIn.check();
    const mic = f.page.locator('#compose-mic');
    await mic.focus(); await f.page.keyboard.down('Space');
    await f.page.waitForFunction(() => composeDictationSession()?.state === 'recording');
    await f.page.waitForTimeout(350);
    await f.page.keyboard.up('Space');
    await f.wait('held composer result before human edit', () => f.upstream.pending.length === 1);
    await f.select(b.name); await f.select(f.name);
    await f.page.locator('#compose-text').fill('human edit');
    f.upstream.pending.shift()!.writeHead(200, {'Content-Type': 'application/json'})
      .end(JSON.stringify({text: 'must not submit'}));
    await f.page.waitForFunction(() => {
      const s = composeDictationSession();
      return s?.state === 'recovery' && s.message === 'draftChanged';
    });
    assert.equal(await f.page.locator('#compose-text').inputValue(), 'human edit');
    assert.deepEqual(await f.page.evaluate(() => {
      const s = composeDictationSession();
      return {text: s.text, result: s.transcript, released: s.channel === null &&
        (window as any).composerEditedActor.retainedConnection === null};
    }), {text: 'human edit', result: 'must not submit', released: true},
    'draft recovery keeps both texts but releases its original ACK route');
    await f.wait('edited draft releases the original socket', () => original.isClosed());
    assert.deepEqual(f.submissions(), []);
    assert.equal(original.sent.filter(Buffer.isBuffer).length, 0);
    assert.equal(f.sockets.filter(s => new URL(s.url).pathname === `/ws/${f.name}` && s !== original)
      .flatMap(s => s.sent.filter(Buffer.isBuffer)).length, 0);
    assert.equal(f.sockets.filter(s => new URL(s.url).pathname === `/ws/${b.name}`)
      .flatMap(s => s.sent.filter(Buffer.isBuffer)).length, 0);
  });
});

nativeTest('native fixture drains pending inventory routes before disposing the request context', async () => {
  let pending: Promise<void> | undefined, failure: unknown, completed = false;
  let startDrain!: () => void;
  const draining = new Promise<void>(resolve => {startDrain = resolve;});
  await withNativeEditor(async f => {
    await f.page.route('**/api/sessions?teardown=1', route => {
      pending = (async () => {
        await draining;
        const response = await route.fetch();
        await route.fulfill({response}); completed = true;
      })().catch(error => {failure = error;});
      return pending;
    });
    await f.page.evaluate(() => {void fetch('/api/sessions?teardown=1').catch(() => {});});
    await f.wait('inventory route is still active at fixture teardown', () => !!pending);
    assert.equal(completed, false);
  }, {onRouteDrainStart: () => {
    assert.ok(pending, 'route is pending when fixture teardown starts');
    assert.equal(completed, false);
    startDrain();
  }});
  await pending;
  assert.equal(failure, undefined); assert.equal(completed, true);
});

nativeTest('native fixture rejects a failed upstream bind and leaves the existing listener intact', async () => {
  const occupied = createServer();
  await new Promise<void>(resolve => occupied.listen(0, '127.0.0.1', resolve));
  try {
    const port = (occupied.address() as {port: number}).port;
    await assert.rejects(withNativeEditor(async () => {
      assert.fail('fixture must fail before starting the native editor');
    }, {upstreamPort: port}), {code: 'EADDRINUSE'});
    assert.equal(occupied.listening, true);
  } finally {
    await new Promise<void>((resolve, reject) => occupied.close(error => error ? reject(error) : resolve()));
  }
});
