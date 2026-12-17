#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2026 Atacama <contact@atacama.tech>

set -euo pipefail
now="$(date +%s)"
if report="$(jq -ser --argjson now "$now" '
  select(length == 1) | .[0] | objects
  | select(.time | type == "number")
  | select(.time <= $now and .time >= $now - 90)
  | select(.frontend_slots == 0 or .frontend_slots == 1 or .frontend_slots == 2)
  | "frontend_slots=\(.frontend_slots)",
    "browser_available=\(.frontend_slots == 2 and .browser_available == true)"
' <<< "${CAPACITY:-}" 2>/dev/null)"; then
  printf '%s\nattempt=%s\n' "$report" "$GITHUB_RUN_ATTEMPT" >> "$GITHUB_OUTPUT"
else
  echo "No fresh frontend runner capacity report."
fi
