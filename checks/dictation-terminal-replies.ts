// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import {test, harness, open, closeCompose, select, record, ready, typeNative, wire, observeOutput} from './dictation-browser-fixture.ts';
import {waitFor} from '../tests/ptyhost-wire-lib.ts';

// The socket of a terminal handle (static/app.js, local adapter diagnostics).
declare const localTerminalSockets: WeakMap<object, any>;
declare const active: any, dictation: any;

for (const [name, prefix, body, visible] of [
  ['printable output', [...Buffer.from('RETIRED-A-TEXT')], [...Buffer.from('visible')], 'visible'],
  ['CSI prefix', [27, 91, 54], [110], 'n'],
  ['whole query', [27, 91, 54, 110], [...Buffer.from('visible')], 'visible'],
  ['UTF8 prefix', [194], [155, 54, 110], '6n'],
] as const) test(`retired real queued A ${name} cannot mutate B parser/decoder admission`, async () => {
  await harness(async (page, _api, sockets, writes) => {
    await page.evaluate(([argument0]) => {localTerminalSockets.get(active.conn.terminal).dispatchEvent(new MessageEvent('message',{data:new Uint8Array(argument0).buffer}));active.show('B');setActive(active);}, [prefix]);
    await page.waitForFunction(() => active.id === 'B' && active.conn?.terminal?.isOpen());
    await observeOutput(page, 'bPackets', 'unB');
    sockets.get('B')![0]!.send(Buffer.from(body)); await page.waitForFunction(() => (window as any).bPackets === 1);
    await page.evaluate(() => (new Promise(resolve=>active.term.write("",resolve)))); await page.waitForTimeout(50);
    assert.deepEqual(wire(writes, 'B:0'), [], 'retired queued bytes cannot create a query completed by ordinary B output');
    assert.equal(await page.evaluate(() => (active.term.buffer.active.getLine(0).translateToString(true))), visible);
    sockets.get('B')![0]!.send(Buffer.from('\x1b[6n'));
    for (let i = 0; !wire(writes, 'B:0').length && i < 200; i++) await page.waitForTimeout(10);
    assert.equal(wire(writes, 'B:0').length, 1); assert.match(wire(writes, 'B:0')[0]!, /^\x1b\[\d+;\d+R$/);
    assert.equal(await page.evaluate(() => (active.inputLease.dirty)), false);
    await page.evaluate(() => (window.unB()));
  });
});

test('a real asynchronous old parse continuation cannot resume into replacement B', async () => {
  await harness(async (page, _api, sockets, writes) => {
    await page.evaluate(() => {active.term._core._inputHandler._parser.registerCsiHandler({final:'z'},()=>new Promise(resolve=>window.resumeOld=()=>resolve(true)));
      localTerminalSockets.get(active.conn.terminal).dispatchEvent(new MessageEvent('message',{data:new TextEncoder().encode('\x1b[z\x1b[6').buffer}));});
    await page.waitForFunction(() => typeof (window as any).resumeOld === 'function' && active.term._core._inputHandler._parseStack.paused);
    // The old parser continuation is deliberately paused until B has received n;
    // waiting for the new replay to finish parsing here would deadlock the test.
    await select(page, 'B', false);
    await observeOutput(page, 'bPackets', 'unB');
    sockets.get('B')![0]!.send(Buffer.from('n')); await page.waitForFunction(() => (window as any).bPackets === 1);
    await page.evaluate(() => {window.resumeOld();});
    await page.evaluate(() => (new Promise(resolve=>active.term.write("",resolve)))); await page.waitForTimeout(50);
    assert.deepEqual(wire(writes, 'B:0'), [], 'old async continuation cannot leave a CSI prefix for B');
    assert.equal(await page.evaluate(() => (active.term.buffer.active.getLine(0).translateToString(true))), 'n');
    await page.evaluate(() => (new Promise(resolve=>active.term.write("LOCAL",resolve))));
    assert.equal(await page.evaluate(() => (active.term.buffer.active.getLine(0).translateToString(true))), 'nLOCAL');
    await page.evaluate(() => (window.resumeOld=null));
    sockets.get('B')![0]!.send(Buffer.from('\x1b[z\x1b[6n'));
    await page.waitForFunction(() => typeof (window as any).resumeOld === 'function' && active.term._core._inputHandler._parseStack.paused);
    await page.evaluate(() => (window.resumeOld()));
    for (let i = 0; !wire(writes, 'B:0').length && i < 200; i++) await page.waitForTimeout(10);
    assert.equal(wire(writes, 'B:0').length, 1);
  });
});

for (const [prefix, body] of [[[27, 91, 54], [110]], [[194], [155, 54, 110]]] as const) test(`already parsed A state ${JSON.stringify(prefix)} is retired at the binding boundary`, async () => {
  await harness(async (page, _api, sockets, writes) => {
    await page.evaluate(([argument0]) => {localTerminalSockets.get(active.conn.terminal).dispatchEvent(new MessageEvent('message',{data:new Uint8Array(argument0).buffer}));}, [prefix]);
    await page.evaluate(() => (new Promise(resolve=>active.term.write("",resolve))));
    await select(page, 'B');
    await observeOutput(page, 'bPackets', 'unB');
    sockets.get('B')![0]!.send(Buffer.from(body)); await page.waitForFunction(() => (window as any).bPackets === 1);
    await page.evaluate(() => (new Promise(resolve=>active.term.write("",resolve)))); await page.waitForTimeout(50);
    assert.deepEqual(wire(writes, 'B:0'), [], 'completed old parser/decoder state cannot cross connection generations');
  });
});

test('real xterm DSR replies reach the original terminal without human dirty state or revision', async () => {
  await harness(async (page, _api, sockets, writes) => {
    await open(page); const before = await page.evaluate(() => (({reason:dictation.reason(composeDictationSession()),revision:active.inputLease.revision}))) as {reason: string; revision: number};
    sockets.get('A')![0]!.send(Buffer.from('\x1b[6n'));
    for (let i = 0; !wire(writes, 'A:0').length && i < 200; i++) await page.waitForTimeout(10);
    assert.ok(wire(writes, 'A:0').includes('\x1b[1;1R'), 'the real terminal reply must still be sent');
    assert.equal(await page.evaluate(() => (active.inputLease.dirty)), false, 'protocol is not human input');
    assert.equal(await page.evaluate(() => (active.inputLease.revision)), before.revision);
    assert.equal(await page.evaluate(() => (dictation.reason(composeDictationSession()))), before.reason);
  });
});

test('an old queued query cannot route a protocol reply into a replacement B connection', async () => {
  await harness(async (page, _api, sockets, writes) => {
    await page.evaluate(() => {const write=active.term.write.bind(active.term);let hold=true;
      active.term.write=(data,done)=>{if(hold && data instanceof Uint8Array){hold=false;window.oldOutput=()=>write(data,done);}else write(data,done);};});
    sockets.get('A')![0]!.send(Buffer.from('\x1b[6n'));
    await page.waitForFunction(() => typeof (window as any).oldOutput === 'function'); await select(page, 'B');
    await page.evaluate(() => (window.oldOutput())); await page.waitForTimeout(100);
    assert.deepEqual(wire(writes, 'B:0'), [], 'old output has no authority on B');
    assert.equal(await page.evaluate(() => (active.inputLease.dirty)), false);
  });
});

test('protocol replies preserve an existing human dirty bit and input revision', async () => {
  await harness(async (page, _api, sockets, writes) => {
    await typeNative(page, 'human prefix'); const revision = await page.evaluate(() => (active.inputLease.revision));
    sockets.get('A')![0]!.send(Buffer.from('\x1b[6n'));
    await waitFor('cursor-position reply on the dirty input connection', 5000,
      () => wire(writes, 'A:0').includes('\x1b[1;1R'));
    assert.equal(await page.evaluate(() => (active.inputLease.dirty)), true);
    assert.equal(await page.evaluate(() => (active.inputLease.revision)), revision);
  });
});

test('a genuine DSR reply during voice preflight is not foreign human input', async () => {
  await harness(async (page, api, sockets, writes) => {
    await record(page); await ready(page, api); api.holdRead(); await page.locator('#compose-send').click();
    for (let i = 0; !api.readHeld && i < 200; i++) await page.waitForTimeout(10);
    assert.equal(api.readHeld, true); sockets.get('A')![0]!.send(Buffer.from('\x1b[6n'));
    for (let i = 0; !wire(writes, 'A:0').length && i < 200; i++) await page.waitForTimeout(10);
    assert.deepEqual(wire(writes, 'A:0'), ['\x1b[1;1R']);
    api.releaseRead(); await page.waitForFunction(() => dictation.session('A', 1).state === 'idle' || (dictation.session('A', 1).state === 'recovery' && !dictation.session('A', 1).outcome));
    assert.equal(await page.evaluate(() => (dictation.session("A",1).state)), 'idle');
    assert.deepEqual(wire(writes, 'A:0'), ['\x1b[1;1R', 'alpha\rbeta', '\r']);
    assert.equal(api.jobs[0]!.outcome, 'submitted');
  });
});

test('visible terminal focus reports keep their legitimate connection without becoming human draft input', async () => {
  await harness(async (page, _api, sockets, writes) => {
    sockets.get('A')![0]!.send(Buffer.from('\x1b[?1004h'));
    for (let i = 0; !wire(writes, 'A:0').length && i < 200; i++) await page.waitForTimeout(10);
    await page.locator('.pane.active .xterm-helper-textarea').evaluate(e => (e as HTMLElement).focus());
    await page.waitForTimeout(50); assert.equal(wire(writes, 'A:0').at(-1), '\x1b[I');
    await open(page); await page.waitForTimeout(50); assert.equal(wire(writes, 'A:0').at(-1), '\x1b[O');
    assert.equal(await page.evaluate(() => (active.inputLease.dirty)), false);
    assert.equal(await page.evaluate(() => (dictation.reason(composeDictationSession()))), '');
  });
});

for (const origin of ['keyboard', 'paste', 'composition']) test(`${origin} still uses native H/scope, even if its bytes look like a reply`, async () => {
  await harness(async (page, _api, _sockets, writes) => {
    const before = await page.evaluate(() => (active.inputLease.revision)) as number;
    if (origin === 'keyboard') await typeNative(page, 'human');
    if (origin === 'paste') await page.evaluate(() => (active.term.paste("\x1b[1;1R")));
    if (origin === 'composition') {
      await page.locator('.pane.active .xterm-helper-textarea').evaluate(e => (e as HTMLElement).focus());
      await page.keyboard.insertText('écrit');
    }
    assert.equal(await page.evaluate(() => (active.inputLease.dirty)), true);
    assert.equal((await page.evaluate(() => (active.inputLease.revision)) as number) > before, true);
    assert.ok(wire(writes, 'A:0').join('').length);
    await open(page); assert.notEqual(await page.evaluate(() => (dictation.reason(composeDictationSession()))), '');
    await closeCompose(page);
  });
});
