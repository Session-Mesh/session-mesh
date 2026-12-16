#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2026 Atacama <contact@atacama.tech>

# Run from the Dune workspace root. Print one Dune alias per line, so the
# workflow logs the selected tests before running them.
set -euo pipefail

case "${1:-}" in
  core|integration|work) shard=$1 ;;
  *) echo "usage: $0 core|integration|work" >&2; exit 2 ;;
esac

if [ "$shard" = core ]; then
  # The root alias alone. The three shards take its recursive children below.
  printf '%s\n' '@@runtest'
fi

shopt -s dotglob nullglob
for dir in */; do
  case "$dir" in
    _build/) continue ;;
    test/) owner=integration ;;
    work_*/|worklog/) owner=work ;;
    *) owner=core ;;
  esac
  if [ "$owner" = "$shard" ]; then
    printf '@%sruntest\n' "$dir"
  fi
done
