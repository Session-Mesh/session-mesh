// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Fixtures of the sidebar-section browser tests: a page on a mesh whose /api/sessions reply is
// rewritten to show fake outside sessions, and a gate that pauses the first reply.
import type {BrowserContext, BrowserContextOptions, Page, Route} from 'playwright-core';
import {type Batch0Mesh, goto} from './batch0-harness.ts';

declare const sharedPinsKnown: boolean;

export type Spec = readonly [name: string, status: string, offset: number, since: number | null];

/** An outside session whose agent is in `status`. */
export function fake(name: string, status: string, since: number | null = null) {
  return {id: name, kind: 'external', host: 'SSH', cwd: `/tmp/${name}`, tty: '/dev/pts/9', cmd: 'claude',
    pid: 4000 + name.length, name, agent: {type: 'claude', status, name, since, said: `${name} says`, last: `${name} last`}};
}

export class Deferred {
  readonly promise: Promise<void>;
  resolve!: () => void;
  done = false;
  constructor() { this.promise = new Promise<void>(resolve => { this.resolve = () => { this.done = true; resolve(); }; }); }
  set(): void { this.resolve(); }
}

/** Deterministically pause the initial session reply around fixture readiness. */
export class FirstReplyGate {
  replyStarted = new Deferred();
  replyRelease = new Deferred();
  replyFinished = new Deferred();
  readyStarted = new Deferred();
  readyRelease = new Deferred();
}

/** What the faked /api/sessions reports; changed by the test, applied to every reply. */
export class Sessions {
  specs: readonly Spec[] = [];
  mesh: unknown[] | undefined;
  gate: FirstReplyGate | undefined;
  constructor(gate?: FirstReplyGate) { this.gate = gate; }

  async reply(route: Route): Promise<void> {
    // in every reply, not once in `data`: the page's own refresh would replace it (a race)
    const gate = this.gate;
    if (gate) { gate.replyStarted.set(); await gate.replyRelease.promise; }
    const response = await route.fetch();
    const body = await response.json() as {now: number; external: unknown[]; mesh: unknown[]; management: {state: string}};
    const now = body.now;
    if (this.mesh) {
      body.mesh = this.mesh;
      body.management = {...body.management, state: 'observed'};
    }
    body.external = [];
    for (const [name, status, offset, since] of this.specs) {
      const session = fake(name, status, since === null ? null : now - since);
      (session.agent as {updated?: number}).updated = now + offset;
      body.external.push(session);
    }
    await route.fulfill({response, json: body});
    gate?.replyFinished.set();
  }
}

export type BoardPage = Page & {sessions: Sessions};
declare const data: {now?: number; external: unknown[]};

/** Release fixture gates and finish intercepted requests before closing their contexts. */
export async function closeBoards(contexts: {context: BrowserContext; gate?: FirstReplyGate}[]): Promise<void> {
  for (const {gate} of contexts) { gate?.readyRelease.set(); gate?.replyRelease.set(); }
  for (const {context} of contexts) {
    try {
      for (const tab of context.pages()) await tab.unrouteAll({behavior: 'wait'});
      await context.unrouteAll({behavior: 'wait'});
    } finally { await context.close(); }
  }
}

/** A page on `mesh` showing these fake sessions (the Python `board` fixture). */
export class Boards {
  readonly contexts: {context: BrowserContext; gate?: FirstReplyGate}[] = [];
  private readonly mesh: Batch0Mesh;
  constructor(mesh: Batch0Mesh) { this.mesh = mesh; }

  async open(specs: readonly Spec[], options: BrowserContextOptions & {gate?: FirstReplyGate} = {}): Promise<BoardPage> {
    const {gate, ...contextOptions} = options;
    const context = await this.mesh.context({viewport: {width: 1000, height: 700}, ...contextOptions});
    this.contexts.push({context, gate});
    await this.mesh.signInContext(context);
    const tab = await context.newPage() as BoardPage;
    const sessions = new Sessions(gate);
    sessions.specs = specs;
    await tab.route('**/api/sessions*', route => sessions.reply(route));
    // These tests cover device pins; let their pending choices reconcile against an empty shared list.
    await tab.route('**/api/pins', route => route.request().method() === 'GET'
      ? route.fulfill({json: {pins: []}}) : route.continue());
    await goto(tab, `${this.mesh.base}/`);
    if (gate) { gate.readyStarted.set(); await gate.readyRelease.promise; }
    // `external` starts empty, so it cannot prove the first reply was applied; `now` comes only from it.
    await tab.waitForFunction(n => typeof data !== 'undefined' && typeof data?.now === 'number' && data.external.length >= n, specs.length, {timeout: 10000});
    // A device pin stays pending until the first shared-pin read confirms that it does not shadow a shared pin.
    await tab.waitForFunction(() => sharedPinsKnown, undefined, {timeout: 10000});
    tab.sessions = sessions;
    return tab;
  }

  close(): Promise<void> { return closeBoards(this.contexts.splice(0)); }
}
