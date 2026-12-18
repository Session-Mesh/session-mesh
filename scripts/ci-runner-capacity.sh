#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2026 Atacama <contact@atacama.tech>
set -euo pipefail

repository="${1:?usage: ci-runner-capacity.sh OWNER/REPO}"
pages="$(gh api --paginate --slurp "repos/$repository/actions/runners?per_page=100")"
jq -ec --argjson time "$(date +%s)" '
  def has_label($label): any(.labels[]; .name == $label);
  [.[].runners[] | select(.status == "online" and .busy == false) | select(has_label("self-hosted"))]
  | ([.[] | select(has_label("mesh-queue-vm"))] | length) as $vm_slots
  | ([$vm_slots, 2] | min) as $frontend_slots
  | {
      time: $time,
      native_available: any(.[]; has_label("mesh-queue")),
      frontend_slots: $frontend_slots,
      browser_available: ($vm_slots >= 3),
      browser_slots: ([$vm_slots - $frontend_slots, 4] | min),
      macos_slots: ([.[] | select(has_label("mesh-queue-macos") and has_label("macOS") and has_label("ARM64"))] | length | if . > 3 then 3 else . end)
    }
' <<< "$pages"
