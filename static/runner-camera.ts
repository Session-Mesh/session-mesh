// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import jsQR from 'jsqr';
import {prefill} from './runner-invitation-link.ts';
import type {RemoteRegistration} from './remote-runner-discovery.ts';

export function scanText(raw: string, origin: string, runner: RemoteRegistration): string {
  const base = origin + '/app/';
  if (!origin.startsWith('https://') || !raw.startsWith(base)) return '';
  return prefill({fragment: raw.slice(base.length), scanned: Date.now()}, runner);
}

// A scan can fill the input only. Verification and connection remain distinct user actions.
export function attachCamera(input: HTMLTextAreaElement, prepare: HTMLButtonElement,
  error: HTMLElement, runner: RemoteRegistration, t: (key: string) => string): () => void {
  const doc = input.ownerDocument;
  const win = doc.defaultView;
  if (!win?.isSecureContext || !win.navigator.mediaDevices?.getUserMedia) return () => {};
  const button = doc.createElement('button');
  button.type = 'button';
  button.textContent = t('account.runnerScan');
  input.before(button);
  let stop: (() => void) | undefined;
  button.onclick = async () => {
    if (stop) { stop(); return; }
    if (input.disabled || input.value || doc.hidden) return;
    const video = doc.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.setAttribute('aria-label', t('account.runnerScan'));
    button.after(video);
    button.textContent = t('account.runnerStopScan');
    error.hidden = true;
    input.disabled = prepare.disabled = true;
    let stream: MediaStream | undefined;
    let timer: number | undefined;
    const hidden = () => { if (doc.hidden) close(); };
    const close = (message?: string) => {
      if (stop !== close) return;
      stop = undefined;
      win.clearTimeout(timer);
      win.clearTimeout(deadline);
      doc.removeEventListener('visibilitychange', hidden);
      win.removeEventListener('pagehide', leave);
      stream?.getTracks().forEach(track => track.stop());
      video.srcObject = null;
      video.remove();
      input.disabled = prepare.disabled = false;
      button.textContent = t('account.runnerScan');
      if (message) { error.textContent = t(message); error.hidden = false; }
    };
    const leave = () => close();
    stop = close;
    doc.addEventListener('visibilitychange', hidden);
    win.addEventListener('pagehide', leave);
    const failed = () => close('account.runnerScanFailed');
    const deadline = win.setTimeout(failed, 60_000);
    try {
      stream = await win.navigator.mediaDevices.getUserMedia({video: {facingMode: {ideal: 'environment'}}, audio: false});
      if (stop !== close) { stream.getTracks().forEach(track => track.stop()); return; }
      stream.getVideoTracks().forEach(track => track.addEventListener('ended', failed, {once: true}));
      video.srcObject = stream;
      await video.play();
      const canvas = doc.createElement('canvas');
      const ctx = canvas.getContext('2d', {willReadFrequently: true});
      if (!ctx) return failed();
      const read = () => {
        if (stop !== close) return;
        try {
          const w = video.videoWidth, h = video.videoHeight;
          if (w && h && video.readyState >= 2) {
            const scale = Math.min(1, 720 / Math.max(w, h));
            canvas.width = Math.round(w * scale);
            canvas.height = Math.round(h * scale);
            ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
            const frame = ctx.getImageData(0, 0, canvas.width, canvas.height);
            const qr = jsQR(frame.data, frame.width, frame.height);
            if (qr) {
              const text = scanText(qr.data, win.location.origin, runner);
              if (!text) return close('account.runnerScanMismatch');
              close();
              input.value = text;
              input.dispatchEvent(new win.Event('input'));
              prepare.focus();
              return;
            }
          }
          timer = win.setTimeout(read, 200);
        } catch { failed(); }
      };
      read();
    } catch { failed(); }
  };
  const update = () => { button.hidden = !!input.value; };
  update();
  input.addEventListener('input', update);
  return () => { stop?.(); input.removeEventListener('input', update); button.remove(); };
}
