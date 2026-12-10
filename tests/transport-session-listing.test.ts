// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from "node:assert/strict";
import test from "node:test";
import {parseTransportSessionListing, reconcileSessionListing} from "../static/transport-contract.ts";

const old = {name: "worker", created: 10};
const other = {name: "other", created: 11};

test("an omitted row in a scoped listing leaves scope, not the session", () => {
  const result = reconcileSessionListing([old, other], {
    coverage: {kind: "scoped", scope: "project-a"}, sessions: [other],
  });
  assert.deepEqual(result.visible, [other]);
  assert.deepEqual(result.leftScope, [old]);
  assert.deepEqual(result.ended, []);
  assert.deepEqual(result.revoked, []);
});

test("explicit revocation hides an incarnation even if a stale row is present", () => {
  const result = reconcileSessionListing([old], {
    coverage: {kind: "scoped", scope: "project-a"}, sessions: [old], revoked: [old],
  });
  assert.deepEqual(result.visible, []);
  assert.deepEqual(result.revoked, [old]);
  assert.deepEqual(result.leftScope, []);
  assert.deepEqual(result.ended, []);
});

test("an explicit revocation is reported even when that incarnation was not in the previous list", () => {
  const unseen = {name: "restored", created: 9};
  const result = reconcileSessionListing([], {
    coverage: {kind: "scoped", scope: "project-a"}, sessions: [], revoked: [unseen],
  });
  assert.deepEqual(result.revoked, [unseen]);
});

test("listing metadata is versioned, validated and treats absence as legacy complete coverage", () => {
  assert.equal(parseTransportSessionListing(undefined), undefined);
  assert.deepEqual(parseTransportSessionListing({version: 1, coverage: {kind: "scoped", scope: "project-a"},
    revoked: [{name: "worker", created: 10}]}), {
    version: 1, coverage: {kind: "scoped", scope: "project-a"}, revoked: [{name: "worker", created: 10}],
  });
  for (const invalid of [null, {}, {version: 2, coverage: {kind: "complete"}},
    {version: 1, coverage: {kind: "scoped", scope: ""}},
    {version: 1, coverage: {kind: "complete"}, revoked: [{name: "worker", created: NaN}]},
    {version: 1, coverage: {kind: "complete"}, revoked: [{name: "worker", created: 10}, {name: "worker", created: 10}]}])
    assert.equal(parseTransportSessionListing(invalid), null);
});

test("a complete listing reconciles disappearance and name reuse by incarnation", () => {
  const replacement = {name: old.name, created: 12};
  const result = reconcileSessionListing([old], {
    coverage: {kind: "complete"}, sessions: [replacement],
  });
  assert.deepEqual(result.visible, [replacement]);
  assert.deepEqual(result.ended, [old]);
  assert.deepEqual(result.leftScope, []);
  assert.deepEqual(result.revoked, []);
});
