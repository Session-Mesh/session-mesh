#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2026 Atacama <contact@atacama.tech>

# Share the common Runner image after all binary transformations. A hardlink
# keeps each command's basename intact even when callers canonicalize its path.
set -euo pipefail

if [ "$#" -ne 1 ]; then
  echo 'usage: bundle-native-aliases.sh <bundle-directory>' >&2
  exit 2
fi
reader="$1/bin/work-read"
writer="$1/bin/work-write"
mcp="$1/bin/work-mcp"
logout="$1/bin/mesh-logout-all"
mesh_reader="$1/bin/mesh-read"
renamer="$1/bin/mesh-rename"
attacher="$1/bin/mesh-attach"
history="$1/bin/mesh-history"
for command in "$reader" "$writer" "$mcp" "$logout" "$mesh_reader" "$renamer" "$attacher" "$history"; do
  if [ ! -f "$command" ] || [ ! -x "$command" ]; then
    echo "bundle: missing executable $command" >&2
    exit 1
  fi
done
# Validate every alias before replacing any of them.
for command in "$writer" "$mcp" "$logout" "$mesh_reader" "$renamer" "$attacher" "$history"; do
  if ! cmp -s "$reader" "$command"; then
    echo "bundle: work-read and ${command##*/} final images differ" >&2
    exit 1
  fi
done
for command in "$writer" "$mcp" "$logout" "$mesh_reader" "$renamer" "$attacher" "$history"; do
  if [ ! "$reader" -ef "$command" ]; then
    ln -f "$reader" "$command"
  fi
done
