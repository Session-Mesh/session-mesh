// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>
import assert from 'node:assert/strict';
import test from 'node:test';
import {build} from 'esbuild';
import {chromium} from 'playwright-core';
import {chromiumLaunchOptions} from './helpers/browser-launch.ts';

const chrome = process.env.MESH_CHROMIUM ?? '';
const skip = !chrome && !process.env.MESH_REQUIRE_BROWSER ? 'MESH_CHROMIUM not set' : false;

test('Chrome desktop and phone connect only after exact signed pairing proof', {skip}, async () => {
  const bundle = await build({stdin: {contents: `
    export {createPublicAccountRenewal} from './static/public-account-bearer.ts';
    export {createBrowserRenewal} from './static/browser-renewal-follow.ts';
    export {connectBrowserSelection, selectBrowserInvitation, verifyBrowserInvitation}
      from './static/browser-pairing-selection-v1.ts';
    export {createPublicPairedRunnerSelection} from './static/public-account-paired-selection.ts';
    export {createPublicRunnerQrResolver} from './static/public-runner-provider.ts';
    export {createHostedRunnerCertificateStore} from './static/hosted-browser-certificate.ts';
    export {candidateToSignal, sdpToDescription, descriptionToSdp, signalToCandidate} from './static/runner-signaling-v1.ts';
    export {encodeBase64url32, decodeBase64url32, encodeApprovalInput, encodeAttestationInput,
      encodeSignedEnvelope, sha256Bytes, parsePairingReadyFrame} from './static/local-pairing-v1.ts';
  `, resolveDir: process.cwd(), sourcefile: 'browser-paired-runner-test.ts', loader: 'ts'},
  bundle: true, write: false, format: 'iife', globalName: 'PairedTest', target: 'es2022'});
  const browser = await chromium.launch(chromiumLaunchOptions(chrome, ['--no-sandbox']));
  try {
    for (const width of [1360, 390]) {
      const page = await browser.newPage({viewport: {width, height: 844}, isMobile: width === 390,
        hasTouch: width === 390});
      try {
        await page.route('http://localhost:3000/', route => route.fulfill({status: 200,
          contentType: 'text/html', body: '<!doctype html><title>Paired runner</title>'}));
        await page.goto('http://localhost:3000/');
        await page.addScriptTag({content: bundle.outputFiles[0]!.text});
        for (const mode of ['valid', 'reconnect', 'reconnect_wrong_key', 'reconnect_wrong_cert',
          'scoped', 'scoped_interactive', 'scoped_upload', 'public_scoped', 'public_scoped_reconnect',
          'public_scoped_rotated', 'public_save_abort', 'renewal_bridge', 'renewal', 'renewal_without_inventory', 'renewal_save_failed', 'renewal_mismatch',
          'public_scoped_revoked', 'public_scoped_revoked_scan',
          'mutated_answer', 'foreign_runner', 'aborted']) {
        const result = await page.evaluate(async (mode: string) => {
          const api = (window as typeof window & {PairedTest: any}).PairedTest;
          const own = (bytes: Uint8Array) => new Uint8Array(bytes).buffer;
          const rotateRunner = mode === 'public_scoped_rotated';
          const retained = mode === 'public_scoped_reconnect' || rotateRunner;
          // The runner revoked the previous challenge but kept its signing key.
          const scanned = mode === 'public_scoped_revoked_scan';
          const revoked = scanned || mode === 'public_scoped_revoked';
          const previous = (window as any)[revoked || retained ?
            '__pairedRunnerPublicFirst' : '__pairedRunnerFirst'] as undefined | {
            key: CryptoKeyPair; runnerCert: RTCCertificate; browserCert: RTCCertificate;
            challenge: Uint8Array; approvalInput: Uint8Array; approvalEnvelope: string;
          };
          const reconnect = mode.startsWith('reconnect') || retained;
          const publicMode = mode.startsWith('public_scoped') || mode === 'public_save_abort';
          const renewal = mode.startsWith('renewal');
          const account = mode === 'renewal_bridge' ? 'C'.repeat(42) + 'A' : renewal ? 'renewal-test' : publicMode ? 'A'.repeat(43) : 'équipe';
          if (reconnect && !previous) throw new Error('first_pairing_missing');
          const key = reconnect || revoked ? previous!.key :
            await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
          const runnerKey = new Uint8Array(await crypto.subtle.exportKey('raw', key.publicKey));
          const otherKey = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
          const advertisedKey = mode === 'foreign_runner' || mode === 'reconnect_wrong_key'
            ? new Uint8Array(await crypto.subtle.exportKey('raw', otherKey.publicKey)) : runnerKey;
          const challenge = crypto.getRandomValues(new Uint8Array(32));
          const certificateAlgorithm: EcKeyGenParams = {name: 'ECDSA', namedCurve: 'P-256'};
          const runnerCert = reconnect && !rotateRunner ? previous!.runnerCert :
            await RTCPeerConnection.generateCertificate(certificateAlgorithm);
          let browserCert: RTCCertificate;
          if (publicMode || renewal) {
            const store = api.createHostedRunnerCertificateStore({accountNamespace: account,
              runner: {registrationId: 'reg', runnerId: 'run'}, enabled: true});
            await store.prepare();
            browserCert = (await store.load()).browserCertificate;
          } else browserCert = reconnect && mode !== 'reconnect_wrong_cert' ? previous!.browserCert :
            await RTCPeerConnection.generateCertificate(certificateAlgorithm);
          const runner = new RTCPeerConnection({iceServers: [], certificates: [runnerCert]});
          const channel = runner.createDataChannel('terminal-output', mode === 'scoped_interactive' ?
            {protocol: 'mesh-terminal-documents-v3'} : mode === 'scoped_upload' ? {protocol: 'mesh-terminal-files-v3'} : {});
          const runnerEvents: any[] = [], browserEvents: any[] = [], pendingCandidates: any[] = [];
          const pinBytes = (cert: RTCCertificate) => {
            const pin = cert.getFingerprints().find(row => row.algorithm?.toLowerCase() === 'sha-256')?.value;
            if (!pin) throw new Error('missing_test_fingerprint');
            return Uint8Array.from(pin.split(':').map(hex => parseInt(hex, 16)));
          };
          if (rotateRunner) {
            if (key !== previous!.key) throw new Error('runner_identity_changed');
            if (pinBytes(runnerCert).every((b, i) => b === pinBytes(previous!.runnerCert)[i]))
              throw new Error('runner_certificate_not_rotated');
            if (!pinBytes(browserCert).every((b, i) => b === pinBytes(previous!.browserCert)[i]))
              throw new Error('browser_certificate_changed');
          }
          const offer = await runner.createOffer();
          await runner.setLocalDescription(offer);
          const offerMessage = api.sdpToDescription('offer', runner.localDescription!.sdp);
          const offeredSdp = api.descriptionToSdp(offerMessage).sdp;
          runnerEvents.push({sequence: 0, message: offerMessage});
          runner.onicecandidate = event => {
            const message = event.candidate ? api.candidateToSignal(event.candidate.toJSON()) :
              {version: 1, kind: 'end'};
            if (runnerEvents.length) runnerEvents.push({sequence: runnerEvents.length, message});
            else pendingCandidates.push(message);
          };
          for (const message of pendingCandidates) runnerEvents.push({sequence: runnerEvents.length, message});
          const selection = {id: (rotateRunner ? 'C' : reconnect ? 'B' : 'A').repeat(43),
            registrationId: 'reg', runnerId: 'run'};
          if (reconnect && challenge.every((byte, index) => byte === previous!.challenge[index]))
            throw new Error('fresh_challenge_missing');
          const invitationChallenge = challenge;
          const qr = JSON.stringify({version: 1, runner_public_key: api.encodeBase64url32(
              mode === 'foreign_runner' || mode === 'reconnect_wrong_key' ? advertisedKey : runnerKey),
              pairing_challenge: api.encodeBase64url32(invitationChallenge)});
          const invitation = renewal ? null : api.verifyBrowserInvitation(account, selection.registrationId, selection.runnerId, qr);
          let selectionPosts = 0;
          const selectRequest = async (path: string, init: RequestInit) => {
            if (path !== '/coordination/v1/select' || init.method !== 'POST' ||
                JSON.stringify(JSON.parse(String(init.body))) !==
                JSON.stringify({registration_id: 'reg', runner_id: 'run'})) throw new Error('selection_invalid');
            selectionPosts++;
            return Response.json({id: selection.id}, {status: 201});
          };
          const pending = publicMode || renewal ? null : await api.selectBrowserInvitation(invitation,
            selectRequest, new AbortController().signal);
          let answerMessage: any = null, ready = false, selected = false, earlyOutput = false;
          let legacyPinCalls = 0;
          const controller = new AbortController();
          const sign = async (kind: 'pairing_approval_v1' | 'pairing_attestation_v1', input: Uint8Array) =>
            api.encodeSignedEnvelope(kind, input,
              new Uint8Array(await crypto.subtle.sign('Ed25519', key.privateKey, own(input))));
          const now = Math.floor(Date.now() / 1000);
          const approvalInput = reconnect ? previous!.approvalInput : api.encodeApprovalInput({runnerPublicKey: runnerKey, account,
            registration: selection.registrationId, runner: selection.runnerId,
            browserFingerprint: pinBytes(browserCert),
            pairingChallenge: mode === 'renewal_mismatch' ? crypto.getRandomValues(new Uint8Array(32)) : challenge,
            issued: now - 1, expiry: Math.min(now + 3600, Math.floor(browserCert.expires / 1000) - 1)});
          const approvalEnvelope = reconnect ? previous!.approvalEnvelope :
            await sign('pairing_approval_v1', approvalInput);
          const sendProof = async () => {
            const nonce = api.decodeBase64url32(answerMessage.pairing_v1.attempt_nonce);
            if (answerMessage.pairing_v1.pairing_challenge !==
                (reconnect ? undefined : api.encodeBase64url32(challenge)))
              throw new Error('challenge_mismatch');
            const attestationInput = api.encodeAttestationInput({
              approvalInputSha256: await api.sha256Bytes(approvalInput), attemptNonce: nonce,
              runnerFingerprint: pinBytes(runnerCert), browserFingerprint: pinBytes(browserCert),
              offerSha256: await api.sha256Bytes(new TextEncoder().encode(offeredSdp)),
              answerSha256: await api.sha256Bytes(new TextEncoder().encode(api.descriptionToSdp(answerMessage).sdp))});
            if (!reconnect) channel.send(approvalEnvelope);
            channel.send(await sign('pairing_attestation_v1', attestationInput));
          };
          channel.onopen = () => { void sendProof(); };
          channel.onmessage = event => {
            try {
              const value = JSON.parse(String(event.data));
              if (!ready) {
                api.parsePairingReadyFrame(String(event.data),
                  api.decodeBase64url32(answerMessage.pairing_v1.attempt_nonce));
                ready = true;
                if (mode === 'renewal_without_inventory') { channel.close(); return; }
                channel.send(JSON.stringify({v: 2, t: 'inventory',
                  sessions: [{name: 'shell', created: 42}]}));
              } else if (value.t === 'select') {
                selected = value.name === 'shell' && value.created === 42;
                channel.send(Uint8Array.of(65).buffer);
                channel.send('{"v":2,"t":"history_end"}');
                channel.send(Uint8Array.of(66).buffer);
              } else if (value.t === 'inventory_snapshot_v1_request') {
                if (!selected || value.seq !== 1 || value.name !== 'shell' || value.created !== 42)
                  throw new Error('scoped_request_invalid');
                channel.send(JSON.stringify({v: 3, t: 'inventory_snapshot_v1_result', seq: 1,
                  name: 'shell', created: 42, row: {kind: 'mesh', id: 'shell', name: 'shell',
                    created: 42, ready: true}}));
              } else if (value.t === 'interactive_request') {
                if (!selected || value.name !== 'shell' || value.created !== 42) throw new Error('control_scope_invalid');
                channel.send(JSON.stringify({v: 3, t: 'interactive_granted', name: 'shell', created: 42}));
              } else if (value.t === 'upload_begin') {
                if (!selected || value.session.name !== 'shell' || value.session.created !== 42 ||
                    value.name !== 'image.png' || value.size !== 3) throw new Error('upload_scope_invalid');
                channel.send(JSON.stringify({v: 3, t: 'upload_ready', seq: value.seq, offset: 0}));
              } else if (value.t === 'upload_part') {
                if (!selected || value.offset !== 0 || atob(value.data) !== 'abc') throw new Error('upload_bytes_invalid');
                channel.send(JSON.stringify({v: 3, t: 'upload_done', seq: value.seq, path: '/uploads/image.png'}));
              } else if (value.t === 'document_describe') {
                if (!selected || value.name !== 'shell' || value.created !== 42 || value.target !== 'sample.md')
                  throw new Error('document_target_invalid');
                channel.send(JSON.stringify({v: 3, t: 'document_link', seq: value.seq,
                  target: '/work/sample.md', ext: '.md', ref: 'b'.repeat(32)}));
              } else if (value.t === 'document_read') {
                if (!selected || value.name !== 'shell' || value.created !== 42 || value.ref !== 'b'.repeat(32))
                  throw new Error('document_scope_invalid');
                channel.send(JSON.stringify({v: 3, t: 'document_part', seq: value.seq, total: 3, offset: 0, data: btoa('doc')}));
              } else if (value.t === 'input') {
                if (value.seq !== 1 && value.seq !== 2) throw new Error('input_seq_invalid');
                channel.send(JSON.stringify({v: 3, t: 'input_ack', seq: value.seq, accepted: true}));
              }
            } catch { earlyOutput = true; }
          };
          const seen: string[] = [];
          let connection: any;
          try {
            const options = {
              selectSession: async (sessions: any[]) => sessions[0],
              browserCertificate: browserCert, signal: controller.signal,
              resolvePin: () => { legacyPinCalls++; throw new Error('legacy_pin_called'); },
              rtcConfig: {iceServers: []}, directScopedInventory: mode.startsWith('scoped'),
              requestScoped: async () => {if (mode.startsWith('scoped')) throw new Error('legacy_request_used');
                return Response.json({mesh: []});},
            };
            const signaling = (selected: any) => {
              if (selected.id !== selection.id || (pending && selected !== pending.selection))
                throw new Error('selection_not_bound');
              return {
                async receive(after: number) { return runnerEvents.filter(row => row.sequence > after); },
                async submit(sequence: number, message: any) {
                  if (sequence !== browserEvents.length) throw new Error('browser_sequence_gap');
                  browserEvents.push(message);
                  if (sequence === 0) {
                    answerMessage = message;
                    if (mode === 'mutated_answer') {
                      const origin = message.elements.find((row: any) => row.type === 'origin');
                      origin.id = String(BigInt(origin.id) + 1n);
                    }
                    await runner.setRemoteDescription(api.descriptionToSdp(message));
                    if (mode === 'aborted') controller.abort(new Error('cancelled'));
                  } else if (message.kind === 'candidate') await runner.addIceCandidate(api.signalToCandidate(message));
                  else if (message.kind === 'end') await runner.addIceCandidate(null);
                },
              };
            };
            const fetcher = async (path: string, init: RequestInit) => {
              if (path === '/coordination/v1/pairing-context')
                return Response.json({pairing_account_id: account}, {headers: {'Cache-Control': 'no-store'}});
              if (path === '/coordination/v1/select') return selectRequest(path, init);
              const body = JSON.parse(String(init.body));
              const wire = signaling(selection);
              if (path === '/coordination/v1/submit') {
                await wire.submit(body.sequence, body.message);
                return Response.json({status: 'accepted'});
              }
              if (path === '/coordination/v1/receive') return Response.json(await wire.receive(body.after));
              throw new Error('unexpected_route');
            };
            let paired: any;
            if (renewal) {
              const config = {accountNamespace: account, runner: {registrationId: 'reg', runnerId: 'run'}, enabled: true};
              const prior = api.createHostedRunnerCertificateStore({...config, now: () => (now - 60) * 1000});
              const previousInput = api.encodeApprovalInput({runnerPublicKey: runnerKey, account,
                registration: selection.registrationId, runner: selection.runnerId,
                browserFingerprint: pinBytes(browserCert), pairingChallenge: crypto.getRandomValues(new Uint8Array(32)),
                issued: now - 120, expiry: now - 30});
              if (!await prior.saveVerifiedApproval(api.encodeBase64url32(runnerKey),
                await sign('pairing_approval_v1', previousInput))) throw new Error('missing_prior_approval');
              const store = api.createHostedRunnerCertificateStore(config);
              const digest = await store.renewalDigest();
              if (!digest || await store.loadRetained()) throw new Error('expected_expired');
              let submitted = false;
              const deadline = new AbortController();
              const timeout = AbortSignal.timeout;
              const headers = {'cache-control': 'no-store'};
              let connection;
              try {
                AbortSignal.timeout = () => deadline.signal;
                let declarations = 0;
                const transport = {
                  issuer: 'https://login.example', read: () => ({accessToken: 'fixture', expiresAt: Date.now() + 30000}),
                  async fetcher(input: string, init: RequestInit) {
                    const req = new Request(input, init);
                    if (req.headers.get('authorization') !== 'Bearer fixture' || req.credentials !== 'omit' ||
                        !req.url.startsWith('https://login.example/coordination/browser-renewal/v1/'))
                      throw new Error('unexpected_transport');
                    const path = req.url, body = await req.text();
                    if (path.endsWith('/capability')) {
                      const declaration = JSON.parse(body);
                      if (declaration.id !== selection.id || declaration.capability !== 'browser_approval_renewal_v1')
                        throw new Error('wrong_capability');
                      return ++declarations === 1 ? new Response(null, {status: 202, headers}) : Response.json(declaration, {headers});
                    }
                    if (declarations !== 2) throw new Error('early_exchange');
                    if (path.endsWith('/submit')) {
                      const value = JSON.parse(body);
                      if (submitted || value.id !== selection.id || value.approval_sha256 !== digest)
                        throw new Error('wrong_renewal');
                      submitted = true;
                      return Response.json({status: 'accepted'}, {headers});
                    }
                    if (!submitted || browserEvents.length) throw new Error('early_answer');
                    return Response.json({kind: 'browser_renewal_challenge_v1', id: selection.id,
                      approval_sha256: digest, pairing_challenge: api.encodeBase64url32(challenge)}, {headers});
                  },
                };
                const post = api.createPublicAccountRenewal(transport.issuer, transport.read, true, transport.fetcher);
                let writes = 0;
                const storage = mode === 'renewal_save_failed' ? {...store, saveVerifiedApproval: async () => {
                  writes++;
                  throw new Error('test storage unavailable');
                }} : store;
                const args = [{...selection, admitted: true}, controller.signal, storage, options, signaling];
                if (api.createBrowserRenewal(selection, controller.signal, store, options, signaling,
                    post) !== null) throw new Error("unconfirmed_selection");
                if (api.createBrowserRenewal(...args, null) !== null) throw new Error('unexpected_opt_in');
                if (mode === 'renewal_bridge') {
                  const resolver = api.createPublicRunnerQrResolver({
                    MESH_PUBLIC_RUNNER_V1_CONFIG: {enabled: true, browserRenewalV1: true}});
                  let attach!: (pair: any) => void;
                  const attached = new Promise<any>(resolve => { attach = resolve; });
                  const bridge = {enabled: true, interactiveMesh: true, resolve: resolver,
                    chooseSession: async (_runner: any, rows: any[]) => rows[0],
                    attachTransport: attach, followState: () => {}};
                  const select = api.createPublicPairedRunnerSelection(fetcher, bridge, controller.signal,
                    post);
                  const choosing = select(config.runner, controller.signal);
                  const button = () => [...document.querySelectorAll('button')].find(
                    node => !node.hidden && node.textContent === 'account.runnerRenew');
                  for (let i = 0; i < 200 && !button(); i++) await new Promise(resolve => setTimeout(resolve, 10));
                  if (!button() || selectionPosts) throw new Error('renewal_ui_unavailable');
                  button()!.click();
                  if (await choosing !== 'pending') throw new Error('renewal_selection_failed');
                  const pair = await Promise.race([attached, new Promise((_, reject) =>
                    setTimeout(() => reject(new Error('renewal_attach_timeout')), 10000))]);
                  connection = pair.connection;
                } else {
                  const start = api.createBrowserRenewal(...args, post);
                  const pending = start();
                  if (await start().then(() => true, () => false)) throw new Error('duplicate_renewal');
                  if (mode === 'renewal_save_failed') {
                    const refused = await pending.then(() => false, () => true);
                    return {refused, ready, selected, writes, stillExpired: await store.renewalDigest() === digest};
                  }
                  if (mode === 'renewal_without_inventory') {
                    const refused = await pending.then(() => false, () => true);
                    const encodedKey = api.encodeBase64url32(runnerKey);
                    // The local owner grant is still pending. No terminal may open,
                    // but the verified replacement should survive in IndexedDB.
                    for (let i = 0; i < 100; ++i) {
                      const fresh = api.createHostedRunnerCertificateStore(config);
                      if (await fresh.loadApproval(encodedKey) === approvalEnvelope)
                        return {refused, ready, selected, storedRenewal: true};
                      await new Promise(resolve => setTimeout(resolve, 10));
                    }
                    return {refused, ready, selected, storedRenewal: false};
                  }
                  connection = await pending;
                }
              } finally { AbortSignal.timeout = timeout; }
              // Expiry of the completed exchange must not prevent opening the terminal below.
              deadline.abort();
              paired = {connection};
            } else if (publicMode) {
              let attached!: (value: any) => void;
              const attachment = new Promise<any>(resolve => {attached = resolve;});
              let saveStarted!: () => void, resumeSave!: () => void;
              const saving = new Promise<void>(resolve => {saveStarted = resolve;});
              const heldSave = new Promise<void>(resolve => {resumeSave = resolve;});
              let attachments = 0;
              const resolver = scanned || mode === 'public_save_abort' ? api.createPublicRunnerQrResolver(
                {MeshI18n: {t: (key: string) => key}}, document, () => qr) :
                (window as any).__publicRunnerQrResolver ??=
                api.createPublicRunnerQrResolver({MeshI18n: {t: (key: string) => key}}, document);
              const bridge = {enabled: true, resolve: async (selectedRunner: any, pairingAccount: string,
                signal: AbortSignal) => {
                const resolved = resolver(selectedRunner, pairingAccount, signal);
                for (let i = 0; i < 100 && !document.querySelector('dialog.public-runner-pairing[open]'); i++)
                  await new Promise(resolve => setTimeout(resolve, 10));
                const dialog = document.querySelectorAll<HTMLDialogElement>('dialog.public-runner-pairing');
                const current = dialog[dialog.length - 1]!;
                const input = current.querySelector('textarea')!;
                if (retained) {
                  if (!input.hidden || input.value) throw new Error('unexpected_invitation');
                } else {
                  if (scanned) {
                    if (input.hidden || input.value !== qr) throw new Error('scan_not_prefilled');
                  } else if (revoked) {
                    const again = [...current.querySelectorAll('button')].find(button =>
                      button.textContent === 'account.runnerPairAgain');
                    if (!input.hidden || !again?.checkVisibility()) throw new Error('pair_again_missing');
                    again.click();
                    if (current.querySelector('time') || input.hidden || document.activeElement !== input ||
                        current.querySelector('.public-runner-pin:not([hidden])') ||
                        [...current.querySelectorAll('button')].some(button => button.textContent === 'account.runnerQrContinue' && button.checkVisibility()))
                      throw new Error('retained_state_not_reset');
                  }
                  if (!scanned) input.value = qr;
                  [...current.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === 'account.runnerQrPrepare')!.click();
                }
                const confirm = [...current.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === 'account.runnerQrContinue')!;
                for (let i = 0; i < 100 && confirm.hidden; i++)
                  await new Promise(resolve => setTimeout(resolve, 10));
                if (confirm.hidden) throw new Error('qr_provider_prepare_timeout');
                if (revoked) {
                  const saved = await api.createHostedRunnerCertificateStore({accountNamespace: account,
                    runner: selectedRunner, enabled: true}).loadRetained();
                  if (saved?.envelope !== previous!.approvalEnvelope) throw new Error('approval_removed_early');
                }
                confirm.click();
                const trusted = await resolved;
                if (revoked && (trusted?.localQr !== qr || trusted.retainedApproval))
                  throw new Error('fresh_invitation_not_used');
                return mode === 'public_save_abort' && trusted ? {...trusted,
                  saveVerifiedApproval: async () => {saveStarted(); await heldSave; return true;}} : trusted;
              },
                chooseSession: async (target: any, sessions: any[]) => {
                  const saved = await api.createHostedRunnerCertificateStore({accountNamespace: account,
                    runner: target, enabled: true}).loadRetained();
                  if (saved?.envelope !== approvalEnvelope) throw new Error("approval_missing_before_choice");
                  return sessions[0];
                },
                attachTransport: (value: any) => {attachments++; attached(value);}, followState: () => {}};
              const state = await api.createPublicPairedRunnerSelection(fetcher, bridge,
                controller.signal)({registrationId: 'reg', runnerId: 'run'}, controller.signal);
              if (state !== 'pending') throw new Error('public_selection_not_pending');
              if (mode === 'public_save_abort') {
                await Promise.race([saving, new Promise((_, reject) =>
                  setTimeout(() => reject(new Error('approval_save_not_reached')), 10000))]);
                controller.abort();
                resumeSave();
                await new Promise(resolve => setTimeout(resolve, 0));
                return {cancelledAfterSave: true, attachments, ready, selected, selectionPosts};
              }
              paired = await Promise.race([attachment, new Promise((_, reject) =>
                setTimeout(() => reject(new Error('public_attach_timeout')), 10000))]);
            } else paired = await api.connectBrowserSelection(pending, options,
              signaling, reconnect ? approvalEnvelope : undefined);
            connection = paired.connection;
            const result = await new Promise<string[]>((resolve, reject) => {
              const timer = setTimeout(() => reject(new Error('output_timeout')), 10000);
              connection.transport.openTerminal({name: 'shell', created: 42, mode: 'output-only',
                inputAck: null, rows: 24, cols: 80}, {
                opened() { seen.push('opened'); },
                frame(data: string | ArrayBuffer) {
                  seen.push(typeof data === 'string' ? data : new TextDecoder().decode(data));
                  if (seen.length === 4) { clearTimeout(timer); resolve(seen); }
                }, closed() { reject(new Error('channel_closed')); },
              });
            });
            const scoped = (mode.startsWith('scoped') || publicMode) ?
              await connection.transport.request('/api/sessions').then(
              (response: Response) => response.json()) : null;
            let interactive: boolean | null = null, duplicateRefused: boolean | null = null;
            if (connection.requestDocument || connection.requestUpload) throw new Error('document_before_grant');
            if (mode === 'scoped_interactive' || mode === 'scoped_upload') {
              const control = await connection.requestInteractive(new AbortController().signal);
              const described = await connection.requestDocument('/api/view', {method: 'POST',
                body: JSON.stringify({target: 'sample.md', bases: ['/work']})});
              const doc = await connection.requestDocument((await described.json()).url + '?raw=1');
              if (await doc.text() !== 'doc') throw new Error('document_mismatch');
              if (mode === 'scoped_upload') {
                const uploaded = await connection.requestUpload('/api/upload?name=image.png',
                  {method: 'POST', body: new File(['abc'], 'image.png')});
                if ((await uploaded.json()).path !== '/uploads/image.png') throw new Error('upload_path_invalid');
              } else if (connection.requestUpload) throw new Error('upload_unavailable_on_document_channel');
              interactive = await control.input(Uint8Array.of(120));
              try { await connection.requestInteractive(new AbortController().signal); duplicateRefused = false; }
              catch { duplicateRefused = await control.input(Uint8Array.of(121)); }
            }
            if (mode === 'valid' || mode === 'public_scoped' || revoked) (window as any)[mode === 'valid' ?
              '__pairedRunnerFirst' : '__pairedRunnerPublicFirst'] = {
              key, runnerCert, browserCert, challenge, approvalInput,
              approvalEnvelope: connection.verifiedApprovalEnvelope,
            };
            const storedApproval = publicMode || renewal ? await api.createHostedRunnerCertificateStore({
              accountNamespace: account, runner: {registrationId: 'reg', runnerId: 'run'}, enabled: true,
            }).loadApproval(api.encodeBase64url32(runnerKey)) : null;
            return {result, ready, selected, earlyOutput, legacyPinCalls, selectionPosts,
              answerHasPairing: !!answerMessage.pairing_v1, browserKinds: browserEvents.map(row => row.kind),
              scoped, interactive, duplicateRefused,
              verifiedApprovalMatches: connection.verifiedApprovalEnvelope === approvalEnvelope,
              savedApprovalMatches: storedApproval === approvalEnvelope};
          } catch (error) {
            return {rejected: true, reason: String(error), ready, selected, earlyOutput,
              legacyPinCalls, selectionPosts};
          } finally {
            connection?.close(); runner.close();
            if (mode === 'renewal_bridge') controller.abort();
            if (publicMode && mode !== 'public_save_abort') {
              const dialogs = document.querySelectorAll<HTMLDialogElement>('dialog.public-runner-pairing');
              const dialog = dialogs[dialogs.length - 1];
              const close = dialog && [...dialog.querySelectorAll<HTMLButtonElement>('button')].at(-1);
              if (!dialog || !close || !dialog.open) throw new Error('runner_pin_dialog_missing');
              close.click();
              if (dialog.isConnected || controller.signal.aborted) throw new Error('runner_pin_dialog_not_released');
            } else controller.abort();
          }
        }, mode);
        if (mode === 'renewal_save_failed') {
          assert.deepEqual(result, {refused:true, ready:true, selected:false, writes:1, stillExpired:true});
          continue;
        }
        if (mode === 'renewal_without_inventory') {
          assert.equal(result.ready, true);
          assert.equal(result.refused, true);
          assert.equal(result.selected, false);
          assert.equal(result.storedRenewal, true, 'renewed approval survives closure before inventory');
          continue;
        }
        if (mode === 'public_save_abort') {
          assert.equal(result.cancelledAfterSave, true);
          assert.equal(result.attachments, 0, 'cancelled save must not attach a replacement');
          assert.equal(result.ready, true);
          assert.equal(result.selected, false, 'approval must be saved before any terminal selection');
          assert.equal(result.selectionPosts, 1);
          continue;
        }
        if (mode !== 'renewal_bridge' && mode !== 'renewal' && mode !== 'valid' && mode !== 'reconnect' && mode !== 'scoped' &&
            mode !== 'scoped_interactive' && mode !== 'scoped_upload' && mode !== 'public_scoped' &&
            mode !== 'public_scoped_reconnect' && mode !== 'public_scoped_rotated' && !mode.startsWith('public_scoped_revoked')) {
          assert.equal(result.rejected, true, `${mode}: ${JSON.stringify(result)}`);
          assert.match(result.reason, mode === 'aborted' ? /cancelled/ :
            mode === 'reconnect_wrong_key' ? /runner_pairing_approval_invalid/ : /browser_pairing_proof_invalid/,
            `${mode}: ${JSON.stringify(result)}`);
          assert.equal(result.ready, false, mode);
          assert.equal(result.selected, false, mode);
          assert.equal(result.legacyPinCalls, 0, mode);
          assert.equal(result.selectionPosts, mode === 'renewal_mismatch' ? 0 : 1, mode);
          continue;
        }
        if (result.rejected) assert.fail(mode + ' ' + result.reason);
        assert.deepEqual(result.result, ['opened', 'A', '{"t":"history_end"}', 'B'], mode);
        assert.equal(result.ready, true);
        assert.equal(result.selected, true);
        assert.equal(result.earlyOutput, false);
        assert.equal(result.answerHasPairing, true);
        assert.equal(result.verifiedApprovalMatches, true);
        if (mode.startsWith('renewal') || mode.startsWith('public_scoped')) assert.equal(result.savedApprovalMatches, true);
        assert.equal(result.legacyPinCalls, 0);
        assert.equal(result.selectionPosts, mode === 'renewal' ? 0 : 1);
        assert.equal(result.browserKinds[0], 'description');
        if (mode.startsWith('scoped') || mode.startsWith('public_scoped')) assert.deepEqual(result.scoped,
          {mesh: [{kind: 'mesh', id: 'shell',
          name: 'shell', created: 42, ready: true}], external: [],
          transport_session_listing: {version: 1, coverage: {kind: 'scoped',
            scope: (mode === 'public_scoped_rotated' ? 'C' : mode === 'public_scoped_reconnect' ? 'B' : 'A').repeat(43)}}});
        if (mode === 'scoped_interactive' || mode === 'scoped_upload') {
          assert.equal(result.interactive, true);
          assert.equal(result.duplicateRefused, true);
        }
        }
      } finally { await page.close(); }
    }
  } finally { await browser.close(); }
});
