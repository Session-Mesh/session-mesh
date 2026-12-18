// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {test} from 'node:test';
import {build} from 'esbuild';
import {chromium} from 'playwright-core';
import {chromiumLaunchOptions} from './helpers/browser-launch.ts';

const executable = process.env.MESH_CHROMIUM ?? '';
const skip = !executable && !process.env.MESH_REQUIRE_BROWSER ? 'MESH_CHROMIUM not set' : false;

async function browserPage<T>(run: (page: import('playwright-core').Page) => Promise<T>): Promise<T> {
  const bundle = await build({stdin: {contents: `
    export {createPublicRunnerQrResolver} from './static/public-runner-provider.ts';
    export {createHostedBrowserCertificateStore} from './static/hosted-browser-certificate.ts';
    export {createHostedRunnerCertificateStore} from './static/hosted-browser-certificate.ts';
    export {encodeApprovalInput, encodeBase64url32, encodeSignedEnvelope} from './static/local-pairing-v1.ts';
  `, resolveDir: process.cwd(), sourcefile: 'hosted-browser-certificate-test.ts', loader: 'ts'},
  bundle: true, write: false, format: 'iife', globalName: 'HostedBrowserCertificateTest', target: 'es2022'});
  const server = createServer((_request, response) => {
    response.writeHead(200, {'content-type': 'text/html; charset=utf-8'});
    response.end(`<!doctype html><meta charset="utf-8"><script>${bundle.outputFiles[0]!.text}</script>`);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const browser = await chromium.launch(chromiumLaunchOptions(executable, ['--no-sandbox']));
  try {
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${address.port}/`);
    await page.waitForFunction(() => !!(window as Window & {HostedBrowserCertificateTest?: unknown}).HostedBrowserCertificateTest);
    return await run(page);
  } finally {
    await browser.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

test('hosted browser certificate survives page reload with its fingerprint and key handle', {skip}, async () => {
  await browserPage(async page => {
    const first = await page.evaluate(async () => {
      const api = (window as Window & {HostedBrowserCertificateTest: {createHostedBrowserCertificateStore: Function}}).HostedBrowserCertificateTest;
      const certificate = await api.createHostedBrowserCertificateStore().loadOrCreate();
      return {pin: certificate.getFingerprints().find((item: RTCDtlsFingerprint) => item.algorithm.toLowerCase() === 'sha-256')?.value,
        expires: certificate.expires};
    });
    assert.match(first.pin ?? '', /^(?:[0-9a-f]{2}:){31}[0-9a-f]{2}$/i);
    await page.reload();
    const second = await page.evaluate(async () => {
      const api = (window as Window & {HostedBrowserCertificateTest: {createHostedBrowserCertificateStore: Function}}).HostedBrowserCertificateTest;
      const certificate = await api.createHostedBrowserCertificateStore().loadOrCreate();
      const pin = certificate.getFingerprints().find((item: RTCDtlsFingerprint) => item.algorithm.toLowerCase() === 'sha-256')?.value;
      const peer = new RTCPeerConnection({iceServers: [], certificates: [certificate]});
      try {
        peer.createDataChannel('certificate-reuse');
        await peer.setLocalDescription(await peer.createOffer());
        const fingerprint = peer.localDescription?.sdp.match(/^a=fingerprint:sha-256 ([0-9a-f:]+)$/im)?.[1]?.toUpperCase();
        return {pin, expires: certificate.expires,
          offerUsesStoredCertificate: fingerprint === pin?.toUpperCase()};
      } finally { peer.close(); }
    });
    assert.equal(second.pin, first.pin);
    assert.equal(second.expires, first.expires);
    assert.equal(second.offerUsesStoredCertificate, true, 'the persisted key handle remains usable by WebRTC');
  });
});

test('hosted browser certificate replaces an expired IndexedDB record', {skip}, async () => {
  await browserPage(async page => {
    const result = await page.evaluate(async () => {
      const api = (window as Window & {HostedBrowserCertificateTest: {createHostedBrowserCertificateStore: Function}}).HostedBrowserCertificateTest;
      const name = 'mesh-cert-expiry-test';
      const old = await RTCPeerConnection.generateCertificate({name: 'ECDSA', namedCurve: 'P-256'});
      // Certificate expiration is serialized at the browser's clock precision. Wait
      // across a second boundary so the replacement remains valid at the test clock.
      await new Promise(resolve => setTimeout(resolve, 1_100));
      const replacement = await RTCPeerConnection.generateCertificate({name: 'ECDSA', namedCurve: 'P-256'});
      const initial = await api.createHostedBrowserCertificateStore({databaseName: name,
        generateCertificate: async () => old}).loadOrCreate();
      const now = initial.expires + 1;
      const renewed = await api.createHostedBrowserCertificateStore({databaseName: name, now: () => now,
        generateCertificate: async () => replacement}).loadOrCreate();
      const pin = (value: RTCCertificate) => value.getFingerprints()
        .find(item => item.algorithm.toLowerCase() === 'sha-256')?.value;
      return {oldPin: pin(initial), renewedPin: pin(renewed), expires: renewed.expires, now};
    });
    assert.ok(result.oldPin);
    assert.ok(result.renewedPin);
    assert.notEqual(result.renewedPin, result.oldPin);
    assert.ok(result.expires > result.now);
  });
});

test('hosted browser certificate replaces a malformed IndexedDB record', {skip}, async () => {
  await browserPage(async page => {
    const result = await page.evaluate(async () => {
      const api = (window as Window & {HostedBrowserCertificateTest: {createHostedBrowserCertificateStore: Function}}).HostedBrowserCertificateTest;
      const name = 'mesh-cert-corruption-test';
      await api.createHostedBrowserCertificateStore({databaseName: name}).loadOrCreate();
      const database = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open(name, 1);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      await new Promise<void>((resolve, reject) => {
        const transaction = database.transaction('browser-certificates', 'readwrite');
        transaction.objectStore('browser-certificates').put({expires: Date.now() + 60_000}, 'account');
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(transaction.error);
      });
      database.close();
      const replacement = await api.createHostedBrowserCertificateStore({databaseName: name}).loadOrCreate();
      return {isCertificate: replacement instanceof RTCCertificate,
        pin: replacement.getFingerprints().find(item => item.algorithm.toLowerCase() === 'sha-256')?.value};
    });
    assert.equal(result.isCertificate, true);
    assert.match(result.pin ?? '', /^(?:[0-9a-f]{2}:){31}[0-9a-f]{2}$/i);
  });
});

test('hosted browser certificate fails closed when IndexedDB is unavailable', {skip}, async () => {
  await browserPage(async page => {
    const result = await page.evaluate(async () => {
      const api = (window as Window & {HostedBrowserCertificateTest: {createHostedBrowserCertificateStore: Function}}).HostedBrowserCertificateTest;
      let generated = 0;
      const unavailable = {open() { throw new Error('blocked'); }} as unknown as IDBFactory;
      try {
        await api.createHostedBrowserCertificateStore({indexedDB: unavailable,
          generateCertificate: async () => {
            generated++;
            return RTCPeerConnection.generateCertificate({name: 'ECDSA', namedCurve: 'P-256'});
          }}).loadOrCreate();
        return {error: '', generated};
      } catch (error) { return {error: error instanceof Error ? error.message : String(error), generated}; }
    });
    assert.equal(result.error, 'hosted_browser_certificate_unavailable');
    assert.equal(result.generated, 0, 'do not fall back to an ephemeral unpersisted certificate');
  });
});

test('hosted runner certificates are isolated by account and runner without granting follow authority', {skip}, async () => {
  await browserPage(async page => {
    const result = await page.evaluate(async () => {
      const api = (window as Window & {HostedBrowserCertificateTest: {
        createHostedRunnerCertificateStore: Function;
      }}).HostedBrowserCertificateTest;
      const runner = {registrationId: 'reg-a', runnerId: 'runner-a'};
      const secondRunner = {registrationId: 'reg-b', runnerId: 'runner-b'};
      const storeA = api.createHostedRunnerCertificateStore({accountNamespace: 'subject-a', runner, enabled: true});
      const absent = await storeA.load();
      let generatedWithoutExistingCertificate = 0;
      const missing = api.createHostedRunnerCertificateStore({accountNamespace: 'subject-a', runner, enabled: true,
        generateCertificate: async () => {
          generatedWithoutExistingCertificate++;
          return RTCPeerConnection.generateCertificate({name: 'ECDSA', namedCurve: 'P-256'});
        }});
      const absentWithGenerator = await missing.load();
      const preparedA = await storeA.prepare();
      const preparedAAgain = await storeA.prepare();
      const loadedA = await storeA.load();
      const storeB = api.createHostedRunnerCertificateStore({accountNamespace: 'subject-a',
        runner: secondRunner, enabled: true});
      const preparedB = await storeB.prepare();
      const otherAccount = api.createHostedRunnerCertificateStore({accountNamespace: 'subject-b',
        runner, enabled: true});
      const preparedOtherAccount = await otherAccount.prepare();
      const disabled = api.createHostedRunnerCertificateStore({accountNamespace: 'subject-c', runner});
      const disabledPreparation = await disabled.prepare();
      const disabledLoad = await disabled.load();
      return {absent, absentWithGenerator, generatedWithoutExistingCertificate, preparedA, preparedAAgain,
        loadedA: loadedA && {browserSha256: loadedA.browserSha256,
          isCertificate: loadedA.browserCertificate instanceof RTCCertificate},
        preparedB, preparedOtherAccount, disabledPreparation, disabledLoad};
    });
    assert.equal(result.absent, null);
    assert.equal(result.absentWithGenerator, null);
    assert.equal(result.generatedWithoutExistingCertificate, 0, 'load never creates a certificate');
    assert.ok(result.preparedA?.browserSha256);
    assert.equal(result.preparedAAgain?.browserSha256, result.preparedA?.browserSha256);
    assert.equal(result.loadedA?.browserSha256?.toUpperCase(), result.preparedA?.browserSha256?.toUpperCase());
    assert.equal(result.loadedA?.isCertificate, true);
    assert.ok(result.preparedB?.browserSha256);
    assert.ok(result.preparedOtherAccount?.browserSha256);
    assert.notEqual(result.preparedA?.browserSha256, result.preparedB?.browserSha256);
    assert.notEqual(result.preparedA?.browserSha256, result.preparedOtherAccount?.browserSha256);
    assert.equal(result.disabledPreparation, null);
    assert.equal(result.disabledLoad, null);
    await page.reload();
    const persisted = await page.evaluate(async () => {
      const api = (window as Window & {HostedBrowserCertificateTest: {createHostedRunnerCertificateStore: Function}})
        .HostedBrowserCertificateTest;
      const store = api.createHostedRunnerCertificateStore({accountNamespace: 'subject-a', enabled: true,
        runner: {registrationId: 'reg-a', runnerId: 'runner-a'}});
      return store.load();
    });
    assert.equal(persisted?.browserSha256?.toUpperCase(), result.preparedA?.browserSha256?.toUpperCase());
  });
});

test('a retained signed approval survives reload only for the same account, runner, key and certificate', {skip}, async () => {
  await browserPage(async page => {
    const first = await page.evaluate(async () => {
      const api = (window as Window & {HostedBrowserCertificateTest: Record<string, Function>})
        .HostedBrowserCertificateTest;
      const runner = {registrationId: 'reg-retained', runnerId: 'runner-retained'};
      const store = api.createHostedRunnerCertificateStore({accountNamespace: 'subject-retained', runner,
        enabled: true});
      await store.prepare();
      const loaded = await store.load();
      const keyPair = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
      const publicKey = new Uint8Array(await crypto.subtle.exportKey('raw', keyPair.publicKey));
      const pin = new Uint8Array(loaded.browserSha256.split(':').map((part: string) => parseInt(part, 16)));
      const issued = Math.floor(Date.now() / 1000);
      const input = api.encodeApprovalInput({runnerPublicKey: publicKey, account: 'subject-retained',
        registration: runner.registrationId, runner: runner.runnerId, browserFingerprint: pin,
        pairingChallenge: new Uint8Array(32).fill(7), issued, expiry: issued + 3600});
      const signature = new Uint8Array(await crypto.subtle.sign('Ed25519', keyPair.privateKey, input));
      const envelope = api.encodeSignedEnvelope('pairing_approval_v1', input, signature);
      const publicText = api.encodeBase64url32(publicKey);
      const saved = await store.saveVerifiedApproval(publicText, envelope);
      const wrongPinInput = api.encodeApprovalInput({runnerPublicKey: publicKey, account: 'subject-retained',
        registration: runner.registrationId, runner: runner.runnerId,
        browserFingerprint: new Uint8Array(32).fill(9), pairingChallenge: new Uint8Array(32).fill(7),
        issued, expiry: issued + 3600});
      const wrongPinSignature = new Uint8Array(await crypto.subtle.sign('Ed25519', keyPair.privateKey,
        wrongPinInput));
      const wrongCertificate = await store.saveVerifiedApproval(publicText,
        api.encodeSignedEnvelope('pairing_approval_v1', wrongPinInput, wrongPinSignature));
      const wrongKey = await store.loadApproval(api.encodeBase64url32(new Uint8Array(32).fill(4)));
      const wrongAccount = await api.createHostedRunnerCertificateStore({accountNamespace: 'subject-other', runner,
        enabled: true}).loadApproval(publicText);
      const wrongRunner = await api.createHostedRunnerCertificateStore({accountNamespace: 'subject-retained',
        runner: {registrationId: 'reg-retained', runnerId: 'runner-other'}, enabled: true}).loadApproval(publicText);
      const tampered = await store.saveVerifiedApproval(publicText, envelope.replace('pairing_approval_v1', 'pairing_attestation_v1'));
      const expiredStore = api.createHostedRunnerCertificateStore({accountNamespace: 'subject-retained', runner,
        enabled: true, now: () => (issued + 3600) * 1000 + 1});
      const expired = await expiredStore.loadApproval(publicText);
      return {expiredStatus: await expiredStore.pairingStatus(), expiredAccess: await expiredStore.loadRetained(),
        saved, wrongCertificate, wrongKey, wrongAccount, wrongRunner, tampered, expired,
        publicText, envelope};
    });
    assert.equal(first.saved, true);
    assert.equal(first.wrongCertificate, false);
    assert.equal(first.wrongKey, null);
    assert.equal(first.wrongAccount, null);
    assert.equal(first.wrongRunner, null);
    assert.equal(first.tampered, false);
    assert.equal(first.expired, null);
    assert.equal(first.expiredStatus, 'expired');
    assert.equal(first.expiredAccess, null);
    await page.reload();
    const persisted = await page.evaluate(async publicText => {
      const api = (window as Window & {HostedBrowserCertificateTest: Record<string, Function>})
        .HostedBrowserCertificateTest;
      const runner = {registrationId: 'reg-retained', runnerId: 'runner-retained'};
      const store = api.createHostedRunnerCertificateStore({accountNamespace: 'subject-retained', runner,
        enabled: true});
      const retained = await store.loadRetained();
      if (retained?.key !== publicText) throw new Error('missing pinned runner');
      return retained.envelope;
    }, first.publicText);
    assert.equal(persisted, first.envelope);
    const reconnected = page.evaluate(async () => {
      const api = (window as Window & {HostedBrowserCertificateTest: Record<string, Function>})
        .HostedBrowserCertificateTest;
      const resolve = api.createPublicRunnerQrResolver({
        MESH_PUBLIC_ACCOUNT_AUTH_CONFIG: {enabled: true, issuer: 'https://login.example.test'},
        MESH_PUBLIC_RUNNER_V1_CONFIG: {enabled: true, stun: 'stun:login.example.test:3478'},
      });
      const controller = new AbortController();
      const pending = resolve({registrationId: 'reg-retained', runnerId: 'runner-retained'},
        'subject-retained', controller.signal);
      try {
        const result = await pending;
        return {approval: result?.retainedApproval, ice: result?.rtcConfig?.iceServers};
      } finally { controller.abort(); }
    });
    await page.getByRole('button', {name: 'account.runnerQrContinue'}).click();
    assert.deepEqual(await reconnected, {approval: first.envelope, ice: [{urls: 'stun:login.example.test:3478'}]});
    await page.clock.setFixedTime(new Date(Date.now() + 2 * 3600_000));
    const expiredPrompt = page.evaluate(async () => {
      const api = (window as Window & {HostedBrowserCertificateTest: Record<string, Function>})
        .HostedBrowserCertificateTest;
      const resolve = api.createPublicRunnerQrResolver({
        MESH_PUBLIC_ACCOUNT_AUTH_CONFIG: {enabled: true, issuer: 'https://login.example.test'},
        MESH_PUBLIC_RUNNER_V1_CONFIG: {enabled: true},
      });
      return resolve({registrationId: 'reg-retained', runnerId: 'runner-retained'},
        'subject-retained', new AbortController().signal);
    });
    await page.getByText('account.runnerApprovalExpired', {exact: true}).waitFor({timeout: 5000});
    assert.equal(await page.getByRole('button', {name: 'account.runnerQrContinue'}).count(), 0);
    assert.equal(await page.getByRole('textbox', {name: 'account.runnerQrInput'}).isVisible(), true);
    await page.getByRole('textbox', {name: 'account.runnerQrInput'}).fill(JSON.stringify({version: 1,
      runner_public_key: first.publicText, pairing_challenge: Buffer.alloc(32, 9).toString('base64url')}));
    await page.getByRole('button', {name: 'account.runnerQrPrepare'}).click();
    await page.getByRole('button', {name: 'account.runnerQrContinue'}).waitFor({timeout: 5000});
    assert.equal(await page.getByText('account.runnerApprovalExpired', {exact: true}).count(), 0);
    assert.equal(await page.getByText('account.runnerQrHelp', {exact: true}).isVisible(), true);
    assert.equal(await page.getByText('account.runnerQrFingerprint').isVisible(), true);
    await page.getByRole('button', {name: 'common.cancel'}).click();
    assert.equal(await expiredPrompt, null);
    await page.clock.setFixedTime(new Date());
    const oversized = await page.evaluate(async publicText => {
      const api = (window as Window & {HostedBrowserCertificateTest: Record<string, Function>})
        .HostedBrowserCertificateTest;
      const runner = {registrationId: 'reg-retained', runnerId: 'runner-retained'};
      const material = new TextEncoder().encode(JSON.stringify([
        'session-mesh-hosted-runner-certificate-v1', 'subject-retained', runner.registrationId, runner.runnerId]));
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', material));
      const name = `session-mesh-runner-${[...digest].map(byte => byte.toString(16).padStart(2, '0')).join('')}`;
      const database = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open(name, 1);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      await new Promise<void>((resolve, reject) => {
        const transaction = database.transaction('browser-certificates', 'readwrite');
        transaction.objectStore('browser-certificates').put('x'.repeat(1_000_000), 'runner-approval-v1');
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(transaction.error);
      });
      database.close();
      const store = api.createHostedRunnerCertificateStore({accountNamespace: 'subject-retained', runner,
        enabled: true});
      return store.loadRetained();
    }, first.publicText);
    assert.equal(oversized, null);
  });
});

test('browser approval expiry and account sign-in expiry have distinct translations', async () => {
  for (const language of ['en', 'fr']) {
    const messages = JSON.parse(await readFile(new URL('../static/i18n/' + language + '.json', import.meta.url), 'utf8'));
    assert.match(messages['account.runnerApprovalExpired'], /invitation/i);
    assert.ok(messages['account.runnerExpired']);
    assert.notEqual(messages['account.runnerApprovalExpired'], messages['account.runnerExpired']);
  }
});
