// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// OSC 52 in the real interface: a program in the pane that sets the clipboard with the escape sequence
// reaches the clipboard once the pane has the focus (and after a click in it); nothing is written
// by an unfocused pane, with copy on select off, for a query, a primary-selection target or invalid data; a query is
// never answered and no sequence reaches the screen. The first test has a shell print the sequence.
// Needs MESH_CHROMIUM and MESH_PTYHOST_CMD (skipped without the browser).
import assert from 'node:assert/strict';
import {after, afterEach, before, describe, test} from 'node:test';
import type {Page} from 'playwright-core';
import {type PaneView, TerminalMesh, skip} from './terminal-browser-lib.ts';

declare const active: PaneView & {
  conn: {replaying?: boolean; draining?: boolean} | null;
  osc52NoticeAt?: number | null;
  term: {write(data: string, done: () => void): void; onData(listener: (data: string) => void): void; reset(): void; textarea: HTMLTextAreaElement; focus(): void; blur(): void};
};
declare const store: {set(key: string, value: unknown): void};
declare const $: (selector: string) => HTMLElement;
declare global {
  // eslint-disable-next-line no-var
  var __written: string[];
  // eslint-disable-next-line no-var
  var __reads: number;
  // eslint-disable-next-line no-var
  var __frames: string[];
}

/** Everything the page's sockets send, text or binary, as text, in window.__frames. */
function recordFrames(): void {
  window.__frames = [];
  const send = WebSocket.prototype.send;
  WebSocket.prototype.send = function (data) {
    window.__frames.push(typeof data === 'string' ? data : new TextDecoder().decode(data as ArrayBuffer));
    return send.call(this, data);
  };
}

const b64 = (text: string) => Buffer.from(text, 'utf8').toString('base64');
const PERMISSIONS = ['clipboard-read', 'clipboard-write'];

describe('OSC 52 clipboard writes', {skip}, () => {
  const mesh = new TerminalMesh();
  const pages: Page[] = [];
  before(() => mesh.start());
  after(() => mesh.stop());
  afterEach(async () => { for (const page of pages.splice(0)) await page.context().close(); });

  async function open(name: string, init?: () => void): Promise<Page> {
    await mesh.newShell(name);
    const page = await mesh.openPage(name, {width: 1280, height: 800}, init, undefined, {permissions: PERMISSIONS});
    pages.push(page);
    return page;
  }

  /** The page's clipboard writes are recorded (and still reach the real clipboard); its reads are counted. */
  async function record(page: Page): Promise<void> {
    await page.evaluate(() => {
      window.__written = [];
      window.__reads = 0;
      const real = navigator.clipboard;
      const writeText = real.writeText.bind(real), readText = real.readText.bind(real);
      Object.defineProperty(navigator, 'clipboard', {configurable: true, value: {
        writeText: (text: string) => { window.__written.push(text); return writeText(text); },
        readText: () => { window.__reads += 1; return readText(); },
      }});
    });
  }

  const focusPane = async (page: Page) => {
    await page.locator('.xterm-screen').click();
    await page.waitForFunction(() => document.activeElement === active.term.textarea);
  };
  const emit = (page: Page, sequence: string) => page.evaluate(
    (data) => new Promise<void>(done => active.term.write(data, done)), sequence);
  const written = (page: Page) => page.evaluate(() => window.__written.slice());

  test('a shell program\'s OSC 52 lands in the real clipboard once the pane has the focus', async () => {
    const page = await open('shell');
    await record(page);
    await focusPane(page);
    await page.keyboard.type(`printf '\\033]52;c;${b64('from the program é')}\\a'`);
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => window.__written.length > 0);
    assert.deepEqual(await written(page), ['from the program é']);
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'from the program é');
  });

  test('the sequence never reaches the screen, whatever it holds', async () => {
    const page = await open('screen');
    await record(page);
    await focusPane(page);
    await emit(page, `\x1b]52;c;${b64('ok')}\x07\x1b]52;c;?\x07\x1b]52;p;${b64('no')}\x07\x1b]52;c;!!!\x1b\\after`);
    const rows = await page.evaluate(() => {
      const buffer = active.term.buffer.active;
      return Array.from({length: buffer.length}, (_, y) => buffer.getLine(y)?.translateToString(true) ?? '').join('\n');
    });
    assert.match(rows, /after/);
    assert.doesNotMatch(rows, /52;|YQ|\?/);
  });

  test('a query is ignored: nothing is read and no byte is sent back to the program', async () => {
    const page = await open('query', recordFrames);
    await record(page);
    await focusPane(page);
    // what the terminal itself emits towards the program, besides the page's own socket frames
    await page.evaluate(() => { window.__frames.length = 0; active.term.onData(data => window.__frames.push(data)); });
    // a positive control: a terminal query that xterm does answer (device status report) is sent back,
    // so a missing reply to the OSC 52 query means something
    await emit(page, '\x1b]52;c;?\x07\x1b]52;;?\x07');
    await emit(page, '\x1b[5n');
    await page.waitForFunction(() => window.__frames.some(frame => frame.includes('\x1b[0n')));
    await page.waitForTimeout(300);
    assert.equal(await page.evaluate(() => window.__reads), 0);
    assert.deepEqual(await written(page), []);
    const frames = await page.evaluate(() => window.__frames.slice());
    assert.deepEqual(frames.filter(frame => !frame.includes('\x1b[0n')).filter(frame => /52|\x1b\]/.test(frame)), []);
    const replies = frames.join('');
    assert.equal(replies.indexOf('\x1b]'), -1, 'no OSC reply');
  });

  test('a write that arrives while the connection replays or drains writes nothing', async () => {
    const page = await open('replay');
    await record(page);
    await focusPane(page);
    for (const flag of ['replaying', 'draining'] as const) {
      await page.evaluate((name) => { active.conn![name] = true; }, flag);
      await emit(page, `\x1b]52;c;${b64('stale ' + flag)}\x07`);
      await page.evaluate((name) => { active.conn![name] = false; }, flag);
    }
    await page.waitForTimeout(300);
    assert.deepEqual(await written(page), [], 'replayed output never sets the clipboard');
    await emit(page, `\x1b]52;c;${b64('live')}\x07`);
    await page.waitForFunction(() => window.__written.length > 0);
    assert.deepEqual(await written(page), ['live'], 'the same sequence live is honoured');
  });

  test('an honoured write shows a notice with its length; a second one within a second is dropped', async () => {
    const page = await open('notice');
    await record(page);
    await focusPane(page);
    await emit(page, `\x1b]52;c;${b64('héllo 🙂')}\x07`);
    await page.waitForFunction(() => !$('#flash').hidden);
    assert.equal(await page.evaluate(() => $('#flash').textContent), 'Clipboard set by the program (7 characters)');
    await emit(page, `\x1b]52;c;${b64('second')}\x07`);
    await page.waitForTimeout(200);
    assert.deepEqual(await written(page), ['héllo 🙂'], 'dropped: less than a second after the first');
    await page.waitForTimeout(1000);
    await page.evaluate(() => { $('#flash').hidden = true; });
    await emit(page, `\x1b]52;c;${b64('third')}\x07`);
    await page.waitForFunction(() => window.__written.length > 1);
    assert.deepEqual(await written(page), ['héllo 🙂', 'third']);
    await page.waitForTimeout(200);
    assert.equal(await page.evaluate(() => $('#flash').hidden), true, 'the notice is rate limited too');
    await page.evaluate(() => { active.osc52NoticeAt = 0; });
    await page.waitForTimeout(1100);
    await emit(page, `\x1b]52;c;${b64('fourth')}\x07`);
    await page.waitForFunction(() => !$('#flash').hidden);
  });

  test('wrong targets, invalid data and an oversize payload write nothing', async () => {
    const page = await open('refused');
    await record(page);
    await focusPane(page);
    const huge = Buffer.alloc(256 * 1024 + 1, 0x61).toString('base64');
    await emit(page, [`p;${b64('x')}`, `s;${b64('x')}`, '0;' + b64('x'), 'c;@@@', `c;${Buffer.from([0xff]).toString('base64')}`, `c;${huge}`, 'c;']
      .map(data => `\x1b]52;${data}\x07`).join(''));
    await page.waitForTimeout(300);
    assert.deepEqual(await written(page), []);
  });

  test('a pane without the focus writes nothing', async () => {
    const page = await open('unfocused');
    await record(page);
    await focusPane(page);
    await page.evaluate(() => active.term.textarea.blur());
    await emit(page, `\x1b]52;c;${b64('x')}\x07`);
    await page.waitForTimeout(300);
    assert.deepEqual(await written(page), []);
  });

  test('copy on select turned off: nothing is written', async () => {
    const page = await open('off');
    await record(page);
    await focusPane(page);
    await page.evaluate(() => store.set('copyOnSelect', false));
    await emit(page, `\x1b]52;c;${b64('x')}\x07`);
    await page.waitForTimeout(300);
    assert.deepEqual(await written(page), []);
  });

  test('a write the browser refuses shows the notice with the Shift hint', async () => {
    const page = await open('refusal');
    await focusPane(page);
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', {configurable: true, value: {
        writeText: async () => { throw new DOMException('Clipboard write is not allowed.', 'NotAllowedError'); },
        readText: async () => '',
      }});
      document.execCommand = () => false;
    });
    await emit(page, `\x1b]52;c;${b64('x')}\x07`);
    await page.waitForFunction(() => !$('#flash').hidden);
    assert.match(await page.evaluate(() => $('#flash').textContent ?? ''), /hold Shift to select with the mesh/i);
  });

  test('the legacy copy does not send a focus-out and focus-in pair to a program that asked for focus reports', async () => {
    const page = await open('focusreports');
    await page.evaluate(recordFrames);
    await emit(page, '\x1b[?1004h');
    await focusPane(page);
    await page.waitForTimeout(300);
    await page.evaluate(() => { window.__frames.length = 0; });
    const copied = await page.evaluate(() => (active as unknown as {legacyCopy(text: string): boolean}).legacyCopy('x'));
    await page.waitForFunction(() => document.activeElement === active.term.textarea);
    await page.waitForTimeout(300);
    const frames = await page.evaluate(() => window.__frames.join(''));
    assert.ok(copied === true || copied === false);
    assert.ok(!frames.includes('\x1b[O') && !frames.includes('\x1b[I'), JSON.stringify(frames));
  });
});
