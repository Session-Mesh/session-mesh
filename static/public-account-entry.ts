// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {beginPublicAccountSignIn, completePublicAccountSignIn, validatePublicAuthConfig} from './public-account-auth.ts';
import type {PublicAccessToken, PublicAuthConfig} from './public-account-auth.ts';
import {createPublicAccountBearerFetch} from './public-account-bearer.ts';
import type {PublicAccountFetch} from './public-account-bearer.ts';
import {authTransactionStorage} from './page-persistence.ts';

declare global {
  interface Window {
    MESH_PUBLIC_ACCOUNT_AUTH_CONFIG?: PublicAuthConfig;
    MESH_TAKE_PUBLIC_CALLBACK?: () => string | null;
  }
}

const config = window.MESH_PUBLIC_ACCOUNT_AUTH_CONFIG;
const callbackHref = window.MESH_TAKE_PUBLIC_CALLBACK?.() ?? null;
const section = document.querySelector<HTMLElement>('.account-remote');
const signIn = document.querySelector<HTMLButtonElement>('#account-public-sign-in');
const signOut = document.querySelector<HTMLButtonElement>('#account-public-sign-out');
const status = document.querySelector<HTMLElement>('#account-public-auth-status');
let token: PublicAccessToken | null = null;
let expiry: ReturnType<typeof setTimeout> | null = null;
let bearerFetch: PublicAccountFetch | null = null;

function authBrowser(href = window.location.href) {
  let transactionStorage: ReturnType<typeof authTransactionStorage>;
  try { transactionStorage = authTransactionStorage(window); }
  catch (error) {
    // No transaction can be recovered when storage is blocked; remove callback data before reporting the failure.
    window.history.replaceState(null, '', window.location.pathname);
    throw error;
  }
  if (!transactionStorage) {
    window.history.replaceState(null, '', window.location.pathname);
    throw new Error('public_account_transaction_storage_unavailable');
  }
  return {location: {href, assign: window.location.assign.bind(window.location)},
    history: window.history, transactionStorage, crypto: window.crypto};
}

function show(key: string) {
  if (status) status.dataset.i18n = key;
  window.dispatchEvent(new CustomEvent('mesh-public-auth-status', {detail: {key}}));
}

function signedOut(message = 'account.authSignedOut') {
  if (expiry !== null) clearTimeout(expiry);
  expiry = null; token = null; bearerFetch = null;
  window.dispatchEvent(new Event('mesh-login-ended'));
  if (signIn) signIn.hidden = false;
  if (signOut) signOut.hidden = true;
  show(message);
}

function signedIn(access: PublicAccessToken) {
  token = access;
  bearerFetch = createPublicAccountBearerFetch(config!.issuer, () => token);
  if (signIn) signIn.hidden = true;
  if (signOut) signOut.hidden = false;
  show('account.authSignedIn');
  window.dispatchEvent(new CustomEvent('mesh-login-ready', {detail: {
    readDiscovery: async (signal: AbortSignal) => {
      const currentToken = token, currentFetch = bearerFetch;
      if (!currentToken || currentToken.expiresAt <= Date.now() || !currentFetch)
        throw new Error('public_account_token_expired');
      const response = await currentFetch('/discovery', {method: 'POST', body: null, signal});
      if (response.status === 401 && !signal.aborted && token === currentToken && bearerFetch === currentFetch)
        signedOut('account.authExpired');
      return response;
    },
  }}));
  expiry = setTimeout(() => signedOut('account.authExpired'), Math.max(0, access.expiresAt - Date.now()));
}

const callbackUrl = new URL(callbackHref ?? location.href);
const callbackFragment = new URLSearchParams(callbackUrl.hash.slice(1));
const isCallback = Boolean(callbackUrl.hash &&
  `${callbackUrl.origin}${callbackUrl.pathname}` === config?.redirectUri) ||
  ['code', 'state', 'iss', 'error'].some(key => callbackUrl.searchParams.has(key) || callbackFragment.has(key));
const hosted = document.querySelector('meta[name="mesh-account-host-module"]');

// Invoke callback completion immediately: it clears response values and consumes
// pending state before validating config or reaching its first network await.
let callbackCompletion: Promise<PublicAccessToken> | null = null;
if (isCallback && config?.enabled === true && !hosted) {
  try { callbackCompletion = completePublicAccountSignIn(config, authBrowser(callbackUrl.href)); }
  catch { /* Report after config and the page controls have been checked below. */ }
}

// The account-hosted document owns its own login lifecycle; public bearer auth
// must never register on the same page or emit its sign-out event.
let validConfig = false;
if (config?.enabled === true && !hosted) {
  try { validatePublicAuthConfig(config); validConfig = true; } catch { /* Invalid config remains unavailable. */ }
}
if (validConfig && section && signIn && signOut && status) {
  document.body.classList.add('public-account-auth-enabled');
  section.hidden = false;
  signIn.hidden = isCallback;
  status.hidden = false;
  document.querySelectorAll<HTMLElement>('.account-remote-placeholder').forEach(element => { element.hidden = true; });
  show(isCallback ? 'account.authCompleting' : 'account.authSignedOut');
  signIn.addEventListener('click', () => {
    show('account.authStarting');
    void Promise.resolve().then(() => beginPublicAccountSignIn(config!, authBrowser()))
      .catch(() => show('account.authFailed'));
  });
  signOut.addEventListener('click', () => signedOut());
}

if (isCallback && config?.enabled === true && !hosted) {
  if (callbackCompletion) {
    void callbackCompletion.then(signedIn, () => validConfig ? signedOut('account.authFailed') : show('account.authFailed'));
  } else if (validConfig) signedOut('account.authFailed');
  else show('account.authFailed');
}
