// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Real offline Pi rendering through Mesh, without provider calls, and a stand-in for the Pi fullscreen
// renderer whose replay window loses the mouse modes. Replaces tests/browser/test_pi_terminal.py.
// Needs a Chromium: MESH_CHROMIUM=<path> (skipped without it; MESH_REQUIRE_BROWSER=1 makes the
// absence a failure) and the native PTY host of MESH_PTYHOST_CMD. The real-Pi test is defined only
// where a `pi` executable is on PATH (the Python original skipped itself without one).
import {openMobileActions} from './browser-fixtures/mobile-navigation.ts';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {after, afterEach, before, describe, test} from 'node:test';
import type {Browser} from 'playwright-core';
import {Desk, skip, launch, ui} from './browser-fixtures/batch3-desk.ts';
import {type PhoneTab, bufferLines, openPhone, swipe, terminalTouchPath} from './browser-fixtures/batch3-phone.ts';

/* eslint-disable @typescript-eslint/no-explicit-any */
// The socket of a terminal handle (static/app.js, local adapter diagnostics).
declare const localTerminalSockets: WeakMap<object, any>;
declare const active: any, data: any;
declare function find(id: string): any;
declare function menuEntries(id: string): any[];
declare function rowAuthoritative(session: any): boolean;
declare function restorePiFullscreenScroll(id: string, created: number): void;

let browser: Browser;
let desk: Desk | undefined;
before(async () => { if (!skip) browser = await launch(); });
after(async () => { await browser?.close(); });
afterEach(async () => { await desk?.stop(); desk = undefined; });

const shellQuote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
const pi = (() => {
  try { return execFileSync('which', ['pi'], {encoding: 'utf8'}).trim() || null; } catch { return null; }
})();

describe('Pi in a phone terminal', {skip}, () => {
  // Not defined without a Pi CLI: a skipped test would fail the CI shard guard (`# skipped 0`).
  for (const mode of pi === null ? [] : ['fullscreen', 'regular'] as const) {
    for (const gesture of ['touch', 'wheel'] as const) {
      test(`real Pi history scrolls (${mode}, ${gesture})`, async () => {
        desk = await Desk.start(browser);
        const home = desk.dir();
        const config = path.join(home, 'config');
        const folder = path.join(config, 'sessions', '--test--');
        fs.mkdirSync(folder, {recursive: true});
        // Pi's default project trust may prompt on first launch. Keep the decision in this
        // disposable fixture config so the renderer test stays independent of Pi's CLI version.
        fs.writeFileSync(path.join(config, 'settings.json'), JSON.stringify({defaultProjectTrust: 'always'}));
        const transcript = path.join(folder, 'pi.jsonl');
        const entries: object[] = [{type: 'session', version: 3, id: '123e4567-e89b-12d3-a456-426614174000',
          timestamp: '2026-11-10T00:00:00.000Z', cwd: home}];
        let parent: string | null = null;
        for (let i = 0; i < 80; i++) {
          const id = i.toString(16).padStart(8, '0');
          entries.push({type: 'message', id, parentId: parent, timestamp: '2026-11-10T00:00:01.000Z',
            message: {role: 'user', content: `PI-HISTORY-${String(i).padStart(3, '0')} ` + 'history line '.repeat(8), timestamp: 1794268801000}});
          parent = id;
        }
        fs.writeFileSync(transcript, entries.map(entry => JSON.stringify(entry)).join('\n') + '\n');
        const argv = [pi!, '--session', transcript, '--offline', '--no-mcp', '--no-skills', '--no-context-files', '--no-extensions', '--tui-mode', mode];
        const command = `exec env PI_CODING_AGENT_DIR=${shellQuote(config)} ${argv.map(shellQuote).join(' ')}\r`;
        const tab = await openPhone(desk, home, command,
          mode === 'fullscreen' ? () => active.term.buffer.active.type === 'alternate'
            : () => active.term.buffer.active.length > active.term.rows + 100);
        await tab.waitForFunction(() => {
          const b = active.term.buffer.active;
          for (let i = 0; i < b.length; i++)
            if (b.getLine(i)?.translateToString(true).includes('PI-HISTORY-079')) return true;
          return false;
        }, undefined, {timeout: 20000});
        if (gesture === 'wheel') {
          await tab.setViewportSize({width: 1200, height: 800});
          await tab.waitForTimeout(300);
        }
        // A returning browser receives a replay and a resize-driven redraw.
        await tab.reload();
        await tab.waitForFunction(() => localTerminalSockets.get(active?.conn?.terminal)?.readyState === 1, undefined, {timeout: 10000});
        await tab.waitForTimeout(1000);
        const before = await bufferLines(tab);
        const [x, top, bottom] = await terminalTouchPath(tab, 200);
        if (gesture === 'touch') {
          await swipe(tab, x, top, bottom);
        } else {
          await tab.mouse.move(x, (top + bottom) / 2);
          await tab.mouse.wheel(0, -240);
        }
        await tab.waitForTimeout(1000);
        const after = await bufferLines(tab);
        if (mode === 'fullscreen') {
          assert.notDeepEqual(before, after);
        } else {
          assert.equal(await tab.evaluate(() => active.term.modes.mouseTrackingMode), 'none');
          assert.ok(await tab.evaluate(() => active.term.buffer.active.viewportY < active.term.buffer.active.baseY));
        }
      });
    }
  }

  // A stand-in for the Pi fullscreen renderer, run as a process named `pi` (which is how the server
  // recognises the agent). Black box: it enables the modes Pi enables at startup, prints a screen of
  // history, then writes 3 MB, more than the host's 2 MiB replay window, so that the window no longer
  // holds the mode-setting bytes. It logs every byte it receives and every window-size signal.
  // Keep the terminal on fd 3 before starting the background reader. Bash can
  // handle WINCH during wait, whereas waiting on a foreground cat defers the trap.
  const FAKE_PI = `#!/bin/bash
trap 'echo winch >> "$FAKE_PI_DIR/winch"' WINCH
stty -icanon -echo min 1
printf '\\033[?1049h\\033[?1000h\\033[?1002h\\033[?1003h\\033[?1006h'
i=0
while [ "$i" -lt 80 ]; do printf 'PI-REPLAY-%03d history line history line history line\\r\\n' "$i"; i=$((i + 1)); done
head -c 3000000 /dev/zero | tr '\\0' 'x' | fold -w 100
printf '\\r\\nFLOOD-END\\r\\n'
: > "$FAKE_PI_DIR/flooded"
exec 3<&0
cat <&3 >> "$FAKE_PI_DIR/input" &
reader=$!
while kill -0 "$reader" 2>/dev/null; do wait "$reader"; done
`;

  for (const gesture of ['touch', 'wheel'] as const) {
    test(`a Pi fullscreen scroll recovers trimmed modes without PTY input (${gesture})`, async () => {
      // Black box: the replay window of the host drops the modes, the client recovers them locally.
      //
      // Only what a program in the session can observe is used: the bytes it reads and its window-size
      // signals. Recovery must send the program nothing (no input, no resize); only the scroll that follows
      // it, now in mouse-tracking mode, reaches the program as a mouse report.
      desk = await Desk.start(browser);
      const home = desk.dir();
      const folder = path.join(home, 'fake-pi');
      fs.mkdirSync(folder);
      const fake = path.join(folder, 'pi');
      fs.writeFileSync(fake, FAKE_PI, {mode: 0o755});
      const received = path.join(folder, 'input'), winches = path.join(folder, 'winch'), flooded = path.join(folder, 'flooded');
      const read = (file: string): Buffer => fs.existsSync(file) ? fs.readFileSync(file) : Buffer.alloc(0);
      const tab: PhoneTab = await openPhone(desk, home, `exec env FAKE_PI_DIR=${shellQuote(folder)} ${shellQuote(fake)}\r`,
        () => active.term.buffer.active.type === 'alternate');
      await tab.waitForFunction(() => data.mesh.some((s: any) => s.id === active.id && s.agent?.type === 'pi' && s.agent?.foreground === true),
        undefined, {timeout: 10000});
      const created = await tab.evaluate(() => find(active.id).created);
      assert.ok(Number.isFinite(created));
      for (let i = 0; i < 300 && !fs.existsSync(flooded); i++) await tab.waitForTimeout(100);
      assert.ok(fs.existsSync(flooded), 'the stand-in never finished writing its output');
      if (gesture === 'wheel') {
        await tab.setViewportSize({width: 1200, height: 800});
        await tab.waitForTimeout(300);
      }
      // A returning browser gets the replay window, which no longer holds the startup bytes.
      await tab.reload();
      await tab.waitForFunction(() => localTerminalSockets.get(active?.conn?.terminal)?.readyState === 1, undefined, {timeout: 10000});
      // The socket can replay before the listing confirms the cached Pi row and its actions.
      await tab.waitForFunction(() => {
        const session = find(active.id);
        return rowAuthoritative(session) && session?.agent?.type === 'pi' && session.agent.foreground === true;
      }, undefined, {timeout: 10000});
      // The host starts a cut replay with the modes the output had set (alternate screen, mouse);
      // FLOOD-END is the last line of the replay.
      await tab.waitForFunction(() => {
        const b = active.term.buffer.active;
        if (b.type !== 'alternate' || active.term.modes.mouseTrackingMode !== 'any') return false;
        for (let y = 0; y < b.length; y++) if (b.getLine(y).translateToString(true).includes('FLOOD-END')) return true;
        return false;
      }, undefined, {timeout: 10000});
      await tab.waitForTimeout(1200);   // the attach's own resizes and redraw are over
      // An older host did not: its replay left the client on the normal screen, mouse off, with the
      // replayed text there. Reproduce that locally to check the manual recovery.
      await tab.evaluate(() => new Promise(resolve => active.term.write(
        '\x1b[?1049l\x1b[?1003l\x1b[?1006lPI-NORMAL-SCREEN replayed line\r\n', resolve)));
      assert.equal(await tab.evaluate(() => active.term.buffer.active.type), 'normal');
      assert.equal(await tab.evaluate(() => active.term.modes.mouseTrackingMode), 'none');
      assert.ok((await bufferLines(tab)).some(line => line.includes('PI-NORMAL-SCREEN')));
      const winchesBefore = read(winches).toString();
      const before = await bufferLines(tab);
      const [x, top, bottom] = await terminalTouchPath(tab, 180);

      const scroll = async () => {
        if (gesture === 'touch') {
          await swipe(tab, x, top, bottom);
        } else {
          await tab.mouse.move(x, (top + bottom) / 2);
          await tab.mouse.wheel(0, -240);
        }
        await tab.waitForTimeout(700);
      };

      await scroll();
      // Without the modes the wheel scrolls the local history: the program received nothing.
      assert.equal(read(received).length, 0);
      await tab.evaluate(() => { active.stopGlide(); active.releaseOutput(); });
      // Reload starts with a provisional listing. The menu needs the same observed Pi identity
      // and foreground session, independently of the already replayed screen.
      await tab.waitForFunction(({expected, label}) => {
        const session = find(active.id);
        return session?.created === expected && session.agent?.type === 'pi'
          && session.agent.foreground === true
          && menuEntries(session.id).some((entry: any) => entry.label === label);
      }, {expected: created, label: ui('menu.restorePiScroll')}, {timeout: 10000});
      await tab.evaluate(label => {
        const s = find(active.id), c = active.conn, created = s.created;
        const entries = menuEntries(s.id);
        const action = entries.find((e: any) => e.label === label);
        if (!action) {
          const context = {kind: s.kind, agent: s.agent, created: s.created, labels: entries.map((e: any) => e.label)};
          throw new Error(`missing ${label}; session=${JSON.stringify(context)}`);
        }
        if (!Number.isFinite(created)) throw new Error('real fixture lacks incarnation');
        delete s.created; delete c.created;
        action.run();
        s.created = c.created = created;
        // Keep the action's captured old object while replacing inventory identity.
        data.mesh = data.mesh.map((e: any) => e.id === s.id ? {...e, created: created + 1} : e);
        action.run();
        find(s.id).created = created;
      }, ui('menu.restorePiScroll'));
      assert.equal(await tab.evaluate(() => active.term.modes.mouseTrackingMode), 'none');
      if (gesture === 'touch') {
        await openMobileActions(tab, true);
        await tab.locator('#mobile-pi-scroll').tap();
      } else {
        await tab.locator('#list .item[data-id="tch"]').first().click({button: 'right'});
        await tab.getByRole('menuitem', {name: ui('menu.restorePiScroll'), exact: true}).click();
      }
      await tab.waitForFunction(() => active.term.modes.mouseTrackingMode !== 'none');
      await tab.waitForTimeout(500);
      assert.equal(read(received).length, 0, 'the recovery wrote to the program');
      assert.equal(read(winches).toString(), winchesBefore, 'the recovery resized the program');
      assert.equal(await tab.evaluate(() => active.term.buffer.active.type), 'normal');
      assert.deepEqual(await bufferLines(tab), before);
      await scroll();
      assert.ok(read(received).includes(Buffer.from('\x1b[<')), 'the scroll in mouse mode did not reach the program');
      if (gesture === 'touch') {
        const button = tab.locator('.pane.active .to-bottom');
        const downReports = (bytes: Buffer) => bytes.toString().match(/\x1b\[<65;/g)?.length ?? 0;
        await tab.evaluate(() => new Promise<void>(done => active.term.write(
          Array.from({length: 240}, (_, n) => `LOCAL-SCROLLBACK-${n}\r\n`).join(''), done)));
        const checkReturn = async (agent: string) => {
          assert.ok(await button.evaluate(el => el.classList.contains('on')),
            `${agent}: recovered fullscreen scrolling shows the down control`);
          const local = await tab.evaluate(() => {
            const b = active.term.buffer.active;
            active.term.scrollToLine(Math.max(0, b.baseY - 5));
            return {viewportY: b.viewportY, baseY: b.baseY};
          });
          assert.ok(local.viewportY < local.baseY, `${agent}: fixture has local xterm history above the bottom`);
          const beforeReturn = read(received).length;
          await button.tap();
          for (let i = 0; i < 40 && downReports(read(received).subarray(beforeReturn)) < 96; i++)
            await tab.waitForTimeout(100);
          assert.ok(downReports(read(received).subarray(beforeReturn)) >= 96,
            `${agent}: tapping the down control sends a complete wheel-down batch to the TUI`);
          await tab.waitForFunction(() => active.term.buffer.active.viewportY === active.term.buffer.active.baseY);
          assert.ok(await button.evaluate(el => el.classList.contains('on')),
            `${agent}: the honest down control remains available for another batch`);
          assert.ok(await tab.evaluate(() => !document.activeElement?.matches('#line-text, .xterm-helper-textarea')),
            `${agent}: tapping the down control does not focus terminal input`);
        };
        await checkReturn('Pi');
        await tab.evaluate(() => new Promise<void>(done => active.term.write(
          '\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l', done)));
        await tab.waitForFunction(() => active.term.modes.mouseTrackingMode === 'none');
        const endedMode = await tab.evaluate(() => ({
          normal: active.term.buffer.active.type === 'normal',
          atBottom: active.term.buffer.active.viewportY === active.term.buffer.active.baseY,
          recoveryMarker: active.conn.fullscreenScrolledUp,
        }));
        assert.deepEqual(endedMode, {normal: true, atBottom: true, recoveryMarker: true});
        await tab.waitForFunction(() => !document.querySelector('.pane.active .to-bottom')?.classList.contains('on'),
          undefined, {timeout: 3000});
        for (const agent of ['opencode', 'copilot', 'agy']) {
          await tab.evaluate(agent => {
            const s = find(active.id);
            active.recoverTerminalInteractionModes();
            s.agent = {...s.agent, type: agent, foreground: true};
          }, agent);
          await tab.waitForFunction(() => active.term.modes.mouseTrackingMode === 'none');
          await tab.evaluate(() => restorePiFullscreenScroll(active.id, find(active.id).created));
          await tab.waitForFunction(() => active.term.modes.mouseTrackingMode !== 'none');
          await scroll();
          await checkReturn(agent);
        }
      }
    });
  }
});
