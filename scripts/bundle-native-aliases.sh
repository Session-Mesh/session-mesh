#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2026 Atacama <contact@atacama.tech>

# Materialize the legacy names as real hardlinks to the two canonical images.
set -euo pipefail

if [ "$#" -lt 1 ] || [ "$#" -gt 2 ]; then
  echo 'usage: bundle-native-aliases.sh ROOT [bundle|native|source]' >&2
  exit 2
fi
root=$1
mode=${2:-bundle}
case "$mode" in
  bundle)
    runner="$root/bin/mesh-runner"
    client="$root/bin/mesh-client"
    runner_aliases=(
      bin/mesh-board-mcp bin/mesh-read bin/mesh-platform bin/mesh-history
      bin/mesh-logout-all bin/mesh-open bin/mesh-profile bin/work-read bin/work-mcp
      bin/work-write bin/mesh-attach bin/mesh-rename
      libexec/mesh-ptyhost libexec/mesh-web
    )
    client_aliases=(bin/mesh-event)
    ;;
  native|source)
    runner="$root/mesh-runner"
    client="$root/mesh-client"
    runner_aliases=(
      mesh-ptyhost mesh-board-mcp mesh-read mesh-platform mesh-history mesh-logout-all
      mesh-open mesh-profile work-read work-mcp work-write mesh-attach mesh-rename mesh-web
    )
    client_aliases=(mesh-event)
    if [ "$mode" = source ]; then
      runner_aliases+=(mesh-sessions mesh-claude-wake)
    fi
    ;;
  *) echo "bundle: unknown alias mode $mode" >&2; exit 2 ;;
esac

for canonical in "$runner" "$client"; do
  if [ ! -f "$canonical" ] || [ ! -x "$canonical" ]; then
    echo "bundle: missing executable canonical image $canonical" >&2
    exit 1
  fi
done
if cmp -s "$runner" "$client"; then
  echo 'bundle: mesh-runner and mesh-client canonical images must differ' >&2
  exit 1
fi

validate_alias() {
  canonical=$1
  relative=$2
  alias="$root/$relative"
  if [ -e "$alias" ] || [ -L "$alias" ]; then
    if [ ! -f "$alias" ] || [ ! -x "$alias" ]; then
      echo "bundle: existing alias is not an executable file: $alias" >&2
      return 1
    fi
    if ! cmp -s "$canonical" "$alias"; then
      echo "bundle: existing alias $alias differs from its canonical image" >&2
      return 1
    fi
  fi
}

# Validate every present alias before normalizing canonical symlinks or creating links.
for relative in "${runner_aliases[@]}"; do validate_alias "$runner" "$relative"; done
for relative in "${client_aliases[@]}"; do validate_alias "$client" "$relative"; done

normalize_canonical() {
  canonical=$1
  if [ -L "$canonical" ]; then
    temporary=$(mktemp "${canonical}.XXXXXX")
    ln -fL "$canonical" "$temporary"
    mv -f "$temporary" "$canonical"
  fi
}
normalize_canonical "$runner"
normalize_canonical "$client"

materialize_alias() {
  canonical=$1
  relative=$2
  alias="$root/$relative"
  mkdir -p "$(dirname "$alias")"
  # Replace Dune's symlink aliases with hardlinks so realpath preserves argv[0].
  if [ -L "$alias" ] || [ ! "$canonical" -ef "$alias" ]; then
    ln -fL "$canonical" "$alias"
  fi
}
for relative in "${runner_aliases[@]}"; do materialize_alias "$runner" "$relative"; done
for relative in "${client_aliases[@]}"; do materialize_alias "$client" "$relative"; done
