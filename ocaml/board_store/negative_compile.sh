#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2026 Atacama <contact@atacama.tech>

# Type-level claims of the board store: each fixture of negative/ except control.ml must be
# refused by the type checker, and control.ml (the same modules used as intended) accepted.
# Usage: negative_compile.sh OCAMLC CMI-OF-THE-LIBRARY FIXTURE...
set -u
ocamlc=$1
include=$(dirname "$2")
shift 2
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
status=0
for fixture in "$@"; do
  cp "$fixture" "$work/"
  name=$(basename "$fixture")
  if "$ocamlc" -color never -I "$include" -c -o "$work/${name%.ml}.cmo" "$work/$name" >"$work/out" 2>&1; then
    compiled=yes
  else
    compiled=no
  fi
  case "$name:$compiled" in
    control.ml:yes) ;;
    control.ml:no) echo "control fixture refused:"; cat "$work/out"; status=1 ;;
    *:yes) echo "$name compiles, but the types should refuse it"; status=1 ;;
    *:no)
      if ! grep -q '^Error' "$work/out"; then echo "$name: no type error:"; cat "$work/out"; status=1; fi ;;
  esac
done
exit $status
