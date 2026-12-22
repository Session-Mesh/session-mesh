// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The page's "Local clients" panel (static/local-clients-panel.ts) in headless Chromium, against mesh-web with
// MESH_LOCAL_EXTENSION=1 in front of the real native PTY host (MESH_PTYHOST_CMD), on a desktop (1000x700) and on a
// touch phone (390x800). A program running inside a session asks to pair; the panel names that session, the owner
// approves it, grants it a session with its history, and the session shows that a local client reads it while the
// client streams; removing the access or revoking the client ends the stream with `revoked` and the indicator goes.
// The write rights (typing, resizing) are granted only through their confirmation step and removed one by one.
// Also: a refused request, a request left to expire (the client gets `pair_expired`, the panel drops it), a logout
// of every device that forgets the paired client, and a server without the extension, where nothing is shown.
// Needs a Chromium: MESH_CHROMIUM=<path>; skipped without it (MESH_REQUIRE_BROWSER=1 makes the absence a failure).
// MESH_SHOT_DIR=<dir> also saves screenshots (prefix "local-clients-"), on a throwaway home.
import assert from 'node:assert/strict';
import {type ChildProcess, execFileSync, spawn} from 'node:child_process';
import {createHmac, randomBytes} from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {after, before, describe, test} from 'node:test';
import {chromium, type Browser, type BrowserContext, type Locator, type Page, type Response} from 'playwright-core';
import {openMobileActions} from './browser-fixtures/mobile-navigation.ts';
import {chromiumLaunchOptions, enableTouch, READY_TIMEOUT_MS} from './helpers/browser-launch.ts';
import {nativePtyhost} from './helpers/native-ptyhost.ts';
import {removeScratch, REPO, type Scratch, scratchHome} from './mesh-server-lib.ts';
import {request as hostRequest, waitFor} from './ptyhost-wire-lib.ts';
import {type Front, startFront} from './web-front-lib.ts';

const CHROMIUM = process.env.MESH_CHROMIUM ?? '';
const SHOTS = process.env.MESH_SHOT_DIR ?? '';
const skip = !CHROMIUM && !process.env.MESH_REQUIRE_BROWSER ? 'MESH_CHROMIUM not set' : false;
const DESKTOP = {width: 1000, height: 700};
const PHONE = {width: 390, height: 800};

type Frame = any;
type Credential = {client_id: string; secret: string};
type Lab = Scratch & {runtime: string; token: string; cookie: string; socket: string; hostSocket: string;
  host: ChildProcess; front: Front};
type Session = {name: string; created: number; fifo?: string};

/** A JSON-lines client of the extension socket. */
class Client {
  private buffer = '';
  private frames: Frame[] = [];
  private waiting: ((frame: Frame) => void) | undefined;
  closed = false;
  private readonly socket: net.Socket;
  private constructor(socket: net.Socket) {
    this.socket = socket;
    socket.setEncoding('utf8');
    socket.on('data', chunk => {
      this.buffer += chunk;
      for (let at = this.buffer.indexOf('\n'); at >= 0; at = this.buffer.indexOf('\n')) {
        const frame = JSON.parse(this.buffer.slice(0, at));
        this.buffer = this.buffer.slice(at + 1);
        if (this.waiting) { const w = this.waiting; this.waiting = undefined; w(frame); } else this.frames.push(frame);
      }
    });
    socket.on('close', () => {
      this.closed = true;
      if (this.waiting) { const w = this.waiting; this.waiting = undefined; w(null); }
    });
    socket.on('error', () => undefined);
  }
  static connect(file: string): Promise<Client> {
    return new Promise((resolve, reject) => {
      const socket = net.connect(file, () => resolve(new Client(socket)));
      socket.once('error', reject);
    });
  }
  send(frame: unknown): void { this.socket.write(JSON.stringify(frame) + '\n'); }
  next(ms = 15_000): Promise<Frame> {
    if (this.frames.length) return Promise.resolve(this.frames.shift());
    if (this.closed) return Promise.resolve(null);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.waiting = undefined; reject(new Error('no frame')); }, ms);
      this.waiting = frame => { clearTimeout(timer); resolve(frame); };
    });
  }
  close(): void { this.socket.destroy(); }
}

// A session program that prints a history line, then what the test writes to its FIFO.
const PROGRAM = `#!/bin/bash
exec 3<>"$1"
printf 'history-%s\\n' "$2"
: > "$1.ready"
while IFS= read -r line <&3; do printf '%s\\n' "$line"; done
`;

// A pairing client run inside a session: hello, pair.request, then every frame appended to a file.
const PAIRER = `import fs from 'node:fs';
import net from 'node:net';
const [socketPath, label, out] = process.argv.slice(2);
const socket = net.connect(socketPath, () => {
  socket.write(JSON.stringify({v: 1, req: 1, op: 'hello', versions: [1], client: label}) + '\\n');
  socket.write(JSON.stringify({v: 1, req: 2, op: 'pair.request', label}) + '\\n');
});
let buffer = '';
socket.setEncoding('utf8');
socket.on('data', chunk => {
  buffer += chunk;
  for (let at = buffer.indexOf('\\n'); at >= 0; at = buffer.indexOf('\\n')) {
    fs.appendFileSync(out, buffer.slice(0, at + 1));
    buffer = buffer.slice(at + 1);
  }
});
socket.on('close', () => setTimeout(() => process.exit(0), 60000));
`;

async function startLab(extension: boolean): Promise<Lab> {
  const where = await scratchHome('lxp-');
  const runtime = where.env.XDG_RUNTIME_DIR!;
  fs.mkdirSync(path.join(runtime, 'session-mesh'), {recursive: true, mode: 0o700});
  fs.mkdirSync(where.confDir, {recursive: true, mode: 0o700});
  const token = randomBytes(32).toString('hex');
  fs.writeFileSync(path.join(where.confDir, 'token'), token + '\n', {mode: 0o600});
  fs.writeFileSync(path.join(where.confDir, 'cookie-generation'), '0\n', {mode: 0o600});
  const cookie = createHmac('sha256', token).update('session-mesh').digest('hex');
  const env = {...where.env, ...(extension ? {MESH_LOCAL_EXTENSION: '1'} : {MESH_LOCAL_EXTENSION: undefined})};
  const hostSocket = path.join(runtime, 'session-mesh', 'ptyhost.sock');
  const [command, ...args] = nativePtyhost();
  const host = spawn(command!, args, {cwd: REPO, stdio: 'ignore',
    env: {PATH: env.PATH, HOME: where.home, XDG_RUNTIME_DIR: runtime, LANG: 'C', SHELL: '/bin/bash'}});
  try {
    await waitFor('ptyhost answering', 15_000, async () => {
      if (!fs.existsSync(hostSocket)) return false;
      try { await hostRequest(hostSocket, {op: 'list'}); return true; } catch { return false; }
    });
    const front = await startFront(env, where.port);
    const socket = path.join(runtime, 'session-mesh', `extension-${where.port}.sock`);
    if (extension) await waitFor('the extension socket', 30_000, () => fs.existsSync(socket));
    return {...where, runtime, token, cookie, socket, hostSocket, host, front};
  } catch (error) {
    host.kill('SIGTERM');
    removeScratch(where.scratch);
    throw error;
  }
}

async function stopLab(lab: Lab | undefined): Promise<void> {
  if (!lab) return;
  await lab.front.stop();
  if (lab.host.exitCode === null && lab.host.signalCode === null) {
    const gone = new Promise(resolve => lab.host.once('close', resolve));
    lab.host.kill('SIGTERM');
    await gone;
  }
  removeScratch(lab.scratch);
}

async function created(lab: Lab, name: string): Promise<number> {
  const listed = await hostRequest(lab.hostSocket, {op: 'list'}) as {name: string; created: number}[];
  return listed.find(row => row.name === name)!.created;
}

async function printing(lab: Lab, name: string): Promise<Session> {
  const program = path.join(lab.scratch, 'program.sh');
  if (!fs.existsSync(program)) fs.writeFileSync(program, PROGRAM, {mode: 0o755});
  const fifo = path.join(lab.scratch, `${name}.fifo`);
  execFileSync('mkfifo', [fifo]);
  assert.deepEqual(await hostRequest(lab.hostSocket, {op: 'new', name, cwd: lab.home,
    command: `exec bash ${program} ${fifo} ${name}`}), {ok: true, name});
  await waitFor(`${name} ready`, 30_000, () => fs.existsSync(`${fifo}.ready`));
  return {name, created: await created(lab, name), fifo};
}

function say(session: Session, line: string): void {
  const fd = fs.openSync(session.fifo!, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK);
  try { fs.writeSync(fd, line + '\n'); } finally { fs.closeSync(fd); }
}

/** A session whose program asks to pair; its frames are read from `out`. */
async function pairingInside(lab: Lab, name: string): Promise<{session: Session; out: string; frames: () => Frame[]}> {
  const script = path.join(lab.scratch, 'pairer.mjs');
  if (!fs.existsSync(script)) fs.writeFileSync(script, PAIRER);
  const out = path.join(lab.scratch, `${name}.frames`);
  assert.deepEqual(await hostRequest(lab.hostSocket, {op: 'new', name, cwd: lab.home,
    command: `exec ${process.execPath} ${script} ${lab.socket} ${name}-viewer ${out}`}), {ok: true, name});
  const frames = (): Frame[] => fs.existsSync(out)
    ? fs.readFileSync(out, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  await waitFor(`${name} pairing`, 30_000, () => frames().some(f => f.event === 'pair.pending'));
  return {session: {name, created: await created(lab, name)}, out, frames};
}

async function pairRequest(lab: Lab, label: string): Promise<{client: Client; code: string}> {
  const client = await Client.connect(lab.socket);
  client.send({v: 1, req: 1, op: 'hello', versions: [1], client: label});
  assert.equal((await client.next()).ok, true);
  client.send({v: 1, req: 2, op: 'pair.request', label});
  const pending = await client.next();
  assert.equal(pending.event, 'pair.pending');
  return {client, code: pending.code};
}

async function viewer(lab: Lab, credential: Credential): Promise<Client> {
  const client = await Client.connect(lab.socket);
  client.send({v: 1, req: 1, op: 'hello', versions: [1], client: 'viewer', credential});
  assert.equal((await client.next()).paired, true);
  return client;
}

let browser: Browser;
const contexts: BrowserContext[] = [];

async function openPage(lab: Lab, size: {width: number; height: number}):
  Promise<{page: Page; problems: string[]; firstState: Promise<Response>}> {
  const phone = size.width < 600;
  const context = await browser.newContext({viewport: size, hasTouch: phone, isMobile: phone});
  contexts.push(context);
  await context.addCookies([{name: 'mesh_auth', value: lab.cookie, url: `http://127.0.0.1:${lab.port}`}]);
  const page = await context.newPage();
  const problems: string[] = [];
  page.on('pageerror', error => problems.push(String(error)));
  page.on('console', message => { if (/Content Security Policy|violat/i.test(message.text())) problems.push(message.text()); });
  if (phone) await enableTouch(page);
  // the page's first read of the extension's state, waited for before it can be missed
  const firstState = page.waitForResponse(response => response.url().endsWith('/api/local-clients'), {timeout: READY_TIMEOUT_MS});
  firstState.catch(() => undefined);
  await page.goto(`http://127.0.0.1:${lab.port}/`);
  await page.waitForSelector('#list', {state: 'attached', timeout: READY_TIMEOUT_MS});
  return {page, problems, firstState};
}

async function openPanel(page: Page, phone: boolean): Promise<Locator> {
  if (phone) {
    await openMobileActions(page, true);
    await page.locator('[data-mobile-action="btn-local-clients"]').click();
  } else {
    await page.locator('#btn-local-clients').click();
  }
  const dialog = page.locator('#dlg-local-clients');
  await dialog.waitFor({state: 'visible'});
  return dialog;
}

/** The session's row in the sidebar (shown first on a phone). */
async function row(page: Page, phone: boolean, name: string): Promise<Locator> {
  if (phone && await page.locator('#btn-menu').getAttribute('aria-expanded') !== 'true') {
    await page.locator('#btn-menu').click();
  }
  return page.locator('#list .item').filter({has: page.locator('.name', {hasText: new RegExp(`^${name}$`)})});
}

/** Fits the viewport: nothing of the panel overflows horizontally. */
async function fits(page: Page, width: number): Promise<void> {
  const box = await page.locator('#dlg-local-clients').boundingBox();
  assert.ok(box && box.x >= 0 && box.x + box.width <= width + 1, `the panel fits: ${JSON.stringify(box)}`);
  const overflow = await page.locator('#dlg-local-clients').evaluate(dialog => dialog.scrollWidth - dialog.clientWidth);
  assert.ok(overflow <= 1, `no horizontal overflow: ${overflow}`);
}

/**
 * The write rights of a grant that reads alpha with its history: off by default, each ticked only through a
 * confirmation step naming the session, the client and what it may then do; nothing is posted before Save of a
 * confirmed choice; a cancelled, escaped or session-switched step sends nothing; each right held is shown apart
 * and removed on its own, the read rights kept.
 */
async function writeRights(lab: Lab, page: Page, size: {width: number; height: number}, client: Locator, grantRow: Locator,
  alpha: Session, other: Session, label: string): Promise<void> {
  const posts: {rights: string[]; expected_rights: string[]; session: {name: string}}[] = [];
  page.on('request', r => {
    if (r.method() === 'POST' && r.url().endsWith('/api/local-clients/grant')) posts.push(r.postDataJSON());
  });
  const box = (right: string) => client.locator(`input[data-right="${right}"]`);
  const step = client.locator('.local-confirm');
  const save = client.getByRole('button', {name: 'Save'});
  const select = client.locator('.local-session-select');
  const alphaKey = await select.inputValue();
  const status = page.locator('#local-clients-status');
  assert.equal(await client.locator('.local-write-rights > legend').textContent(), 'Write access (off unless you confirm)');
  assert.deepEqual([await box('input').isChecked(), await box('resize').isChecked()], [false, false], 'off by default');
  assert.equal(await step.isVisible(), false);
  assert.equal(await grantRow.locator('.local-write-active').count(), 0);
  const sessionText = new RegExp(`^Session ${alpha.name} \\(started [^)]*\\): `);

  // ticking typing opens its confirmation step, focused on Cancel; the box stays clear and Save waits
  await box('input').click();
  await step.waitFor({state: 'visible'});
  assert.equal(await box('input').isChecked(), false, 'not ticked before the confirmation');
  assert.equal(await step.locator('.local-confirm-title').textContent(), 'Allow typing into this session?');
  const typing = await step.locator('.local-confirm-text').textContent() ?? '';
  assert.match(typing, sessionText);
  assert.ok(typing.includes(`if you confirm, ${label} can type into this session.`), typing);
  assert.equal(await step.getAttribute('role'), 'group');
  assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Cancel');
  assert.equal(await save.isDisabled(), true, 'no save while a confirmation waits');
  await fits(page, size.width);
  if (SHOTS) await page.screenshot({path: path.join(SHOTS, `local-clients-confirm-${size.width}.png`)});
  // Cancel: unticked, nothing sent, focus back on the box
  await step.getByRole('button', {name: 'Cancel'}).click();
  await step.waitFor({state: 'hidden'});
  assert.equal(await box('input').isChecked(), false);
  assert.equal(await page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset.right), 'input');
  // the keyboard: Space opens the step, Escape answers it without closing the dialog
  await page.keyboard.press('Space');
  await step.waitFor({state: 'visible'});
  await page.keyboard.press('Escape');
  await step.waitFor({state: 'hidden'});
  assert.equal(await page.locator('#dlg-local-clients').isVisible(), true, 'Escape answered the step only');
  assert.equal(await box('input').isChecked(), false);
  // a step left open is dropped with its session: another session gets nothing from it
  await box('input').click();
  await step.waitFor({state: 'visible'});
  await select.selectOption(await select.locator('option', {hasText: new RegExp(`^${other.name} \\(`)}).getAttribute('value') as string);
  await step.waitFor({state: 'hidden'});
  assert.equal(await box('input').isChecked(), false);
  await select.selectOption(alphaKey);
  assert.deepEqual([await box('replay').isChecked(), await box('input').isChecked()], [true, false]);
  await page.waitForTimeout(300);
  assert.deepEqual(posts, [], 'nothing posted before a confirmed save');

  // confirmed: ticked, still nothing posted until Save, which sends input with list and the read rights
  await box('input').click();
  await step.getByRole('button', {name: 'Confirm'}).click();
  await step.waitFor({state: 'hidden'});
  assert.deepEqual([await box('input').isChecked(), await box('list').isChecked()], [true, true]);
  assert.deepEqual(posts, []);
  await save.click();
  await waitFor('the typing grant', 15_000, () => posts.length === 1);
  assert.deepEqual(posts[0]!.rights, ['list', 'output', 'replay', 'input']);
  const typingRow = grantRow.locator('.local-write-active[data-right="input"]');
  await typingRow.waitFor();
  assert.equal(await typingRow.locator('.local-write-marker').textContent(), 'Can type into this session');
  assert.match(await grantRow.locator('.local-read-rights').textContent() ?? '', /: listed, output, history$/);

  // Keep an unrelated read edit open while another page adds resize. The old
  // selection must be blocked until it is reconciled with the current grant.
  await box('replay').uncheck();
  assert.equal(await box('replay').isChecked(), false);
  const clientId = await client.getAttribute('data-client-id');
  assert.ok(clientId);
  const {page: secondPage, problems: secondProblems, firstState} = await openPage(lab, DESKTOP);
  await firstState;
  secondPage.on('request', r => {
    if (r.method() === 'POST' && r.url().endsWith('/api/local-clients/grant')) posts.push(r.postDataJSON());
  });
  const secondDialog = await openPanel(secondPage, false);
  const secondClient = secondDialog.locator(`.local-client[data-client-id="${clientId}"]`);
  await secondClient.waitFor();
  const secondSelect = secondClient.locator('.local-session-select');
  const secondAlpha = await secondSelect.locator('option', {hasText: new RegExp(`^${alpha.name} \\(`)}).getAttribute('value');
  await secondSelect.selectOption(secondAlpha!);
  const secondResize = secondClient.locator('input[data-right="resize"]');
  await secondResize.click();
  const secondStep = secondClient.locator('.local-confirm');
  await secondStep.waitFor({state: 'visible'});
  assert.equal(await secondStep.locator('.local-confirm-title').textContent(), "Allow resizing this session's terminal?");
  const resizing = await secondStep.locator('.local-confirm-text').textContent() ?? '';
  assert.match(resizing, sessionText);
  assert.ok(resizing.includes(`if you confirm, ${label} can change this session's terminal size.`), resizing);
  assert.equal(await secondResize.isChecked(), false);
  assert.equal(await secondClient.getByRole('button', {name: 'Save'}).isDisabled(), true);
  assert.equal(posts.length, 1, 'no resize grant before confirmation');
  await secondStep.getByRole('button', {name: 'Confirm'}).click();
  await secondClient.getByRole('button', {name: 'Save'}).click();
  await waitFor('the concurrent resize grant', 15_000, () => posts.length === 2);
  assert.deepEqual(posts[1]!.expected_rights, posts[0]!.rights);
  assert.deepEqual(posts[1]!.rights, ['list', 'output', 'replay', 'input', 'resize']);
  await client.locator('.local-grant-conflict').waitFor({state: 'visible'});
  assert.equal(await save.isDisabled(), true, 'the stale form cannot replace the concurrent grant');
  assert.equal(posts.length, 2, 'no stale save was sent');
  await client.getByRole('button', {name: 'Reload current permissions'}).click();
  await client.locator('.local-grant-conflict').waitFor({state: 'hidden'});
  assert.deepEqual([await box('replay').isChecked(), await box('input').isChecked(), await box('resize').isChecked()],
    [true, true, true], 'reloading uses the current grant');
  assert.equal(await save.isDisabled(), false);
  await secondPage.close();
  assert.deepEqual(secondProblems, []);
  const resizeRow = grantRow.locator('.local-write-active[data-right="resize"]');
  await resizeRow.waitFor();
  assert.equal(await resizeRow.locator('.local-write-marker').textContent(), "Can resize this session's terminal");
  await fits(page, size.width);
  if (SHOTS) await page.screenshot({path: path.join(SHOTS, `local-clients-writing-${size.width}.png`)});

  // Leave an unsaved read edit in the form while the separate removal action refreshes the grant.
  await box('replay').click();
  assert.equal(await box('input').isChecked(), true);
  // each write right is removed on its own, the rest of the grant kept, without any confirmation
  await grantRow.getByRole('button', {name: new RegExp(`^Remove typing: ${label} can no longer type into ${alpha.name} `)}).click();
  await waitFor('typing removed', 15_000, () => posts.length === 3);
  assert.deepEqual(posts[2]!.expected_rights, posts[1]!.rights);
  assert.deepEqual(posts[2]!.rights, ['list', 'output', 'replay', 'resize']);
  await typingRow.waitFor({state: 'detached'});
  await status.filter({hasText: `${label} can no longer type into ${alpha.name}`}).waitFor();
  assert.equal(await resizeRow.count(), 1);
  await client.locator('.local-grant-conflict').waitFor({state: 'visible'});
  assert.equal(await box('input').isChecked(), true, 'the stale form is frozen until reloaded');
  assert.equal(await save.isDisabled(), true);
  await client.getByRole('button', {name: 'Reload current permissions'}).click();
  assert.equal(await box('input').isChecked(), false, 'reloading clears the revoked right');
  assert.equal(await box('resize').isChecked(), true);
  assert.equal(await box('replay').isChecked(), true, 'reloading uses the current read grant');
  await box('replay').click();
  assert.equal(await step.isVisible(), false);
  await grantRow.getByRole('button', {name: /^Remove resize: /}).click();
  await waitFor('resize removed', 15_000, () => posts.length === 4);
  assert.deepEqual(posts[3]!.expected_rights, posts[2]!.rights);
  assert.deepEqual(posts[3]!.rights, ['list', 'output', 'replay']);
  await resizeRow.waitFor({state: 'detached'});
  assert.match(await grantRow.textContent() ?? '', /listed, output, history/);
  await client.locator('.local-grant-conflict').waitFor({state: 'visible'});
  await client.getByRole('button', {name: 'Reload current permissions'}).click();
  assert.deepEqual([await box('input').isChecked(), await box('resize').isChecked()], [false, false]);
  assert.ok(posts.every(p => p.session.name === alpha.name));
}

/** The flow on one device: pair from inside a session, grant with history, stream, indicator, end the access. */
async function flow(lab: Lab, size: {width: number; height: number}, ending: 'remove' | 'revoke',
  alpha: Session): Promise<{page: Page; credential: Credential}> {
  const phone = size.width < 600;
  const inside = await pairingInside(lab, phone ? 'gamma-phone' : 'gamma-desk');
  const code = inside.frames().find(f => f.event === 'pair.pending').code as string;
  const {page, problems} = await openPage(lab, size);
  const button = phone ? page.locator('[data-mobile-action="btn-local-clients"]') : page.locator('#btn-local-clients');
  await button.waitFor({state: 'attached'});
  await page.waitForFunction(sel => !(document.querySelector(sel) as HTMLElement).hidden,
    phone ? '[data-mobile-action="btn-local-clients"]' : '#btn-local-clients', {timeout: READY_TIMEOUT_MS});
  const dialog = await openPanel(page, phone);

  // the request names the session its program runs inside, and shows the code the program shows
  const request = dialog.locator(`.local-pending[data-code="${code}"]`);
  await request.waitFor();
  assert.equal(await request.locator('.local-code-value').textContent(), code);
  // the program's own label is quoted under its caption; the session found from /proc is a separate,
  // unverified hint, never inside the label's element
  assert.equal(await request.locator('.local-label-line > q.local-label').textContent(), `${inside.session.name}-viewer`);
  assert.equal(await request.locator('.local-label-caption').textContent(), 'Name given by the program:');
  assert.equal(await request.locator('.local-code-check').textContent(), 'Approve only if the program shows the same code.');
  const hint = request.locator('.local-hint');
  if (process.platform === 'linux') {
    assert.equal(await hint.locator('.local-hint-tag').textContent(), 'Hint, not verified:');
    assert.match(await hint.textContent() ?? '',
      new RegExp(`^Hint, not verified: probably started from ${inside.session.name} \\(started [^)]*\\) · process \\d+`));
  } else {
    // the kernel names no process of the peer (getpeereid) and there is no /proc: no hint at all
    assert.equal(await hint.count(), 0);
  }
  assert.equal(await request.locator('.local-label-line .local-hint, .local-hint .local-label').count(), 0);
  assert.match(await request.locator('.local-expires').textContent() ?? '', /^Expires in \d+ seconds?$/);
  await fits(page, size.width);
  if (SHOTS) await page.screenshot({path: path.join(SHOTS, `local-clients-pending-${size.width}.png`)});
  await request.getByRole('button', {name: new RegExp(`^Approve ${inside.session.name}-viewer`)}).click();
  await waitFor('the credential', 15_000, () => inside.frames().some(f => f.ok === true && f.credential));
  const credential = inside.frames().find(f => f.credential).credential as Credential;
  await page.locator('#local-clients-status', {hasText: 'is paired'}).waitFor();

  // a refused request whose label imitates the server's hint: the imitation stays inside the quoted
  // label, and no hint names a session, since this program runs in none of the lab's sessions
  const spoof = `refused-${phone ? 'phone' : 'desk'} — inside ${alpha.name} (started 09:00)`;
  const refused = await pairRequest(lab, spoof);
  const refusedItem = dialog.locator(`.local-pending[data-code="${refused.code}"]`);
  await refusedItem.waitFor();
  assert.equal(await refusedItem.locator('.local-label-line > q.local-label').textContent(), spoof);
  assert.equal(await refusedItem.locator('.local-label-line .local-hint, .local-hint .local-label').count(), 0);
  assert.doesNotMatch((await refusedItem.locator('.local-hint').allTextContents()).join(' '), /probably started from|inside/);
  await refusedItem.getByRole('button', {name: /^Refuse /}).click();
  assert.equal((await refused.client.next()).error.code, 'pair_refused');
  await refusedItem.waitFor({state: 'detached'});
  refused.client.close();

  // grant alpha with its history: the boxes keep replay => output => list, the dialog says the history is included
  const client = dialog.locator(`.local-client[data-client-id="${credential.client_id}"]`);
  await client.waitFor();
  const select = client.locator('.local-session-select');
  const alphaKey = await select.locator('option', {hasText: new RegExp(`^${alpha.name} \\(`)}).getAttribute('value');
  await select.selectOption(alphaKey!);
  const box = (right: string) => client.locator(`input[data-right="${right}"]`);
  const note = client.locator('.local-history-note');
  assert.equal(await note.isVisible(), false, 'no history note before history is chosen');
  await box('replay').check();
  assert.deepEqual([await box('list').isChecked(), await box('output').isChecked()], [true, true], 'history ticks output and list');
  assert.equal(await note.isVisible(), true);
  assert.match(await note.textContent() ?? '', /already printed/);
  await box('list').uncheck();
  assert.deepEqual([await box('output').isChecked(), await box('replay').isChecked()], [false, false], 'no listing, nothing else');
  assert.equal(await note.isVisible(), false);
  await box('replay').check();
  await client.getByRole('button', {name: 'Save'}).click();
  const grantRow = client.locator(`.local-grant[data-session="${alpha.name}"]`);
  await grantRow.waitFor();
  assert.match(await grantRow.textContent() ?? '', /listed, output, history/);
  await fits(page, size.width);
  if (SHOTS) await page.screenshot({path: path.join(SHOTS, `local-clients-granted-${size.width}.png`)});
  await writeRights(lab, page, size, client, grantRow, alpha, inside.session, `${inside.session.name}-viewer`);

  // the client streams alpha with its history; the session shows that one local client reads it
  const reader = await viewer(lab, credential);
  reader.send({v: 1, req: 2, op: 'output.open', session: {name: alpha.name, created: alpha.created}, replay: 'snapshot'});
  const first = await reader.next();
  assert.equal(first.event, 'output.data', JSON.stringify(first));
  assert.equal(first.replay, true);
  assert.match(Buffer.from(first.data, 'base64').toString(), /history-alpha/);
  await page.keyboard.press('Escape');
  await dialog.waitFor({state: 'hidden'});
  const alphaRow = await row(page, phone, alpha.name);
  const badge = alphaRow.locator('.local-readers');
  await badge.waitFor({timeout: 15_000});
  assert.equal(await badge.getAttribute('aria-label'), 'Read by 1 local client');
  assert.equal(await badge.getAttribute('role'), 'img');
  assert.equal((await alphaRow.locator('.local-readers').count()), 1);
  await alphaRow.click();
  const header = page.locator('.pane .p-local-readers').first();
  await header.waitFor({state: 'visible', timeout: 15_000});
  assert.equal(await header.getAttribute('aria-label'), 'Read by 1 local client');
  if (SHOTS) await page.screenshot({path: path.join(SHOTS, `local-clients-indicator-${size.width}.png`)});
  // a reading client never makes the other sessions look read
  assert.equal(await (await row(page, phone, inside.session.name)).locator('.local-readers').count(), 0);

  // the owner ends the access: the stream ends with revoked, the indicator goes
  const panel = await openPanel(page, phone);
  const owned = panel.locator(`.local-client[data-client-id="${credential.client_id}"]`);
  say(alpha, 'live-before-end');
  if (ending === 'remove') {
    await owned.getByRole('button', {name: new RegExp(`^Remove the access of .* to ${alpha.name} `)}).click();
  } else {
    await owned.getByRole('button', {name: new RegExp(`^Revoke ${inside.session.name}-viewer`)}).click();
  }
  let final: Frame;
  for (;;) {
    final = await reader.next();
    if (!final || final.event !== 'output.data') break;
  }
  assert.equal(final?.error?.code, 'revoked', JSON.stringify(final));
  if (ending === 'revoke') {
    assert.equal(await reader.next(), null, 'a revoked client is disconnected');
    await owned.waitFor({state: 'detached'});
  } else {
    await owned.locator(`.local-grant[data-session="${alpha.name}"]`).waitFor({state: 'detached'});
    reader.close();
  }
  await page.keyboard.press('Escape');
  await header.waitFor({state: 'hidden', timeout: 15_000});
  await page.waitForFunction(name => ![...document.querySelectorAll('#list .item')].some(item =>
    item.querySelector('.name')?.textContent === name && item.querySelector('.local-readers')), alpha.name, {timeout: 15_000});
  assert.deepEqual(problems, []);
  return {page, credential};
}

describe('the Local clients panel', {skip}, () => {
  before(async () => {
    if (skip) return;
    browser = await chromium.launch(chromiumLaunchOptions(CHROMIUM, ['--no-sandbox', '--mute-audio']));
  });
  after(async () => {
    for (const context of contexts) await context.close().catch(() => undefined);
    await browser?.close();
  });

  test('pair, grant, read, end the access on a desktop and on a phone; refuse, expire, logout of every device',
    {timeout: 400_000}, async () => {
      let lab: Lab | undefined;
      try {
        lab = await startLab(true);
        // asked first, left unanswered: it expires while the rest runs
        const expiring = await pairRequest(lab, 'left unanswered');
        const expiresAt = Date.now() + 120_000;
        const alpha = await printing(lab, 'alpha');
        // shown while it waits: checked now, before the flows below can outlast it
        const {page: watching} = await openPage(lab, DESKTOP);
        const panel = await openPanel(watching, false);
        const item = panel.locator(`.local-pending[data-code="${expiring.code}"]`);
        await item.waitFor();

        const desk = await flow(lab, DESKTOP, 'remove', alpha);
        await flow(lab, PHONE, 'revoke', alpha);

        // the unanswered request expires: its program is told, the panel drops it
        const outcome = await expiring.client.next(Math.max(5_000, expiresAt - Date.now() + 15_000));
        assert.equal(outcome.error.code, 'pair_expired');
        await item.waitFor({state: 'detached', timeout: 15_000});
        expiring.client.close();

        // a logout of every device forgets the clients still paired (the desktop's) and closes their connections
        const still = await viewer(lab, desk.credential);
        desk.page.once('dialog', dialog => void dialog.accept());
        await desk.page.locator('button[popovertarget="logout-pop"]').click();
        await desk.page.locator('#btn-logout-all').click();
        assert.equal(await still.next(), null, 'the paired connection is closed');
        const late = await Client.connect(lab.socket);
        late.send({v: 1, req: 1, op: 'hello', versions: [1], client: 'late', credential: desk.credential});
        assert.equal((await late.next()).error.code, 'unauthenticated');
        late.close();
      } catch (error) {
        if (lab) console.log(`mesh-web output:\n${lab.front.output()}`);
        throw error;
      } finally {
        await stopLab(lab);
      }
    });

  test('without the extension, nothing of it is shown', {timeout: 120_000}, async () => {
    let lab: Lab | undefined;
    try {
      lab = await startLab(false);
      for (const size of [DESKTOP, PHONE]) {
        const {page, problems, firstState} = await openPage(lab, size);
        const answer = await firstState;
        assert.equal(answer.status(), 200);
        assert.deepEqual(await answer.json(), {enabled: false});
        await page.waitForTimeout(300);
        assert.equal(await page.locator('#btn-local-clients').isHidden(), true);
        assert.equal(await page.locator('[data-mobile-action="btn-local-clients"]').evaluate(e => (e as HTMLElement).hidden), true);
        assert.equal(await page.locator('.local-readers, .p-local-readers:not([hidden])').count(), 0);
        assert.deepEqual(problems, []);
      }
    } finally {
      await stopLab(lab);
    }
  });
});
