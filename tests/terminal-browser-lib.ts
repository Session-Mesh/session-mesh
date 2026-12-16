// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// A throwaway PTY host and mesh-web, and Chromium pages on them, for the terminal browser
// tests. Each run has its own HOME, configuration and runtime directory; nothing here reads
// the caller's session data or reaches a running mesh.
// Host and registry helper: the test executables named by MESH_PTYHOST_CMD and MESH_MESH_HISTORY_CMD.
// Chromium: MESH_CHROMIUM; without it the tests are skipped (MESH_REQUIRE_BROWSER=1 makes the
// absence a failure).
import assert from 'node:assert/strict';
import {type ChildProcess, spawn} from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {isBindCollision} from './helpers/bind-retry.ts';
import {prepareForgeWatch, prepareStart, serverArgv} from './helpers/harness-backend.ts';
import {nativePtyhost} from './helpers/native-ptyhost.ts';
import {removeScratch} from './mesh-server-lib.ts';
import {chromium, type Browser, type Page} from 'playwright-core';
import {BROWSER_LOCALE, chromiumLaunchOptions} from './helpers/browser-launch.ts';

export const REPO = path.resolve(import.meta.dirname, '..');
export const WITNESS = path.join(REPO, 'tests', 'fixtures', 'terminal-width-witness.mjs');
const CHROMIUM = process.env.MESH_CHROMIUM ?? '';
export const skip = !CHROMIUM && !process.env.MESH_REQUIRE_BROWSER ? 'MESH_CHROMIUM not set' : false;

// app.js script-scope bindings (global `let`/`const`, not properties of window), used inside
// page functions: the interface's policy refuses the eval a string expression needs.
type BufferLine = {isWrapped: boolean; translateToString(trim?: boolean): string};
export type PaneView = {
  id: string;
  term: {rows: number; cols: number; focus(): void; buffer: {active: {length: number; getLine(y: number): BufferLine | undefined}}};
  conn: {terminal: (object & {isBound?(name?: string, created?: number): boolean}) | null;
    name?: string; created?: number; v2AwaitingCapability?: boolean;
    replaying?: boolean; autoRedraw?: unknown; initialFollow?: unknown} | null;
  inputAck?: {attached: boolean; state: string; blocked: boolean; version: number; binding: object | null};
  send(text: string): void;
};
// The socket of a terminal handle (static/app.js, local adapter diagnostics).
declare const localTerminalSockets: WeakMap<object, any>;
declare global {
  // eslint-disable-next-line no-var
  var __sent: {t: string; rows?: number; cols?: number}[];
}

export type Viewport = {width: number; height: number};
export type PageOptions = {phone?: boolean; routes?: (page: Page) => Promise<void>; permissions?: string[];
  waitForInputAdmission?: boolean};

export class TerminalMesh {
  /** Extra environment for the PTY host and the server (a test's own PATH entries, MESH_BIN_DIR…). */
  private readonly extraEnv: NodeJS.ProcessEnv;
  constructor(extraEnv: NodeJS.ProcessEnv = {}) {
    this.extraEnv = extraEnv;
  }
  readonly scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-term-'));
  readonly home = path.join(this.scratch, 'home');
  private readonly runtime = path.join(this.scratch, 'run');
  private readonly confDir = path.join(this.home, '.config', 'session-mesh');
  private readonly children: ChildProcess[] = [];
  private browser: Browser | null = null;
  output = '';
  base = '';

  get socketPath(): string {
    return path.join(this.runtime, 'session-mesh', 'ptyhost.sock');
  }

  async start({forgeWatchUnconfigured = false} = {}): Promise<void> {
    let port = await freePort();
    fs.mkdirSync(this.runtime, {recursive: true, mode: 0o700});
    fs.mkdirSync(this.home, {recursive: true});
    const env: NodeJS.ProcessEnv = {PATH: process.env.PATH, LANG: 'C.UTF-8', HOME: this.home, SHELL: '/bin/bash',
      XDG_RUNTIME_DIR: this.runtime, XDG_CONFIG_HOME: path.join(this.home, '.config'),
      XDG_CACHE_HOME: path.join(this.home, '.cache'), MESH_CONF_DIR: this.confDir,
      MESH_CACHE_DIR: path.join(this.home, '.cache', 'session-mesh'), MESH_PORT: String(port),
      MESH_MESH_HISTORY_CMD: process.env.MESH_MESH_HISTORY_CMD, ...this.extraEnv,
      MESH_TEST_INSTANCE: '1'};
    this.hostEnv = env;
    this.spawn(nativePtyhost(), env);
    await this.waitUntil('the PTY host', () => accepts({path: this.socketPath}));
    // mesh-web, which reads the token file written here before it starts; its readiness is its "mesh-web on" line
    // and the port accepting. The port is free when probed and released before mesh-web binds it: another process can
    // take it in between, and mesh-web then exits with a bind error; it starts again on another port.
    prepareStart(this.confDir);
    if (!forgeWatchUnconfigured) prepareForgeWatch(this.confDir);
    for (let attempt = 1; ; attempt++) {
      env.MESH_PORT = String(port);
      const first = this.children.length;
      const outputBefore = this.output.length;
      this.spawn(serverArgv(), env);
      const server = this.children[first];
      const exited = (): boolean => server.exitCode !== null || server.signalCode !== null;
      const started = (): boolean => this.output.slice(outputBefore).includes('mesh-web on');
      const deadline = performance.now() + 30000;
      while (!exited() && !(started() && await accepts({host: '127.0.0.1', port}))) {
        if (performance.now() >= deadline) throw new Error(`mesh-web did not start:\n${this.output}`);
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      if (!exited()) break;
      assert.ok(attempt < 4 && isBindCollision(this.output), `mesh-web exited:\n${this.output}`);
      this.children.splice(first, 1);
      this.output = '';
      port = await freePort();
    }
    this.base = `http://127.0.0.1:${port}`;
    this.browser = await chromium.launch(chromiumLaunchOptions(CHROMIUM, ['--no-sandbox', '--mute-audio']));
  }

  private hostEnv: NodeJS.ProcessEnv = {};

  /** Stop the PTY host and remove its now-stale socket. */
  async stopHost(): Promise<void> {
    const old = this.children[0];
    if (old.exitCode === null && old.signalCode === null) {
      const closed = new Promise(resolve => old.on('close', resolve));
      old.kill('SIGKILL');
      await closed;
    }
    fs.rmSync(this.socketPath, {force: true});
  }

  async restartHost(): Promise<void> {
    await this.stopHost();
    const index = this.children.length;
    this.spawn(nativePtyhost(), this.hostEnv);
    const [fresh] = this.children.splice(index, 1);
    this.children[0] = fresh;
    await this.waitUntil('the new PTY host', () => accepts({path: this.socketPath}));
  }

  /** Stop mesh-web (SIGTERM: it closes the pages' sockets with 1012) and start it again on the same port. */
  async restartServer(downMs = 0): Promise<void> {
    const old = this.children[1];
    const closed = new Promise(resolve => old.on('close', resolve));
    old.kill('SIGTERM');
    await closed;
    await new Promise(resolve => setTimeout(resolve, downMs));
    const index = this.children.length;
    this.spawn(serverArgv(), this.hostEnv);
    const [fresh] = this.children.splice(index, 1);
    this.children[1] = fresh;
    const port = Number(new URL(this.base).port);
    await this.waitUntil('mesh-web again', () => accepts({host: '127.0.0.1', port}));
  }

  /** Drain fixture-owned routes before closing every page, including a failed test's pages. */
  async closePages(): Promise<void> {
    const results = await Promise.allSettled((this.browser?.contexts() ?? []).map(async context => {
      try {
        const routes = await Promise.allSettled(context.pages().map(page => page.unrouteAll({behavior: 'wait'})));
        const errors = routes.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
        if (errors.length) throw new AggregateError(errors.map(result => result.reason), 'fixture route cleanup failed');
      } finally { await context.close(); }
    }));
    const errors = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (errors.length) throw new AggregateError(errors.map(result => result.reason), 'fixture page cleanup failed');
  }

  async stop(): Promise<void> {
    await this.browser?.close();
    for (const child of this.children.reverse()) {
      if (child.exitCode !== null || child.signalCode !== null) continue;
      const closed = new Promise(resolve => child.on('close', resolve));
      child.kill('SIGTERM');
      await closed;
    }
    removeScratch(this.scratch);
  }

  token(): string {
    return fs.readFileSync(path.join(this.confDir, 'token'), 'utf8').trim();
  }

  async newShell(name: string): Promise<void> {
    const response = await fetch(`${this.base}/api/new`, {method: 'POST',
      body: JSON.stringify({preset: 'shell', cwd: this.home, name}),
      headers: {Authorization: `Bearer ${this.token()}`, 'Content-Type': 'application/json'}});
    assert.equal(response.status, 200, `${await response.text()}\n${this.output}`);
  }

  /** A signed-in page with `name` open in its pane, its replay and automatic redraw settled.
   * `init` runs in the page before app.js; `watch` gets the page before it loads. `options.phone`
   * emulates a touch phone (hover: none and a sidebar behind the Sessions button);
   * `options.routes` runs on the page before it loads; `options.permissions` are granted to its context
   * (such as `clipboard-read`). */
  async openPage(name: string, viewport: Viewport, init?: () => void, watch?: (page: Page) => void,
    options: PageOptions = {}): Promise<Page> {
    const page = await this.signIn(viewport, init, watch, options);
    if (options.phone === true) await page.locator('#btn-menu').click();
    // Status sections and pins can show the same session as the main list.
    await page.locator(`#list .item[data-id="${name}"]:not(.todo .item, .pin-row .item)`).click();
    await page.waitForFunction(() => localTerminalSockets.get(active?.conn?.terminal)?.readyState === 1, undefined, {timeout: 30000});
    await settle(page);
    if (options.waitForInputAdmission !== false) await waitForInputAdmission(page);
    return page;
  }

  /** A signed-in page showing the session list, no session open yet (on a phone, the sidebar
   * is still closed). Same arguments as `openPage` after the session name. */
  async signIn(viewport: Viewport, init?: () => void, watch?: (page: Page) => void,
    options: PageOptions = {}): Promise<Page> {
    assert.ok(this.browser, 'start() first');
    const phone = options.phone === true;
    const context = await this.browser.newContext({locale: BROWSER_LOCALE, viewport, hasTouch: phone, isMobile: phone});
    if (options.permissions) await context.grantPermissions(options.permissions);
    if (init) await context.addInitScript(init);
    const page = await context.newPage();
    watch?.(page);
    await options.routes?.(page);
    await page.goto(`${this.base}/login?token=${encodeURIComponent(this.token())}`);
    await page.goto(`${this.base}/`);
    await page.waitForFunction(() => document.querySelector('#list .item[data-id]') !== null, undefined, {timeout: 30000});
    return page;
  }

  private spawn(argv: string[], env: NodeJS.ProcessEnv): void {
    const child = spawn(argv[0], argv.slice(1), {cwd: REPO, env, stdio: ['ignore', 'pipe', 'pipe']});
    child.stdout?.on('data', chunk => { this.output += chunk; });
    child.stderr?.on('data', chunk => { this.output += chunk; });
    this.children.push(child);
  }

  private async waitUntil(what: string, ready: () => Promise<boolean>): Promise<void> {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      if (this.children.some(child => child.exitCode !== null)) break;
      if (await ready()) return;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error(`${what} did not start:\n${this.output}`);
  }
}

declare const active: PaneView | null;

/** A listing URL without `since`: the server then answers every session (`full: true`), not only the
 * rows changed since. For a route that rewrites rows, which a delta answer may not carry. */
/** Open the session's Tools controls inside its Info disclosure. */
export async function openPaneTools(page: Page): Promise<void> {
  const info = page.locator('.pane.active .p-provenance');
  if (await info.getAttribute('open') === null) await info.locator(':scope > summary').click();
  const tools = info.locator('.p-tools');
  if (await tools.getAttribute('open') === null) await tools.locator(':scope > summary').click();
}

export function withoutSince(url: string): string {
  const parsed = new URL(url);
  parsed.searchParams.delete('since');
  return parsed.toString();
}

/** The replay is parsed and the automatic redraw (and the program's answer to it) is over. */
export async function settle(page: Page): Promise<void> {
  await page.waitForFunction(() => active?.conn?.replaying === false && !active.conn.autoRedraw
    && !active.conn.initialFollow, undefined, {timeout: 30000});
  await page.waitForTimeout(600);
}

/** An open socket and a parsed replay precede native input admission. Tests
 * that deliberately withhold admission can opt out in openPage's options. */
export async function waitForInputAdmission(page: Page): Promise<void> {
  await page.waitForFunction(() => {
    const pane = active, connection = pane?.conn;
    if (!connection?.terminal?.isBound?.(connection.name, connection.created)) return false;
    const input = pane?.inputAck;
    return !input || (input.attached && input.state === 'ready' && !input.blocked
      && !connection.v2AwaitingCapability && (input.version !== 2 || !!input.binding));
  }, undefined, {timeout: 30000});
}

/** Every buffer row of the active pane, "w|" before a row that continues the one above. */
export function rows(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const buffer = active!.term.buffer.active;
    const out: string[] = [];
    for (let y = 0; y < buffer.length; y++) {
      const line = buffer.getLine(y)!;
      out.push((line.isWrapped ? 'w|' : ' |') + line.translateToString(true));
    }
    while (out.length && out[out.length - 1] === ' |') out.pop();
    return out;
  });
}

/** The program's rows: each terminal-wrapped row joined to the one it continues. */
export function logicalLines(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const buffer = active!.term.buffer.active;
    const out: string[] = [];
    for (let y = 0; y < buffer.length; y++) {
      const line = buffer.getLine(y)!;
      const next = buffer.getLine(y + 1);
      const text = line.translateToString(!next?.isWrapped);
      if (line.isWrapped && out.length) out[out.length - 1] += text;
      else out.push(text);
    }
    return out.map(text => text.trimEnd());
  });
}

export function countRows(lines: string[], wanted: string): number {
  return lines.filter(line => line.slice(2) === wanted).length;
}

export async function typeLine(page: Page, command: string): Promise<void> {
  await page.evaluate(text => active!.send(`${text}\r`), command);
}

/** Wait until a row of the active pane reads exactly `wanted`. */
export async function waitForRow(page: Page, wanted: string, timeout = 20000): Promise<void> {
  await page.waitForFunction(text => {
    const buffer = active!.term.buffer.active;
    for (let y = 0; y < buffer.length; y++) if (buffer.getLine(y)!.translateToString(true) === text) return true;
    return false;
  }, wanted, {timeout});
}

/** Record every control message the page's sockets send, in window.__sent. */
export function recordControlMessages(): void {
  window.__sent = [];
  const send = WebSocket.prototype.send;
  WebSocket.prototype.send = function (data) {
    if (typeof data === 'string') window.__sent.push(JSON.parse(data));
    return send.call(this, data);
  };
}

/** recordControlMessages, in a browser set to the manual size mode (the client store key
 * sizeTakeover, static/size-takeover.ts): the banner and its button, no automatic take-over.
 * Self-contained, as it runs in the page. */
export function recordControlMessagesManual(): void {
  localStorage.setItem('mesh.sizeTakeover', '"manual"');
  window.__sent = [];
  const send = WebSocket.prototype.send;
  WebSocket.prototype.send = function (data) {
    if (typeof data === 'string') window.__sent.push(JSON.parse(data));
    return send.call(this, data);
  };
}

function freePort(): Promise<number> {
  return new Promise(resolve => {
    const probe = net.createServer().listen(0, '127.0.0.1', () => {
      const {port} = probe.address() as net.AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

function accepts(target: net.NetConnectOpts): Promise<boolean> {
  return new Promise(resolve => {
    const socket = net.connect(target, () => { socket.destroy(); resolve(true); });
    socket.on('error', () => resolve(false));
  });
}

export function withForegroundAgents(foreground: ReadonlyMap<string, string | null>): (page: Page) => Promise<void> {
  return async page => {
    // Every listing request, with or without a query; asked without `since`, so that each answer is a
    // full one that carries every session's row to rewrite (a delta carries only the changed rows).
    await page.route(/\/api\/sessions(\?|$)/, async route => {
      try {
        const response = await route.fetch({url: withoutSince(route.request().url())});
        const body = await response.json();
        for (const session of body.mesh ?? []) {
          const agent = foreground.get(session.id);
          if (agent) {
            session.agent = {type: agent, status: 'idle', foreground: true, updated: Date.now() / 1000, pid: 1, argv: [agent]};
          }
        }
        await route.fulfill({response, json: body});
      } catch { /* the page was closed while a poll was in flight */ }
    });
  };
}
