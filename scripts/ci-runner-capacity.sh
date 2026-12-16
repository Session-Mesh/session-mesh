#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2026 Atacama <contact@atacama.tech>
set -euo pipefail

repository="${1:?usage: ci-runner-capacity.sh OWNER/REPO}"
pages="$(gh api --paginate --slurp "repos/$repository/actions/runners?per_page=100")"
jq -ec --argjson time "$(date +%s)" '
  def has_label($label): any(.labels[]; .name == $label);
  [.[].runners[] | select(.status == "online" and .busy == false) | select(has_label("self-hosted"))]
  | {
      time: $time,
      native_available: any(.[]; has_label("mesh-queue")),
      frontend_slots: ([.[] | select(has_label("mesh-queue-vm"))] | length | if . > 2 then 2 else . end)
    }
' <<< "$pages"
