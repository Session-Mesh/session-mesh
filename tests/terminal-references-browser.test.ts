// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The tracker references of the terminal (static/terminal-references.ts, static/work-references.ts wired by app.js) in
// headless Chromium against a throwaway mesh-web, native PTY host and real work-read, on a fictional tracker:
//   - a shell prints a known task, project and question id, an unknown id and "T-12": only the known ids are links;
//   - hovering a known id shows its title, as text even when the title is markup; clicking it opens the Projects view
//     on the task's sheet (Board tab), on the project, or where the question is, at 1440 px and at 390 px (a tap),
//     also when the program tracks the mouse;
//   - a path that holds a known id stays a path link: a file name cut by a soft wrap, or by a hard wrap of the agent;
//   - looking at and hovering ids for 30 seconds sends no burst of requests (one read of the ids a minute at most);
//   - without a tracker nothing is a link and the page shows no error.
// Needs MESH_CHROMIUM, MESH_PTYHOST_CMD and a built work-read (MESH_WORK_READ_CMD, default the dune build
// output); skipped without them (MESH_REQUIRE_BROWSER=1 and MESH_REQUIRE_WORK_READ=1, or CI, make that a failure).
// MESH_SHOT_DIR=<dir> saves screenshots.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import type { Page } from 'playwright-core';
import { REPO, TerminalMesh, skip as noBrowser, settle, typeLine, waitForInputAdmission, waitForRow } from './terminal-browser-lib.ts';

const READER = process.env.MESH_WORK_READ_CMD || path.join(REPO, 'ocaml/_build/default/work_read/bin/work_read_main.exe');
const skip = noBrowser || (!process.env.MESH_PTYHOST_CMD && !process.env.MESH_REQUIRE_BROWSER ? 'MESH_PTYHOST_CMD is required' : false)
  || (!fs.existsSync(READER) && !process.env.MESH_REQUIRE_WORK_READ && !process.env.CI ? 'a built work-read is required' : false);
const SHOTS = process.env.MESH_SHOT_DIR ?? '';
const FIXTURE = path.join(REPO, 'ocaml/worklog/test/fixture');
const PROJECT = 'P-7a7a', TASK = 'T-7b7b', QUESTION = 'N-0000d001', HOSTILE = 'T-7c7c';
// A title that would run script if it were ever rendered as markup.
const HOSTILE_TITLE = '<img src=x onerror="window.__refsPwned=1">';
const EVENTS = [
  { ts: '2026-11-07T09:00:00Z', task: PROJECT, type: 'project_created', title: 'Second rollout', product: 'relay', category: 'platform' },
  { ts: '2026-11-07T09:01:00Z', task: TASK, type: 'created', title: 'Reference task', project: 'relay', category: 'platform', priority: 'P1', status: 'todo' },
  { ts: '2026-11-07T09:02:00Z', task: TASK, type: 'set', field: 'project', to: PROJECT },
  { ts: '2026-11-07T09:03:00Z', task: HOSTILE, type: 'created', title: HOSTILE_TITLE, project: 'relay', category: 'platform', priority: 'P2', status: 'todo' },
  { ts: '2026-11-08T09:00:00Z', task: TASK, type: 'question', id: QUESTION, text: 'Fictional question about the reference task?', agent: 'claude', session: 'far-away' },
];
// The shell prints the ids; the command line itself does not hold them ("T%s7b7b"), so only the output row has them.
const PRINT = String.raw`printf 'known T%s7b7b unknown T%s9f9f short T%s12 project P%s7a7a question N%s0000d001\n' - - - - -`;
const OUTPUT = `known ${TASK} unknown T-9f9f short T-12 project ${PROJECT} question ${QUESTION}`;

function tracker(scratch: string): string {
  const directory = path.join(scratch, 'tracker');
  fs.cpSync(FIXTURE, directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'events', '2026-11.hostr.jsonl'), EVENTS.map(event => JSON.stringify(event)).join('\n') + '\n');
  for (const args of [['init', '-q'], ['add', '-A'], ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'init']]) {
    assert.equal(spawnSync('git', ['-C', directory, ...args], { stdio: 'ignore' }).status, 0, `git ${args.join(' ')}`);
  }
  return directory;
}

let scratch = '';
let mesh: TerminalMesh;
let untracked: TerminalMesh;
const errors: string[] = [];

/** A page that records its errors and the ops it sends to /api/work/v1, with the time of each. */
const watch = (into: { op: string; at: number }[]) => (page: Page): void => {
  page.on('pageerror', error => errors.push(String(error)));
  page.on('request', request => {
    if (request.url().endsWith('/api/work/v1')) into.push({ op: String(JSON.parse(request.postData() ?? '{}').op), at: Date.now() });
  });
};

before(async () => {
  if (skip) return;
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'rtr-'));
  mesh = new TerminalMesh({ WL_HOME: tracker(scratch), WL_NOW: '2026-11-10T00:00:00Z', MESH_WORK_READ_CMD: READER,
    MESH_WORK_READ_TIMEOUT: '90' });
  await mesh.start();
  await mesh.newShell('qa-refs');
  untracked = new TerminalMesh({ WL_HOME: path.join(scratch, 'no-tracker-here'), MESH_WORK_READ_CMD: READER });
  await untracked.start();
  await untracked.newShell('qa-refs');
});
after(async () => {
  await mesh?.stop();
  await untracked?.stop();
  if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
});
after(() => { assert.deepEqual(errors, [], 'no error in the pages'); });

type SessionTarget = { name: string; created: number };
type ListingRow = SessionTarget & { id: string; kind: string; provisional?: boolean; ready?: boolean };
type Link = { text: string; kind: string; start: [number, number]; end: [number, number]; session?: SessionTarget | null };
type Buffer = { length: number; getLine(y: number): { translateToString(trim: boolean): string } | undefined };
// app.js script-scope bindings, read inside page functions.
// The socket of a terminal handle (static/app.js, local adapter diagnostics).
declare const localTerminalSockets: WeakMap<object, any>;
declare const active: {
  id: string;
  term: { cols: number; rows: number; buffer: { active: Buffer & { viewportY: number } }; element: HTMLElement;
    modes: { mouseTrackingMode: string } };
  termEl: HTMLElement;
} | null;
declare const references: { lookup(id: string): unknown } | null;
declare const projecting: boolean;
declare let data: { mesh: ListingRow[]; external: unknown[] };
declare let inventoryObserved: boolean;
declare const panes: { id: string }[];
declare function addPane(id: string): void;
declare function openSession(id: string): void;
declare function terminalLinksOnRow(buffer: unknown, y: number, cols: number): Link[];
declare function followLink(kind: string, text: string, event: MouseEvent, pane: NonNullable<typeof active>, session?: SessionTarget | null): void;
declare function refresh(): Promise<unknown>;
declare function find(id: string): (SessionTarget & { kind: string }) | undefined;

async function shot(page: Page, name: string): Promise<void> {
  if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: path.join(SHOTS, `${name}.png`) }); }
}

/** A 1440 px page on the tracked mesh, once the known ids are read. */
async function openWide(onPage: (page: Page) => void): Promise<Page> {
  const page = await mesh.openPage('qa-refs', { width: 1440, height: 900 }, undefined, onPage);
  await page.waitForFunction(id => references?.lookup(id) != null, TASK, { timeout: 60_000 });
  return page;
}

/** Print the ids in the active shell and return the buffer row of the output. The tests share one session, so the
 * output of an earlier test is still on screen: wait until `clear` has removed it, or the row found below would be
 * that stale one, blanked and redrawn under the pointer while the test hovers and clicks it. */
async function printIds(page: Page, command = PRINT, output = OUTPUT): Promise<number> {
  await typeLine(page, 'clear');
  await page.waitForFunction(text => {
    const buffer = active!.term.buffer.active;
    for (let y = 0; y < buffer.length; y++) if (buffer.getLine(y)?.translateToString(true) === text) return false;
    return true;
  }, output, { timeout: 20_000 });
  await typeLine(page, command);
  await waitForRow(page, output);
  const row = await rowOf(page, output);
  assert.ok(row >= 0, 'the printed output still exists when its cell coordinates are captured');
  return row;
}

/** The last buffer row whose text is `wanted`, or -1. */
const rowOf = (page: Page, wanted: string): Promise<number> => page.evaluate(text => {
  const buffer = active!.term.buffer.active;
  for (let y = buffer.length - 1; y >= 0; y--) if (buffer.getLine(y)?.translateToString(true) === text) return y;
  return -1;
}, wanted);

const linksOn = (page: Page, y: number): Promise<Link[]> =>
  page.evaluate(row => terminalLinksOnRow(active!.term.buffer.active, row, active!.term.cols), y);

/** The page point at the middle of a buffer cell of the active pane (the row must be on screen). */
async function cellPoint(page: Page, y: number, col: number): Promise<{ x: number; y: number }> {
  return page.evaluate(({ y, col }) => {
    const term = active!.term, rect = term.element.querySelector('.xterm-screen')!.getBoundingClientRect();
    const row = y - term.buffer.active.viewportY;
    return { x: rect.x + (col + 0.5) * rect.width / term.cols, y: rect.y + (row + 0.5) * rect.height / term.rows };
  }, { y, col });
}

const columnOf = (id: string): number => OUTPUT.indexOf(id);

async function backToSessions(page: Page): Promise<void> {
  await page.locator('#btn-sessions').click();
  await page.waitForFunction(() => !projecting);
}

/** Hover the ids of the output row for 30 s and return the ops sent meanwhile. */
async function hoverAround(page: Page, y: number, sent: { op: string }[]): Promise<string[]> {
  const before = sent.length, started = Date.now();
  while (Date.now() - started < 30_000) {
    for (const id of [TASK, 'T-9f9f', 'T-12', PROJECT, QUESTION]) {
      const point = await cellPoint(page, y, columnOf(id) + 1);
      await page.mouse.move(point.x, point.y);
      await page.waitForTimeout(100);
    }
  }
  return sent.slice(before).map(entry => entry.op);
}

describe('tracker references in the terminal', { skip }, () => {
  test('a bare session identifier and a mesh URI navigate to active sessions', { timeout: 600_000 }, async () => {
    await mesh.newShell('qa-session-link');
    const page = await openWide(watch([]));
    try {
      await page.waitForFunction(() => find('qa-session-link')?.kind === 'mesh');
      const output = 'open qa-session-link or qa-missing-link or mesh://qa-missing-link';
      const y = await printIds(page, String.raw`printf 'open qa-%s or qa-%s or mesh://qa-%s\n' session-link missing-link missing-link`, output);
      const links = (await linksOn(page, y)).sort((a, b) => a.start[1] - b.start[1]);
      const target = await page.evaluate(() => find('qa-session-link')!.created);
      assert.deepEqual(links.map(link => [link.kind, link.text, link.session ?? null]), [
        ['session', 'qa-session-link', { name: 'qa-session-link', created: target }],
        ['session', 'mesh://qa-missing-link', null],
      ], 'the unique active session is linked, the unknown bare name is text, and the explicit unknown URI can explain its failure');
      const missing = await cellPoint(page, y, output.indexOf('mesh://') + 3);
      await page.mouse.move(missing.x, missing.y);
      await page.mouse.click(missing.x, missing.y);
      await page.locator('#flash').filter({ hasText: /qa-missing-link.*unavailable or no longer active/ }).waitFor({ state: 'visible' });
      assert.equal(await page.evaluate(() => active?.id), 'qa-refs');
      const point = await cellPoint(page, y, output.indexOf('qa-session-link') + 2);
      await page.mouse.move(point.x, point.y);
      await page.mouse.click(point.x, point.y);
      await page.waitForFunction(() => active?.id === 'qa-session-link');
      await settle(page);
      await waitForInputAdmission(page);

      const returnText = 'return mesh://qa-refs';
      const returnRow = await printIds(page, String.raw`printf 'return mesh://qa-%s\n' refs`, returnText);
      const returnLinks = await linksOn(page, returnRow);
      assert.deepEqual(returnLinks.map(link => [link.kind, link.text]), [['session', 'mesh://qa-refs']]);
      const returnPoint = await cellPoint(page, returnRow, returnText.indexOf('mesh://') + 3);
      await page.mouse.move(returnPoint.x, returnPoint.y);
      await page.mouse.click(returnPoint.x, returnPoint.y);
      await page.waitForFunction(() => active?.id === 'qa-refs');
    } finally { await page.context().close(); }
  });

  test('a bare tracker ID opens the task and its mesh URI opens the same-name session', { timeout: 600_000 }, async () => {
    await mesh.newShell(TASK);
    await mesh.newShell('T-9f9f');
    const page = await openWide(watch([]));
    try {
      await page.waitForFunction(id => find(id)?.kind === 'mesh' && find('T-9f9f')?.kind === 'mesh', TASK);
      const output = `${TASK} mesh://${TASK} T-9f9f`;
      const y = await printIds(page, String.raw`printf 'T%s7b7b mesh://T%s7b7b T%s9f9f\n' - - -`, output);
      const links = await linksOn(page, y);
      assert.deepEqual(links.map(link => [link.kind, link.text]), [['ref', TASK], ['session', `mesh://${TASK}`]]);

      const task = await cellPoint(page, y, 2);
      await page.mouse.move(task.x, task.y);
      await page.mouse.click(task.x, task.y);
      await page.locator('.work-detail-pane .work-detail-heading', { hasText: 'Reference task' }).waitFor({ timeout: 60_000 });
      assert.equal(await page.evaluate(() => active?.id), 'qa-refs');

      await backToSessions(page);
      const uri = await cellPoint(page, y, output.indexOf('mesh://') + 3);
      await page.mouse.move(uri.x, uri.y);
      await page.mouse.click(uri.x, uri.y);
      await page.waitForFunction(id => active?.id === id, TASK);
    } finally { await page.context().close(); }
  });

  test('at 390 px a tap on an unavailable mesh URI explains the missing session', { timeout: 600_000 }, async () => {
    await mesh.newShell('qa-mobile-link');
    const page = await mesh.openPage('qa-mobile-link', { width: 390, height: 844 }, undefined, watch([]), { phone: true });
    try {
      await page.waitForFunction(() => !document.body.classList.contains('drawer'));
      await page.waitForTimeout(400);
      await typeLine(page, "PS1='demo$ '");
      const output = 'mesh://qa-missing-link';
      const y = await printIds(page, String.raw`printf 'mesh://qa-%s\n' missing-link`, output);
      assert.deepEqual((await linksOn(page, y)).map(link => [link.kind, link.text]), [['session', output]]);
      const point = await cellPoint(page, y, 3);
      await page.touchscreen.tap(point.x, point.y);
      await page.locator('#flash').filter({ hasText: /qa-missing-link.*unavailable or no longer active/ }).waitFor({ state: 'visible' });
      assert.equal(await page.evaluate(() => active?.id), 'qa-mobile-link');
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 0);
      await shot(page, 'session-unavailable-390');
    } finally { await page.context().close(); }
  });

  test('a link to a session displayed in another column activates that column', { timeout: 600_000 }, async () => {
    const name = 'qa-other-column';
    await mesh.newShell(name);
    const page = await openWide(watch([]));
    try {
      await page.waitForFunction(id => find(id)?.kind === 'mesh', name);
      await page.evaluate(id => { addPane(id); openSession('qa-refs'); }, name);
      await settle(page);
      await waitForInputAdmission(page);
      const y = await printIds(page, String.raw`printf 'open qa-%s\n' other-column`, `open ${name}`);
      const point = await cellPoint(page, y, 'open '.length + 2);
      await page.mouse.move(point.x, point.y);
      await page.mouse.click(point.x, point.y);
      await page.waitForFunction(id => active?.id === id, name);
      assert.deepEqual(await page.evaluate(() => panes.map(pane => pane.id).sort()), [name, 'qa-refs']);
    } finally { await page.context().close(); }
  });

  test('a mesh URI wrapped by xterm navigates when clicked on its continuation row', { timeout: 600_000 }, async () => {
    const name = 'qa-wrapped-link';
    await mesh.newShell(name);
    const page = await openWide(watch([]));
    try {
      await page.waitForFunction(id => find(id)?.kind === 'mesh', name);
      const cols = await page.evaluate(() => active!.term.cols);
      const lead = 'w'.repeat(cols - ' mesh://qa-'.length);
      const y = await printIds(page, String.raw`printf '%s mesh://qa-%s\n' ${lead} wrapped-link`, `${lead} mesh://qa-`);
      await waitForRow(page, 'wrapped-link');
      const expected = { text: `mesh://${name}`, kind: 'session' };
      for (const row of [y, y + 1])
        assert.deepEqual((await linksOn(page, row)).map(({text, kind}) => ({text, kind})), [expected]);
      const point = await cellPoint(page, y + 1, 2);
      await page.mouse.move(point.x, point.y);
      await page.mouse.click(point.x, point.y);
      await page.waitForFunction(id => active?.id === id, name);
    } finally { await page.context().close(); }
  });

  test('provisional, unobserved, non-Mesh and ambiguous session rows cannot become navigation targets', { timeout: 600_000 }, async () => {
    const name = 'qa-listing-link';
    await mesh.newShell(name);
    const page = await openWide(watch([]));
    try {
      await page.waitForFunction(id => find(id)?.kind === 'mesh', name);
      const y = await printIds(page, String.raw`printf 'open qa-%s\n' listing-link`, `open ${name}`);
      const [original] = await linksOn(page, y);
      assert.equal(original?.session?.name, name);
      const results = await page.evaluate(({ name, y, original }) => {
        const saved = data, observed = inventoryObserved;
        const target = saved.mesh.find(row => row.name === name)!;
        const others = saved.mesh.filter(row => row.name !== name);
        const cases = [
          { rows: [{ ...target, provisional: true }], observed: true },
          { rows: [target], observed: false },
          { rows: [{ ...target, ready: false }], observed: true },
          { rows: [{ ...target, kind: 'external' }], observed: true },
          { rows: [target, { ...target, id: 'another-id', created: target.created + 1 }], observed: true },
        ];
        try {
          return cases.map(({ rows, observed }) => {
            data = { ...saved, mesh: [...others, ...rows] };
            inventoryObserved = observed;
            const links = terminalLinksOnRow(active!.term.buffer.active, y, active!.term.cols);
            followLink(original.kind, original.text, new MouseEvent('click'), active!, original.session);
            return { links, selected: active?.id };
          });
        } finally { data = saved; inventoryObserved = observed; }
      }, { name, y, original: original! });
      assert.deepEqual(results, Array.from({ length: 5 }, () => ({ links: [], selected: 'qa-refs' })));
    } finally { await page.context().close(); }
  });

  test('a hovered link in a terminal tracking the mouse cannot navigate to a same-name replacement', { timeout: 600_000 }, async () => {
    const name = 'qa-restarted-link';
    await mesh.newShell(name);
    const page = await openWide(watch([]));
    try {
      await page.waitForFunction(id => find(id)?.kind === 'mesh', name);
      await typeLine(page, String.raw`printf '\033[?1000h'`);
      await page.waitForFunction(() => active!.term.modes.mouseTrackingMode !== 'none');
      const y = await printIds(page, String.raw`printf 'open mesh://qa-%s\n' restarted-link`, `open mesh://${name}`);
      const [link] = await linksOn(page, y);
      assert.equal(link?.kind, 'session');
      assert.equal(link?.text, `mesh://${name}`);
      assert.equal(link?.session?.name, name);
      const original = link?.session?.created;
      assert.ok(Number.isFinite(original));
      const point = await cellPoint(page, y, 'open '.length + 3);
      await page.mouse.move(point.x, point.y);
      await page.waitForFunction(() => active!.termEl.classList.contains('over-link'));
      const response = await fetch(`${mesh.base}/api/kill/${name}`, { method: 'POST',
        headers: { Authorization: `Bearer ${mesh.token()}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ created: original }) });
      assert.equal(response.status, 200, await response.text());
      await mesh.newShell(name);
      await page.waitForFunction(async ({ name, original, y }) => {
        await refresh();
        return terminalLinksOnRow(active!.term.buffer.active, y, active!.term.cols)
          .some(link => link.session?.name === name && link.session.created !== original);
      }, { name, original, y }, { polling: 250, timeout: 30_000 });

      // The mouse has stayed over the original link while the listing changed.
      // A real click must activate that offer, even though a new lookup would
      // now see the replacement.
      await page.mouse.click(point.x, point.y);
      assert.equal(await page.evaluate(() => active?.id), 'qa-refs');
      await page.locator('#flash').filter({ hasText: `Mesh session ${name} is unavailable or no longer active.` }).waitFor({ state: 'visible' });
      // A fresh lookup can now refer to the current incarnation, using a distinct creation time.
      // Allow the listing and the buffer's row positions to settle independently.
      await page.waitForFunction(async ({ name, original }) => {
        await refresh();
        const { buffer, cols } = active!.term;
        for (let row = buffer.active.length - 1; row >= 0; row--) {
          if (buffer.active.getLine(row)?.translateToString(true) !== `open mesh://${name}`) continue;
          return terminalLinksOnRow(buffer.active, row, cols).some(link =>
            link.text === `mesh://${name}` && link.session?.name === name && link.session.created !== original);
        }
        return false;
      }, { name, original }, { polling: 250, timeout: 30_000 });
      await typeLine(page, String.raw`printf '\033[?1000l'`);
      await page.waitForFunction(() => active!.term.modes.mouseTrackingMode === 'none');
    } finally { await page.context().close(); }
  });

  test('a click waits for a new observation when the browser still lists a restarted session', { timeout: 600_000 }, async () => {
    const name = 'qa-stale-listing-link';
    await mesh.newShell(name);
    const page = await openWide(watch([]));
    let release!: () => void;
    try {
      await page.waitForFunction(id => find(id)?.kind === 'mesh', name);
      const y = await printIds(page, String.raw`printf 'open mesh://qa-%s\n' stale-listing-link`, `open mesh://${name}`);
      const [link] = await linksOn(page, y);
      const original = link?.session?.created;
      assert.ok(Number.isFinite(original));
      const point = await cellPoint(page, y, 'open '.length + 3);
      await page.mouse.move(point.x, point.y);

      let held = false, captured!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const ready = new Promise<void>(resolve => { captured = resolve; });
      await page.route('**/api/sessions*', async route => {
        if (held) return route.continue();
        held = true;
        const response = await route.fetch();
        captured();
        await gate;
        await route.fulfill({response});
      });
      // The response in flight now contains the old incarnation. A request
      // made by the click must await the next observation after this one.
      void page.evaluate(() => refresh());
      await ready;
      const response = await fetch(`${mesh.base}/api/kill/${name}`, { method: 'POST',
        headers: { Authorization: `Bearer ${mesh.token()}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ created: original }) });
      assert.equal(response.status, 200, await response.text());
      await mesh.newShell(name);
      assert.equal(await page.evaluate(id => find(id)?.created, name), original);
      await page.mouse.click(point.x, point.y);
      assert.equal(await page.evaluate(() => active?.id), 'qa-refs', 'a listing in flight cannot authorize navigation');
      release();
      await page.locator('#flash').filter({ hasText: `Mesh session ${name} is unavailable or no longer active.` }).waitFor({ state: 'visible' });
      assert.notEqual(await page.evaluate(id => find(id)?.created, name), original);
      assert.equal(await page.evaluate(() => active?.id), 'qa-refs');
    } finally { release?.(); await page.context().close(); }
  });

  test('a link cannot navigate on a failed fresh inventory read', { timeout: 600_000 }, async () => {
    const name = 'qa-failed-listing-link';
    await mesh.newShell(name);
    const page = await openWide(watch([]));
    try {
      await page.waitForFunction(id => find(id)?.kind === 'mesh', name);
      const y = await printIds(page, String.raw`printf 'open qa-%s\n' failed-listing-link`, `open ${name}`);
      const point = await cellPoint(page, y, 'open '.length + 2);
      await page.mouse.move(point.x, point.y);
      await page.route('**/api/sessions*', route => route.fulfill({status: 503}));
      await page.mouse.click(point.x, point.y);
      await page.locator('#flash').filter({ hasText: `Mesh session ${name} is unavailable or no longer active.` }).waitFor({ state: 'visible' });
      assert.equal(await page.evaluate(() => active?.id), 'qa-refs');
    } finally { await page.context().close(); }
  });

  test('a first terminal connection awaiting confirmation never follows a replacement', { timeout: 600_000 }, async () => {
    const name = 'qa-pending-link';
    await mesh.newShell(name);
    const attempts: string[] = [];
    let attempted!: () => void;
    const firstAttempt = new Promise<void>(resolve => { attempted = resolve; });
    const page = await mesh.openPage('qa-refs', {width: 1440, height: 900}, undefined, watch([]), {
      routes: page => page.routeWebSocket(new RegExp(`/ws/${name}\\?`), socket => {
        // Hold the first socket before the server admits and binds it.
        attempts.push(socket.url());
        socket.onMessage(() => {});
        attempted();
      }),
    });
    try {
      await page.waitForFunction(id => find(id)?.kind === 'mesh', name);
      const y = await printIds(page, String.raw`printf 'open qa-%s\n' pending-link`, `open ${name}`);
      const [link] = await linksOn(page, y);
      const original = link?.session?.created;
      assert.ok(Number.isFinite(original));
      const point = await cellPoint(page, y, 'open '.length + 2);
      await page.mouse.move(point.x, point.y);
      await page.mouse.click(point.x, point.y);
      await page.waitForFunction(id => active?.id === id, name, {timeout: 30_000});
      await Promise.race([firstAttempt, new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error('the link did not open a terminal socket')), 15_000).unref();
      })]);
      assert.equal(new URL(attempts[0]!).searchParams.get('created'), String(original));
      const response = await fetch(`${mesh.base}/api/kill/${name}`, { method: 'POST',
        headers: { Authorization: `Bearer ${mesh.token()}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ created: original }) });
      assert.equal(response.status, 200, await response.text());
      await mesh.newShell(name);
      await page.waitForFunction(async ({ name, original }) => {
        await refresh();
        return find(name)?.created !== original;
      }, { name, original }, { polling: 250, timeout: 30_000 });
      await page.locator('#flash').filter({ hasText: `Mesh session ${name} is unavailable or no longer active.` }).waitFor({ state: 'visible' });
      assert.notEqual(await page.evaluate(() => active?.id), name);
      assert.equal(attempts.length, 1, 'a pending link cannot initiate another attachment to the replacement');
    } finally { await page.context().close(); }
  });

  test('at 1440 px: only known ids are links, a hover shows the title, no request storm', { timeout: 600_000 }, async () => {
    const sent: { op: string; at: number }[] = [];
    const page = await openWide(watch(sent));
    const y = await printIds(page);
    const links = await linksOn(page, y);
    assert.deepEqual(links.map(link => [link.kind, link.text]), [['ref', TASK], ['ref', PROJECT], ['ref', QUESTION]],
      'the known ids only: not T-9f9f, not T-12');
    assert.deepEqual(links[0]!.start, [y, columnOf(TASK)]);

    // Hover: the title, as text.
    const task = await cellPoint(page, y, columnOf(TASK) + 2);
    await page.mouse.move(task.x, task.y);
    await page.waitForFunction(() => active!.termEl.title !== '');
    assert.equal(await page.evaluate(() => active!.termEl.title), `Task ${TASK}: Reference task`);
    const unknown = await cellPoint(page, y, columnOf('T-9f9f') + 2);
    await page.mouse.move(unknown.x, unknown.y);
    await page.waitForFunction(() => !active!.termEl.hasAttribute('title'));
    await shot(page, 'references-1440');

    // No storm: the ids are looked at and hovered for 30 s; one read a minute at most, nothing per hover.
    const during = await hoverAround(page, y, sent);
    assert.ok(during.filter(op => op === 'ids').length <= 1, `ids reads in 30 s: ${JSON.stringify(during)}`);
    assert.ok(during.length <= 2, `work reads in 30 s: ${JSON.stringify(during)}`);
    await page.context().close();
  });

  test('at 1440 px: a click opens the task, the question, and the project also when the program tracks the mouse',
    { timeout: 600_000 }, async () => {
      const page = await openWide(watch([]));
      const y = await printIds(page);
      // The task: the Projects view, the Board tab of its project, its sheet.
      const task = await cellPoint(page, y, columnOf(TASK) + 2);
      await page.mouse.move(task.x, task.y);
      await page.mouse.click(task.x, task.y);
      await page.waitForFunction(() => projecting);
      await page.locator('#work-tab-board[aria-selected="true"]').waitFor({ timeout: 60_000 });
      await page.locator('.work-detail-pane .work-detail-heading', { hasText: 'Reference task' }).waitFor({ timeout: 60_000 });
      assert.match(await page.locator('.work-project-head').innerText(), /Second rollout/);
      await shot(page, 'references-task-1440');

      // The question: its task's sheet, Questions tab, with the question.
      await backToSessions(page);
      const question = await cellPoint(page, y, columnOf(QUESTION) + 3);
      await page.mouse.move(question.x, question.y);
      await page.mouse.click(question.x, question.y);
      await page.locator('#work-tab-questions[aria-selected="true"]').waitFor({ timeout: 60_000 });
      await page.locator(`.work-detail-pane [data-question-id="${QUESTION}"]`).waitFor({ timeout: 60_000 });

      // A program that tracks the mouse: the click on the project still opens it, not the program.
      await backToSessions(page);
      await typeLine(page, String.raw`printf '\033[?1000h'`);
      await page.waitForFunction(() => (active as unknown as { term: { modes: { mouseTrackingMode: string } } }).term.modes.mouseTrackingMode !== 'none');
      const project = await cellPoint(page, y, columnOf(PROJECT) + 2);
      await page.mouse.move(project.x, project.y);
      await page.mouse.click(project.x, project.y);
      await page.locator('#work-tab-reprise[aria-selected="true"]').waitFor({ timeout: 60_000 });
      assert.match(await page.locator('.work-project-head').innerText(), /Second rollout/);
      await backToSessions(page);
      await typeLine(page, String.raw`printf '\033[?1000l'`);
      await page.context().close();
    });

  test('a path holding a known id stays a path link; a title that is markup is shown as text', { timeout: 600_000 }, async () => {
    const page = await openWide(watch([]));
    // A file name cut by a soft wrap right after its dot: the terminal's own wrap, so one word over two rows.
    const cols = await page.evaluate(() => active!.term.cols);
    const lead = 'w'.repeat(cols - ` ${TASK}.`.length);
    const y = await printIds(page, String.raw`printf '%s T%s7b7b.md soft\n' ${lead} -`, `${lead} ${TASK}.`);
    assert.ok(y >= 0, 'the first row of the wrapped file name');
    for (const row of [y, y + 1]) {
      assert.deepEqual((await linksOn(page, row)).map(link => [link.kind, link.text]), [['doc', `${TASK}.md`]], `row ${row}`);
    }

    // An agent's hard wrap (12 columns, indented rows): "docs/" "T-7b7b." "md" is one path, and the id on the middle
    // row is offered as a reference too: only the overlap check of the page keeps the path.
    const hard = await page.evaluate(id => {
      const rows = ['read  docs/', `  ${id}.`, '  md now'];
      const buffer = { getLine: (row: number) => rows[row] === undefined ? undefined : {
        length: 12, isWrapped: false,
        getCell: (x: number) => ({ getWidth: () => 1, getChars: () => rows[row]![x] ?? '' }),
      } };
      return [0, 1, 2].map(row => terminalLinksOnRow(buffer, row, 12).map(link => [link.kind, link.text]));
    }, TASK);
    assert.deepEqual(hard, [0, 1, 2].map(() => [['doc', `docs/${TASK}.md`]]), 'the path only, never the reference inside it');

    // A title made of markup: shown as text in the title attribute, never parsed.
    const row = await printIds(page, String.raw`printf 'hostile T%s7c7c\n' -`, `hostile ${HOSTILE}`);
    const point = await cellPoint(page, row, 'hostile '.length + 2);
    await page.mouse.move(point.x, point.y);
    await page.waitForFunction(() => active!.termEl.title !== '');
    assert.equal(await page.evaluate(() => active!.termEl.title), `Task ${HOSTILE}: ${HOSTILE_TITLE}`);
    await page.waitForTimeout(500);
    assert.deepEqual(await page.evaluate(() => [document.querySelectorAll('img[src="x"]').length,
      (window as unknown as { __refsPwned?: number }).__refsPwned ?? null]), [0, null], 'no element made from the title');
    await page.context().close();
  });

  test('at 390 px a tap on a known id opens its sheet, and nothing overflows', { timeout: 600_000 }, async () => {
    const page = await mesh.openPage('qa-refs', { width: 390, height: 844 }, undefined, watch([]), { phone: true });
    await page.waitForFunction(id => references?.lookup(id) != null, TASK, { timeout: 60_000 });
    await page.waitForFunction(() => !document.body.classList.contains('drawer'));
    await page.waitForTimeout(400);   // the drawer slides out
    // A short line: the phone's terminal is narrow.
    const y = await printIds(page, String.raw`printf 'see T%s7b7b or T%s12\n' - -`, `see ${TASK} or T-12`);
    const links = await linksOn(page, y);
    assert.deepEqual(links.map(link => [link.kind, link.text]), [['ref', TASK]], 'the known id only');
    const task = await cellPoint(page, y, 'see '.length + 2);
    await shot(page, 'references-390');
    await page.touchscreen.tap(task.x, task.y);
    await page.waitForFunction(() => projecting, undefined, { timeout: 30_000 });
    await page.locator('.work-detail-pane .work-detail-heading', { hasText: 'Reference task' }).waitFor({ timeout: 60_000 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 0,
      'nothing overflows horizontally');
    await shot(page, 'references-task-390');
    await page.context().close();
  });

  test('without a tracker: nothing is a link, no error, no burst of reads', { timeout: 600_000 }, async () => {
    const sent: { op: string; at: number }[] = [];
    const page = await untracked.openPage('qa-refs', { width: 1440, height: 900 }, undefined, watch(sent));
    await page.waitForFunction(() => references !== null, undefined, { timeout: 60_000 });
    const y = await printIds(page);
    await page.waitForTimeout(10_000);
    assert.deepEqual(await linksOn(page, y), []);
    const task = await cellPoint(page, y, columnOf(TASK) + 2);
    await page.mouse.move(task.x, task.y);
    await page.mouse.click(task.x, task.y);
    await page.waitForTimeout(1_000);
    assert.equal(await page.evaluate(() => projecting), false, 'a click on an unknown id opens nothing');
    assert.equal(sent.filter(entry => entry.op === 'ids').length, 1, 'one read, then none within the minute');
    await page.context().close();
  });

  test('a fresh print waits for clear instead of reusing an identical replay row', { timeout: 600_000 }, async () => {
    const page = await openWide(watch([]));
    const wait = page.waitForFunction.bind(page);
    try {
      await printIds(page);
      await page.evaluate(({command, output}) => {
        const pane = active as any, socket = localTerminalSockets.get(pane.conn.terminal), receive = socket.onmessage, send = pane.send;
        const held: MessageEvent[] = [];
        socket.onmessage = (event: MessageEvent) => held.push(event);
        pane.send = function(text: string, ...args: unknown[]) {
          if (text === command + '\r') {
            const buffer = pane.term.buffer.active;
            for (let y = 0; y < buffer.length; y++) {
              if (buffer.getLine(y)?.translateToString(true) === output)
                throw Error('the old replay row still satisfies the next print');
            }
          }
          return send.call(this, text, ...args);
        };
        (window as any).referencePrintGate = {
          held,
          release() {socket.onmessage = receive; for (const event of held.splice(0)) receive.call(socket, event);},
          dispose() {this.release(); pane.send = send;},
        };
      }, {command: PRINT, output: OUTPUT});
      // Deliver the real clear response when the helper first asks for readiness.
      // The old helper sends PRINT first and fails the stale-row guard above.
      page.waitForFunction = (async (...args: Parameters<Page['waitForFunction']>) => {
        page.waitForFunction = wait;
        await wait(() => (window as any).referencePrintGate.held.length > 0);
        await page.evaluate(() => (window as any).referencePrintGate.release());
        return wait(...args);
      }) as typeof page.waitForFunction;
      const y = await printIds(page);
      assert.equal((await linksOn(page, y))[0]?.text, TASK);
      const point = await cellPoint(page, y, columnOf(TASK) + 2);
      await page.mouse.move(point.x, point.y);
      await wait(() => active!.termEl.title === 'Task T-7b7b: Reference task');
      await page.mouse.click(point.x, point.y);
      await wait(() => projecting);
    } finally {
      page.waitForFunction = wait;
      try {await page.evaluate(() => (window as any).referencePrintGate?.dispose());}
      finally {await page.context().close();}
    }
  });
});
