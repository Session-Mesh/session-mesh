// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>
import assert from 'node:assert/strict';
import test from 'node:test';
import {build} from 'esbuild';
import {chromium} from 'playwright-core';
import {chromiumLaunchOptions} from './helpers/browser-launch.ts';

const chrome = process.env.MESH_CHROMIUM ?? '';
const skip = !chrome && !process.env.MESH_REQUIRE_BROWSER ? 'MESH_CHROMIUM not set' : false;

test('verified interactive bridge waits for history and consent on desktop and phone', {skip}, async () => {
  const bundle = await build({entryPoints: ['static/runner-interactive-transport.ts'], bundle: true,
    write: false, format: 'iife', globalName: 'RunnerBridge', target: 'es2022'});
  const browser = await chromium.launch(chromiumLaunchOptions(chrome, ['--no-sandbox']));
  try {
    for (const width of [1360, 390]) {
      const page = await browser.newPage({viewport: {width, height: 844}, isMobile: width === 390,
        hasTouch: width === 390});
      try {
        await page.goto('about:blank');
        await page.addScriptTag({content: bundle.outputFiles[0]!.text});
        const result = await page.evaluate(async () => {
          const api = (window as any).RunnerBridge;
          const session = {name: 'selected', created: 12};
          const events: string[] = [];
          let sourceEvents: any, consent = 0, closed = 0;
          const connection = {session, close() {closed++;},
            async requestInteractive() {consent++; return {state: 'granted', close() {},
              async input(bytes: Uint8Array) {events.push('native-input:' + new TextDecoder().decode(bytes)); return true;},
              async resize(rows: number, cols: number) {events.push(`native-resize:${rows}x${cols}`);
                return {accepted: true, rows, cols, owner: 'you'};}};},
            transport: {async open() {}, request() {throw new Error('scoped_provider_unavailable');},
              openTerminal(spec: any, sink: any) {
                if (spec.name !== 'selected' || spec.created !== 12 || spec.mode !== 'output-only')
                  throw new Error('scope');
                sourceEvents = sink; queueMicrotask(() => sink.opened());
                return {state: 'open', close() {}};
              }, onUnavailable() {return () => {};}}};
          const pending = api.prepareInteractiveRunnerTransport(connection, new AbortController().signal);
          await new Promise(resolve => setTimeout(resolve, 0));
          const beforeMarker = consent;
          sourceEvents.frame(new TextEncoder().encode('history').buffer);
          sourceEvents.frame('{"t":"history_end"}');
          const bridge = await pending;
          const spec = {name:'selected',created:12,rows:24,cols:80,
            inputAck:{version:1,created:12,id:'a'.repeat(32)+'_7_'+'b'.repeat(32)}};
          const channel = bridge.openTerminal(spec, {opened() {events.push('opened');},
            frame(data: string | ArrayBuffer) {events.push(typeof data === 'string'
              ? data : new TextDecoder().decode(data));}, closed() {events.push('closed');}});
          await new Promise(resolve => setTimeout(resolve, 0));
          channel.send('{"t":"r","rows":30,"cols":90}');
          channel.send(new Uint8Array([0,0,0,1,120]));
          await new Promise(resolve => setTimeout(resolve, 0));
          const exposed = {beforeMarker, consent, mode:bridge.capabilities.terminalMode,
            history:bridge.capabilities.terminalHistory, events:[...events]};
          bridge.dispose();
          return {...exposed, closed};
        });
        assert.equal(result.beforeMarker, 0);
        assert.equal(result.consent, 1);
        assert.equal(result.mode, 'interactive');
        assert.equal(result.history, 'blocks');
        assert.equal(result.events[0], 'opened');
        assert.equal(result.events[2], 'history');
        assert.equal(result.events[3], '{"t":"history_end"}');
        assert.match(result.events[4]!, /"input_capability"/);
        assert.ok(result.events.includes('native-resize:30x90'));
        assert.ok(result.events.includes('native-input:x'));
        assert.ok(result.events.some((event: string) => event.includes('"input_ack"')));
        assert.ok(result.closed > 0);
      } finally {await page.close();}
    }
  } finally {await browser.close();}
});
