#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2026 Atacama <contact@atacama.tech>

# Type-level claims of the lifecycle library: control.ml (the modules used as intended) must
# compile, and every other fixture must be refused by the type checker with the error it is about.
# Usage: negative_compile.sh OCAMLC CMI[:CMI...] control.ml [FIXTURE EXPECTED]...
# Each CMI names a compiled interface whose directory is searched. EXPECTED is a fixed string
# looked for in the compiler's output, with its lines joined, runs of blanks reduced to one and
# quotes removed (their presence depends on the compiler version). Any other error (an unbound
# name, a syntax error) fails the check.
set -u
ocamlc=$1
includes=""
old_ifs=$IFS
IFS=:
for cmi in $2; do includes="$includes -I $(dirname "$cmi")"; done
IFS=$old_ifs
control=$3
shift 3
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
status=0

compile() {
  cp "$1" "$work/"
  name=$(basename "$1")
  # shellcheck disable=SC2086
  "$ocamlc" -color never $includes -c -o "$work/${name%.ml}.cmo" "$work/$name" >"$work/out" 2>&1
}

if ! compile "$control"; then echo "control fixture refused:"; cat "$work/out"; status=1; fi
while [ $# -ge 2 ]; do
  fixture=$1
  expected=$2
  shift 2
  if compile "$fixture"; then
    echo "$fixture compiles, but the types should refuse it"; status=1
  else
    flat=$(tr '\n' ' ' <"$work/out" | tr -s ' \t' '  ' | tr -d '"')
    case "$flat" in
      *"Error: "*"$expected"*) ;;
      *) echo "$fixture is refused, but not with: $expected"; cat "$work/out"; status=1 ;;
    esac
  fi
done
if [ $# -ne 0 ]; then echo "a fixture without its expected error: $1"; status=1; fi
exit $status
