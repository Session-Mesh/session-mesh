// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The attachment menu: what it offers on a phone and on a computer, the attributes of each file
// input, a chosen file reaching the session, and the webcam and microphone flows (Chromium's fake
// devices): preview first, nothing uploaded before "Send", every track stopped afterwards.
// Replaces tests/browser/test_attachments.py. Needs a Chromium (MESH_CHROMIUM=<path>) and the native
// PTY host (MESH_PTYHOST_CMD); skipped without a Chromium (MESH_REQUIRE_BROWSER=1 makes the absence a
// failure).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {after, before, describe, test} from 'node:test';
import {chromium, type Browser, type Page, type Request} from 'playwright-core';
import {TerminalMesh} from './terminal-browser-lib.ts';
import {chromiumLaunchOptions, BROWSER_LOCALE} from './helpers/browser-launch.ts';
import {DESKTOP_WIDE, PHONE, plainShell, ui, uniqueName} from './browser-fixtures/batch1-terminal.ts';

const CHROMIUM = process.env.MESH_CHROMIUM ?? '';
const skip = !process.env.MESH_CHROMIUM && !process.env.MESH_REQUIRE_BROWSER ? 'MESH_CHROMIUM not set' : false;

// Script-scope bindings of static/app.js.
// The socket of a terminal handle (static/app.js, local adapter diagnostics).
declare const localTerminalSockets: WeakMap<object, any>;
declare const active: any;
declare const touch: unknown;
declare global {
  // eslint-disable-next-line no-var
  var __streams: MediaStream[];
  // eslint-disable-next-line no-var
  var __uploadResults: {status: number; payload: {path?: string; error?: string}}[];
}

const FAKE_MEDIA = ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'];
const MENU_ITEMS = '#attach-menu [role=menuitem]';
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const EBML_MAGIC = Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);   // a webm (matroska) file starts with it

// every stream the page opens, to check afterwards that its tracks ended
const trackSpy = (): void => {
  window.__streams = [];
  const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  navigator.mediaDevices.getUserMedia = async c => { const s = await real(c); window.__streams.push(s); return s; };
};
const tracksEnded = () => window.__streams.every(s => s.getTracks().every(t => t.readyState === 'ended'));
const uploadResponseSpy = (): void => {
  window.__uploadResults = [];
  const originalFetch = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const response = await originalFetch(input, init);
    const url = input instanceof Request ? input.url : String(input);
    if (new URL(url, location.href).pathname === '/api/upload') {
      response.clone().text().then(text => {
        let payload;
        try { payload = JSON.parse(text); } catch { payload = {error: text}; }
        window.__uploadResults.push({status: response.status, payload});
      }).catch(error => window.__uploadResults.push({status: response.status, payload: {error: String(error)}}));
    }
    return response;
  };
};

const mesh = new TerminalMesh(plainShell());
let plain!: Browser;
let media!: Browser;
const uploadDir = (): string => path.join(mesh.home, '.cache', 'session-mesh', 'uploads');

type Tab = {page: Page; uploads: Request[]};

/** A page signed in to the mesh and showing a fresh session, its pane open. `spy`: record every media stream. */
async function openMesh(browser: Browser, phone: boolean, spy = false): Promise<Tab> {
  const name = uniqueName('att');
  await mesh.newShell(name);
  const context = await browser.newContext({locale: BROWSER_LOCALE, viewport: phone ? PHONE : DESKTOP_WIDE,
    hasTouch: phone, isMobile: phone});
  await context.addInitScript(uploadResponseSpy);
  if (spy) await context.addInitScript(trackSpy);
  const page = await context.newPage();
  const uploads: Request[] = [];
  page.on('request', request => { if (request.url().includes('/api/upload')) uploads.push(request); });
  await page.goto(`${mesh.base}/login?token=${encodeURIComponent(mesh.token())}`);
  await page.goto(`${mesh.base}/`);
  // The sidebar is drawn on the frame after a listing is applied: wait for the drawn row.
  const row = `#list .item[data-id="${name}"]:not(.todo .item, .pin-row .item)`;
  await page.waitForFunction(selector => document.querySelector(selector) !== null, row, {timeout: 10000});
  if (phone) await page.evaluate(selector => (document.querySelector(selector) as HTMLElement).click(), row);
  else await page.click(row);
  await page.waitForFunction(() => localTerminalSockets.get(active?.conn?.terminal)?.readyState === 1, undefined, {timeout: 10000});
  return {page, uploads};
}

/** Open the attachment dialog. On a failed tap, the original error is rethrown with synthetic UI geometry
 * attached (never terminal contents, credentials or request data). */
export async function openMenu(page: Pick<Page, 'tap' | 'evaluate' | 'click' | 'getByRole' | 'waitForSelector'>, phone: boolean): Promise<void> {
  if (phone) {
    try {
      // The optional key-strip state read may itself fail on a closing page.
      // Let the actual tap report its failure, as with the diagnostic read.
      if (await page.evaluate(() => document.querySelector('#line-keys')?.getAttribute('aria-expanded') === 'false').catch(() => false))
        await page.tap('#line-keys');
      await page.tap('#keys [data-k="file"]');
    } catch (error) {
      try {
        const state = await page.evaluate(() => ({
          touch, hoverNone: matchMedia('(hover: none)').matches,
          keysHidden: (document.querySelector('#keys') as HTMLElement).hidden,
          keysDisplay: getComputedStyle(document.querySelector('#keys')!).display,
          bodyClasses: document.body.className,
          connected: localTerminalSockets.get(active?.conn?.terminal)?.readyState,
          viewport: [innerWidth, innerHeight]}));
        (error as {notes?: string[]}).notes = [`Phone attachment state: ${JSON.stringify(state)}`];
      } catch (diagnostic) {
        (error as {notes?: string[]}).notes = [`Phone attachment state unavailable: ${(diagnostic as Error).name}`];
      }
      throw error;
    }
  } else {
    await page.click('.pane.active [data-act="more"]');
    await page.getByRole('menuitem', {name: ui('paneActions.action.file')}).click();
  }
  await page.waitForSelector('#dlg-attach[open]');
}

const labels = (page: Page): Promise<string[]> => page.$$eval(MENU_ITEMS, els => els.map(e => (e as HTMLElement).dataset.attach!));
const attributes = (page: Page, selector: string) => page.$eval(selector, e => ({
  accept: e.getAttribute('accept'), capture: e.getAttribute('capture'), multiple: (e as HTMLInputElement).multiple}));

const glob = (pattern: string): RegExp => new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);

/** The path the completed upload response published, not its early directory entry. */
export async function storedUpload(page: Pick<Page, 'evaluate' | 'waitForTimeout'>, pattern: string, root = uploadDir()):
  Promise<{name: string; path: string; body: Buffer}> {
  for (let attempt = 0; attempt < 100; attempt++) {
    for (const result of await page.evaluate(() => window.__uploadResults)) {
      if (result.status !== 200) throw new Error(`upload failed with HTTP ${result.status}: ${JSON.stringify(result.payload)}`);
      const file = result.payload.path!;
      if (glob(pattern).test(path.basename(file))) {
        assert.ok(!path.relative(root, file).startsWith('..'), `${file} is outside ${root}`);
        return {name: path.basename(file), path: file, body: fs.readFileSync(file)};
      }
    }
    await page.waitForTimeout(100);
  }
  throw new Error(`no completed upload response for ${pattern}`);
}

async function shot(page: Page, name: string): Promise<void> {
  if (process.env.ATTACH_SHOTS) await page.screenshot({path: path.join(process.env.ATTACH_SHOTS, `${name}.png`)});
}

describe('the attachment menu in real Chromium', {skip}, () => {
  before(async () => {
    await mesh.start();
    plain = await chromium.launch(chromiumLaunchOptions(CHROMIUM, ['--no-sandbox', '--mute-audio']));
    // fake camera and microphone, auto-accepting the permission prompt: only the tests that need them
    media = await chromium.launch(chromiumLaunchOptions(CHROMIUM, ['--no-sandbox', ...FAKE_MEDIA, '--mute-audio']));
  });
  after(async () => {
    await plain?.close();
    await media?.close();
    await mesh.stop();
  });

  const scenario = (browser: () => Browser, phone: boolean, spy: boolean, body: (tab: Tab) => Promise<void>) => async (): Promise<void> => {
    const tab = await openMesh(browser(), phone, spy);
    try { await body(tab); } finally { await tab.page.context().close(); }
  };
  const desktop = (body: (tab: Tab) => Promise<void>) => scenario(() => plain, false, false, body);
  const phoneTab = (body: (tab: Tab) => Promise<void>) => scenario(() => plain, true, false, body);
  const mediaDesktop = (body: (tab: Tab) => Promise<void>) => scenario(() => media, false, true, body);

  for (const closedPage of [false, true]) {
    test(`phone menu diagnostics preserve the original failure (closed page: ${closedPage})`, async () => {
      const failure = new Error('synthetic invisible attachment button');
      let reads = 0;
      const tab = {
        tap: async (selector: string) => {
          assert.equal(selector, '#keys [data-k="file"]');
          throw failure;
        },
        evaluate: async () => {
          if (closedPage) throw new TypeError('synthetic closed page');
          return ++reads === 1 ? false : {touch: true, keysHidden: true};
        },
      };
      await assert.rejects(openMenu(tab as unknown as Page, true), (error: Error & {notes?: string[]}) => {
        assert.equal(error, failure);
        const expected = closedPage ? 'state unavailable: TypeError' : '"keysHidden":true';
        assert.ok(error.notes![0]!.includes(expected), error.notes![0]);
        return true;
      });
    });
  }

  test('a stored upload waits for the response even when the final name exists empty', async () => {
    const root = fs.mkdtempSync(path.join(mesh.scratch, 'uploads-'));
    const file = path.join(root, '2026-10-08', 'gallery-pick.txt');
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, '');   // the server creates its final name before writing
    const results: {status: number; payload: {path: string}}[] = [];
    let waits = 0;
    const tab = {
      evaluate: async () => results,
      waitForTimeout: async () => {
        waits += 1;
        fs.writeFileSync(file, 'hello attachment');
        results.push({status: 200, payload: {path: file}});
      },
    };
    const stored = await storedUpload(tab as unknown as Page, 'gallery-pick*.txt', root);
    assert.deepEqual([stored.name, stored.body.toString()], ['gallery-pick.txt', 'hello attachment']);
    assert.equal(waits, 1);
  });

  test('the phone menu offers camera, gallery, file and microphone', phoneTab(async ({page}) => {
    await openMenu(page, true);
    assert.deepEqual(await labels(page), ['camera', 'gallery', 'file', 'mic']);
    assert.equal(await page.innerText(`${MENU_ITEMS}[data-attach=camera]`), ui('attach.camera'));
    assert.equal(await page.innerText(`${MENU_ITEMS}[data-attach=gallery]`), ui('attach.gallery'));
  }));

  test('the desktop menu offers file, webcam and microphone', desktop(async ({page}) => {
    await openMenu(page, false);
    assert.deepEqual(await labels(page), ['file', 'webcam', 'mic']);
  }));

  test('each file input carries its accept and capture', desktop(async ({page}) => {
    assert.deepEqual(await attributes(page, '#camera-input'), {accept: 'image/*', capture: 'environment', multiple: false});
    assert.deepEqual(await attributes(page, '#gallery-input'), {accept: 'image/*,video/*', capture: null, multiple: true});
    assert.deepEqual(await attributes(page, '#file-input'), {accept: null, capture: null, multiple: true});
  }));

  test('capture options are hidden without media devices', desktop(async ({page}) => {
    await page.evaluate(() => Object.defineProperty(navigator, 'mediaDevices', {value: undefined, configurable: true}));
    await openMenu(page, false);
    assert.deepEqual(await labels(page), ['file']);
  }));

  test('the microphone is hidden without MediaRecorder', desktop(async ({page}) => {
    await page.evaluate(() => { (window as any).MediaRecorder = undefined; });
    await openMenu(page, false);
    assert.deepEqual(await labels(page), ['file', 'webcam']);
  }));

  for (const [phone, item] of [[false, 'file'], [true, 'camera'], [true, 'gallery']] as const) {
    test(`a chosen file is uploaded and its path typed into the session (${phone ? 'phone' : 'desktop'} ${item})`,
      scenario(() => plain, phone, false, async ({page}) => {
        await openMenu(page, phone);
        const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.click(`${MENU_ITEMS}[data-attach=${item}]`)]);
        assert.ok(!await page.evaluate(() => (document.getElementById('dlg-attach') as HTMLDialogElement).open));   // the system picker took over
        const picked = path.join(fs.mkdtempSync(path.join(mesh.scratch, 'pick-')), `${item}-pick.txt`);
        fs.writeFileSync(picked, 'hello attachment');
        await chooser.setFiles(picked);
        const stored = await storedUpload(page, `${item}-pick*.txt`);
        assert.ok(stored.name.startsWith(`${item}-pick`) && stored.body.toString() === 'hello attachment');
        // the path is long: the terminal wraps it, so look at the rows joined
        await page.waitForFunction(p => {
          const b = active.term.buffer.active;
          let t = '';
          for (let i = 0; i < b.length; i++) t += b.getLine(i).translateToString(true);
          return t.includes(p);
        }, stored.path, {timeout: 10000});
      }));
  }

  test('a webcam capture previews, then uploads a PNG and stops the camera', mediaDesktop(async ({page, uploads}) => {
    await openMenu(page, false);
    await shot(page, 'desktop-menu');
    await page.click(`${MENU_ITEMS}[data-attach=webcam]`);
    await page.waitForFunction(() => (document.querySelector('#cap-video') as HTMLVideoElement).videoWidth > 0, undefined, {timeout: 10000});
    await page.waitForSelector(`#cap-main:has-text('${ui('capture.take')}')`);
    await shot(page, 'desktop-webcam-preview');
    assert.equal(await page.evaluate(() => window.__streams.length), 1);
    assert.ok(!await page.evaluate(tracksEnded));   // the camera is on while previewing
    await page.click('#cap-main');
    await page.waitForSelector('#cap-image:not([hidden])');
    await shot(page, 'desktop-webcam-review');
    assert.ok(await page.evaluate(tracksEnded));   // off as soon as the picture is taken
    assert.deepEqual(uploads, []);   // nothing is uploaded before "Send"
    await page.click('#cap-send');
    await page.waitForFunction(() => (document.getElementById('dlg-attach') as HTMLDialogElement).open === false);
    const stored = await storedUpload(page, 'webcam-*.png');
    assert.ok(stored.name.startsWith('webcam-') && stored.name.endsWith('.png'));
    assert.ok(stored.body.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC) && stored.body.length > 1000);
  }));

  test('a webcam cancel uploads nothing and stops the camera', mediaDesktop(async ({page, uploads}) => {
    await openMenu(page, false);
    await page.click(`${MENU_ITEMS}[data-attach=webcam]`);
    await page.waitForFunction(() => (document.querySelector('#cap-video') as HTMLVideoElement).videoWidth > 0, undefined, {timeout: 10000});
    assert.ok(!await page.evaluate(tracksEnded));
    await page.click('#cap-cancel');
    await page.waitForFunction(tracksEnded);
    assert.equal(await page.evaluate(() => (document.querySelector('#cap-video') as HTMLVideoElement).srcObject), null);
    await page.waitForTimeout(500);
    assert.deepEqual(uploads, []);
  }));

  test('Escape closes the dialog and stops the camera', mediaDesktop(async ({page, uploads}) => {
    await openMenu(page, false);
    await page.click(`${MENU_ITEMS}[data-attach=webcam]`);
    await page.waitForFunction(() => (document.querySelector('#cap-video') as HTMLVideoElement).videoWidth > 0, undefined, {timeout: 10000});
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => (document.getElementById('dlg-attach') as HTMLDialogElement).open === false);
    await page.waitForFunction(tracksEnded);
    assert.deepEqual(uploads, []);
  }));

  test('the microphone listens only after "Record", shows a state and uploads a webm', mediaDesktop(async ({page, uploads}) => {
    await openMenu(page, false);
    await page.click(`${MENU_ITEMS}[data-attach=mic]`);
    await page.waitForSelector(`#cap-main:has-text('${ui('capture.record')}')`);
    assert.equal(await page.evaluate(() => window.__streams.length), 0);   // nothing is captured before the click
    await page.click('#cap-main');
    await page.waitForSelector('#cap-rec:not([hidden])');
    assert.ok((await page.innerText('#cap-status')).includes(ui('capture.recording', {minutes: 5})));
    assert.ok(!await page.evaluate(tracksEnded));
    await shot(page, 'desktop-mic-recording');
    await page.waitForFunction(() => document.querySelector('#cap-time')!.textContent !== '0:00', undefined, {timeout: 5000});
    await page.click(`#cap-main:has-text('${ui('capture.stop')}')`);
    await page.waitForSelector('#cap-audio:not([hidden])');
    assert.ok(await page.evaluate(tracksEnded));   // the microphone is released when the recording ends
    assert.deepEqual(uploads, []);
    await shot(page, 'desktop-mic-review');
    await page.click('#cap-send');
    const stored = await storedUpload(page, 'mic-*');
    assert.ok(stored.name.startsWith('mic-') && /\.(webm|ogg)$/.test(stored.name));
    assert.ok(stored.body.subarray(0, EBML_MAGIC.length).equals(EBML_MAGIC) && stored.body.length > 100);
  }));

  test('a microphone cancel while recording uploads nothing and releases it', mediaDesktop(async ({page, uploads}) => {
    await openMenu(page, false);
    await page.click(`${MENU_ITEMS}[data-attach=mic]`);
    await page.click(`#cap-main:has-text('${ui('capture.record')}')`);
    await page.waitForSelector('#cap-rec:not([hidden])');
    await page.click('#cap-cancel');
    await page.waitForFunction(tracksEnded);
    await page.waitForTimeout(500);
    assert.deepEqual(uploads, []);
    await openMenu(page, false);   // and the dialog opens fresh, on the menu
    assert.deepEqual(await labels(page), ['file', 'webcam', 'mic']);
  }));

  test('a denied camera says so instead of failing', desktop(async ({page, uploads}) => {
    // plain Chromium: no fake device, no auto-accept
    await page.evaluate(() => { navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException('no', 'NotAllowedError')); });
    await openMenu(page, false);
    await page.click(`${MENU_ITEMS}[data-attach=webcam]`);
    await page.waitForFunction(() => document.querySelector('#cap-status')!.textContent!.includes('NotAllowedError'));
    assert.deepEqual(uploads, []);
  }));

  test('the dialog fits a phone screen', scenario(() => media, true, true, async ({page}) => {
    await openMenu(page, true);
    await shot(page, 'phone-menu');
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.click(`${MENU_ITEMS}[data-attach=mic]`);
    await page.click(`#cap-main:has-text('${ui('capture.record')}')`);
    await page.waitForSelector('#cap-rec:not([hidden])');
    await shot(page, 'phone-mic-recording');
    const box = await page.evaluate(() => {
      const r = document.getElementById('dlg-attach')!.getBoundingClientRect();
      return [r.left, r.right];
    });
    assert.ok(0 <= box[0]! && box[1]! <= 390);
  }));
});
