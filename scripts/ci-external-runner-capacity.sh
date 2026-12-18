#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2026 Atacama <contact@atacama.tech>
set -euo pipefail

repository="${1:?usage: ci-external-runner-capacity.sh OWNER/REPO}"
pages="$(gh api --paginate --slurp "repos/$repository/actions/runners?per_page=100")"
jq -ec --argjson time "$(date +%s)" '
  def has_label($label): any(.labels[]; (.name | ascii_downcase) == $label);
  def external_labels: [.labels[].name | ascii_downcase | select(startswith("mesh-external-"))];
  def internal_label: any(.labels[]; (.name | ascii_downcase) as $name |
    $name == "mesh-queue" or ($name | startswith("mesh-queue-")));
  # GitHub can assign any runner with the matching labels, even one that is busy now.
  # Reject the entire affected pool if an external registration can also accept
  # internal jobs or another external workload.
  def slots($runners; $label; $os; $arch):
      [$runners[] | select(has_label($label) and has_label("self-hosted") and has_label($os) and has_label($arch))] as $pool
      | if any($pool[]; internal_label or (external_labels | length != 1)) then 0
        else [$pool[] | select(.status == "online" and .busy == false)] | length end;
  [.[].runners[]] as $runners
  | slots($runners; "mesh-external-vm"; "linux"; "x64") as $vm_slots
  | slots($runners; "mesh-external-light"; "linux"; "x64") as $light_slots
  | ([$vm_slots, 2] | min) as $frontend_slots
  | {
      time: $time,
      native_available: (slots($runners; "mesh-external-native"; "linux"; "x64") > 0),
      ocaml_available: (slots($runners; "mesh-external-ocaml"; "linux"; "x64") > 0),
      frontend_slots: $frontend_slots,
      browser_available: ($vm_slots >= 3),
      browser_slots: ([$vm_slots - $frontend_slots, 4] | min),
      light_available: ($light_slots > 0),
      light_slots: ([$light_slots, 5] | min),
      leaks_available: (slots($runners; "mesh-external-leaks"; "linux"; "x64") > 0),
      historical_available: (slots($runners; "mesh-external-historical"; "linux"; "x64") > 0),
      macos_slots: ([slots($runners; "mesh-external-macos"; "macos"; "arm64"), 3] | min)
    }
' <<< "$pages"
