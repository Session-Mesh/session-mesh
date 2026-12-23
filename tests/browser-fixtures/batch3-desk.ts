// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// What the ported sidebar, workspace, touch and restore browser tests share (the TypeScript side of
// tests/browser/conftest.py for these files): a throwaway mesh-web with a native PTY host on a free
// port, its own HOME and configuration directory, a signed-in Chromium page, the interface texts of
// static/i18n, and a scripted confirm()/prompt() answerer. Nothing here reaches the default port or the
// caller's configuration. The PTY host is the executable named by MESH_PTYHOST_CMD; Chromium is
// MESH_CHROMIUM (MESH_REQUIRE_BROWSER=1 turns its absence into a failure).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {chromium, type Browser, type BrowserContext, type Dialog, type Page} from 'playwright-core';
import {BROWSER_LOCALE, chromiumLaunchOptions} from '../helpers/browser-launch.ts';
import {retryBindCollision} from '../helpers/bind-retry.ts';
import {startTestPtyhost} from '../helpers/managed-test-ptyhost.ts';
import {nativePtyhost} from '../helpers/native-ptyhost.ts';
import {REPO, type Mesh, startMesh} from '../mesh-server-lib.ts';

export const CHROMIUM = process.env.MESH_CHROMIUM ?? '';
export const skip = !CHROMIUM && !process.env.MESH_REQUIRE_BROWSER ? 'MESH_CHROMIUM not set' : false;

const CATALOG: Record<string, unknown> = JSON.parse(fs.readFileSync(path.join(REPO, 'static', 'i18n', 'en.json'), 'utf8'));

/** The English interface text of `key`, placeholders filled (a plural entry picks `one` for n = 1). */
export function ui(key: string, params: Record<string, string | number> = {}): string {
  let value = CATALOG[key];
  assert.ok(value !== undefined, `no interface text for ${key}`);
  if (typeof value === 'object' && value !== null) {
    const forms = value as {one?: string; other: string};
    value = params.n === 1 ? forms.one : forms.other;
  }
  return String(value).replace(/\{(\w+)\}/g, (whole, name: string) => String(params[name] ?? whole));
}

/** A phone: the context options of the Python PHONE constant. */
export const PHONE = {viewport: {width: 390, height: 800}, hasTouch: true, isMobile: true};

/** A browser tab whose confirm()/prompt() answers are decided by the test. */
export class Scripted {
  dialogs: [string, string][] = [];
  accept = true;
  reply: string | undefined = undefined;
  constructor(page: Page) {
    page.on('dialog', (dialog: Dialog) => {
      this.dialogs.push([dialog.type(), dialog.message()]);
      void (this.accept ? dialog.accept(this.reply) : dialog.dismiss()).catch(() => undefined);
    });
  }
}

export class Desk {
  readonly contexts: BrowserContext[] = [];
  readonly mesh: Mesh;
  readonly browser: Browser;
  private readonly host: ReturnType<typeof startTestPtyhost>;
  private constructor(mesh: Mesh, browser: Browser, host: ReturnType<typeof startTestPtyhost>) {
    this.mesh = mesh;
    this.browser = browser;
    this.host = host;
  }

  /** `prepare` runs before the server reads anything (files it must find at start). */
  static async start(browser: Browser, prepare?: (where: {home: string; confDir: string}) => void): Promise<Desk> {
    const mesh = await retryBindCollision(() => startMesh('b3-',
      {MESH_PROJECT_HOOKS: '0', MESH_TEST_INSTANCE: '1', SHELL: '/bin/bash'}, where => {
        where.env.MESH_RUNTIME_DIR = path.join(where.home, 'run');
        where.env.WL_HOME = path.join(where.home, 'worklog-data');
        delete where.env.MESH_WORK_INSTANCE_REGISTRATION;
        prepare?.(where);
      }));
    const runtime = path.join(mesh.home, 'run');
    const [command, ...args] = nativePtyhost();
    const socket = path.join(runtime, 'session-mesh', 'ptyhost.sock');
    const host = startTestPtyhost([command!, ...args], {cwd: REPO, stdio: 'ignore',
      env: {PATH: process.env.PATH, HOME: mesh.home, MESH_CONF_DIR: mesh.confDir,
        XDG_RUNTIME_DIR: runtime, MESH_RUNTIME_DIR: runtime, LANG: 'C.UTF-8', SHELL: '/bin/bash'}}, socket);
    try {
      await host.ready;
    } catch (error) {
      await host.stop();
      await mesh.stop();
      throw error;
    }
    return new Desk(mesh, browser, host);
  }

  get base(): string { return this.mesh.base; }

  async stop(): Promise<void> {
    for (const context of this.contexts) {
      // A route handler still fetching when the server stops would fail the context's close.
      await Promise.all(context.pages().map(page => page.unrouteAll({behavior: 'ignoreErrors'}).catch(() => undefined)));
      await context.unrouteAll({behavior: 'ignoreErrors'}).catch(() => undefined);
      await context.close().catch(() => undefined);
    }
    await this.host.stop();
    await this.mesh.stop();
  }

  /** A fresh directory under the test home (the Python home_dir fixture). */
  dir(name = 't'): string {
    return fs.mkdtempSync(path.join(this.mesh.home, `${name}-`));
  }

  async api(route: string, body: unknown): Promise<void> {
    const response = await fetch(`${this.base}${route}`, {method: 'POST', body: JSON.stringify(body),
      headers: {Authorization: `Bearer ${this.mesh.token()}`, 'Content-Type': 'application/json'}});
    assert.equal(response.status, 200, `${route}: ${await response.text()}\n${this.mesh.output()}`);
  }

  async newShell(name: string, cwd: string): Promise<void> {
    await this.api('/api/new', {preset: 'shell', cwd, name});
  }

  async context(options: Parameters<Browser['newContext']>[0] = {}): Promise<BrowserContext> {
    const context = await this.browser.newContext({locale: BROWSER_LOCALE, ...options});
    this.contexts.push(context);
    return context;
  }

  /** A signed-in page showing the interface (the listing is requested; no session is open). */
  async open(options: Parameters<Browser['newContext']>[0] = {}): Promise<Page> {
    const context = await this.context(options);
    const page = await context.newPage();
    await this.signIn(page);
    return page;
  }

  async signIn(page: Page): Promise<void> {
    await page.goto(`${this.base}/login?token=${encodeURIComponent(this.mesh.token())}`);
    const response = await page.goto(`${this.base}/`);
    assert.equal(response?.status(), 200);
  }

  /** The names of the sessions the lost list of the snapshot file holds. */
  lostNames(): string[] {
    const raw = JSON.parse(fs.readFileSync(path.join(this.mesh.confDir, 'sessions-snapshot.json'), 'utf8')) as {lost?: {name: string}[]};
    return (raw.lost ?? []).map(entry => entry.name);
  }
}

/** The shared Chromium of a test file (one per file; every test has its own server and contexts). */
export function launch(): Promise<Browser> {
  return chromium.launch(chromiumLaunchOptions(CHROMIUM, ['--no-sandbox', '--mute-audio']));
}
