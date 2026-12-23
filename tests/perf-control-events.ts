// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Standalone qualification benchmark, not a timing-sensitive test. Run in each built checkout:
//   export MESH_WEB_CMD="$PWD/ocaml/_build/default/web/mesh_web_main.exe"
//   export MESH_PTYHOST_CMD="$PWD/ocaml/_build/default/bin/mesh_ptyhost_main.exe"
//   export MESH_MESH_HISTORY_CMD="$PWD/ocaml/_build/default/bin/mesh_history_main.exe"
//   MESH_CHROMIUM=... node --experimental-strip-types tests/perf-control-events.ts
// PERF_SAMPLES (default 30), PERF_CASES (comma-separated scenario names), PERF_IDLE_MS (default 20000),
// PERF_LIFECYCLE_SAMPLES (default 3 per desktop approval scenario) and PERF_BURST_SIZE (default 10).
// Set PERF_EXPECT_CONTROL=1 on the corrected tree to record an error if its control socket is unavailable.
// JSON lines include individual trials and nearest-rank distributions. The delayed cases hold an
// actual inventory response in Chromium, after the backend has produced it; no listing is fabricated.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {chromium, type CDPSession, type Request} from 'playwright-core';
import {AgentMesh} from './helpers/agent-mail-mesh.ts';
import {chromiumLaunchOptions, READY_TIMEOUT_MS} from './helpers/browser-launch.ts';
import {runServer, scratchHome} from './mesh-server-lib.ts';
import {writeDoc} from './browser-fixtures/batch0-harness.ts';

const samples = Number(process.env.PERF_SAMPLES ?? 30);
const timeout = Number(process.env.PERF_TIMEOUT_MS ?? 30000);
const idleMs = Number(process.env.PERF_IDLE_MS ?? 20000);
const lifecycleSamples = Number(process.env.PERF_LIFECYCLE_SAMPLES ?? 3);
const burstSize = Number(process.env.PERF_BURST_SIZE ?? 10);
assert.ok(Number.isInteger(samples) && samples > 0);
assert.ok(Number.isInteger(lifecycleSamples) && lifecycleSamples >= 0 && Number.isInteger(burstSize) && burstSize >= 0 && burstSize <= 20);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const now = () => performance.now();
const inventory = (url: string) => new URL(url).pathname === '/api/sessions';
const control = (url: string) => new URL(url).pathname === '/ws/control/events';
const offsets = [50, 1200, 2400];
const dialogIds = {mail: 'dlg-agent-mail-consent', session: 'dlg-session-request', forge: 'dlg-forge-watch-request'};
type Approval = keyof typeof dialogIds;
type Kind = 'open' | Approval;
type Trial = {scenario: string; i: number; offset: number; ack?: number; receipt?: number; inventoryReceipt?: number;
  controlReceipt?: number; applied?: number; dispatch?: number; view?: number; visible?: number;
  available?: number; store?: number; claim?: number; decision?: number; withdrawn?: number;
  controlHealthyAtStart?: boolean; controlInterrupted?: boolean; error?: string; failedStage?: string};
type Projection = {at: number; source: 'inventory' | 'control'; body: string};
const output = (value: object) => console.log(JSON.stringify(value));
const rounded = (n: number) => Math.round(n * 10) / 10;
function distribution(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  return {n: sorted.length, p50: sorted.length ? rounded(sorted[Math.ceil(sorted.length * .50) - 1]!) : null,
    p95: sorted.length ? rounded(sorted[Math.ceil(sorted.length * .95) - 1]!) : null,
    max: sorted.length ? rounded(sorted.at(-1)!) : null};
}
function summarize(scenario: string, trials: Trial[]) {
  const metrics = ['receipt', 'inventoryReceipt', 'controlReceipt', 'applied', 'dispatch', 'view', 'visible',
    'available', 'store', 'claim', 'withdrawn'] as const;
  const primary = scenario.startsWith('open-') ? 'dispatch' : 'available';
  output({type: 'summary', scenario, attempted: trials.length, errors: trials.filter(t => t.error).length,
    timeouts: trials.filter(t => t.error === 'timeout').length,
    primary, above500ms: trials.filter(t => t.ack !== undefined && t[primary] !== undefined && t[primary]! - t.ack > 500).length,
    missingPrimary: trials.filter(t => t.ack === undefined || t[primary] === undefined).length,
    ack: distribution(trials.flatMap(t => t.ack === undefined ? [] : [t.ack])),
    afterAck: Object.fromEntries(metrics.map(metric => [metric, distribution(trials.flatMap(t =>
      t.ack === undefined || t[metric] === undefined ? [] : [t[metric]! - (metric === 'withdrawn' ? t.decision! : t.ack)]))]))});
}

// Linux native process CPU ticks (reported in ticks, without assuming the kernel clock rate).
function cpuTicks(pid: number | undefined): number | undefined {
  if (!pid) return undefined;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return Number(fields[11]) + Number(fields[12]);
  } catch { return undefined; }
}
async function browserCpu(cdp: CDPSession) {
  const {metrics} = await cdp.send('Performance.getMetrics');
  return metrics.find(m => m.name === 'TaskDuration')?.value ?? 0;
}

declare const panes: {id: string; goBack(): void}[];
declare const restoringWorkspace: boolean;
declare function pendingMobileDecisions(): {id: string}[];
declare function closePane(pane: unknown): void;

async function run(kind: Kind, mobile: boolean, delayed: boolean) {
  const scenario = `${kind}-${mobile ? 'mobile' : 'desktop'}-${delayed ? 'held' : 'natural'}`;
  if (process.env.PERF_CASES && !process.env.PERF_CASES.split(',').includes(scenario)) return;
  let serverPid: number | undefined;
  const lab = await AgentMesh.start('control-perf-', ['alpha', 'beta'], {
    scratchHome: async (prefix, env) => {
      const where = await scratchHome(prefix, {...env, MESH_SESSIONS_WAIT: undefined, MESH_TEST_SESSIONS_COMPLETE: undefined,
        MESH_FORGE_WATCH_AUTO_APPROVE: undefined});
      const tokens = path.join(where.confDir, 'forge-watch', 'tokens');
      fs.mkdirSync(tokens, {recursive: true, mode: 0o700});
      fs.writeFileSync(path.join(tokens, 'forge.invalid'), 'fixture\n', {mode: 0o600});
      return where;
    },
    runServer: async (...args) => {
      const result = await runServer(...args);
      serverPid = result.child.pid;
      return result;
    },
  });
  let browser;
  try {
    browser = await chromium.launch(chromiumLaunchOptions(process.env.MESH_CHROMIUM!, ['--no-sandbox', '--mute-audio']));
    const viewport = mobile ? {width: 390, height: 844} : {width: 1500, height: 1000};
    output({type: 'configuration', scenario, browser: browser.version(), node: process.version, viewport,
      samples, offsetsMs: offsets, inventoryHoldMs: delayed ? 6000 : 0, timeoutMs: timeout});
    const context = await browser.newContext({locale: 'en-US', viewport});
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await cdp.send('Performance.enable');
    await cdp.send('Network.enable');
    let inventoryBytes = 0, inventoryRequests = 0, controlBytes = 0, controlFrames = 0;
    let controlHealthy = false;
    let projection: Projection[] = [];
    let trial: Trial | undefined;
    let started = 0;
    let delayedUntil = 0;
    const requests = new Map<string, string>();
    cdp.on('Network.requestWillBeSent', e => {
      if (inventory(e.request.url)) { requests.set(e.requestId, 'inventory'); inventoryRequests++; }
    });
    cdp.on('Network.loadingFinished', e => {
      if (requests.delete(e.requestId)) inventoryBytes += e.encodedDataLength;
    });
    page.on('websocket', ws => {
      if (!control(ws.url())) return;
      ws.on('framereceived', ({payload}) => {
        controlHealthy = true;
        controlFrames++; controlBytes += Buffer.byteLength(payload);
        if (trial) projection.push({at: now() - started, source: 'control', body: String(payload)});
      });
      ws.on('framesent', ({payload}) => { controlBytes += Buffer.byteLength(payload); });
      ws.on('close', () => {
        controlHealthy = false;
        if (trial) trial.controlInterrupted = true;
      });
    });
    page.on('response', async response => {
      if (inventory(response.url()) && trial) {
        const receivingTrial = trial;
        try {
          const body = await response.text();
          if (trial === receivingTrial) projection.push({at: now() - started, source: 'inventory', body});
        } catch { /* an aborted response is measured as absent */ }
      }
    });
    page.on('request', request => {
      if (!trial) return;
      const pathname = new URL(request.url()).pathname;
      if (pathname === '/api/view' && request.method() === 'POST') trial.dispatch ??= now() - started;
      if (pathname.startsWith('/view/') && request.method() === 'GET') trial.view ??= now() - started;
      if (pathname.endsWith('/claim')) trial.claim ??= now() - started;
    });
    await page.goto(`${lab.mesh.base}/login?token=${encodeURIComponent(lab.mesh.token())}`);
    await page.goto('about:blank');
    await page.goto(`${lab.mesh.base}/#beta`);
    await page.waitForFunction(() => panes.some(pane => pane.id === 'beta') && !restoringWorkspace, undefined, {timeout: READY_TIMEOUT_MS});
    await page.bringToFront();
    await page.waitForResponse(r => inventory(r.url()) && new URL(r.url()).searchParams.has('since'), {timeout});
    if (idleMs > 0) {
      const before = {inventoryBytes, inventoryRequests, controlBytes, controlFrames, browserCpu: await browserCpu(cdp), serverTicks: cpuTicks(serverPid)};
      await sleep(idleMs);
      const endTicks = cpuTicks(serverPid);
      output({type: 'idle', scenario, seconds: idleMs / 1000, inventoryBytes: inventoryBytes - before.inventoryBytes,
        inventoryRequests: inventoryRequests - before.inventoryRequests, controlPayloadBytes: controlBytes - before.controlBytes,
        controlFrames: controlFrames - before.controlFrames, browserTaskSeconds: await browserCpu(cdp) - before.browserCpu,
        serverCpuTicks: endTicks !== undefined && before.serverTicks !== undefined ? endTicks - before.serverTicks : null});
    }
    if (delayed) {
      await page.route(url => url.pathname === '/api/sessions', async route => {
        try {
          const response = await route.fetch();
          delayedUntil = now() + 6000;
          await sleep(6000);
          await route.fulfill({response});
        } catch { /* the page may close during the hold */ }
        finally { delayedUntil = 0; }
      });
    }
    const trials: Trial[] = [];
    for (let i = 0; i < samples; i++) {
      const offset = offsets[i % offsets.length]!;
      const current: Trial = {scenario, i, offset};
      trials.push(current);
      let id = '';
      let stage = 'ready';
      const observations: Promise<unknown>[] = [];
      try {
        // The mobile decision drawer stays open after answering a request. Each trial
        // begins in the normal pane view, so a later menu click cannot close the drawer.
        if (mobile && kind !== 'open') {
          const closeDrawer = page.locator('body.drawer #btn-close-sessions');
          if (await closeDrawer.isVisible()) await closeDrawer.click({timeout});
          await page.waitForFunction(() => !document.body.classList.contains('drawer'), undefined, {timeout});
        }
        if (kind !== 'open') await page.waitForFunction(() => pendingMobileDecisions().length === 0 && !document.querySelector('dialog:modal'), undefined, {timeout});
        stage = 'inventory-phase';
        if (delayed) {
          const deadline = now() + timeout;
          // Start each trial during a new held response, balancing the offsets within that hold.
          while (delayedUntil && now() < deadline) await sleep(20);
          while (!delayedUntil && now() < deadline) await sleep(20);
          assert.ok(delayedUntil, 'no held inventory response');
        } else {
          await page.waitForResponse(r => inventory(r.url()) && new URL(r.url()).searchParams.has('since'), {timeout});
        }
        await sleep(offset);
        trial = current;
        projection = [];
        started = now();
        current.controlHealthyAtStart = controlHealthy;
        if (process.env.PERF_EXPECT_CONTROL === '1') assert.ok(controlHealthy, 'no established control transport');
        stage = 'ack';
        if (kind === 'open') {
          const filename = `synthetic-${i}.html`;
          const target = writeDoc(lab.mesh.home, filename, `<!doctype html><h1>Sample ${i}</h1>`);
          id = target;
          const visible = page.waitForEvent('framenavigated', {predicate: f => new URL(f.url()).pathname.endsWith(`/${filename}`), timeout})
            .then(frame => frame.waitForFunction(() => {
              const heading = document.querySelector('h1');
              return heading && heading.getClientRects().length > 0 && getComputedStyle(heading).visibility === 'visible';
            }, undefined, {timeout}))
            .then(() => { current.visible = now() - started; }).catch(() => { current.error = 'timeout'; });
          observations.push(visible);
          const response = await fetch(`${lab.mesh.base}/api/open`, {method: 'POST', headers: lab.agentHeaders(lab.agents.beta!), body: JSON.stringify({target})});
          current.ack = now() - started;
          assert.equal(response.status, 200);
          await response.arrayBuffer();
          stage = 'content';
          await visible;
          stage = 'cleanup';
          // Mobile reuses the active pane. Bring its terminal back for the next command.
          await page.evaluate(mobile => {
            const documentPane = panes.find(p => p.id?.startsWith('web:'));
            if (documentPane) {
              if (mobile) documentPane.goBack();
              else closePane(documentPane);
            }
          }, mobile);
          await page.waitForFunction(() => panes.some(p => p.id === 'beta') && !restoringWorkspace);
        } else {
          const prompt = page.locator(`#${dialogIds[kind]}[open]`);
          const badge = mobile ? await page.locator('#btn-menu').getAttribute('data-badge') : null;
          const availability = mobile ? page.waitForFunction(previous => {
            const button = document.querySelector<HTMLElement>('#btn-menu');
            return pendingMobileDecisions().length > 0 && button && button.getClientRects().length > 0
              && Number(button.dataset.badge) > Number(previous);
          }, badge, {timeout})
            : page.waitForFunction(id => {
              const dialog = document.getElementById(id) as HTMLDialogElement | null;
              return dialog?.open && dialog.getClientRects().length > 0 && getComputedStyle(dialog).visibility === 'visible';
            }, dialogIds[kind], {timeout});
          const available = availability.then(() => {
            current.available = now() - started;
            if (!mobile) current.visible = current.available;
          }).catch(() => { current.error = 'timeout'; });
          observations.push(available);
          if (kind === 'mail') {
            const response = await fetch(`${lab.mesh.base}/api/agent-mail/@self/send`, {method: 'POST', headers: lab.agentHeaders(lab.agents.alpha!),
              body: JSON.stringify({target: 'beta', target_created: lab.agents.beta!.created, kind: 'message', text: `Synthetic mail ${i}`})});
            current.ack = now() - started;
            assert.equal(response.status, 200);
            const messageId = (await response.json()).receipt.id;
            stage = 'store';
            const request = (await lab.consent()).requests.find(r => r.message_id === messageId);
            assert.ok(request);
            id = request.id;
            current.store = now() - started;
          } else if (kind === 'session') {
            const route = '/api/session-actions/@self/request';
            const response = await fetch(lab.mesh.base + route, {method: 'POST', headers: lab.agentHeaders(lab.agents.alpha!),
              body: JSON.stringify({action: 'create', preset: 'codex', name: `synthetic-${i}`})});
            current.ack = now() - started;
            assert.equal(response.status, 202);
            id = (await response.json()).request.id;
            stage = 'store';
            const stored = await fetch(`${lab.mesh.base}${route}?id=${encodeURIComponent(id)}`, {headers: lab.agentHeaders(lab.agents.alpha!)});
            assert.equal(stored.status, 200);
            assert.equal((await stored.json()).request.id, id);
            current.store = now() - started;
          } else {
            const response = await fetch(`${lab.mesh.base}/api/forge-watch/@self`, {method: 'POST', headers: lab.agentHeaders(lab.agents.beta!),
              body: JSON.stringify({op: 'register', request: `https://forge.invalid/example/project/pull/${i + 1}`})});
            current.ack = now() - started;
            assert.equal(response.status, 202);
            id = (await response.json()).pending.id;
            current.store = now() - started; // the ACK contains the persisted request
          }
          const applied = page.waitForFunction(id => pendingMobileDecisions().some(row => row.id === id), id, {timeout})
            .then(() => { current.applied = now() - started; }).catch(() => { current.error = 'timeout'; });
          observations.push(applied);
          stage = 'presentation';
          await available;
          await applied;
          if (mobile && !current.error) {
            if (!await page.locator('body.drawer').count()) await page.locator('#btn-menu').click({timeout});
            await page.locator('[data-session-filter="decisions"]').click({timeout});
            await page.locator(`[data-request-id="${id}"]`).click({timeout});
          }
          if (!current.error) {
            await prompt.waitFor({state: 'visible', timeout});
            current.visible ??= now() - started;
            // Refuse via the existing UI to clear the store between trials.
            stage = 'cleanup';
            const response = page.waitForResponse(r => new URL(r.url()).pathname.endsWith(`/${id}/decision`), {timeout});
            await prompt.locator('button[value="no"]').click();
            assert.ok((await response).ok());
            current.decision = now() - started;
            await page.waitForFunction(id => !pendingMobileDecisions().some(row => row.id === id), id, {timeout});
            current.withdrawn = now() - started;
            if (mobile) {
              const closeDrawer = page.locator('body.drawer #btn-close-sessions');
              if (await closeDrawer.isVisible()) await closeDrawer.click({timeout});
            }
          }
        }
      } catch (error) {
        current.error = error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'trial-failed';
        current.failedStage = stage;
        // Failures remain in the denominator. The next trial must start with an empty prompt.
        if (kind !== 'open') {
          const button = page.locator(`#${dialogIds[kind]}[open] button[value="no"]`);
          if (await button.isVisible()) await button.click().catch(() => {});
          // A failed mobile navigation must not leave the rejected synthetic request
          // queued for the next trial. Its owner can still refuse mail and forge requests.
          if (mobile && id && kind === 'mail') await lab.decide(id, 'no').catch(() => {});
          if (mobile && id && kind === 'forge') await fetch(`${lab.mesh.base}/api/forge-watch/requests/${id}/decision`, {
            method: 'POST', headers: lab.ownerJson(), body: JSON.stringify({decision: 'no'}),
          }).catch(() => {});
        }
      } finally {
        await Promise.all(observations);
        if (current.controlInterrupted && process.env.PERF_EXPECT_CONTROL === '1') current.error ??= 'control-interrupted';
        if (current.error && !current.failedStage) current.failedStage = stage;
        if (id) {
          current.inventoryReceipt = projection.find(p => p.source === 'inventory' && p.body.includes(JSON.stringify(id)))?.at;
          current.controlReceipt = projection.find(p => p.source === 'control' && p.body.includes(JSON.stringify(id)))?.at;
          const receipt = [current.inventoryReceipt, current.controlReceipt].filter((v): v is number => v !== undefined);
          if (receipt.length) current.receipt = Math.min(...receipt);
        }
        trial = undefined;
        output({type: 'trial', ...current});
      }
    }
    summarize(scenario, trials);
    if (kind === 'open' && !mobile && !delayed && burstSize > 0) {
      // Same initialized page, no refresh. The burst fits the existing bounded replay queue.
      await page.waitForResponse(r => inventory(r.url()) && new URL(r.url()).searchParams.has('since'), {timeout});
      await sleep(offsets[0]!);
      const targets = Array.from({length: burstSize}, (_, i) => writeDoc(lab.mesh.home, `burst-${i}.html`, `<h1>Burst ${i}</h1>`));
      const acks = new Map<string, number>(), dispatches = new Map<string, number>();
      const dispatch = (request: Request) => {
        if (new URL(request.url()).pathname !== '/api/view' || request.method() !== 'POST') return;
        const target = request.postDataJSON()?.target;
        if (targets.includes(target) && !dispatches.has(target)) dispatches.set(target, now());
      };
      page.on('request', dispatch);
      const before = {inventoryBytes, inventoryRequests, controlBytes, controlFrames, browserCpu: await browserCpu(cdp), serverTicks: cpuTicks(serverPid)};
      const start = now();
      try {
        await Promise.all(targets.map(async target => {
          const response = await fetch(`${lab.mesh.base}/api/open`, {method: 'POST', headers: lab.agentHeaders(lab.agents.beta!), body: JSON.stringify({target})});
          if (response.ok) acks.set(target, now());
          await response.arrayBuffer();
        }));
        // A fixed observation window makes CPU and network deltas comparable for each tree.
        await sleep(Math.max(0, 12000 - (now() - start)));
        const endTicks = cpuTicks(serverPid);
        output({type: 'burst', scenario, seconds: (now() - start) / 1000, attempted: targets.length,
          acknowledged: acks.size, dispatched: dispatches.size, errors: targets.length - acks.size,
          timeouts: targets.length - dispatches.size,
          ackToDispatch: distribution(targets.flatMap(target => acks.has(target) && dispatches.has(target) ? [dispatches.get(target)! - acks.get(target)!] : [])),
          inventoryBytes: inventoryBytes - before.inventoryBytes, inventoryRequests: inventoryRequests - before.inventoryRequests,
          controlPayloadBytes: controlBytes - before.controlBytes, controlFrames: controlFrames - before.controlFrames,
          browserTaskSeconds: await browserCpu(cdp) - before.browserCpu,
          serverCpuTicks: endTicks !== undefined && before.serverTicks !== undefined ? endTicks - before.serverTicks : null});
      } finally { page.off('request', dispatch); }
    }
    if (kind === 'mail' && !mobile) {
      const rows: {queued?: number; afterFirstWithdrawal?: number; afterSecondWithdrawal?: number; error?: string}[] = [];
      const prompt = page.locator('#dlg-agent-mail-consent[open]');
      for (let i = 0; i < lifecycleSamples; i++) {
        const row: typeof rows[number] = {};
        rows.push(row);
        let first = '', second = '';
        try {
          const firstMessage = await lab.send(lab.agents.alpha!, lab.agents.beta!, `Synthetic queued first ${i}`);
          first = (await lab.consent()).requests.find(r => r.message_id === firstMessage)!.id;
          await prompt.waitFor({state: 'visible', timeout});
          const description = await prompt.locator('#agent-mail-consent-description').innerText();
          const secondMessage = await lab.send(lab.agents.beta!, lab.agents.alpha!, `Synthetic queued second ${i}`);
          const ack = now();
          second = (await lab.consent()).requests.find(r => r.message_id === secondMessage)!.id;
          await page.waitForFunction(id => pendingMobileDecisions().some(row => row.id === id), second, {timeout});
          row.queued = now() - ack;
          assert.equal(await prompt.locator('#agent-mail-consent-description').innerText(), description);
          assert.ok((await lab.decide(first, 'no')).ok);
          const firstWithdrawalAck = now();
          await page.waitForFunction(({id, old}) => !pendingMobileDecisions().some(row => row.id === id)
            && document.querySelector('#dlg-agent-mail-consent[open] #agent-mail-consent-description')?.textContent !== old
            && !!document.querySelector('#dlg-agent-mail-consent[open]'), {id: first, old: description}, {timeout});
          row.afterFirstWithdrawal = now() - firstWithdrawalAck;
          assert.ok((await lab.decide(second, 'no')).ok);
          const secondWithdrawalAck = now();
          await prompt.waitFor({state: 'hidden', timeout});
          await page.waitForFunction(id => !pendingMobileDecisions().some(row => row.id === id), second, {timeout});
          row.afterSecondWithdrawal = now() - secondWithdrawalAck;
        } catch (error) {
          row.error = error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'trial-failed';
          for (const id of [first, second]) if (id) await lab.decide(id, 'no').catch(() => {});
        }
        output({type: 'queued-withdrawal-trial', scenario, i, ...row});
      }
      if (rows.length) output({type: 'queued-withdrawal-summary', scenario, attempted: rows.length,
        errors: rows.filter(row => row.error).length, timeouts: rows.filter(row => row.error === 'timeout').length,
        ...Object.fromEntries((['queued', 'afterFirstWithdrawal', 'afterSecondWithdrawal'] as const).map(metric =>
          [metric, distribution(rows.flatMap(row => row[metric] === undefined ? [] : [row[metric]!]))]))});
    }
    if (kind === 'session' && !mobile) {
      const rows: {afterExpiry?: number; error?: string}[] = [];
      for (let i = 0; i < lifecycleSamples; i++) {
        const row: typeof rows[number] = {};
        rows.push(row);
        const prompt = page.locator('#dlg-session-request[open]');
        try {
          const response = await fetch(`${lab.mesh.base}/api/session-actions/@self/request`, {method: 'POST',
            headers: lab.agentHeaders(lab.agents.alpha!), body: JSON.stringify({action: 'create', preset: 'codex', name: `expiry-${i}`})});
          assert.equal(response.status, 202);
          const id: string = (await response.json()).request.id;
          await prompt.waitFor({state: 'visible', timeout});
          // Age only the isolated fixture's request to three seconds before its normal 15-minute
          // expiration. Let the server's ordinary expiry/reconciliation path remove it on time.
          const db = new DatabaseSync(path.join(lab.mesh.confDir, 'session-requests.sqlite3'));
          const expiresAt = now() + 3000;
          try {
            db.exec('PRAGMA busy_timeout = 1000');
            db.prepare('UPDATE session_requests SET created_at = ? WHERE id = ?').run(Date.now() / 1000 - 900 + 3, id);
          } finally { db.close(); }
          await prompt.waitFor({state: 'hidden', timeout});
          await page.waitForFunction(id => !pendingMobileDecisions().some(row => row.id === id), id, {timeout});
          row.afterExpiry = now() - expiresAt;
        } catch (error) {
          row.error = error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'trial-failed';
          const button = prompt.locator('button[value="no"]');
          if (await button.isVisible()) await button.click().catch(() => {});
        }
        output({type: 'expiry-trial', scenario, i, artificiallyAged: true, ...row});
      }
      if (rows.length) output({type: 'expiry-summary', scenario, attempted: rows.length, artificiallyAged: true,
        errors: rows.filter(row => row.error).length, timeouts: rows.filter(row => row.error === 'timeout').length,
        afterExpiry: distribution(rows.flatMap(row => row.afterExpiry === undefined ? [] : [row.afterExpiry]))});
    }
    await page.unrouteAll({behavior: 'ignoreErrors'});
  } finally {
    await browser?.close();
    await lab.stop();
  }
}

for (const kind of ['open', 'mail', 'session', 'forge'] as const) {
  for (const mobile of [false, true]) {
    for (const delayed of [false, true]) await run(kind, mobile, delayed);
  }
}
