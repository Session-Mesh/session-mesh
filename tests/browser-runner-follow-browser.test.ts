// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>
import assert from 'node:assert/strict';
import test from 'node:test';
import {build} from 'esbuild';
import {chromium} from 'playwright-core';
import {chromiumLaunchOptions} from './helpers/browser-launch.ts';

const chrome = process.env.MESH_CHROMIUM ?? '';
const skip = !chrome && !process.env.MESH_REQUIRE_BROWSER ? 'MESH_CHROMIUM not set' : false;

test('Chrome desktop and phone follow one independently pinned runner into output-only transport', {skip}, async () => {
  const bundle = await build({stdin: {contents: `
    export {connectPinnedRunner} from './static/browser-runner-follow.ts';
    export {candidateToSignal, localCandidateToSignal, sdpToDescription, descriptionToSdp, signalToCandidate} from './static/runner-signaling-v1.ts';
  `, resolveDir: process.cwd(), sourcefile: 'runner-browser-test.ts', loader: 'ts'},
  bundle: true, write: false, format: 'iife', globalName: 'RunnerTest', target: 'es2022'});
  const browser = await chromium.launch(chromiumLaunchOptions(chrome, ['--no-sandbox']));
  try {
    for (const width of [1360, 390]) {
      const page = await browser.newPage({viewport: {width, height: 844}, isMobile: width === 390,
        hasTouch: width === 390});
      try {
        await page.goto('about:blank');
        await page.addScriptTag({content: bundle.outputFiles[0]!.text});
        const result = await page.evaluate(async () => {
          const api = (window as typeof window & {RunnerTest: any}).RunnerTest;
          const localCandidateCases = {
            empty: api.localCandidateToSignal({candidate: ''}),
            relay: api.localCandidateToSignal({candidate: 'candidate:1 1 udp 2122260223 192.0.2.1 5000 typ relay raddr 192.0.2.2 rport 5001'}),
            relayWithoutRelated: api.localCandidateToSignal({candidate: 'candidate:2 1 udp 2122260223 192.0.2.3 5002 typ relay'}),
            relayWithoutRelatedPort: api.localCandidateToSignal({candidate: 'candidate:3 1 udp 2122260223 192.0.2.4 5003 typ relay raddr 192.0.2.5'}),
            relayWithoutRelatedAddress: api.localCandidateToSignal({candidate: 'candidate:4 1 udp 2122260223 192.0.2.6 5004 typ relay rport 5005'}),
            tcp: api.localCandidateToSignal({candidate: 'candidate:1 1 tcp 2122260223 192.0.2.1 9 typ host tcptype passive'}),
          };
          let malformedCandidateRejected = false;
          try { api.localCandidateToSignal({candidate: 'candidate:5 1 udp 2122260223 192.0.2.7 5006 typ relay unknown value'}); }
          catch { malformedCandidateRejected = true; }
          let malformedRelayBaseRejected = 0;
          for (const candidate of [
            'candidate:6 1 udp 2122260223 not-an-ip 5007 typ relay',
            'candidate:7 1 udp 2122260223 192.0.2.8 99999 typ relay',
          ]) {
            try { api.localCandidateToSignal({candidate}); }
            catch { malformedRelayBaseRejected++; }
          }
          if (localCandidateCases.empty !== null || localCandidateCases.relay !== null ||
              localCandidateCases.relayWithoutRelated !== null || localCandidateCases.relayWithoutRelatedPort !== null ||
              localCandidateCases.relayWithoutRelatedAddress !== null || localCandidateCases.tcp !== null ||
              !malformedCandidateRejected || malformedRelayBaseRejected !== 2)
            throw new Error('local_candidate_filter_invalid');
          const runnerCert = await RTCPeerConnection.generateCertificate({name: 'ECDSA', namedCurve: 'P-256'});
          const browserCert = await RTCPeerConnection.generateCertificate({name: 'ECDSA', namedCurve: 'P-256'});
          const pin = runnerCert.getFingerprints().find(row => row.algorithm.toLowerCase() === 'sha-256')!.value;
          const runner = new RTCPeerConnection({iceServers: [], certificates: [runnerCert]});
          const channel = runner.createDataChannel('terminal-output');
          const runnerEvents: any[] = [], browserEvents: any[] = [], pendingCandidates: any[] = [];
          let browserAnswer = false;
          runner.onicecandidate = event => {
            const message = event.candidate ? api.candidateToSignal(event.candidate.toJSON()) :
              {version: 1, kind: 'end'};
            if (runnerEvents.length) runnerEvents.push({sequence: runnerEvents.length, message});
            else pendingCandidates.push(message);
          };
          let runnerSelection = false;
          channel.onopen = () => channel.send(JSON.stringify({v: 2, t: 'inventory',
            sessions: [{name: 'exact-session', created: 123.456}]}));
          channel.onmessage = event => {
            try {
              const value = JSON.parse(String(event.data));
              if (runnerSelection || Object.keys(value).length !== 4 || value.v !== 2 || value.t !== 'select' ||
                  value.name !== 'exact-session' || value.created !== 123.456) throw new Error('runner_select_invalid');
              runnerSelection = true;
              channel.send(new Uint8Array([65]).buffer);
              channel.send('{"v":2,"t":"history_end"}');
              channel.send(new Uint8Array([66]).buffer);
            } catch { runnerSelection = false; }
          };
          const offer = await runner.createOffer();
          await runner.setLocalDescription(offer);
          runnerEvents.push({sequence: 0, message: api.sdpToDescription('offer', runner.localDescription!.sdp)});
          for (const message of pendingCandidates) runnerEvents.push({sequence: runnerEvents.length, message});
          const seen: string[] = [];
          const selection = {id: 'A'.repeat(43), registrationId: 'reg', runnerId: 'run'};
          const session = {name: 'exact-session', created: 123.456};
          let connection: any;
          try {
            let wrongPinSubmitted = false;
            try {
              await api.connectPinnedRunner({
                protocol: 'inventory-v2', selection, selectSession: async (sessions: any[]) => sessions.find(row =>
                  row.name === session.name && row.created === session.created) ?? null,
                browserCertificate: browserCert, signal: new AbortController().signal,
                resolvePin: async () => Array(32).fill('00').join(':'), rtcConfig: {iceServers: []},
                requestScoped: async () => Response.json({mesh: []}),
                signaling: {
                  async receive(after: number) { return runnerEvents.filter(row => row.sequence > after); },
                  async submit() { wrongPinSubmitted = true; },
                },
              });
              throw new Error('wrong_pin_accepted');
            } catch (error) {
              if (String(error).includes('wrong_pin_accepted')) throw error;
              if (wrongPinSubmitted) throw new Error('wrong_pin_signaled');
            }
            connection = await api.connectPinnedRunner({
              protocol: 'inventory-v2', selection, selectSession: async (sessions: any[]) => sessions.find(row =>
                row.name === session.name && row.created === session.created) ?? null,
              browserCertificate: browserCert, signal: new AbortController().signal,
              resolvePin: async (actual: any) => actual === selection ? pin : null,
              rtcConfig: {iceServers: []},
              requestScoped: async () => Response.json({mesh: []}),
              signaling: {
                async receive(after: number) { return runnerEvents.filter(row => row.sequence > after); },
                async submit(sequence: number, message: any) {
                  if (sequence !== browserEvents.length) throw new Error('browser_sequence_gap');
                  browserEvents.push(message);
                  if (sequence === 0) {
                    if (message.kind !== 'description' || message.role !== 'answer') throw new Error('answer_missing');
                    await runner.setRemoteDescription(api.descriptionToSdp(message));
                    browserAnswer = true;
                  } else if (message.kind === 'candidate') {
                    await runner.addIceCandidate(api.signalToCandidate(message));
                  } else if (message.kind === 'end') await runner.addIceCandidate(null);
                },
              },
            });
            const transport = connection.transport;
            await transport.open();
            if ((await transport.request('/api/sessions')).status !== 200) throw new Error('request_failed');
            const done = new Promise<string[]>((resolve, reject) => {
              const timeout = setTimeout(() => reject(new Error('output_timeout')), 10_000);
              transport.openTerminal({name: session.name, created: session.created, mode: 'output-only',
                inputAck: null, rows: 24, cols: 80}, {
                opened() { seen.push('opened'); },
                frame(data: string | ArrayBuffer) {
                  seen.push(typeof data === 'string' ? data : new TextDecoder().decode(data));
                  if (seen.length === 4) { clearTimeout(timeout); resolve(seen); }
                },
                closed() { clearTimeout(timeout); reject(new Error('channel_closed')); },
              });
            });
            const received = await done;
            let writeRefused = false;
            try { await transport.request('/api/sessions', {method: 'POST'}); }
            catch { writeRefused = true; }
            return {received, writeRefused, browserAnswer, runnerSelection, malformedCandidateRejected,
              browserKinds: browserEvents.map(row => row.kind),
              runnerCandidates: runnerEvents.filter(row => row.message.kind === 'candidate').length};
          } finally { connection?.close(); runner.close(); }
        });
        assert.deepEqual(result.received, ['opened', 'A', '{"v":2,"t":"history_end"}', 'B']);
        assert.equal(result.writeRefused, true);
        assert.equal(result.browserAnswer, true);
        assert.equal(result.runnerSelection, true);
        assert.equal(result.malformedCandidateRejected, true);
        assert.equal(result.browserKinds[0], 'description');
        assert.ok(result.browserKinds.includes('candidate'));
        assert.ok(result.runnerCandidates > 0);
      } finally { await page.close(); }
    }
  } finally { await browser.close(); }
});
