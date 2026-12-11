// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {randomUUID} from 'node:crypto';

/** An in-memory contract double, not an HTTP API or credential format. */
export interface RunnerAssociationOptions {
  browserSessions: ReadonlyMap<string, {sessionId: string; accountId: string}>;
  runners: ReadonlyMap<string, string>;
  selectionLifetimeMs: number;
  maxPendingPerBrowser: number;
  maxAssociationsPerBrowser: number;
}

export type SelectionResult =
  | {kind: 'selected'; id: string; expiresAt: number}
  | {kind: 'capacity'};
export type AcceptResult =
  | {kind: 'accepted'; associationId: string}
  | {kind: 'rejected'; testReason: 'wrong-runner' | 'expired' | 'consumed' | 'capacity' | 'unknown'};
export type StatusResult =
  | {kind: 'accepted'; associationId: string; runnerId: string}
  | {kind: 'not-confirmed'};

interface Selection {
  id: string;
  browserSession: string;
  browser: string;
  runner: string;
  expiresAt: number;
  consumed: boolean;
}

interface Association {
  id: string;
  selectionId: string;
  browserSession: string;
  browser: string;
  runner: string;
}

export function createRunnerAssociationDouble(options: RunnerAssociationOptions) {
  let now = 0;
  const selections = new Map<string, Selection>();
  const associations: Association[] = [];

  const browser = (proof: string) => {
    const identity = options.browserSessions.get(proof);
    if (!identity) throw new Error('unknown browser session');
    return identity;
  };
  const runner = (proof: string) => {
    const identity = options.runners.get(proof);
    if (!identity) throw new Error('unknown runner');
    return identity;
  };

  return {
    select(browserSessionProof: string, runnerId: string): SelectionResult {
      const browserIdentity = browser(browserSessionProof);
      const pending = [...selections.values()].filter(selection =>
        selection.browser === browserIdentity.accountId && !selection.consumed && now < selection.expiresAt).length;
      if (pending >= options.maxPendingPerBrowser) return {kind: 'capacity'};
      const id = randomUUID();
      const expiresAt = now + options.selectionLifetimeMs;
      selections.set(id, {id, browserSession: browserIdentity.sessionId, browser: browserIdentity.accountId,
        runner: runnerId, expiresAt, consumed: false});
      return {kind: 'selected', id, expiresAt};
    },
    invitations(runnerProof: string): {id: string; expiresAt: number}[] {
      const runnerId = runner(runnerProof);
      return [...selections.values()]
        .filter(selection => selection.runner === runnerId && !selection.consumed && now < selection.expiresAt)
        .map(({id, expiresAt}) => ({id, expiresAt}));
    },
    accept(runnerProof: string, selectionId: string): AcceptResult {
      const runnerId = runner(runnerProof);
      const selection = selections.get(selectionId);
      // These reasons are test-only. A production response must not expose selection existence.
      if (!selection) return {kind: 'rejected', testReason: 'unknown'};
      if (selection.runner !== runnerId) return {kind: 'rejected', testReason: 'wrong-runner'};
      if (selection.consumed) return {kind: 'rejected', testReason: 'consumed'};
      if (now >= selection.expiresAt) return {kind: 'rejected', testReason: 'expired'};
      const count = associations.filter(item => item.browser === selection.browser).length;
      if (count >= options.maxAssociationsPerBrowser) return {kind: 'rejected', testReason: 'capacity'};
      selection.consumed = true;
      const associationId = randomUUID();
      associations.push({id: associationId, selectionId: selection.id, browserSession: selection.browserSession,
        browser: selection.browser, runner: runnerId});
      return {kind: 'accepted', associationId};
    },
    status(browserSessionProof: string, selectionId: string): StatusResult {
      const browserIdentity = browser(browserSessionProof);
      const selection = selections.get(selectionId);
      if (!selection || selection.browserSession !== browserIdentity.sessionId) return {kind: 'not-confirmed'};
      const association = associations.find(item => item.browserSession === browserIdentity.sessionId
        && item.selectionId === selectionId);
      return association
        ? {kind: 'accepted', associationId: association.id, runnerId: association.runner}
        : {kind: 'not-confirmed'};
    },
    advanceClock(ms: number) {
      if (!Number.isFinite(ms) || ms < 0) throw new Error('clock must advance by a finite nonnegative duration');
      now += ms;
    },
    associationsForTest(): readonly Association[] { return associations.map(item => ({...item})); },
  };
}
