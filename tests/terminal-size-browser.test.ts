// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The terminal's size policy in a real browser: the redraw control forces a real size change (the
// program sees SIGWINCH twice, the shrunk size then the real one), and the page the owner is using
// takes the size (focus, visibility, a new socket) without an automatic refit repeating a size it
// already sent. Replaces tests/browser/test_terminal_size.py. Needs a Chromium (MESH_CHROMIUM=<path>)
// and the native PTY host (MESH_PTYHOST_CMD); skipped without a Chromium (MESH_REQUIRE_BROWSER=1
// makes the absence a failure).
import assert from 'node:assert/strict';
import {after, before, describe, test} from 'node:test';
import type {Page} from 'playwright-core';
import {TerminalMesh, recordControlMessages} from './terminal-browser-lib.ts';
import {attach} from './ptyhost-wire-lib.ts';
import {DESKTOP, plainShell, ui, uniqueName} from './browser-fixtures/batch1-terminal.ts';

const skip = !process.env.MESH_CHROMIUM && !process.env.MESH_REQUIRE_BROWSER ? 'MESH_CHROMIUM not set' : false;

// Script-scope bindings of static/app.js.
// The socket of a terminal handle (static/app.js, local adapter diagnostics).
declare const localTerminalSockets: WeakMap<object, any>;
declare const active: any;
declare const data: any;
declare const inventoryPoller: {stop(): void} | null;
declare function refresh(): Promise<void>;
declare const Pane: any;
declare const find: (id: string) => unknown;
declare const rowAuthoritative: (session: unknown) => boolean;
declare const backendAccountCapabilityRead: AbortController | null;
declare const inventoryPoller: {stop(): void};
declare const paneMenuActions: (pane: unknown) => {id: string}[];
declare global {
  // eslint-disable-next-line no-var
  var __sent: {t: string; rows?: number; cols?: number}[];
  // eslint-disable-next-line no-var
  var __input: string[];
}

// a program that prints the pty size on every SIGWINCH, in the foreground; it prints WATCHING once its
// handler is set (the typed command reads WATCH"+"ING, so only the output matches). Node, not a bash
// trap: under load, bash 5.3's WINCH trap now and then missed one or both signals of a pair (CI, and
// 1 local run in 12). process.stdout is made first, so that its own SIGWINCH listener has read the new size
// when this one prints it. One line: a multi-line command makes some shells echo continuation prompts ("> ")
// before the output.
const WATCH = `exec ${JSON.stringify(process.execPath)} -e 'const out = process.stdout; `
  + 'process.on("SIGWINCH", () => console.log("W:" + out.rows + " " + out.columns)); '
  + 'console.log("WATCH" + "ING"); setInterval(() => {}, 1000)\'';

const mesh = new TerminalMesh(plainShell());
const contexts: Page[] = [];

/** A page with one shell session open in its pane; every resize message it sends is in window.__sent.
 * `settled`: wait for the automatic redraw after the attach, so a test starts from a quiet wire. */
async function terminal(viewport = DESKTOP, settled = true): Promise<{page: Page; name: string}> {
  const name = uniqueName('sz');
  await mesh.newShell(name);
  const page = await mesh.signIn(viewport, recordControlMessages);
  contexts.push(page);
  await page.click(`#list .item[data-id="${name}"]:not(.todo .item, .pin-row .item)`);
  await page.waitForFunction(() => localTerminalSockets.get(active?.conn?.terminal)?.readyState === 1, undefined, {timeout: 10000});
  if (settled) {
    // the automatic redraw's pair (shrunk size, then the real one) has gone out; the size alone is sent
    // twice on open (the socket, then the focus), so a count of messages is not enough
    await page.waitForFunction(() => {
      const r = window.__sent.filter(m => m.t === 'r'), rows = active.term.rows;
      const i = r.findIndex(m => m.rows === rows - 1);
      return i >= 0 && r.slice(i + 1).some(m => m.rows === rows);
    }, undefined, {timeout: 10000});
  }
  return {page, name};
}

const screen = (page: Page): Promise<string> => page.evaluate(() => {
  const b = active.term.buffer.active;
  const out: string[] = [];
  for (let i = 0; i < b.length; i++) out.push(b.getLine(i).translateToString(true));
  return out.join('\n');
});

/** Run the SIGWINCH printer in the session and wait until its trap is set. */
async function watchWinch(page: Page): Promise<void> {
  await page.evaluate(command => active.send(`${command}\r`), WATCH);
  for (let i = 0; i < 200; i++) {
    if ((await screen(page)).split('\n').includes('WATCHING')) return;
    await page.waitForTimeout(50);
  }
  throw new Error(`the SIGWINCH printer did not start: ${await screen(page)}`);
}

/** The SIGWINCH lines the program printed, once there are `count` of them (or time is up). */
async function winches(page: Page, count: number, seconds = 4): Promise<string[]> {
  let lines: string[] = [];
  for (let i = 0; i < Math.floor(seconds / 0.05); i++) {
    lines = (await screen(page)).split('\n').filter(line => line.startsWith('W:'));
    if (lines.length >= count) break;
    await page.waitForTimeout(50);
  }
  return lines;
}

const size = (page: Page): Promise<[number, number]> => page.evaluate(() => [active.term.rows, active.term.cols] as [number, number]);
const resizes = (page: Page) => page.evaluate(() => window.__sent.filter(m => m.t === 'r'));
const sentLength = (page: Page, atLeast: number) => page.waitForFunction(n => window.__sent.length >= n, atLeast);
/** The session row is an observed fact, not a provisional one: only then does the sidebar menu offer every entry. */
const waitAuthoritative = (page: Page, name: string) =>
  page.waitForFunction(name => rowAuthoritative(find(name)), name, {timeout: 20000});
const entry = (label: string): string => `.ctx-menu [role=menuitem]:has-text("${label}")`;

async function redrawFromPaneMenu(page: Page): Promise<void> {
  await page.click('.pane.active [data-act="more"]');
  await page.getByRole('menuitem', {name: ui('paneActions.action.redraw')}).click();
}

/** What one redraw sends: the shrunk size, then the real one. */
const pair = (rows: number, cols: number) => [{t: 'r', rows: rows - 1, cols}, {t: 'r', rows, cols}];

describe('the terminal size policy in real Chromium', {skip}, () => {
  before(() => mesh.start());
  after(() => mesh.stop());

  const scenario = (body: () => Promise<void>) => async (): Promise<void> => {
    try { await body(); } finally { for (const page of contexts.splice(0)) await page.context().close(); }
  };

  test('opening the pane menu does not resize the running terminal', scenario(async () => {
    const {page} = await terminal();
    await watchWinch(page);
    const originalSize = await size(page);
    await page.evaluate(() => { window.__sent.length = 0; });
    await page.click('.pane.active [data-act="more"]');
    assert.ok(await page.getByRole('menuitem', {name: ui('paneActions.action.redraw')}).isVisible());
    await page.waitForTimeout(150);   // allow any ResizeObserver notification to reach the PTY
    assert.deepEqual(await size(page), originalSize);
    assert.deepEqual(await resizes(page), []);
    assert.deepEqual(await winches(page, 0, 0.2), []);
    await page.getByRole('menuitem', {name: ui('paneActions.action.file')}).press('Escape');
    await page.waitForTimeout(150);
    assert.deepEqual(await size(page), originalSize);
    assert.ok(await page.evaluate(() => document.activeElement === active.el.querySelector('[data-act=more]')));
    assert.deepEqual(await resizes(page), []);
    // The header was built in a detached template document: this also proves the outside listener
    // belongs to the adopted, live document.
    await page.click('.pane.active [data-act="more"]');
    await page.mouse.click(2, 2);
    assert.ok(await page.evaluate(() => active.el.querySelector('[role=menu]').hidden));
    assert.ok(await page.evaluate(() => document.activeElement !== active.el.querySelector('[role=menu] button')));
    assert.deepEqual(await resizes(page), []);
    await page.click('.pane.active [data-act="more"]');
    await page.getByRole('menuitem', {name: ui('paneActions.action.file')}).click();
    assert.ok(await page.evaluate(() => active.el.querySelector('[role=menu]').hidden));
    assert.ok(await page.evaluate(() => !active.el.querySelector('[role=menu]').contains(document.activeElement)));
    assert.deepEqual(await resizes(page), []);
  }));

  test('the redraw button gives the program two real size changes', scenario(async () => {
    const {page} = await terminal();
    await watchWinch(page);
    const [rows, cols] = await size(page);
    assert.deepEqual(await winches(page, 0), []);
    await redrawFromPaneMenu(page);
    const got = await winches(page, 2);
    const sent = await resizes(page);
    // what went out, what came back
    assert.deepEqual(got, [`W:${rows - 1} ${cols}`, `W:${rows} ${cols}`], JSON.stringify([sent, await screen(page)]));
    assert.deepEqual(await size(page), [rows, cols]);   // the browser's own terminal never moved
  }));

  test('the sidebar menu redraws the session', scenario(async () => {
    const {page, name} = await terminal();
    await watchWinch(page);
    const [rows, cols] = await size(page);
    await waitAuthoritative(page, name);
    await page.click(`#list .item[data-id="${name}"]`, {button: 'right'});
    await page.click(entry(ui('menu.redraw')));
    assert.deepEqual(await winches(page, 2), [`W:${rows - 1} ${cols}`, `W:${rows} ${cols}`]);
  }));

  test('terminal mode recovery is explicit, local and preserves the screen', scenario(async () => {
    // A broken TUI may leave mouse/focus reports enabled. Recovery is a context-menu action that changes
    // xterm locally. It must not send bytes to the shell or erase the terminal contents: a legitimate live
    // TUI keeps its modes until the person asks for recovery.
    const {page, name} = await terminal();
    // X10 (DECSET ?9) is older but still supported by xterm; it replaces any-event mouse mode.
    // First open the real menu, which moves focus away from xterm. Then install a local marker and modes;
    // this avoids the live shell repainting its prompt on focus-out before the preservation assertion.
    await waitAuthoritative(page, name);
    await page.click(`#list .item[data-id="${name}"]`, {button: 'right'});
    await page.evaluate(() => new Promise<void>(resolve => {
      active.term.write('MODE-RECOVERY-MARKER\x1b[?1003h\x1b[?1004h\x1b[?9h', resolve);
    }));
    await page.waitForFunction(() => active.term.modes.mouseTrackingMode === 'x10' && active.term.modes.sendFocusMode);
    await page.evaluate(() => {
      (window as any).__terminalRecoveryInput = [];
      active.sendRaw = (bytes: Uint8Array) => (window as any).__terminalRecoveryInput.push([...bytes]);
    });
    assert.ok((await screen(page)).includes('MODE-RECOVERY-MARKER'));

    await page.click(entry(ui('menu.resetModes')));
    await page.waitForFunction(() => active.term.modes.mouseTrackingMode === 'none' && !active.term.modes.sendFocusMode);

    assert.deepEqual(await page.evaluate(() => (window as any).__terminalRecoveryInput), []);
    assert.ok((await screen(page)).includes('MODE-RECOVERY-MARKER'));
    assert.ok((await page.locator('#flash').textContent())!.toLowerCase().includes(ui('terminal.modesReset').toLowerCase()));
  }));

  test('redraw goes through the ordinary resize message', scenario(async () => {
    const {page} = await terminal();
    const [rows, cols] = await size(page);
    await page.evaluate(() => { window.__sent.length = 0; });
    await redrawFromPaneMenu(page);
    await sentLength(page, 2);
    assert.deepEqual(await page.evaluate(() => window.__sent), [{t: 'r', rows: rows - 1, cols}, {t: 'r', rows, cols}]);
  }));

  test('the redraw button is only for a mesh terminal', scenario(async () => {
    const {page} = await terminal();
    assert.ok(await page.evaluate(() => paneMenuActions(active).some(action => action.id === 'redraw')));
    const absent = await page.evaluate(() => {
      const p = new Pane(); p.id = 'none'; p.header();
      return !paneMenuActions(p).some(action => action.id === 'redraw');
    });
    assert.ok(absent);
  }));

  test('the Codex raw scrollback enable is explicit and never sent to a shell', scenario(async () => {
    // `/raw on` explicitly enables Codex's raw-output mode. A normal Mesh terminal must not receive it:
    // this is an agent-specific recovery action for an already-open Codex session, not a terminal escape
    // sequence the browser may emit on its own.
    const {page, name} = await terminal();
    // Keep the real shell inventory from replacing the synthetic foreground
    // agent between opening the menu and clicking its command.
    await page.evaluate(() => inventoryPoller.stop());
    const rawAvailable = () => page.evaluate(() => paneMenuActions(active).some(action => action.id === 'raw'));
    assert.ok(!await rawAvailable());

    await page.evaluate(name => {
      // The live shell inventory would overwrite the simulated Codex state during the menu click.
      inventoryPoller?.stop();
      const session = data.mesh.find((s: {id: string}) => s.id === name);
      // Launch provenance survives after Codex exits, when this is again a shell. It must not authorize an
      // agent-only command.
      session.known_agent = 'codex';
      session.agent = null;
      active.header();
      (window as any).__rawScrollCommand = [];
      active.send = (value: string) => (window as any).__rawScrollCommand.push(value);
    }, name);
    assert.ok(!await rawAvailable());
    await page.evaluate(() => active.enableCodexRawScrollback());
    assert.deepEqual(await page.evaluate(() => (window as any).__rawScrollCommand), []);

    await page.evaluate(name => {
      data.mesh.find((s: {id: string}) => s.id === name).agent = {type: 'codex', foreground: false};
      active.header();
    }, name);
    assert.ok(!await rawAvailable());
    await page.evaluate(() => active.enableCodexRawScrollback());
    assert.deepEqual(await page.evaluate(() => (window as any).__rawScrollCommand), []);

    await page.evaluate(name => {
      data.mesh.find((s: {id: string}) => s.id === name).agent.foreground = true;
      active.header();
    }, name);
    assert.ok(await rawAvailable());
    await page.evaluate(() => refresh());
    assert.ok(await rawAvailable());
    await page.locator('.pane.active [data-act="more"]').click();
    await page.getByRole('menuitem', {name: ui('paneActions.action.raw')}).click();
    assert.deepEqual(await page.evaluate(() => (window as any).__rawScrollCommand), ['/raw on\r']);
    assert.ok((await page.locator('#flash').textContent())!.toLowerCase().includes(ui('terminal.codexRawRequested').toLowerCase()));
  }));

  test('a new socket sends the size', scenario(async () => {
    const {page} = await terminal();
    const [rows, cols] = await size(page);
    assert.ok((await page.evaluate(() => window.__sent)).some(m => m.t === 'r' && m.rows === rows && m.cols === cols));
    await page.evaluate(() => { window.__sent.length = 0; localTerminalSockets.get(active.conn.terminal).close(); });   // the pane reconnects by itself
    await page.waitForFunction(() => window.__sent.some(message => message.t === 'r'), undefined, {timeout: 10000});
    assert.deepEqual((await resizes(page))[0], {t: 'r', rows, cols});
  }));

  test('focusing the terminal sends the size again', scenario(async () => {
    const {page} = await terminal();
    const [rows, cols] = await size(page);
    await page.evaluate(() => { (document.activeElement as HTMLElement).blur(); window.__sent.length = 0; });
    await page.evaluate(() => active.term.focus());
    await sentLength(page, 1);
    assert.deepEqual((await page.evaluate(() => window.__sent)).at(-1), {t: 'r', rows, cols});
  }));

  test('the page becoming visible sends the size', scenario(async () => {
    const {page} = await terminal();
    const [rows, cols] = await size(page);
    await page.evaluate(() => {
      window.__sent.length = 0;
      Object.defineProperty(document, 'visibilityState', {value: 'hidden', configurable: true});
      document.dispatchEvent(new Event('visibilitychange'));
    });
    assert.deepEqual(await page.evaluate(() => window.__sent), []);   // going hidden says nothing
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', {value: 'visible', configurable: true});
      document.dispatchEvent(new Event('visibilitychange'));
    });
    assert.deepEqual(await page.evaluate(() => window.__sent), [{t: 'r', rows, cols}]);
  }));

  test('an automatic refit does not repeat a size already sent', scenario(async () => {
    const {page} = await terminal();
    await page.waitForTimeout(300);
    await page.evaluate(() => { window.__sent.length = 0; });
    await page.evaluate(() => { for (let i = 0; i < 5; i++) active.refit(); });
    assert.deepEqual(await page.evaluate(() => window.__sent), []);
    await page.setViewportSize({width: 700, height: 420});   // a real change is still sent
    await sentLength(page, 1);
    await page.waitForTimeout(300);
    const sent = await page.evaluate(() => window.__sent);
    const [rows, cols] = await size(page);
    assert.deepEqual(sent.at(-1), {t: 'r', rows, cols});
    // never the same size twice in a row
    sent.slice(1).forEach((message, index) => assert.notDeepEqual(sent[index], message));
  }));

  // ---- the automatic redraw after an attach

  test('attaching redraws once with the two-size pair', scenario(async () => {
    const {page} = await terminal(DESKTOP, false);
    await page.waitForFunction(() => window.__sent.filter(message => message.t === 'r').length >= 3, undefined, {timeout: 10000});
    await page.waitForTimeout(600);   // a second pair would have started by now
    // Read the pane size only now: while the replay is parsed, the terminal holds the replay geometry.
    const [rows, cols] = await size(page);
    assert.deepEqual(await resizes(page), [{t: 'r', rows, cols}, ...pair(rows, cols)]);
  }));

  test('a reconnect redraws once per attach', scenario(async () => {
    const {page} = await terminal();
    const [rows, cols] = await size(page);
    await page.evaluate(() => { window.__sent.length = 0; localTerminalSockets.get(active.conn.terminal).close(); });   // the pane reconnects by itself
    await page.waitForFunction(() => window.__sent.filter(message => message.t === 'r').length >= 3, undefined, {timeout: 10000});
    await page.waitForTimeout(600);
    assert.deepEqual(await resizes(page), [{t: 'r', rows, cols}, ...pair(rows, cols)]);
  }));

  test('a socket closed before the replay settles does not redraw', scenario(async () => {
    const {page} = await terminal(DESKTOP, false);
    await page.evaluate(() => active.detach());
    await page.evaluate(() => { window.__sent.length = 0; });
    await page.waitForTimeout(600);
    assert.deepEqual(await page.evaluate(() => window.__sent), []);
  }));

  test('the program sees the automatic redraw as two real size changes', scenario(async () => {
    const {page, name} = await terminal();
    await watchWinch(page);
    // Let the first attach's redraw reach the program before taking the baseline. Its output is
    // replayed after reload, so count those lines and assert only the next attach's signals.
    await page.waitForTimeout(600);
    const previous = await winches(page, 0);
    let release!: () => void;
    let intercepted!: () => void;
    const released = new Promise<void>(resolve => { release = resolve; });
    const socketIntercepted = new Promise<void>(resolve => { intercepted = resolve; });
    // Hold the new socket until the reloaded pane has finished fitting. A reload can briefly fit
    // the terminal at a different height; the automatic redraw must use the settled geometry.
    await page.context().routeWebSocket(new RegExp(`/ws/${name}\\?`), ws => {
      intercepted();
      void released.then(() => {
        const upstream = ws.connectToServer();
        upstream.onMessage(message => ws.send(message));
        ws.onMessage(message => upstream.send(message));
      });
    });
    await page.reload();
    await page.waitForFunction(name => data?.mesh?.some((s: {id: string}) => s.id === name), name, {timeout: 10000});
    await page.click(`#list .item[data-id="${name}"]:not(.todo .item, .pin-row .item)`);
    let rows: number, cols: number;
    try {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([socketIntercepted, new Promise<never>((_resolve, reject) => {
          timeout = setTimeout(() => reject(new Error('the reloaded terminal socket did not open')), 10000);
        })]);
      } finally { if (timeout) clearTimeout(timeout); }
      await page.waitForFunction(() => active?.term?.rows > 0, undefined, {timeout: 10000});
      // Startup account discovery can add a toolbar entry and wrap the bar.
      // Its response must be applied before measuring the expected pane size.
      await page.waitForFunction(() => backendAccountCapabilityRead === null,
        undefined, {timeout: 10000});
      [rows, cols] = await size(page);
      let stable = 0;
      for (let i = 0; i < 40 && stable < 300; i++) {
        await page.waitForTimeout(50);
        const current = await size(page);
        if (current[0] === rows && current[1] === cols) stable += 50;
        else { [rows, cols] = current; stable = 0; }
      }
      assert.ok(stable >= 300, 'the reloaded terminal geometry did not settle');
    } finally { release(); }
    await page.waitForFunction(() => localTerminalSockets.get(active?.conn?.terminal)?.readyState === 1,
      undefined, {timeout: 10000});
    const observed = await winches(page, previous.length + 2);
    assert.deepEqual(observed.slice(previous.length), [`W:${rows - 1} ${cols}`, `W:${rows} ${cols}`]);
    await page.waitForTimeout(600);
    assert.equal((await winches(page, 0)).length, previous.length + 2);   // once, not in a loop
  }));

  test('the redraw button still works after the automatic one', scenario(async () => {
    const {page} = await terminal();
    await page.evaluate(() => { window.__sent.length = 0; });
    const [rows, cols] = await size(page);
    await redrawFromPaneMenu(page);
    await sentLength(page, 2);
    await page.waitForTimeout(400);
    assert.deepEqual(await page.evaluate(() => window.__sent), pair(rows, cols));
  }));

  // Every binary frame the page sends (keyboard input and terminal replies), as latin-1 text.
  const recordInput = (): void => {
    window.__input = [];
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function (data) {
      if (typeof data !== 'string') {
        const bytes = data instanceof ArrayBuffer ? new Uint8Array(data)
          : new Uint8Array((data as ArrayBufferView).buffer, (data as ArrayBufferView).byteOffset, (data as ArrayBufferView).byteLength);
        window.__input.push(String.fromCharCode(...bytes));
      }
      return send.call(this, data);
    };
  };
  const bufferHasRow = (text: string) => (page: Page) => page.waitForFunction(text => {
    const b = active.term.buffer.active;
    for (let i = 0; i < b.length; i++) if (b.getLine(i).translateToString(true) === text) return true;
    return false;
  }, text, {timeout: 10000});

  test('the replayed output gets no terminal replies', scenario(async () => {
    // A device-attributes (ESC [ c) or cursor-position (ESC [ 6 n) query in the replayed output was
    // answered again at every (re)connection: `1;2c` or `;1R` fragments landed at the prompt.
    const name = uniqueName('queries');
    const response = await fetch(`${mesh.base}/api/new`, {method: 'POST',
      body: JSON.stringify({preset: 'custom', cwd: mesh.home, name,
        command: "printf '\\033[c\\033[6n'; printf 'QUE''RIED\\n'"}),
      headers: {Authorization: `Bearer ${mesh.token()}`, 'Content-Type': 'application/json'}});
    assert.equal(response.status, 200, await response.text());
    const reader = await attach(mesh.socketPath, name);   // nobody answers while the queries run
    try {
      const deadline = Date.now() + 15000;
      while (!reader.output().includes('QUERIED')) {
        assert.ok(Date.now() < deadline, `the program did not print: ${reader.output()}`);
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    } finally { reader.close(); }
    const page = await mesh.signIn(DESKTOP, recordInput);
    contexts.push(page);
    await page.click(`#list .item[data-id="${name}"]:not(.todo .item, .pin-row .item)`);
    for (let attempt = 0; attempt < 2; attempt++) {   // the first attach, then a reconnection
      await page.waitForFunction(() => localTerminalSockets.get(active?.conn?.terminal)?.readyState === 1, undefined, {timeout: 10000});
      await bufferHasRow('QUERIED')(page);
      await page.waitForTimeout(500);
      const sent = await page.evaluate(() => window.__input);
      assert.deepEqual(sent.filter(s => s.includes('\x1b[')), [], JSON.stringify(sent));
      await page.evaluate(() => localTerminalSockets.get(active.conn.terminal).close());
      await page.waitForFunction(() => localTerminalSockets.get(active?.conn?.terminal)?.readyState !== 1, undefined, {timeout: 10000});
    }
    // live input still reaches the program
    await page.waitForFunction(() => localTerminalSockets.get(active?.conn?.terminal)?.readyState === 1, undefined, {timeout: 10000});
    await page.waitForTimeout(500);
    await page.evaluate(() => active.send("printf 'LI''VE\\n'\r"));
    await bufferHasRow('LIVE')(page);
  }));

  // the left session's queries, written before the switch, reach xterm's parser only afterwards
  const LEFT_QUERIES = '\x1b[>c\x1b[6n\x1b[6n';
  const LEFT_OUTPUT_LATE: Record<string, (page: Page, next: string) => Promise<unknown>> = {
    // an asynchronous handler holds xterm's parser before them until the next socket is open
    parser: (page, next) => page.evaluate(([queries, next]) => {
      active.term.parser.registerOscHandler(7777, () => new Promise(resume => { (window as any).__resume = resume; }));
      active.term.write(`\x1b]7777;hold\x07${queries}`);
      (document.querySelector(`#list .item[data-id="${next}"]`) as HTMLElement).click();
    }, [LEFT_QUERIES, next] as const),
    // output held for a finger on the terminal, flushed by the hold timer once the next attach has
    // drained xterm but before its socket opens, and parsed late (a busy xterm): the same asynchronous
    // handler holds the parser
    'touch-hold': (page, next) => page.evaluate(async ([queries, next]) => {
      const pane = active;
      pane.term.parser.registerOscHandler(7777, () => new Promise(resume => { (window as any).__resume = resume; }));
      pane.holdOutput();
      pane.output(new TextEncoder().encode(`\x1b]7777;hold\x07${queries}`));
      (document.querySelector(`#list .item[data-id="${next}"]`) as HTMLElement).click();
      await new Promise<void>(ready => {
        const check = (): void => { if (pane.conn?.name === next && pane.conn.draining === false) ready(); else setTimeout(check, 0); };
        check();
      });
      if (pane.conn.terminal?.isOpen()) throw new Error('the socket opened before the flush');
      pane.releaseOutput();
      (window as any).__resume ??= () => {};   // nothing held when the queue was dropped
    }, [LEFT_QUERIES, next] as const),
  };

  for (const late of Object.keys(LEFT_OUTPUT_LATE).sort()) {
    test(`the left session's replies do not reach the next session (${late})`, scenario(async () => {
      // xterm's reset() keeps its write queue, and the pane's touch-hold queue kept the left session's
      // output too: it could be parsed once the next session's socket was open, and xterm's replies to
      // its queries went to that session (`0;276;0c1R1R...` at its prompt). The replay is held back here,
      // as on a slow link.
      const left = uniqueName('left'), next = uniqueName('next');
      for (const name of [left, next]) await mesh.newShell(name);
      const page = await mesh.signIn(DESKTOP);
      contexts.push(page);
      let release!: () => void;
      const released = new Promise<void>(resolve => { release = resolve; });
      await page.context().routeWebSocket(new RegExp(`/ws/${next}\\?`), ws => {
        const upstream = ws.connectToServer();
        upstream.onMessage(message => { void released.then(() => ws.send(message)); });
      });
      const sent: [string, string | Buffer][] = [];
      page.on('websocket', ws => ws.on('framesent', ({payload}) => sent.push([ws.url().split('/ws/')[1]!.split('?')[0]!, payload])));
      // the page is already loaded by signIn: sockets of the session opened now are recorded from here
      await page.waitForFunction(names => names.every(n => data?.mesh?.some((s: {id: string}) => s.id === n)), [left, next], {timeout: 10000});
      await page.click(`#list .item[data-id="${left}"]:not(.todo .item, .pin-row .item)`);
      await page.waitForFunction(left => active?.id === left && localTerminalSockets.get(active.conn?.terminal)?.readyState === 1 && active.conn.replaying === false,
        left, {timeout: 10000});
      await LEFT_OUTPUT_LATE[late]!(page, next);
      await page.waitForFunction(next => active?.id === next && localTerminalSockets.get(active.conn?.terminal)?.readyState === 1
        && typeof (window as any).__resume === 'function', next, {timeout: 10000});
      await page.evaluate(() => (window as any).__resume(true));
      await page.waitForTimeout(300);
      release();
      await page.waitForFunction(() => active.conn.replaying === false, undefined, {timeout: 10000});
      await page.waitForTimeout(500);
      const replies = sent.filter(([name, payload]) => name === next && typeof payload !== 'string' && payload.includes('\x1b['))
        .map(([, payload]) => (payload as Buffer).toString('latin1'));
      assert.deepEqual(replies, []);
      // live input still reaches the next session
      await page.evaluate(() => active.send("printf 'LI''VE\\n'\r"));
      await bufferHasRow('LIVE')(page);
    }));
  }
});
