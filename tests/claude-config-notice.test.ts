// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The Claude configuration notice's logic (static/claude-config-notice.ts): which reported pairs the
// page accepts, and the browser-local dismissal bound to the (state, default layout) pair.
import assert from 'node:assert/strict';
import {describe, test} from 'node:test';
import {DISMISSED_KEY, clearDismissal, dismiss, isDismissed, layoutKey, observe, parseLayout, type PreferenceStore} from '../static/claude-config-notice.ts';

// Same contract as the page's store: values go through JSON.
function memory(): PreferenceStore & {raw: Map<string, string>} {
  const raw = new Map<string, string>();
  return {
    raw,
    get: (key, fallback) => (raw.has(key) ? JSON.parse(raw.get(key) as string) : fallback),
    set: (key, value) => { raw.set(key, JSON.stringify(value)); },
  };
}
const split = parseLayout({state: 'split', default_layout: 'legacy'})!;
const legacyOnly = parseLayout({state: 'legacy-only', default_layout: 'legacy'})!;
const redirected = parseLayout({state: 'split', default_layout: 'redirected'})!;

describe('Claude configuration notice', () => {
  test('accepts only the pairs the server defines', () => {
    assert.deepEqual(split, {state: 'split', defaultLayout: 'legacy'});
    for (const bad of [null, undefined, 'split', [], {}, {state: 'split'}, {default_layout: 'legacy'},
      {state: 'none', default_layout: 'legacy'}, {state: 'split', default_layout: 'other'}]) {
      assert.equal(parseLayout(bad), null, JSON.stringify(bad));
    }
  });

  test('shown until dismissed, then hidden for the same pair only', () => {
    const store = memory();
    assert.equal(isDismissed(store, split), false);
    dismiss(store, split);
    assert.equal(store.raw.get(DISMISSED_KEY), JSON.stringify('split|legacy'));
    assert.equal(isDismissed(store, split), true);
    assert.equal(isDismissed(store, legacyOnly), false, 'another state comes back');
    assert.equal(isDismissed(store, redirected), false, 'another default layout comes back');
  });

  test('a new dismissal replaces the previous pair; an old pair is shown again', () => {
    const store = memory();
    dismiss(store, split);
    dismiss(store, legacyOnly);
    assert.equal(isDismissed(store, legacyOnly), true);
    assert.equal(isDismissed(store, split), false);
  });

  test('keys do not collide across pairs', () => {
    assert.equal(new Set([split, legacyOnly, redirected].map(layoutKey)).size, 3);
  });

  test('an unreadable or foreign stored value does not hide the notice', () => {
    const store = memory();
    store.set(DISMISSED_KEY, {state: 'split'});
    assert.equal(isDismissed(store, split), false);
    store.set(DISMISSED_KEY, true);
    assert.equal(isDismissed(store, split), false);
  });

  test('clearing the dismissal shows the same pair again', () => {
    const store = memory();
    dismiss(store, split);
    clearDismissal(store);
    assert.equal(isDismissed(store, split), false);
    assert.equal(isDismissed(store, legacyOnly), false);
  });

  test('observing another pair forgets the dismissal: the first pair comes back with a new one only', () => {
    const store = memory();
    dismiss(store, split);
    assert.equal(observe(store, split), true, 'dismissed pair stays hidden');
    assert.equal(observe(store, legacyOnly), false, 'another pair shows the notice');
    assert.equal(observe(store, split), false, 'the first pair shows it again');
    dismiss(store, split);
    assert.equal(observe(store, split), true, 'a new dismissal hides it');
    assert.equal(observe(store, null), true, 'no report: nothing to show');
    assert.equal(observe(store, split), false, 'the dismissal did not survive a missing report');
  });
});
