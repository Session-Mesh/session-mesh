// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import type {} from '../static/public-account-entry.ts';
import type {HostedRunnerCertificateStore} from '../static/hosted-browser-certificate.ts';
import {createHash} from 'node:crypto';
import {createServer} from 'node:http';
import {test} from 'node:test';
import {build} from 'esbuild';
import {chromium} from 'playwright-core';
import {chromiumLaunchOptions} from './helpers/browser-launch.ts';

type BrowserFixture = Window & {
  HostedBrowserCertificateTest?: Pick<typeof import('../static/hosted-browser-certificate.ts'),
    'createHostedBrowserCertificateStore' | 'createHostedRunnerCertificateStore'> &
    Pick<typeof import('../static/local-pairing-v1.ts'), 'encodeApprovalInput' | 'encodeBase64url32' | 'encodeSignedEnvelope'> &
    Pick<typeof import('../static/public-runner-provider.ts'), 'createPublicRunnerQrResolver'>;
  store?: HostedRunnerCertificateStore;
};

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
      const api = (window as BrowserFixture).HostedBrowserCertificateTest!;
      const certificate = await api.createHostedBrowserCertificateStore().loadOrCreate();
      return {pin: certificate.getFingerprints().find((item: RTCDtlsFingerprint) => item.algorithm?.toLowerCase() === 'sha-256')?.value,
        expires: certificate.expires};
    });
    assert.match(first.pin ?? '', /^(?:[0-9a-f]{2}:){31}[0-9a-f]{2}$/i);
    await page.reload();
    const second = await page.evaluate(async () => {
      const api = (window as BrowserFixture).HostedBrowserCertificateTest!;
      const certificate = await api.createHostedBrowserCertificateStore().loadOrCreate();
      const pin = certificate.getFingerprints().find((item: RTCDtlsFingerprint) => item.algorithm?.toLowerCase() === 'sha-256')?.value;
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
      const api = (window as BrowserFixture).HostedBrowserCertificateTest!;
      const name = 'mesh-cert-expiry-test';
      const old = await RTCPeerConnection.generateCertificate({name: 'ECDSA', namedCurve: 'P-256'} as EcKeyGenParams);
      // Certificate expiration is serialized at the browser's clock precision. Wait
      // across a second boundary so the replacement remains valid at the test clock.
      await new Promise(resolve => setTimeout(resolve, 1_100));
      const replacement = await RTCPeerConnection.generateCertificate({name: 'ECDSA', namedCurve: 'P-256'} as EcKeyGenParams);
      const initial = await api.createHostedBrowserCertificateStore({databaseName: name,
        generateCertificate: async () => old}).loadOrCreate();
      const now = initial.expires + 1;
      const renewed = await api.createHostedBrowserCertificateStore({databaseName: name, now: () => now,
        generateCertificate: async () => replacement}).loadOrCreate();
      const pin = (value: RTCCertificate) => value.getFingerprints()
        .find(item => item.algorithm?.toLowerCase() === 'sha-256')?.value;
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
      const api = (window as BrowserFixture).HostedBrowserCertificateTest!;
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
        pin: replacement.getFingerprints().find(item => item.algorithm?.toLowerCase() === 'sha-256')?.value};
    });
    assert.equal(result.isCertificate, true);
    assert.match(result.pin ?? '', /^(?:[0-9a-f]{2}:){31}[0-9a-f]{2}$/i);
  });
});

test('hosted browser certificate fails closed when IndexedDB is unavailable', {skip}, async () => {
  await browserPage(async page => {
    const result = await page.evaluate(async () => {
      const api = (window as BrowserFixture).HostedBrowserCertificateTest!;
      let generated = 0;
      const unavailable = {open() { throw new Error('blocked'); }} as unknown as IDBFactory;
      try {
        await api.createHostedBrowserCertificateStore({indexedDB: unavailable,
          generateCertificate: async () => {
            generated++;
            return RTCPeerConnection.generateCertificate({name: 'ECDSA', namedCurve: 'P-256'} as EcKeyGenParams);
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
      const api = (window as BrowserFixture).HostedBrowserCertificateTest!;
      const runner = {registrationId: 'reg-a', runnerId: 'runner-a'};
      const secondRunner = {registrationId: 'reg-b', runnerId: 'runner-b'};
      const storeA = api.createHostedRunnerCertificateStore({accountNamespace: 'subject-a', runner, enabled: true});
      const absent = await storeA.load();
      let generatedWithoutExistingCertificate = 0;
      const missing = api.createHostedRunnerCertificateStore({accountNamespace: 'subject-a', runner, enabled: true,
        generateCertificate: async () => {
          generatedWithoutExistingCertificate++;
          return RTCPeerConnection.generateCertificate({name: 'ECDSA', namedCurve: 'P-256'} as EcKeyGenParams);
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
      const api = (window as BrowserFixture).HostedBrowserCertificateTest!;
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
      const api = (window as BrowserFixture).HostedBrowserCertificateTest!;
      const runner = {registrationId: 'reg-retained', runnerId: 'runner-retained'};
      const store = api.createHostedRunnerCertificateStore({accountNamespace: 'subject-retained', runner,
        enabled: true});
      await store.prepare();
      const loaded = await store.load();
      if (!loaded) throw new Error("Missing browser certificate");
      const keyPair = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
      const publicKey = new Uint8Array(await crypto.subtle.exportKey('raw', keyPair.publicKey));
      const pin = new Uint8Array(loaded.browserSha256.split(':').map((part: string) => parseInt(part, 16)));
      const issued = Math.floor(Date.now() / 1000);
      const input = api.encodeApprovalInput({runnerPublicKey: publicKey, account: 'subject-retained',
        registration: runner.registrationId, runner: runner.runnerId, browserFingerprint: pin,
        pairingChallenge: new Uint8Array(32).fill(7), issued, expiry: issued + 3600});
      const signature = new Uint8Array(await crypto.subtle.sign('Ed25519', keyPair.privateKey, Uint8Array.from(input)));
      const envelope = api.encodeSignedEnvelope('pairing_approval_v1', input, signature);
      const publicText = api.encodeBase64url32(publicKey);
      const saved = await store.saveVerifiedApproval(publicText, envelope);
      const wrongPinInput = api.encodeApprovalInput({runnerPublicKey: publicKey, account: 'subject-retained',
        registration: runner.registrationId, runner: runner.runnerId,
        browserFingerprint: new Uint8Array(32).fill(9), pairingChallenge: new Uint8Array(32).fill(7),
        issued, expiry: issued + 3600});
      const wrongPinSignature = new Uint8Array(await crypto.subtle.sign('Ed25519', keyPair.privateKey,
        Uint8Array.from(wrongPinInput)));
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
      const expiredOptions = {accountNamespace: 'subject-retained', runner, enabled: true,
        now: () => (issued + 3600) * 1000 + 1};
      const digestFor = (change: object) =>
        api.createHostedRunnerCertificateStore({...expiredOptions, ...change}).renewalDigest();
      return {digest: await expiredStore.renewalDigest(), active: await store.renewalDigest(),
        other: await digestFor({accountNamespace: 'other'}),
        differentRunner: await digestFor({runner: {...runner, runnerId: 'runner-other'}}),
        certificateEnd: loaded.browserCertificate.expires,
        stale: await digestFor({now: () => loaded.browserCertificate.expires}),
        expiredStatus: await expiredStore.pairingStatus(), expiredAccess: await expiredStore.loadRetained(),
        saved, wrongCertificate, wrongKey, wrongAccount, wrongRunner, tampered, expired,
        publicText, envelope, expiry: issued + 3600};
    });
    assert.equal(first.saved, true);
    assert.equal(first.wrongCertificate, false);
    assert.equal(first.wrongKey, null);
    assert.equal(first.wrongAccount, null);
    assert.equal(first.wrongRunner, null);
    assert.equal(first.tampered, false);
    assert.equal(first.expired, null);
    assert.equal(first.digest, createHash('sha256').update(first.envelope).digest('base64url'));
    assert.deepEqual([first.active, first.other, first.differentRunner, first.stale], [null, null, null, null]);
    assert.equal(first.expiredStatus, 'expired');
    assert.equal(first.expiredAccess, null);
    await page.reload();
    const persisted = await page.evaluate(async publicText => {
      const api = (window as BrowserFixture).HostedBrowserCertificateTest!;
      const runner = {registrationId: 'reg-retained', runnerId: 'runner-retained'};
      const store = api.createHostedRunnerCertificateStore({accountNamespace: 'subject-retained', runner,
        enabled: true});
      const retained = await store.loadRetained();
      if (retained?.key !== publicText) throw new Error('missing pinned runner');
      return retained.envelope;
    }, first.publicText);
    assert.equal(persisted, first.envelope);
    const reconnected = page.evaluate(async () => {
      const api = (window as BrowserFixture).HostedBrowserCertificateTest!;
      const resolve = api.createPublicRunnerQrResolver({
        MESH_PUBLIC_ACCOUNT_AUTH_CONFIG: {enabled: true, issuer: 'https://login.example.test', clientId: 'mesh-web', redirectUri: 'https://app.example.test/app/callback.html'},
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
    const deadline = page.locator('dialog.public-runner-pairing time');
    await page.getByRole('button', {name: 'account.runnerQrContinue'}).waitFor();
    const times = await deadline.evaluateAll(nodes => nodes.map(node => ({
      date: node.getAttribute('datetime'), label: node.textContent?.trim(),
    })));
    await page.getByRole('button', {name: 'account.runnerQrContinue'}).click();
    assert.deepEqual(await reconnected, {approval: first.envelope, ice: [{urls: 'stun:login.example.test:3478'}]});
    assert.equal(times.length, 1);
    assert.equal(times[0].date, new Date(first.expiry * 1000).toISOString());
    const expectedLocal = await page.evaluate(expiry => new Intl.DateTimeFormat('en', {
      year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', timeZoneName: 'short',
    }).format(expiry * 1000), first.expiry);
    assert.equal(times[0].label, expectedLocal);
    // The phone may suspend the dialog past either deadline. The click must
    // not return the stale grant, even if a background timer never ran.
    for (const [at, enabled, message] of [
      [first.expiry * 1000, true, 'account.runnerRenewHelp'],
      [first.expiry * 1000, false, 'account.runnerApprovalExpired'],
      [first.certificateEnd, true, 'account.runnerCertificateExpired'],
    ] as const) {
      await page.clock.setFixedTime(new Date());
      const choice = page.evaluate(async browserRenewalV1 => {
        const api = (window as BrowserFixture).HostedBrowserCertificateTest!;
        const resolve = api.createPublicRunnerQrResolver({
          MESH_PUBLIC_RUNNER_V1_CONFIG: {enabled: true, browserRenewalV1},
        });
        const candidate = await resolve({registrationId: 'reg-retained', runnerId: 'runner-retained'},
          'subject-retained', new AbortController().signal);
        return candidate ? 'selected' : 'cancelled';
      }, enabled);
      const proceed = page.getByRole('button', {name: 'account.runnerQrContinue'});
      await proceed.waitFor({timeout: 3000});
      await page.clock.setFixedTime(new Date(at));
      await proceed.click();
      await page.getByText(message, {exact: true}).waitFor({timeout: 3000});
      assert.equal(await proceed.isVisible(), false);
      assert.equal(await deadline.count(), 0);
      assert.equal(await page.getByRole('button', {name: 'account.runnerRenew'}).isVisible(),
        message === 'account.runnerRenewHelp');
      let certificateExpired = false;
      if (message === 'account.runnerRenewHelp') {
        // A second suspension can outlast the certificate while Renew is visible.
        await page.clock.setFixedTime(new Date(first.certificateEnd));
        const renew = page.getByRole('button', {name: 'account.runnerRenew', exact: true});
        await renew.click();
        await renew.waitFor({state: 'hidden', timeout: 3000});
        certificateExpired = await page.getByText('account.runnerCertificateExpired', {exact: true}).isVisible();
        const invitation = page.getByRole('textbox', {name: 'account.runnerQrInput'});
        assert.ok(await invitation.isEditable());
        await invitation.fill('new');
        await invitation.fill('');
        assert.equal(await renew.isVisible(), false);
        assert.ok(await page.getByRole('button', {name: 'account.runnerQrPrepare'}).isEnabled());
      }
      await page.getByRole('button', {name: 'common.cancel'}).click();
      assert.equal(await choice, 'cancelled');
      if (message === 'account.runnerRenewHelp') assert.ok(certificateExpired, 'renewal must explain certificate expiry');
    }
    await page.clock.setFixedTime(new Date(Date.now() + 2 * 3600_000));
    const expiredPrompt = page.evaluate(async () => {
      const api = (window as BrowserFixture).HostedBrowserCertificateTest!;
      const resolve = api.createPublicRunnerQrResolver({
        MESH_PUBLIC_ACCOUNT_AUTH_CONFIG: {enabled: true, issuer: 'https://login.example.test', clientId: 'mesh-web', redirectUri: 'https://app.example.test/app/callback.html'},
        MESH_PUBLIC_RUNNER_V1_CONFIG: {enabled: true},
      });
      return resolve({registrationId: 'reg-retained', runnerId: 'runner-retained'},
        'subject-retained', new AbortController().signal);
    });
    await page.getByText('account.runnerApprovalExpired', {exact: true}).waitFor({timeout: 5000});
    assert.equal(await deadline.count(), 0);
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
    const scanned = page.evaluate(async () => {
      const api = (window as BrowserFixture).HostedBrowserCertificateTest!;
      const resolve = api.createPublicRunnerQrResolver({
        MESH_PUBLIC_RUNNER_V1_CONFIG: {enabled: true, browserRenewalV1: true},
      }, document, () => 'prefilled');
      return resolve({registrationId: 'reg-retained', runnerId: 'runner-retained'},
        'subject-retained', new AbortController().signal);
    });
    const scannedInput = page.getByRole('textbox', {name: 'account.runnerQrInput'});
    assert.equal(await scannedInput.inputValue(), 'prefilled');
    const renewHelp = page.getByText('account.runnerRenewHelp', {exact: true});
    const hiddenWithScan = await renewHelp.isHidden();
    await scannedInput.fill('');
    const restoredAfterScan = await renewHelp.isVisible();
    await page.getByRole('button', {name: 'common.cancel'}).click();
    assert.equal(await scanned, null);
    assert.ok(hiddenWithScan && restoredAfterScan, 'clearing a scan restores renewal help');
    const renewal = page.evaluate(async () => {
      const api = (window as BrowserFixture).HostedBrowserCertificateTest!;
      const resolve = api.createPublicRunnerQrResolver({
        MESH_PUBLIC_RUNNER_V1_CONFIG: {enabled: true, browserRenewalV1: true},
      });
      const controller = new AbortController();
      try {
        const choice = await resolve({registrationId: 'reg-retained', runnerId: 'runner-retained'},
          'subject-retained', controller.signal);
        return {hasDigest: !!await choice?.renewalStore?.renewalDigest(),
          grants: !!(choice?.retainedApproval || choice?.localQr || choice?.pinnedKey)};
      } finally { controller.abort(); }
    });
    const button = page.getByRole('button', {name: 'account.runnerRenew', exact: true});
    await button.waitFor({timeout: 5000});
    const input = page.getByRole('textbox', {name: 'account.runnerQrInput'});
    const notice = page.getByText('account.runnerRenewHelp', {exact: true});
    assert.equal(await notice.isVisible(), true);
    await input.fill('manual');
    await page.getByRole('button', {name: 'account.runnerQrPrepare'}).click();
    const invalid = page.getByText('account.runnerQrInvalid', {exact: true});
    assert.equal(await invalid.isVisible(), true);
    assert.equal(await button.isVisible(), false);
    const noticeWhileTyping = await notice.isVisible();
    await input.fill('');
    const errorAfterClearing = await invalid.isVisible();
    assert.equal(await notice.isVisible(), true);
    await button.click();
    assert.deepEqual(await renewal, {hasDigest: true, grants: false});
    assert.deepEqual({noticeWhileTyping, errorAfterClearing}, {noticeWhileTyping: false, errorAfterClearing: false});
    await page.clock.setFixedTime(new Date(first.certificateEnd));
    const replace = page.evaluate(async () => {
      const api = (window as BrowserFixture).HostedBrowserCertificateTest!;
      const resolve = api.createPublicRunnerQrResolver({
        MESH_PUBLIC_RUNNER_V1_CONFIG: {enabled: true, browserRenewalV1: true},
      });
      return resolve({registrationId: 'reg-retained', runnerId: 'runner-retained'},
        'subject-retained', new AbortController().signal);
    });
    await page.getByText('account.runnerCertificateExpired', {exact: true}).waitFor({timeout: 5000});
    assert.equal(await button.isVisible(), false);
    assert.equal(await input.isVisible(), true);
    assert.equal(await page.getByRole('button', {name: 'account.runnerQrContinue'}).count(), 0);
    await page.getByRole('button', {name: 'common.cancel'}).click();
    assert.equal(await replace, null);
    await page.clock.setFixedTime(new Date());
    assert.equal(await page.evaluate(async () => {
      const api = (window as BrowserFixture).HostedBrowserCertificateTest!;
      const store = api.createHostedRunnerCertificateStore({accountNamespace: 'subject-retained',
        runner: {registrationId: 'reg-retained', runnerId: 'runner-retained'}, enabled: true});
      return (await store.loadRetained())?.envelope;
    }), first.envelope, 'opening and cancelling the dialog did not replace the stored certificate');
    const stale = page.evaluate(async () => {
      const api = (window as BrowserFixture).HostedBrowserCertificateTest!;
      const resolve = api.createPublicRunnerQrResolver({MESH_PUBLIC_RUNNER_V1_CONFIG: {enabled: true}});
      return resolve({registrationId: 'reg-retained', runnerId: 'runner-retained'},
        'subject-retained', new AbortController().signal);
    });
    const proceed = page.getByRole('button', {name: 'account.runnerQrContinue'});
    await proceed.waitFor({timeout: 3000});
    const oversized = await page.evaluate(async publicText => {
      const api = (window as BrowserFixture).HostedBrowserCertificateTest!;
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
    await proceed.click();
    await page.getByText('account.runnerPairingChanged', {exact: true}).waitFor({timeout: 3000});
    assert.equal(await proceed.isVisible(), false);
    await page.getByRole('button', {name: 'common.cancel'}).click();
    assert.equal(await stale, null);
  });
});

test('browser and runner correlate a renewed signature across reload without changing the certificate', {skip}, async t => {
  const {createLocalPairingProvider} = await import('../backend/readonly-runner/local-pairing-provider.ts');
  const {decodeBase64url32, parseSignedEnvelope} = await import('../static/local-pairing-v1.ts');
  const {mkdtemp, rm} = await import('node:fs/promises');
  const {tmpdir} = await import('node:os');
  const {join} = await import('node:path');
  const root = await mkdtemp(join(tmpdir(), 'mesh-bind-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  await browserPage(async page => {
    let now = Math.floor(Date.now() / 1000);
    const account = 'test-subject';
    const registration = 'test-registration';
    const runner = 'test-runner';
    const open = () => page.evaluate(async ({account, registration, runner, now}) => {
      const w = window as BrowserFixture;
      w.store = w.HostedBrowserCertificateTest!.createHostedRunnerCertificateStore({enabled: true,
        accountNamespace: account, runner: {registrationId: registration, runnerId: runner}, now: () => now * 1000});
      await w.store.prepare();
      const row = await w.store.load();
      if (!row) throw new Error("Missing browser certificate");
      return {pin: row.browserSha256, expires: row.browserCertificate.expires,
        digest: await w.store.renewalDigest(), saved: (await w.store.loadRetained())?.envelope ?? null};
    }, {account, registration, runner, now});
    const initial = await open();
    const browserFingerprint = Uint8Array.from(Buffer.from(initial.pin.replaceAll(':', ''), 'hex'));
    const prompted: string[] = [];
    const provider = await createLocalPairingProvider({account, nowSeconds: () => now,
      statePath: join(root, 'state.json'), browserCertificateExpiresMs: () => initial.expires,
      confirm: async prompt => {
        assert.deepEqual(prompt.browserFingerprint, browserFingerprint);
        prompted.push(Buffer.from(prompt.pairingChallenge).toString('base64url'));
        return true;
      }});
    const invitation = JSON.parse(await provider.createInvitation(registration, runner));
    const first = await provider.authorize({registration, runner, browserFingerprint,
      pairingChallenge: decodeBase64url32(invitation.pairing_challenge)});
    assert.ok(first && provider.negotiatedRenewal);
    const save = (envelope: string) => page.evaluate(({key, envelope}) =>
      (window as Window & {store?: HostedRunnerCertificateStore}).store!.saveVerifiedApproval(key, envelope),
    {key: invitation.runner_public_key, envelope});
    assert.equal(await save(first.approvalEnvelope), true);
    const record = parseSignedEnvelope(first.approvalEnvelope);
    assert.equal(record.kind, 'pairing_approval_v1');
    now = record.approval.expiry;
    await page.reload();
    const expired = await open();
    assert.equal(expired.pin, initial.pin);
    assert.equal(expired.saved, null);
    assert.ok(expired.digest);
    const id = 'C'.repeat(43);
    const flow = provider.negotiatedRenewal({registration, runner, id,
      deadlineMs: performance.now() + 60_000, signal: new AbortController().signal});
    let pending: string | null = null;
    await page.exposeFunction('submitRenewal', async (raw: string) => {
      const reply = await flow.begin(Buffer.from(raw));
      assert.ok(reply);
      pending = JSON.stringify(reply);
    });
    await page.exposeFunction('receiveRenewal', () => {
      assert.ok(pending);
      const raw = pending;
      pending = null;
      return raw;
    });
    const prepared = await page.evaluate(async ({id, registration, runner, previous}) => {
      const w = window as BrowserFixture & {
        submitRenewal?: (raw: string) => Promise<void>;
        receiveRenewal?: () => Promise<string>;
      };
      const selection = {id, registrationId: registration, runnerId: runner};
      let sends = 0;
      const channel = {
        id, negotiated: true, signal: new AbortController().signal,
        submit: async (bytes: Uint8Array) => { sends++; await w.submitRenewal!(new TextDecoder().decode(bytes)); },
        receive: async () => new TextEncoder().encode(await w.receiveRenewal!()),
      };
      const wrong = await w.store!.prepareRenewal({...selection, runnerId: 'other'}, channel);
      const before = sends;
      const repeated = await w.store!.prepareRenewal(selection, {...channel,
        submit: async () => {},
        receive: async () => new TextEncoder().encode(JSON.stringify({
          id, kind: 'browser_renewal_challenge_v1', approval_sha256: await w.store!.renewalDigest(),
          pairing_challenge: previous})),
      });
      const result = await w.store!.prepareRenewal(selection, channel);
      if (!result) throw new Error('Missing renewal handshake');
      return {before, sends, wrong: wrong === null, repeated: repeated === null,
        pairing: result.pairing, selection: result.selection,
        pin: result.browserCertificate.getFingerprints().find(item => item.algorithm?.toLowerCase() === 'sha-256')?.value};
    }, {id, registration, runner, previous: invitation.pairing_challenge as string});
    assert.equal(prepared.wrong, true);
    assert.equal(prepared.repeated, true);
    assert.equal(prepared.before, 0);
    assert.equal(prepared.sends, 1);
    assert.equal(prepared.pin?.toUpperCase(), initial.pin.toUpperCase());
    assert.deepEqual(prepared.selection, {id, registrationId: registration, runnerId: runner});
    const challenge = prepared.pairing.pairingChallenge;
    assert.deepEqual(prepared.pairing, {account, runnerPublicKey: invitation.runner_public_key,
      pairingChallenge: challenge});
    const renewed = await flow.confirmAnswer(id, challenge, browserFingerprint);
    assert.ok(renewed?.operatorConfirmed);
    assert.deepEqual(prompted, [invitation.pairing_challenge, challenge]);
    assert.notEqual(challenge, invitation.pairing_challenge);
    assert.equal(await save(first.approvalEnvelope), false);
    assert.equal(await save(renewed.approvalEnvelope), true);
    await page.reload();
    const current = await open();
    assert.equal(current.pin, initial.pin);
    assert.equal(current.saved, renewed.approvalEnvelope);
    assert.equal(current.digest, null);
  });
});

test('browser approval expiry and account sign-in expiry have distinct translations', async () => {
  for (const language of ['en', 'fr']) {
    const messages = JSON.parse(await readFile(new URL('../static/i18n/' + language + '.json', import.meta.url), 'utf8'));
    assert.match(messages['account.runnerApprovalExpired'], /invitation/i);
    assert.match(messages['account.runnerCertificateExpired'], /invitation/i);
    assert.ok(messages['account.runnerExpired']);
    assert.notEqual(messages['account.runnerApprovalExpired'], messages['account.runnerExpired']);
  }
});
