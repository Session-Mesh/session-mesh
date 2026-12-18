// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Fork capacity is opt-in independently and must never select an internal pool.
export const EXTERNAL_TEST_RUNNERS_GUARD = "(github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name && github.event.pull_request.head.repo.full_name != github.repository && vars.MESH_EXTERNAL_RUNNERS == 'true')";
export const INTERNAL_PR_RUNNERS_GUARD = "(github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository && vars.MESH_QUEUE_RUNNERS == 'true')";
export const HISTORICAL_RUNNERS_GUARD = `(${INTERNAL_PR_RUNNERS_GUARD} || ${EXTERNAL_TEST_RUNNERS_GUARD})`;
export const HISTORICAL_CAPACITY = `\${{ ${INTERNAL_PR_RUNNERS_GUARD} && vars.MESH_QUEUE_CAPACITY || ${EXTERNAL_TEST_RUNNERS_GUARD} && vars.MESH_EXTERNAL_CAPACITY || '' }}`;
export const HISTORICAL_GATE = "cancelled() == false && (github.event_name == 'pull_request' || github.ref == 'refs/heads/main')";
export function historicalQueueRunsOn(): string {
  return `\${{ ${HISTORICAL_RUNNERS_GUARD} && needs.capacity.outputs.attempt == github.run_attempt && needs.capacity.outputs.available == 'true' && fromJSON(${EXTERNAL_TEST_RUNNERS_GUARD} && '["self-hosted","Linux","X64","mesh-external-historical"]' || '["self-hosted","Linux","X64","mesh-queue-historical"]') || 'ubuntu-24.04' }}`;
}
