#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2026 Atacama <contact@atacama.tech>
set -euo pipefail

repository="${1:?usage: ci-runner-capacity.sh OWNER/REPO}"
pages="$(gh api --paginate --slurp "repos/$repository/actions/runners?per_page=100")"
jq -ec --argjson time "$(date +%s)" '
  def has_label($label): any(.labels[]; (.name | ascii_downcase) == ($label | ascii_downcase));
  def conflicting: any(.labels[]; (.name | ascii_downcase) as $n |
    $n == "mesh-queue" or $n == "mesh-queue-vm" or $n == "mesh-queue-light");
  # A label selects the whole pool, including a busy runner once it becomes idle.
  [.[].runners[] | select(has_label("mesh-queue-ocaml"))] as $ocaml
  | [.[].runners[] | select(.status == "online" and .busy == false) | select(has_label("self-hosted"))]
  | ([.[] | select(has_label("mesh-queue-vm"))] | length) as $vm_slots
  | ([$vm_slots, 2] | min) as $frontend_slots
  | {
      time: $time,
      light_available: any(.[]; has_label("mesh-queue-light")),
      ocaml_available: (all($ocaml[]; conflicting | not) and any(.[]; has_label("mesh-queue-ocaml"))),
      native_available: any(.[]; has_label("mesh-queue")),
      frontend_slots: $frontend_slots,
      browser_available: ($vm_slots >= 3),
      browser_slots: ([$vm_slots - $frontend_slots, 4] | min),
      macos_slots: ([.[] | select(has_label("mesh-queue-macos") and has_label("macOS") and has_label("ARM64"))] | length | if . > 3 then 3 else . end)
    }
' <<< "$pages"
