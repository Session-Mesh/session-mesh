// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import test from 'node:test';
import {listingParityAlternative, type ListingNormal} from './helpers/listing-parity-variants.ts';
import {GOLDEN_DIR} from './helpers/golden.ts';
import fs from 'node:fs';
import path from 'node:path';

const golden = JSON.parse(fs.readFileSync(path.join(GOLDEN_DIR, 'web-front-listing.json'), 'utf8')) as Record<string, Record<string, ListingNormal[]>>;
const KEY = 'listing after a host restart';
const namespace = golden['in a PID namespace']![KEY]![0]!;
const inPlace = golden['in place']![KEY]![0]!;

function sessions(normal: ListingNormal): Record<string, any>[] {
  return (normal.value as {management: {sessions: Record<string, any>[]}}).management.sessions;
}
const TUPLE_FIELDS = ['source', 'agent_type', 'lifecycle', 'time_basis'];
function tuple(row: Record<string, any>): Record<string, unknown> {
  return Object.fromEntries(TUPLE_FIELDS.map(key => [key, row[key]]));
}
function withoutTuple(row: Record<string, any>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(row).filter(([key]) => !TUPLE_FIELDS.includes(key)));
}
function clone<T>(value: T): T { return structuredClone(value); }
function accepts(primary: ListingNormal, alternate: ListingNormal | undefined, candidate: ListingNormal): boolean {
  return same(primary, candidate) || (alternate !== undefined && same(alternate, candidate));
}
function same(a: ListingNormal, b: ListingNormal): boolean {
  return a.status === b.status && JSON.stringify(a.headers) === JSON.stringify(b.headers) &&
    a.skeleton === b.skeleton && JSON.stringify(a.value) === JSON.stringify(b.value);
}
function changed(primary: ListingNormal, edit: (copy: ListingNormal) => void): ListingNormal {
  const copy = clone(primary); edit(copy); return copy;
}

test('listing parity accepts only the two exact paired recorded lifecycle rows', () => {
  const namespaceAlt = listingParityAlternative(namespace, inPlace, 0);
  const inPlaceAlt = listingParityAlternative(inPlace, namespace, 0);
  assert.ok(namespaceAlt);
  assert.ok(inPlaceAlt);
  for (const [label, primary, alternative, source, lifecycle, timeBasis, agentType] of [
    ['namespace', namespace, namespaceAlt, 'restart-recovery', 'lost-recovery', 'lost_at', 'unknown'],
    ['in-place', inPlace, inPlaceAlt, 'observed-stop', 'stopped-observed', 'observed_stopped_at', 'claude'],
  ] as const) {
    for (const name of ['acct1', 'shell1']) {
      const original = sessions(primary).find(row => row.name === name)!;
      const alt = sessions(alternative).find(row => row.name === name)!;
      assert.deepEqual(tuple(alt), {source, agent_type: name === 'acct1' ? agentType : 'unknown', lifecycle, time_basis: timeBasis}, `${label} ${name} tuple`);
      assert.deepEqual(withoutTuple(alt), withoutTuple(original), `${label} ${name} non-tuple fields unchanged`);
    }
  }
  const poisonedOpposite = changed(inPlace, copy => {
    const row = sessions(copy).find(item => item.name === 'acct1')!;
    row.unrecorded = 'must not transfer';
    row.metrics.cpu_percent.reason = 'poisoned metric';
  });
  const fromPoisoned = listingParityAlternative(namespace, poisonedOpposite, 0)!;
  for (const name of ['acct1', 'shell1']) {
    assert.deepEqual(withoutTuple(sessions(fromPoisoned).find(row => row.name === name)!),
      withoutTuple(sessions(namespace).find(row => row.name === name)!), `${name} ignores opposite non-tuple data`);
  }
  assert.equal('unrecorded' in sessions(fromPoisoned).find(row => row.name === 'acct1')!, false);
  assert.equal(sessions(fromPoisoned).find(row => row.name === 'acct1')!.metrics.cpu_percent.reason, 'not-live');

  const controls: [string, ListingNormal][] = [
    ['mixed lifecycle tuples', changed(namespace, copy => {
      const target = sessions(copy).find(row => row.name === 'acct1')!;
      Object.assign(target, clone(sessions(inPlace).find(row => row.name === 'acct1')!));
    })],
    ['invented row field', changed(namespace, copy => { sessions(copy).find(row => row.name === 'acct1')!.unrecorded = true; })],
    ['wrong target name', changed(namespace, copy => { sessions(copy).find(row => row.name === 'acct1')!.name = 'acct2'; })],
    ['wrong incarnation', changed(namespace, copy => { sessions(copy).find(row => row.name === 'acct1')!.created += 1; })],
    ['missing target row', changed(namespace, copy => {
      const rows = sessions(copy); rows.splice(rows.findIndex(row => row.name === 'acct1'), 1);
    })],
    ['extra target row', changed(namespace, copy => { sessions(copy).push(clone(sessions(copy).find(row => row.name === 'acct1')!)); })],
    ['unrelated management metadata', changed(namespace, copy => {
      (copy.value as {management: Record<string, any>}).management.unrecorded = true;
    })],
    ['unrelated time', changed(namespace, copy => { (copy.value as Record<string, any>).now += 1; })],
    ['unrelated metric', changed(namespace, copy => {
      sessions(copy).find(row => row.name === 'acct1')!.metrics.cpu_percent.reason = 'invented';
    })],
    ['strict text skeleton drift', changed(namespace, copy => { copy.skeleton += ' '; })],
  ];
  for (const [label, candidate] of controls) assert.equal(accepts(namespace, namespaceAlt, candidate), false, label);
  assert.equal(listingParityAlternative(namespace, inPlace, 1), undefined, 'the second post-restart answer has no alternative');
  assert.equal(accepts(namespace, undefined, changed(namespace, copy => {
    (copy.value as Record<string, any>).unrecorded = true;
  })), false, 'second-answer drift remains rejected');
});

test('listing parity refuses malformed or unpaired recorded rows', () => {
  const malformed = changed(namespace, copy => {
    sessions(copy).find(row => row.name === 'acct1')!.time_basis = 'invented';
  });
  assert.equal(listingParityAlternative(malformed, inPlace, 0), undefined);
  const mixed = changed(namespace, copy => {
    Object.assign(sessions(copy).find(row => row.name === 'acct1')!, clone(sessions(inPlace).find(row => row.name === 'acct1')!));
  });
  assert.equal(listingParityAlternative(mixed, inPlace, 0), undefined);
});
