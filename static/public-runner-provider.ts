// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {parseSignedEnvelope} from './local-pairing-v1.ts';
import {attachCamera} from './runner-camera.ts';
import {takeScan, prefill, type ScannedInvitation} from './runner-invitation-link.ts';
import {parseLocalRunnerPairing} from './browser-local-pairing.ts';
import {browserCertificateSha256} from './browser-runner-follow.ts';
import {createHostedRunnerCertificateStore} from './hosted-browser-certificate.ts';
import type {RemoteRegistration} from './remote-runner-discovery.ts';
import type {TrustedPublicPairing} from './public-account-paired-selection.ts';

type Config = Readonly<{enabled: true; browserRenewalV1?: boolean; stun?: string}>;
type HostWindow = Window & {
  MESH_PUBLIC_RUNNER_V1_CONFIG?: Config;
  MESH_PUBLIC_RUNNER_PAIRING_V1?: {
    enabled: true; interactiveMesh: true;
    hasScan(): boolean;
    takeScan(): ScannedInvitation | undefined;
    restoreScan(scan?: ScannedInvitation): void;
    resolve(runner: RemoteRegistration, pairingAccount: string, signal: AbortSignal): Promise<TrustedPublicPairing | null>;
  };
  MeshI18n?: {t(key: string): string};
};

/** Local operator text only. Neither discovery nor the coordinator may supply this record. */
export function createPublicRunnerQrResolver(host: Pick<HostWindow, 'MeshI18n' | 'MESH_PUBLIC_ACCOUNT_AUTH_CONFIG' | 'MESH_PUBLIC_RUNNER_V1_CONFIG'>,
  doc: Document = document, take: (runner: RemoteRegistration) => string = () => ''): (runner: RemoteRegistration, pairingAccount: string,
    signal: AbortSignal, retainedOnly?: boolean) => Promise<TrustedPublicPairing | null> {
  const t = (key: string) => host.MeshI18n?.t(key) ?? key;
  // Only an explicit operator setting can enable discovery on the issuer host.
  const issuer = host.MESH_PUBLIC_ACCOUNT_AUTH_CONFIG;
  const stun = host.MESH_PUBLIC_RUNNER_V1_CONFIG?.stun;
  let approvedStun: string | undefined;
  if (issuer?.enabled && typeof stun === 'string') {
    try {
      const url = new URL(issuer.issuer);
      if (url.protocol === 'https:' && url.origin === issuer.issuer &&
          stun === 'stun:' + url.hostname + ':3478') approvedStun = stun;
    } catch { /* Invalid site configuration cannot enable STUN. */ }
  }
  let active = false;
  return async (runner, pairingAccount, signal, retainedOnly = false) => {
    if (active || signal.aborted) return null;
    const certificateStore = createHostedRunnerCertificateStore({accountNamespace: pairingAccount,
      runner, enabled: true});
    active = true;
    const dialog = doc.createElement('dialog');
    dialog.className = 'public-runner-pairing';
    const title = doc.createElement('h2'); title.textContent = t('account.runnerQrTitle');
    const help = doc.createElement('p'); help.textContent = t('account.runnerQrHelp');
    const input = doc.createElement('textarea');
    input.value = retainedOnly ? '' : take(runner);
    input.maxLength = 256; input.rows = 5; input.autocomplete = 'off';
    input.setAttribute('aria-label', t('account.runnerQrInput'));
    const error = doc.createElement('p'); error.setAttribute('role', 'alert'); error.hidden = true;
    const pin = doc.createElement('p'); pin.className = 'public-runner-pin'; pin.hidden = true;
    const prepare = doc.createElement('button'); prepare.type = 'button'; prepare.textContent = t('account.runnerQrPrepare');
    const confirm = doc.createElement('button'); confirm.type = 'button'; confirm.hidden = true;
    confirm.textContent = t('account.runnerQrContinue');
    const again = doc.createElement('button'); again.type = 'button'; again.hidden = true;
    again.textContent = t('account.runnerPairAgain');
    const cancel = doc.createElement('button'); cancel.type = 'button'; cancel.textContent = t('common.cancel');
    dialog.append(title, help, input, error, pin, prepare, confirm, again, cancel);
    doc.body.append(dialog);
    const renew = doc.createElement('button'); renew.type = 'button'; renew.hidden = true;
    renew.textContent = t('account.runnerRenew');
    let expiryNotice: HTMLParagraphElement | undefined;
    input.addEventListener('input', () => {
      error.hidden = true;
      if (expiryNotice) expiryNotice.hidden = !!input.value;
      if (renew.isConnected && !renew.disabled) renew.hidden = !!input.value;
    });
    let prepared: TrustedPublicPairing | null = null;
    const renewalEnabled = host.MESH_PUBLIC_RUNNER_V1_CONFIG?.enabled === true &&
      host.MESH_PUBLIC_RUNNER_V1_CONFIG.browserRenewalV1 === true;
    const showExpiry = (saved: 'expired' | 'certificate-expired') => {
      expiryNotice = doc.createElement('p');
      expiryNotice.textContent = saved === 'certificate-expired'
        ? t('account.runnerCertificateExpired') : t('account.runnerApprovalExpired');
      expiryNotice.hidden = !!input.value;
      help.before(expiryNotice);
      if (saved === 'expired' && renewalEnabled) {
        expiryNotice.textContent = t('account.runnerRenewHelp');
        expiryNotice.after(renew);
        renew.hidden = !!input.value;
      }
    };
    if (!input.value || renewalEnabled) {
      const saved = await certificateStore.pairingStatus();
      if (signal.aborted) { dialog.remove(); active = false; return null; }
      // A scan takes priority. Offer renewal only after the user clears it.
      if (saved === 'expired' || saved === 'certificate-expired') {
        showExpiry(saved);
      } else if (saved && !input.value) {
        prepared = {pinnedKey: saved.key, retainedApproval: saved.envelope,
          browserCertificate: saved.browserCertificate, directScopedInventory: true};
        again.hidden = false;
        help.textContent = t('account.runnerRemembered');
        if (!retainedOnly) {
          const record = parseSignedEnvelope(saved.envelope);
          if (record.kind === 'pairing_approval_v1') {
            const expiry = new Date(record.approval.expiry * 1000);
            const time = doc.createElement('time');
            time.dateTime = expiry.toISOString();
            time.textContent = expiry.toLocaleString(doc.documentElement.lang === 'fr' ? 'fr' : 'en', {
              year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', timeZoneName: 'short',
            });
            help.append(doc.createElement('br'), t('account.runnerApprovalUntil') + ' ', time);
          }
        }
        input.hidden = true; prepare.hidden = true; confirm.hidden = false;
        pin.textContent = t('account.runnerQrFingerprint') + ' ' + browserCertificateSha256(saved.browserCertificate);
        pin.hidden = false;
      }
    }
    if (retainedOnly) {
      dialog.remove(); active = false;
      if (!prepared || signal.aborted) return null;
      return approvedStun ? {...prepared, rtcConfig: {iceServers: [{urls: approvedStun}]}} : prepared;
    }
    let disposeCamera = prepared ? () => {} : attachCamera(input, prepare, error, runner, t);
    let settled = false;
    return new Promise<TrustedPublicPairing | null>(resolve => {
      const finish = (value: TrustedPublicPairing | null) => {
        if (settled) return;
        settled = true;
        disposeCamera();
        if (value) {
          // Keep the fingerprint available while the operator checks the runner's
          // consent prompt. The login lifetime closes it when the attempt ends.
          if (dialog.open) dialog.close();
          dialog.show();
          input.hidden = true; prepare.hidden = true; confirm.hidden = true;
          again.hidden = true;
          cancel.textContent = t('common.close');
        } else {
          signal.removeEventListener('abort', abort);
          dialog.removeEventListener('cancel', onCancel);
          if (dialog.open) dialog.close(); dialog.remove(); active = false;
        }
        resolve(value && approvedStun ? {...value, rtcConfig: {iceServers: [{urls: approvedStun}]}} : value);
      };
      const abort = () => { if (!settled) finish(null); else {
        signal.removeEventListener('abort', abort);
        dialog.removeEventListener('cancel', onCancel);
        if (dialog.open) dialog.close(); dialog.remove(); active = false;
      } };
      const onCancel = (event: Event) => { event.preventDefault(); abort(); };
      signal.addEventListener('abort', abort, {once: true});
      dialog.addEventListener('cancel', onCancel);
      cancel.addEventListener('click', abort);
      const showInvitation = () => {
        // A revoked approval can still verify locally, even for the same runner key.
        // Leave storage intact until a replacement has been verified.
        prepared = null;
        help.textContent = t('account.runnerQrHelp');
        pin.hidden = true; pin.textContent = '';
        again.hidden = true; confirm.hidden = true;
        disposeCamera = attachCamera(input, prepare, error, runner, t);
        input.hidden = false; prepare.hidden = false;
        input.focus();
      };
      confirm.addEventListener('click', async () => {
        if (settled || !prepared || confirm.disabled) return;
        const choice = prepared;
        if (!choice.retainedApproval) { finish(choice); return; }
        // A suspended tab may resume after expiry or a change in another tab.
        // Recheck the displayed approval before the selection can be sent.
        confirm.disabled = true;
        const current = await certificateStore.pairingStatus();
        confirm.disabled = false;
        if (settled || signal.aborted || prepared !== choice) return;
        if (current === 'expired' || current === 'certificate-expired') {
          showInvitation();
          showExpiry(current);
          if (!renew.hidden) renew.focus();
          return;
        }
        if (!current || current.envelope !== choice.retainedApproval || current.key !== choice.pinnedKey) {
          showInvitation();
          error.textContent = t('account.runnerPairingChanged');
          error.hidden = false;
          return;
        }
        finish(choice);
      });
      renew.addEventListener('click', async () => {
        if (settled || prepared || renew.hidden || input.value || prepare.disabled) return;
        renew.disabled = true; prepare.disabled = true; input.disabled = true;
        const saved = await certificateStore.load();
        if (settled || signal.aborted) return;
        if (!saved || !await certificateStore.renewalDigest()) {
          // The certificate may have expired while the renewal prompt was suspended.
          const current = await certificateStore.pairingStatus();
          if (settled || signal.aborted) return;
          renew.hidden = true; prepare.disabled = false; input.disabled = false;
          if (expiryNotice) expiryNotice.textContent = current === 'certificate-expired'
            ? t('account.runnerCertificateExpired') : current === 'expired'
              ? t('account.runnerApprovalExpired') : t('account.runnerPairingChanged');
          input.focus();
          return;
        }
        if (settled || signal.aborted || input.value) { finish(null); return; }
        renew.hidden = true; expiryNotice?.remove();
        help.textContent = t('account.runnerRenewCheck');
        pin.textContent = t('account.runnerQrFingerprint') + ' ' + saved.browserSha256;
        pin.hidden = false;
        finish({renewalStore: certificateStore, browserCertificate: saved.browserCertificate, directScopedInventory: true});
      });
      again.addEventListener('click', () => {
        if (settled || again.hidden) return;
        showInvitation();
      });
      prepare.addEventListener('click', async () => {
        if (settled || prepared) return;
        let qr: string;
        let parsed: ReturnType<typeof parseLocalRunnerPairing>;
        try { qr = input.value; parsed = parseLocalRunnerPairing(qr); }
        catch { error.textContent = t('account.runnerQrInvalid'); error.hidden = false; return; }
        prepare.disabled = true; input.disabled = true;
        try {
          const preparedCertificate = await certificateStore.prepare();
          const storedCertificate = await certificateStore.load();
          if (!preparedCertificate || !storedCertificate ||
              preparedCertificate.browserSha256 !== storedCertificate.browserSha256)
            throw new Error('runner_certificate_unavailable');
          const {browserCertificate} = storedCertificate;
          if (settled || signal.aborted) return;
          renew.hidden = true; expiryNotice?.remove();
          disposeCamera();
          // A scanned or typed invitation always uses its own challenge.
          prepared = {localQr: qr, browserCertificate, directScopedInventory: true,
            saveVerifiedApproval: envelope => certificateStore.saveVerifiedApproval(parsed.runnerPublicKey, envelope)};
          pin.textContent = `${t('account.runnerQrFingerprint')} ${browserCertificateSha256(browserCertificate)}`;
          pin.hidden = false; confirm.hidden = false; error.hidden = true;
        } catch {
          if (!settled) { error.textContent = t('account.runnerQrCertificateFailed'); error.hidden = false;
            prepare.disabled = false; input.disabled = false; }
        }
      });
      try { dialog.showModal(); }
      catch { finish(null); }
    });
  };
}

const host = window as HostWindow;
if (host.MESH_PUBLIC_RUNNER_V1_CONFIG?.enabled === true &&
    document.querySelector('meta[name="mesh-public-runner-app"][content="v1"]')) {
  let pending = takeScan();
  const take = () => { const scan = pending; pending = undefined; return scan; };
  host.MESH_PUBLIC_RUNNER_PAIRING_V1 = Object.freeze({enabled: true, interactiveMesh: true,
    hasScan: () => !!pending, takeScan: take, restoreScan: (scan?: ScannedInvitation) => { pending = scan; },
    resolve: createPublicRunnerQrResolver(host, document, runner => {
      const invitation = prefill(pending, runner);
      if (invitation || !prefill(pending)) pending = undefined;
      return invitation;
    })});
}
