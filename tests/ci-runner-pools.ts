// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Fork capacity is opt-in independently and must never select an internal pool.
export const EXTERNAL_TEST_RUNNERS_GUARD = "(github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name && github.event.pull_request.head.repo.full_name != github.repository && vars.MESH_EXTERNAL_RUNNERS == 'true')";
