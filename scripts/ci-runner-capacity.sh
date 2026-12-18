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
  def has_label($label): any(.labels[]; (.name | ascii_downcase) == ($label | ascii_downcase));
  def external_label: any(.labels[]; (.name | ascii_downcase) | startswith("mesh-external-"));
  def queue_labels: [.labels[].name | ascii_downcase | select(. == "mesh-queue" or startswith("mesh-queue-"))];
  [.[].runners[]] as $runners
  | [$runners[] | select(has_label("mesh-queue-ocaml"))] as $ocaml
  | any($runners[]; external_label and (queue_labels | length > 0)) as $external_conflict
  | [$runners[] | select(.status == "online" and .busy == false) | select(has_label("self-hosted"))]
  | if $external_conflict then [] else . end
  | ([.[] | select(has_label("mesh-queue-vm"))] | length) as $vm_slots
  | ([$vm_slots, 2] | min) as $frontend_slots
  | {
      time: $time,
      light_available: any(.[]; has_label("mesh-queue-light")),
      light_slots: ([([.[] | select(has_label("mesh-queue-light"))] | length), 5] | min),
      ocaml_available: (all($ocaml[]; (queue_labels | length) == 1) and any(.[]; has_label("mesh-queue-ocaml"))),
      native_available: any(.[]; has_label("mesh-queue")),
      frontend_slots: $frontend_slots,
      browser_available: ($vm_slots >= 3),
      browser_slots: ([$vm_slots - $frontend_slots, 4] | min),
      leaks_available: (all($runners[] | select(has_label("mesh-queue-leaks")); (queue_labels | length) == 1) and
        any(.[]; has_label("mesh-queue-leaks") and has_label("Linux") and has_label("X64"))),
      historical_available: (all($runners[] | select(has_label("mesh-queue-historical")); (queue_labels | length) == 1) and
        any(.[]; has_label("mesh-queue-historical") and has_label("Linux") and has_label("X64"))),
      macos_slots: (if $macos_qualified and
        ($blocked_mac == "" or (any($runners[]; .name == $blocked_mac and has_label("mesh-queue-macos") and has_label("macOS") and has_label("ARM64")) | not)) then
        [.[] | select(has_label("mesh-queue-macos") and has_label("macOS") and has_label("ARM64"))] | length | if . > 3 then 3 else . end
        else 0 end)
    }
' <<< "$pages"
