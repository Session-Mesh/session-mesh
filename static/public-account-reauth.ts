// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {beginPublicAccountSignIn, completePublicAccountSignIn} from './public-account-auth.ts';
import type {AuthBrowser, PublicAccessToken, PublicAuthConfig} from './public-account-auth.ts';

const POPUP_MARKER = 'mesh.public-account-reauth.popup.v1';
const CALLBACK_MESSAGE = 'mesh-public-account-reauth-callback';

/** Forward only the callback, never a bearer, after scrubbing the child URL. */
export function forwardPublicAccountReauthCallback(win: Window, callback: URL): boolean {
  try {
    if (win.sessionStorage.getItem(POPUP_MARKER) !== '1') return false;
    win.sessionStorage.removeItem(POPUP_MARKER);
  } catch { return false; }
  win.history.replaceState(null, '', callback.pathname);
  if (win.opener) win.opener.postMessage({type: CALLBACK_MESSAGE, href: callback.href}, callback.origin);
  return true;
}

/** Start on an explicit click. The main tab exchanges the code and owns all credentials. */
export async function reopenPublicAccountSignIn(config: PublicAuthConfig, win: Window,
  lifetime: AbortSignal): Promise<PublicAccessToken> {
  lifetime.throwIfAborted();
  const popup = win.open('about:blank', '_blank');
  if (!popup) throw new Error('public_account_popup_blocked');
  const attempt = new AbortController();
  const signal = AbortSignal.any([lifetime, attempt.signal, AbortSignal.timeout(300_000)]);
  try {
    popup.sessionStorage.setItem(POPUP_MARKER, '1');
    const values = new Map<string, string>();
    const browser: AuthBrowser = {
      location: {href: win.location.href, assign: url => popup.location.replace(url)},
      // The callback document scrubs its own URL. Never replace the opener's URL.
      history: {replaceState() {}},
      transactionStorage: {getItem: key => values.get(key) ?? null,
        setItem: (key, value) => { values.set(key, value); },
        removeItem: key => { values.delete(key); }},
      crypto: win.crypto,
      beforeRedirect: () => signal.throwIfAborted(),
      tokenRequest: (url, init) => win.fetch(url, {...init, signal}),
    };
    const origin = win.location.origin;
    const callback = new Promise<string>((resolve, reject) => {
      const receive = (event: MessageEvent<unknown>) => {
        if (event.origin !== origin || event.source !== popup || !event.data || typeof event.data !== 'object') return;
        const data = event.data as Record<string, unknown>;
        if (data.type !== CALLBACK_MESSAGE || typeof data.href !== 'string' || data.href.length > 8192) return;
        win.removeEventListener('message', receive);
        resolve(data.href);
      };
      const closed = win.setInterval(() => {
        if (popup.closed) attempt.abort(new Error('public_account_popup_closed'));
      }, 250);
      win.addEventListener('message', receive, {signal});
      signal.addEventListener('abort', () => { win.clearInterval(closed); reject(signal.reason); }, {once: true});
    });
    const [, href] = await Promise.all([beginPublicAccountSignIn(config, browser), callback]);
    signal.throwIfAborted();
    return await completePublicAccountSignIn(config, {...browser, location: {...browser.location, href}});
  } finally {
    attempt.abort();
    popup.close();
  }
}
