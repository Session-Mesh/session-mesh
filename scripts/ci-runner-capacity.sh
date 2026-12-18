#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2026 Atacama <contact@atacama.tech>
set -euo pipefail

repository="${1:?usage: ci-runner-capacity.sh OWNER/REPO}"
pages="$(gh api --paginate --slurp "repos/$repository/actions/runners?per_page=100")"
now="$(date +%s)"
blocked_mac=""
macos_qualified=true
# A physical Mac may run a second repository runner. Its qualified label is
# usable only while the peer service and the host's independent lock report are free.
if [ -n "${MESH_QUEUE_MACOS_PEER_REPOSITORY:-}${MESH_QUEUE_MACOS_PEER_RUNNER:-}${MESH_QUEUE_MACOS_SHARED_RUNNER:-}" ]; then
  if [ -z "${MESH_QUEUE_MACOS_SHARED_RUNNER:-}" ]; then
    macos_qualified=false
  else
    blocked_mac="$MESH_QUEUE_MACOS_SHARED_RUNNER"
    if [ -n "${MESH_QUEUE_MACOS_PEER_REPOSITORY:-}" ] && [ -n "${MESH_QUEUE_MACOS_PEER_RUNNER:-}" ] &&
       peers="$(gh api --paginate --slurp "repos/$MESH_QUEUE_MACOS_PEER_REPOSITORY/actions/runners?per_page=100" 2>/dev/null)" &&
       jq -e --arg peer "$MESH_QUEUE_MACOS_PEER_RUNNER" '
         [.[].runners[] | select(.name == $peer)]
         | length == 1 and .[0].status == "online" and .[0].busy == false
       ' <<< "$peers" >/dev/null 2>&1 &&
       lock="$(gh api "repos/$repository/environments/ci-runner-capacity/variables/MESH_MACOS_HOST_CAPACITY" --jq .value 2>/dev/null)" &&
       jq -se --arg runner "$blocked_mac" --argjson now "$now" '
         select(length == 1) | .[0] | objects
         | select(.runner == $runner and .available == true and (.time | type == "number"))
         | .time <= $now and .time >= $now - 90
       ' <<< "$lock" >/dev/null 2>&1; then
      blocked_mac=""
    fi
  fi
fi
jq -ec --argjson time "$now" --arg blocked_mac "$blocked_mac" --argjson macos_qualified "$macos_qualified" '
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
      macos_slots: (if $macos_qualified then
        [.[] | select(.name != $blocked_mac) | select(has_label("mesh-queue-macos") and has_label("macOS") and has_label("ARM64"))] | length | if . > 3 then 3 else . end
        else 0 end)
    }
' <<< "$pages"
