// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {test} from 'node:test';
import {build} from 'esbuild';
import {chromium} from 'playwright-core';
import {chromiumLaunchOptions} from './helpers/browser-launch.ts';

const executable = process.env.MESH_CHROMIUM ?? '';
const skip = !executable && !process.env.MESH_REQUIRE_BROWSER ? 'MESH_CHROMIUM not set' : false;

async function browserPage<T>(run: (page: import('playwright-core').Page) => Promise<T>): Promise<T> {
  const bundle = await build({stdin: {contents: `
    export {createHostedBrowserCertificateStore} from './static/hosted-browser-certificate.ts';
    export {createHostedRunnerCertificateStore} from './static/hosted-browser-certificate.ts';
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
