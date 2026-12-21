// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import vm from 'node:vm';

const worker = readFileSync(new URL('../static/sw.js', import.meta.url), 'utf8');

function fixture(locale?: 'fr') {
  const messages: {title: string; options: Record<string, unknown>}[] = [];
  const handlers = new Map<string, (event: unknown) => void>();
  const strings = locale && JSON.parse(readFileSync(new URL(`../static/i18n/${locale}.json`, import.meta.url), 'utf8'));
  vm.runInNewContext(worker, {
    self: {
      addEventListener: (kind: string, handler: (event: unknown) => void) => handlers.set(kind, handler),
      clients: {matchAll: async () => [{focused: true, visibilityState: 'visible'}]},
      registration: {showNotification: async (title: string, options: Record<string, unknown>) => messages.push({title, options})},
    },
    caches: {open: async () => ({match: async () => strings ? {json: async () => ({strings})} : undefined})},
  });
  const push = async (data: object) => {
    let pending: Promise<unknown> | undefined;
    handlers.get('push')!({data: {json: () => data}, waitUntil: (promise: Promise<unknown>) => {pending = promise;}});
    await pending;
  };
  return {push, messages};
}

test('expiry pushes use English fallback and remain separate when Mesh is focused', async () => {
  const {push, messages} = fixture();
  const notice = {kind: 'forge-expiry', expiry: '2027-01-20', threshold: '7d', id: '', title: 'fallback', body: 'fallback'};
  await push(notice); await push(notice);
  assert.equal(messages.length, 2);
  for (const {title, options} of messages) {
    assert.equal(title, 'GitLab token expiry');
    assert.match(String(options.body), /2027-01-20.*7 days/);
    assert.equal(options.tag, undefined);
    assert.equal(options.actions, undefined);
    assert.equal((options.data as {id: string}).id, '');
  }
  await push({...notice, threshold: 'invalid'});
  await push({id: 'focused-session', title: 'Session waiting'});
  assert.equal(messages.length, 2);
});

test('expiry pushes use the chosen language even when no session is associated', async () => {
  const {push, messages} = fixture('fr');
  await push({kind: 'forge-expiry', expiry: '2027-01-20', threshold: '6h', id: ''});
  assert.equal(messages[0]?.title, 'Expiration d’un jeton GitLab');
  assert.match(String(messages[0]?.options.body), /2027-01-20.*6 heures/);
});
