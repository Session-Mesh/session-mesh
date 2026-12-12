// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import test from 'node:test';
import {resolve} from 'node:path';
import {chromium} from 'playwright-core';
import {chromiumLaunchOptions} from './helpers/browser-launch.ts';

const chrome = process.env.MESH_CHROMIUM ?? '';
const skip = !chrome && !process.env.MESH_REQUIRE_BROWSER ? 'MESH_CHROMIUM not set' : false;

test('Chrome accepts a pinned runner offer and exchanges output with trickled candidates', {skip}, async () => {
  // No server is started; a failed Chrome launch has no fixture to clean up.
  const browser = await chromium.launch(chromiumLaunchOptions(chrome, ['--no-sandbox']));
  try {
    for (const width of [1360, 390]) {
      const page = await browser.newPage({viewport: {width, height: 844}, isMobile: width === 390,
        hasTouch: width === 390});
      try {
        await page.goto('about:blank');
        await page.addScriptTag({path: resolve('static/pane-actions.js')});
        const result = await page.evaluate(async () => {
          const api = (window as typeof window & {MeshPaneActions: {
            answerPinnedRunnerOffer: (peer: RTCPeerConnection, offer: RTCSessionDescriptionInit, pin: string) => Promise<RTCSessionDescriptionInit>;
            withoutIceCandidates: (sdp: string) => string;
          }}).MeshPaneActions;
          const cert = await RTCPeerConnection.generateCertificate({name: 'ECDSA', namedCurve: 'P-256'});
          const pin = cert.getFingerprints().find(item => item.algorithm.toLowerCase() === 'sha-256')!.value;
          const clientCert = await RTCPeerConnection.generateCertificate({name: 'ECDSA', namedCurve: 'P-256'});
          const clientPin = clientCert.getFingerprints().find(item => item.algorithm.toLowerCase() === 'sha-256')!.value;
          const runner = new RTCPeerConnection({iceServers: [], certificates: [cert]});
          const client = new RTCPeerConnection({iceServers: [], certificates: [clientCert]});
          const toClient: RTCIceCandidateInit[] = [];
          const toRunner: RTCIceCandidateInit[] = [];
          const additions: Promise<void>[] = [];
          let clientReady = false, runnerReady = false;
          runner.onicecandidate = event => {
            if (!event.candidate) return;
            const candidate = event.candidate.toJSON(); toClient.push(candidate);
            if (clientReady) additions.push(client.addIceCandidate(candidate));
          };
          client.onicecandidate = event => {
            if (!event.candidate) return;
            const candidate = event.candidate.toJSON(); toRunner.push(candidate);
            if (runnerReady) additions.push(runner.addIceCandidate(candidate));
          };
          try {
            const output = runner.createDataChannel('terminal-output');
            const received = new Promise<string>((done, fail) => {
              const timeout = setTimeout(() => fail(new Error('output_timeout')), 10_000);
              client.ondatachannel = event => {
                if (event.channel.label !== 'terminal-output' || !event.channel.ordered) {
                  clearTimeout(timeout); fail(new Error('invalid_channel')); return;
                }
                event.channel.onmessage = message => { clearTimeout(timeout); done(String(message.data)); };
              };
            });
            output.onopen = () => output.send('synthetic-output');
            await runner.setLocalDescription(await runner.createOffer());
            const strippedOffer = {type: 'offer' as const, sdp: api.withoutIceCandidates(runner.localDescription!.sdp)};
            try { await api.answerPinnedRunnerOffer(client, strippedOffer, Array(32).fill('00').join(':')); }
            catch { /* The wrong independent pin must leave the peer untouched. */ }
            if (client.signalingState !== 'stable') throw new Error('wrong_pin_mutated_peer');
            const answer = await api.answerPinnedRunnerOffer(client, strippedOffer, pin);
            if (answer.sdp?.includes('a=candidate:')) throw new Error('answer_contains_candidates');
            if (!answer.sdp?.toUpperCase().includes(`A=FINGERPRINT:SHA-256 ${clientPin.toUpperCase()}`)) {
              throw new Error('client_pin_mismatch');
            }
            clientReady = true;
            additions.push(...toClient.map(candidate => client.addIceCandidate(candidate)));
            await runner.setRemoteDescription(answer);
            runnerReady = true;
            additions.push(...toRunner.map(candidate => runner.addIceCandidate(candidate)));
            const message = await received;
            await Promise.all(additions);
            if (toClient.length === 0 || toRunner.length === 0) throw new Error('ice_candidates_not_trickled');
            return message;
          } finally { runner.close(); client.close(); }
        });
        assert.equal(result, 'synthetic-output');
      } finally { await page.close(); }
    }
  } finally { await browser.close(); }
});
