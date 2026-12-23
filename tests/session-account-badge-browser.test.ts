// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Real app/CSS/i18n with a synthetic listing and intercepted terminal WebSockets.
// No native host, PTY, agent or OAuth login is needed. The badge describes Mesh
// account metadata, never an authenticated provider identity.
// Needs MESH_CHROMIUM; MESH_REQUIRE_BROWSER=1 makes its absence a failure.
// MESH_SHOT_DIR optionally saves the synthetic list and pane screenshots.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {after, before, describe, test} from 'node:test';
import {chromium, type Browser, type Locator, type Page} from 'playwright-core';
import {type Mesh, startMesh} from './mesh-server-lib.ts';
import {chromiumLaunchOptions, READY_TIMEOUT_MS} from './helpers/browser-launch.ts';
import {parse} from '../static/client-presentation.ts';

const CHROMIUM = process.env.MESH_CHROMIUM ?? '';
const SHOTS = process.env.MESH_SHOT_DIR ?? '';
const skip = !CHROMIUM && !process.env.MESH_REQUIRE_BROWSER ? 'MESH_CHROMIUM not set' : false;
const WORDING = {
  en: {locale: 'en-US', label: 'Mesh default',
    title: 'No Mesh account alias recorded; the active login is not verified.', named: 'Account: '},
  fr: {locale: 'fr-FR', label: 'Défaut Mesh',
    title: 'Aucun alias de compte Mesh enregistré ; la connexion effective n’est pas vérifiée.', named: 'Compte : '},
} as const;
type Fixture = {id: string; agent: {type: string; status: string; session_id?: string} | null; known_agent?: string;
  account?: string | null; account_label?: string; badge: 'default' | 'named' | 'none'};
const SESSIONS: Fixture[] = [
  {id: 'badge-claude-default', agent: {type: 'claude', status: 'idle', session_id: '44444444-4444-4444-4444-444444444444'}, badge: 'default'},
  {id: 'badge-codex-default', agent: {type: 'codex', status: 'idle'}, account: '', badge: 'default'},
  {id: 'badge-known-claude-default', agent: null, known_agent: 'claude', account: null, badge: 'default'},
  {id: 'badge-claude-named', agent: {type: 'claude', status: 'idle', session_id: '11111111-1111-1111-1111-111111111111'}, account: 'work', account_label: 'Work alias', badge: 'named'},
  {id: 'badge-codex-named', agent: {type: 'codex', status: 'idle', session_id: '22222222-2222-2222-2222-222222222222'}, account: 'personal', account_label: 'Personal alias', badge: 'named'},
  {id: 'badge-shell', agent: null, account: null, badge: 'none'},
  {id: 'badge-pi', agent: null, known_agent: 'pi', badge: 'none'},
  {id: 'badge-fixture-default', agent: null, known_agent: 'fixture-badge', badge: 'default'},
];
declare const active: {id: string | null} | null;
declare function refresh(): Promise<void>;

async function drawer(page: Page, phone: boolean): Promise<void> {
  if (phone && !await page.evaluate(() => document.body.classList.contains('drawer'))) {
    await page.locator('#btn-menu').click();
    await page.waitForFunction(() => document.body.classList.contains('drawer'));
  }
  // The class starts a slide transition; measure only after it has finished.
  if (phone) await page.waitForFunction(() => getComputedStyle(document.querySelector('#side')!).transform === 'none');
}

async function fits(page: Page, badge?: Locator): Promise<void> {
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'no horizontal page overflow');
  if (!badge) return;
  const box = await badge.boundingBox();
  const width = page.viewportSize()!.width;
  assert.ok(box && box.width > 0 && box.x >= -1 && box.x + box.width <= width + 1,
    'the account badge is visible inside the viewport');
  assert.equal(await badge.evaluate(element => element.scrollWidth <= element.clientWidth + 1), true,
    'the short metadata label is not clipped');
}

async function shot(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, {recursive: true});
  await page.screenshot({path: path.join(SHOTS, `account-badge-${name}.png`), fullPage: true, animations: 'disabled'});
}

describe('Mesh account metadata badges in list and terminal header', {skip}, () => {
  let mesh: Mesh;
  let browser: Browser;
  let fixtureCatalogue: unknown;
  before(async () => {
    mesh = await startMesh('account-badge-ui-');
    browser = await chromium.launch(chromiumLaunchOptions(CHROMIUM, ['--no-sandbox', '--mute-audio']));
    const owner = await browser.newContext();
    try {
      const login = await owner.request.post(`${mesh.base}/login`, {form: {token: mesh.token()}, maxRedirects: 0});
      assert.equal(login.status(), 302);
      const response = await owner.request.get(`${mesh.base}/api/config`);
      assert.equal(response.status(), 200, 'the actual native declarations are read with an owner cookie');
      const native = (await response.json()).client_capabilities;
      const parsed = parse(native);
      assert.ok(parsed, 'the real parser accepts the complete native catalogue');
      assert.equal(parsed.values().length, 8);
      assert.deepEqual(parsed.values().filter(client => client.account?.profilePolicy?.mode === 'configuration')
        .map(client => client.name).sort(), ['claude', 'codex']);
      const fake = {name: 'fixture-badge', activity: {idle_support: 'unavailable'},
        terminal: {newline: 'ordinary', scroll_recovery: null},
        history: {support: 'unavailable', manual_resume: null}, presets: ['fixture-badge'],
        account: {profile_policy: {mode: 'configuration', backend: 'fixture-backend', label: 'Independent account'},
          managed_launch: false}, observation: {notices: []}};
      fixtureCatalogue = {...native, clients: [...native.clients, fake]};
      assert.ok(parse(fixtureCatalogue), 'the independent declaration extends only the test listing');
    } finally { await owner.close(); }
  });
  after(async () => {
    try { await browser?.close(); }
    finally { await mesh?.stop(); }
  });

  for (const width of [1440, 390]) for (const language of ['en', 'fr'] as const) {
    test(`${language}, ${width}px: default, named aliases and non-agent transitions`, async () => {
      const wording = WORDING[language];
      const phone = width === 390;
      const storageBlocked = phone && language === 'fr';
      const context = await browser.newContext({locale: wording.locale, viewport: {width, height: 900},
        isMobile: phone, hasTouch: phone, serviceWorkers: 'block'});
      if (storageBlocked) await context.addInitScript(() => {
        const original = Storage.prototype.setItem;
        Storage.prototype.setItem = function(key, value) {
          if (key.endsWith('.account-colors.v1')) throw new DOMException('blocked', 'SecurityError');
          return original.call(this, key, value);
        };
      });
      let pageForCleanup: Page | undefined;
      try {
        const page = await context.newPage();
        pageForCleanup = page;
        page.setDefaultTimeout(READY_TIMEOUT_MS);
        const problems: string[] = [];
        const mutations: string[] = [];
        const sockets: string[] = [];
        const sessionList = structuredClone(SESSIONS);
        page.on('pageerror', error => problems.push(String(error)));
        // All polls, including deltas, get a complete deterministic snapshot.
        // Fulfill directly: no live APIResponse/route.fetch survives teardown.
        await page.route('**/api/sessions*', route => route.fulfill({json: {
          client_capabilities: fixtureCatalogue,
          mesh: sessionList.map(({badge: _badge, ...session}, index) => ({...session, kind: 'mesh', name: session.id,
            label: session.id, created: 1000 + index, activity: 1000 + index, attached: 0, cwd: mesh.home,
            folder: null, rank: index, notice: null})),
          external: [], folders: [], moved: {}, opens: {}, home: mesh.home, now: 2000, gen: 1, full: true,
        }}));
        // Actual control routes: kill also carries restart decisions. Include
        // action claim/decision, restore/discard and history-based creation.
        await page.route(url => /^\/api\/(?:new|adopt|kill\/[^/]+|restore(?:\/discard)?|history\/resume|session-actions\/[^/]+\/(?:claim|decision))$/.test(url.pathname), route => {
          mutations.push(`${route.request().method()} ${new URL(route.request().url()).pathname}`);
          return route.fulfill({status: 409, body: 'The badge fixture never starts or changes sessions'});
        });
        await page.routeWebSocket(url => /^\/ws\/[^/]+$/.test(url.pathname), socket => {
          const name = decodeURIComponent(new URL(socket.url()).pathname.slice('/ws/'.length));
          assert.ok(SESSIONS.some(session => session.id === name), 'only synthetic terminals are opened');
          sockets.push(name);
          socket.onMessage(() => {}); // deliberately no connectToServer: no native PTY exists
        });
        await page.goto(`${mesh.base}/login?token=${encodeURIComponent(mesh.token())}`);
        await page.goto(`${mesh.base}/`);
        await page.waitForFunction(lang => document.documentElement.lang === lang, language);
        await page.locator(`#list .item[data-id="${SESSIONS[0]!.id}"]`).waitFor({state: 'attached'});
        await drawer(page, phone);

        for (const session of SESSIONS) {
          const row = page.locator(`#list .item[data-id="${session.id}"]`);
          await row.waitFor({state: 'visible'});
          await row.scrollIntoViewIfNeeded();
          const badge = row.locator('.account-badge');
          if (session.badge === 'none') {
            assert.equal(await badge.count(), 0, `${session.id}: no invented default badge`);
          } else {
            const label = session.badge === 'default' ? wording.label : session.account_label!;
            const title = session.badge === 'default' ? wording.title : wording.named + label;
            assert.equal(await badge.textContent(), label);
            assert.equal(await badge.getAttribute('title'), title, 'metadata wording, never a verified OAuth identity');
            await fits(page, badge);
          }
        }
        const workBadge = page.locator('#list .item:not(.hitem)[data-id="badge-claude-named"] .account-badge');
        const personalBadge = page.locator('#list .item:not(.hitem)[data-id="badge-codex-named"] .account-badge');
        assert.notEqual(await workBadge.getAttribute('data-account-color'), await personalBadge.getAttribute('data-account-color'));
        assert.notEqual(await workBadge.evaluate(e => getComputedStyle(e).backgroundColor),
          await personalBadge.evaluate(e => getComputedStyle(e).backgroundColor), 'different accounts are visually distinct');
        await shot(page, `${width}-${language}-list`);

        // Reuse the active pane: leaving a default/named account for a plain
        // shell must clear both text and tooltip, not retain an old identity.
        for (const session of [...SESSIONS, SESSIONS[0]!]) {
          await drawer(page, phone);
          await page.locator(`#list .item[data-id="${session.id}"]`).click();
          const expectedText = session.badge === 'none' ? '' : session.badge === 'default' ? wording.label : session.account_label!;
          const expectedTitle = session.badge === 'none' ? '' : session.badge === 'default' ? wording.title : wording.named + expectedText;
          await page.waitForFunction(expected => {
            const badge = document.querySelector<HTMLElement>('#panes .pane.active .p-account');
            return active?.id === expected.id && badge?.textContent === expected.text
              && badge.title === expected.title && badge.hidden === expected.hidden;
          }, {id: session.id, text: expectedText, title: expectedTitle, hidden: session.badge === 'none'});
          const badge = page.locator('#panes .pane.active .p-account');
          if (session.badge === 'none') {
            assert.equal(await badge.isVisible(), false);
            assert.equal(await badge.textContent(), '');
            assert.equal(await badge.getAttribute('title'), '');
          } else {
            const label = session.badge === 'default' ? wording.label : session.account_label!;
            await page.waitForFunction(text => document.querySelector('#panes .pane.active .p-account')?.textContent === text, label);
            assert.equal(await badge.isVisible(), true);
            assert.equal(await badge.getAttribute('title'), session.badge === 'default' ? wording.title : wording.named + label);
            await fits(page, badge);
          }
          await shot(page, `${width}-${language}-${session.id}`);
        }
        await drawer(page, phone);
        // Storage events defer a list redraw while a row retains focus. Exercise
        // that contract, then release focus as the owner moves to the filter.
        await page.locator('#list .item[data-id="badge-claude-default"]').focus();
        await page.evaluate(() => {
          localStorage.setItem('mesh.pinnedSessions', JSON.stringify([
            {agent: 'claude', id: '11111111-1111-1111-1111-111111111111', label: 'work'},
            {agent: 'codex', id: '22222222-2222-2222-2222-222222222222', label: 'personal'},
            {agent: 'codex', id: '33333333-3333-3333-3333-333333333333', label: 'offline'},
            {agent: 'claude', id: '44444444-4444-4444-4444-444444444444', label: 'default'},
          ]));
          window.dispatchEvent(new StorageEvent('storage', {key: 'mesh.pinnedSessions'}));
        });
        assert.equal(await page.locator('.pinned-sessions').count(), 0, 'the focused row holds the list redraw');
        await page.locator('#filter').focus();
        const pinnedWork = page.locator('.pinned-sessions .item[data-id="badge-claude-named"] .account-badge');
        const pinnedPersonal = page.locator('.pinned-sessions .item[data-id="badge-codex-named"] .account-badge');
        await pinnedWork.waitFor({state: 'visible'});
        assert.equal(await pinnedWork.textContent(), 'Work alias');
        assert.equal(await pinnedWork.getAttribute('data-account-color'), await workBadge.getAttribute('data-account-color'));
        assert.equal(await pinnedPersonal.getAttribute('data-account-color'), await personalBadge.getAttribute('data-account-color'));
        assert.equal(await page.locator('.pinned-sessions .item[data-id="badge-claude-default"] .account-badge').textContent(), wording.label);
        assert.equal(await page.locator('.pinned-sessions .item[data-id^="h:"] .account-badge').count(), 0,
          'an offline pin does not invent an account');
        const focusedPin = page.locator('.pinned-sessions .item[data-id="badge-claude-named"]');
        await focusedPin.focus();
        const updated = sessionList.find(s => s.id === 'badge-claude-named')!;
        updated.account = 'personal';
        updated.account_label = 'Personal alias';
        await page.evaluate(() => refresh());
        await page.waitForFunction(() => document.querySelector('.pinned-sessions .item[data-id="badge-claude-named"] .account-badge')?.textContent === 'Personal alias');
        assert.equal(await pinnedWork.getAttribute('data-account-color'), await personalBadge.getAttribute('data-account-color'),
          'a changed account is reflected consistently in the pinned row');
        assert.equal(await focusedPin.evaluate(e => document.activeElement === e), true, 'the focused pin keeps focus');
        await page.locator('#filter').focus();
        const collisionA: Fixture = {id: 'collision-a', agent: {type: 'codex', status: 'idle'},
          account: 'collision-3', account_label: 'Collision A', badge: 'named'};
        const collisionB: Fixture = {id: 'collision-b', agent: {type: 'codex', status: 'idle'},
          account: 'collision-21', account_label: 'Collision B', badge: 'named'};
        const collisionBadge = (id: string) => page.locator(`#list .item:not(.hitem)[data-id="${id}"] .account-badge`);
        sessionList.push(collisionA);
        await page.evaluate(() => refresh());
        await collisionBadge('collision-a').waitFor({state: 'attached'});
        const colorA = await collisionBadge('collision-a').getAttribute('data-account-color');
        sessionList.push(collisionB);
        await page.evaluate(() => refresh());
        await collisionBadge('collision-b').waitFor({state: 'attached'});
        const colorB = await collisionBadge('collision-b').getAttribute('data-account-color');
        assert.notEqual(colorA, colorB, 'colliding aliases receive distinct colors');
        assert.equal(await collisionBadge('collision-a').getAttribute('data-account-color'), colorA, 'adding another alias keeps the first color');
        sessionList.splice(sessionList.indexOf(collisionA), 1);
        await page.evaluate(() => refresh());
        await collisionBadge('collision-a').waitFor({state: 'detached'});
        assert.equal(await collisionBadge('collision-b').getAttribute('data-account-color'), colorB, 'removal keeps the other color');
        sessionList.push(collisionA);
        await page.evaluate(() => refresh());
        await collisionBadge('collision-a').waitFor({state: 'attached'});
        assert.equal(await collisionBadge('collision-a').getAttribute('data-account-color'), colorA, 'returning alias keeps its color');
        await page.reload();
        await drawer(page, phone);
        await collisionBadge('collision-a').waitFor({state: 'attached'});
        await page.waitForFunction(() => {
          const a = document.querySelector('#list .item[data-id="collision-a"] .account-badge')?.getAttribute('data-account-color');
          const b = document.querySelector('#list .item[data-id="collision-b"] .account-badge')?.getAttribute('data-account-color');
          return typeof a === 'string' && typeof b === 'string' && a !== b;
        });
        const reloadedA = await collisionBadge('collision-a').getAttribute('data-account-color');
        const reloadedB = await collisionBadge('collision-b').getAttribute('data-account-color');
        assert.notEqual(reloadedA, reloadedB, 'collisions stay distinct after reload');
        if (!storageBlocked) {
          assert.equal(reloadedA, colorA, 'the color survives reload');
          assert.equal(reloadedB, colorB, 'the second color survives reload');

          // Fill the historical registry, then bring back inactive accounts
          // whose old slots collide with accounts already visible.
          await page.evaluate(() => {
            const key = Object.keys(localStorage).find(k => k.endsWith('.account-colors.v1'))!;
            localStorage.setItem(key, JSON.stringify(Array.from({length: 12}, (_, i) => [`history-${i}`, i])));
          });
          const newAccount: Fixture = {id: 'saturation-new', agent: {type: 'codex', status: 'idle'},
            account: 'new-after-saturation', account_label: 'New', badge: 'named'};
          sessionList.splice(0, sessionList.length, newAccount);
          await page.reload();
          await drawer(page, phone);
          await collisionBadge('saturation-new').waitFor({state: 'attached'});
          const newColor = await collisionBadge('saturation-new').getAttribute('data-account-color');
          const oldAccount: Fixture = {id: 'saturation-old', agent: {type: 'codex', status: 'idle'},
            account: `history-${newColor}`, account_label: 'Old', badge: 'named'};
          sessionList.push(oldAccount);
          await page.evaluate(() => refresh());
          await collisionBadge('saturation-old').waitFor({state: 'attached'});
          const oldColor = await collisionBadge('saturation-old').getAttribute('data-account-color');
          assert.notEqual(oldColor, newColor, 'a returning historical alias gets a free active slot');
          assert.equal(await collisionBadge('saturation-new').getAttribute('data-account-color'), newColor, 'the active alias keeps its slot');
          const otherAccount: Fixture = {id: 'saturation-other', agent: {type: 'codex', status: 'idle'},
            account: `history-${oldColor}`, account_label: 'Other', badge: 'named'};
          sessionList.splice(1, 1);
          await page.evaluate(() => refresh());
          await collisionBadge('saturation-old').waitFor({state: 'detached'});
          sessionList.push(oldAccount, otherAccount);
          await page.evaluate(() => refresh());
          await collisionBadge('saturation-other').waitFor({state: 'attached'});
          const activeColors = await Promise.all(['saturation-new', 'saturation-old', 'saturation-other']
            .map(id => collisionBadge(id).getAttribute('data-account-color')));
          assert.equal(new Set(activeColors).size, 3, 'simultaneously returning aliases get distinct slots');
          assert.equal(activeColors[0], newColor, 'the existing active alias remains stable');
          await page.reload();
          await drawer(page, phone);
          await collisionBadge('saturation-other').waitFor({state: 'attached'});
          await page.waitForFunction(expected => ['saturation-new', 'saturation-old', 'saturation-other']
            .every((id, index) => document.querySelector(`#list .item[data-id="${id}"] .account-badge`)
              ?.getAttribute('data-account-color') === expected[index]), activeColors);
          const afterReload = await Promise.all(['saturation-new', 'saturation-old', 'saturation-other']
            .map(id => collisionBadge(id).getAttribute('data-account-color')));
          assert.deepEqual(afterReload, activeColors, 'resolved active slots survive reload');
        } else {
          assert.equal(await page.evaluate(() => Object.keys(localStorage).some(k => k.endsWith('.account-colors.v1'))), false,
            'the interface remains usable when color storage is unavailable');
        }
        // Some desktop layouts do not open a terminal socket during this
        // interaction. Any socket that is opened is still intercepted above.
        assert.deepEqual(mutations, [], 'no creation, kill/restart, adopt, action decision or restore API was requested');
        assert.deepEqual(problems, [], 'no uncaught page error');
      } finally {
        try { await pageForCleanup?.unrouteAll({behavior: 'wait'}); }
        finally { await context.close(); }
      }
    });
  }

  test('windowed scroll retains latest account on unheld rows while focus is held', async () => {
    const context = await browser.newContext({viewport: {width: 1440, height: 900}, serviceWorkers: 'block'});
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(READY_TIMEOUT_MS);
      const rows = Array.from({length: 220}, (_, index) => ({
        id: `window-${String(index).padStart(3, '0')}`, kind: 'mesh', name: `window-${String(index).padStart(3, '0')}`,
        agent: {type: 'codex', status: 'idle'}, account: 'before', account_label: 'Before',
        created: 1000 + index, activity: 1000 + index, attached: 0, cwd: mesh.home,
        folder: null, rank: index, notice: null,
      }));
      await page.route('**/api/sessions*', route => route.fulfill({json: {
        client_capabilities: fixtureCatalogue,
        mesh: rows, external: [], folders: [], moved: {}, opens: {}, home: mesh.home, now: 2000, gen: 1, full: true,
      }}));
      await page.routeWebSocket('**/ws/**', socket => socket.onMessage(() => {}));
      await page.goto(`${mesh.base}/login?token=${encodeURIComponent(mesh.token())}`);
      await page.goto(`${mesh.base}/`);
      const held = page.locator('#list .item[data-id="window-000"]');
      const other = page.locator('#list .item[data-id="window-001"]');
      await held.waitFor({state: 'visible'});
      await other.waitFor({state: 'visible'});
      assert.equal(await page.locator('#list .vrun').count() > 0, true, 'the list is windowed');
      await held.focus();
      rows[0]!.account = rows[1]!.account = 'after';
      rows[0]!.account_label = rows[1]!.account_label = 'After';
      await page.evaluate(() => refresh());
      await page.waitForFunction(() => [...document.querySelectorAll('#list .item[data-id="window-000"] .account-badge, #list .item[data-id="window-001"] .account-badge')]
        .every(el => el.textContent === 'After'));
      const before = await held.locator('.account-badge').elementHandle();
      await page.locator('#list').evaluate(el => { el.scrollTop += 12; el.dispatchEvent(new Event('scroll')); });
      await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      assert.equal(await other.locator('.account-badge').textContent(), 'After', 'scroll redraw uses the latest account');
      assert.equal(await held.locator('.account-badge').textContent(), 'After', 'the held badge is unchanged');
      assert.equal(await held.locator('.account-badge').evaluate((el, previous) => el === previous, before), true,
        'the held badge node is preserved');
      assert.equal(await held.evaluate(el => document.activeElement === el), true, 'focus remains on the held row');
    } finally { await context.close(); }
  });
});
