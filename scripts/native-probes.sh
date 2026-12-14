#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2026 Atacama <contact@atacama.tech>

# The native test probes of tests/native-probes.txt: OCaml programs that Node tests run, named by
# an environment variable. This script is the only parser of the list (tests/native-probe.ts calls
# `list`); docs/development.md, "Native test probes", describes the mechanism.
#
# Usage (from the repository root):
#   scripts/native-probes.sh list [LIST]               print "VARIABLE<TAB>TARGET" per entry
#   scripts/native-probes.sh dune-build DUNE...        build the listed targets in ocaml/ with the
#                                                      command DUNE... (e.g. `opam exec -- dune`)
#   scripts/native-probes.sh build OUTDIR DUNE...      dune-build, then copy each target to
#                                                      OUTDIR/VARIABLE/TARGET_BASENAME and the list to OUTDIR/native-probes.txt
#   scripts/native-probes.sh env DIR                   check that DIR (absolute, made by `build`) holds
#                                                      every listed probe, made executable, and print
#                                                      "VARIABLE=DIR/VARIABLE/TARGET_BASENAME" per entry
# LIST defaults to tests/native-probes.txt; NATIVE_PROBES_LIST replaces it for every command.
# An empty list is valid: dune-build builds nothing (never the whole tree), build writes only the
# copy of the list, env prints nothing. Exit status: 0 success, 1 invalid list or missing probe,
# 2 usage error. Bash 3.2 compatible (macOS).

set -eo pipefail
# No pathname expansion: the list's fields are split on blanks, never globbed.
set -f

die() { echo "native-probes: $*" >&2; exit 1; }
usage() { sed -n '/^# Usage/,/^# 2 usage/p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 2; }

LIST="${NATIVE_PROBES_LIST:-tests/native-probes.txt}"

# Parses LIST into the parallel arrays VARS and TARGETS; dies on the first invalid line.
VARS=()
TARGETS=()
parse() {
  local file="$1" line number=0 var target extra seen
  [ -f "$file" ] || die "no list at $file"
  while IFS= read -r line || [ -n "$line" ]; do
    number=$((number + 1))
    line="${line%%#*}"
    # shellcheck disable=SC2086 # word splitting on blanks is the format
    set -- $line
    [ "$#" -eq 0 ] && continue
    [ "$#" -eq 2 ] || die "$file:$number: expected 'VARIABLE TARGET', got $# field(s)"
    var="$1"
    target="$2"
    case "$var" in
      MESH_*) ;;
      *) die "$file:$number: variable $var does not start with MESH_" ;;
    esac
    if printf '%s' "$var" | LC_ALL=C grep -q '[^A-Z0-9_]'; then
      die "$file:$number: variable $var is not upper case letters, digits and _"
    fi
    case "$target" in
      /*|./*|*/./*|*//*|*/) die "$file:$number: target $target is not a plain path relative to ocaml/" ;;
      ..|../*|*/..|*/../*) die "$file:$number: target $target contains .." ;;
      _build/*) die "$file:$number: target $target is a build output; name the source-relative target" ;;
      # The native job caches its programs on a hash of ocaml/** that leaves ocaml/test/** out.
      test/*) die "$file:$number: target $target is under ocaml/test/, outside the native cache key" ;;
      *.exe) ;;
      *) die "$file:$number: target $target does not end with .exe" ;;
    esac
    if printf '%s' "$target" | LC_ALL=C grep -q '[^A-Za-z0-9._/-]'; then
      die "$file:$number: target $target has a character outside A-Z a-z 0-9 . _ / -"
    fi
    for seen in ${VARS[@]+"${VARS[@]}"}; do
      [ "$seen" != "$var" ] || die "$file:$number: variable $var is listed twice"
    done
    for seen in ${TARGETS[@]+"${TARGETS[@]}"}; do
      [ "$seen" != "$target" ] || die "$file:$number: target $target is listed twice"
    done
    VARS[${#VARS[@]}]="$var"
    TARGETS[${#TARGETS[@]}]="$target"
  done < "$file"
}

dune_build() {
  local paths=() i
  [ "$#" -gt 0 ] || usage
  [ "${#TARGETS[@]}" -gt 0 ] || return 0
  for i in "${!TARGETS[@]}"; do paths[i]="./${TARGETS[i]}"; done
  (cd ocaml && "$@" build "${paths[@]}")
}

probe_path() {
  printf '%s/%s/%s' "$1" "$2" "${3##*/}"
}

command="${1:-}"
[ "$#" -gt 0 ] && shift
case "$command" in
  list)
    [ "$#" -le 1 ] || usage
    parse "${1:-$LIST}"
    for i in ${VARS[@]+"${!VARS[@]}"}; do printf '%s\t%s\n' "${VARS[i]}" "${TARGETS[i]}"; done
    ;;
  dune-build)
    parse "$LIST"
    dune_build "$@"
    ;;
  build)
    [ "$#" -ge 2 ] || usage
    out="$1"
    shift
    parse "$LIST"
    dune_build "$@"
    mkdir -p "$out"
    cp "$LIST" "$out/native-probes.txt"
    for i in ${VARS[@]+"${!VARS[@]}"}; do
      built="ocaml/_build/default/${TARGETS[i]}"
      [ -f "$built" ] || die "dune built no $built"
      mkdir -p "$out/${VARS[i]}"
      probe="$(probe_path "$out" "${VARS[i]}" "${TARGETS[i]}")"
      cp -L "$built" "$probe"
      chmod +x "$probe"
    done
    ;;
  env)
    [ "$#" -eq 1 ] || usage
    dir="$1"
    case "$dir" in
      /*) ;;
      *) die "$dir is not an absolute directory" ;;
    esac
    parse "$LIST"
    # The probes were built from this same list: a different copy means a stale or foreign artifact.
    cmp -s "$LIST" "$dir/native-probes.txt" || die "$dir/native-probes.txt is not a copy of $LIST"
    for i in ${VARS[@]+"${!VARS[@]}"}; do
      probe="$(probe_path "$dir" "${VARS[i]}" "${TARGETS[i]}")"
      [ -f "$probe" ] || die "probe ${VARS[i]} (${TARGETS[i]}) is missing from $dir"
      chmod +x "$probe"
      [ -x "$probe" ] || die "probe $probe is not executable"
    done
    for i in ${VARS[@]+"${!VARS[@]}"}; do
      printf '%s=%s\n' "${VARS[i]}" "$(probe_path "$dir" "${VARS[i]}" "${TARGETS[i]}")"
    done
    ;;
  *) usage ;;
esac
