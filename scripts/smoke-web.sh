#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2026 Atacama <contact@atacama.tech>

# Probe a release's mesh-web (the OCaml front server) without starting a server: the executable
# loads and runs (on Linux, a static or bundled one needs no libgmp or libsqlite3 of the system),
# refuses to start without its static directory (usage, exit 2), and refuses an invalid MESH_PORT
# (exit 2) before it opens any store, socket or port. It runs with an empty environment but for a
# private HOME, MESH_CONF_DIR and MESH_RUNTIME_DIR under SCRATCH, so the developer's configuration
# and a running mesh are never touched; the invalid port is never bound.
#   smoke-web.sh MESH_WEB SCRATCH
set -euo pipefail
web=${1:?usage: smoke-web.sh MESH_WEB SCRATCH}
scratch=${2:?usage: smoke-web.sh MESH_WEB SCRATCH}
[[ -f $web && -x $web ]] || { echo "smoke: missing executable $web" >&2; exit 1; }
root=$scratch/web
mkdir -m 700 "$root" "$root/home" "$root/static"
run() {
  local status=0
  out=$(env -i HOME="$root/home" PATH=/usr/bin:/bin LANG=C MESH_CONF_DIR="$root/home/config" \
    MESH_RUNTIME_DIR="$root/run" "$@" 2>&1 </dev/null) || status=$?
  return "$status"
}
status=0
run MESH_PORT=0 "$web" || status=$?
[[ $status == 2 && $out == 'usage: mesh-web STATIC_DIR' ]] \
  || { echo "smoke: mesh-web without its static directory gave exit $status and: $out" >&2; exit 1; }
status=0
run MESH_PORT=0 "$web" "$root/static" || status=$?
[[ $status == 2 && $out == 'mesh-web: MESH_PORT must be a port number between 1 and 65535 (got "0")' ]] \
  || { echo "smoke: mesh-web with MESH_PORT=0 gave exit $status and: $out" >&2; exit 1; }
# Nothing was created: no configuration, no runtime directory, no socket.
[[ ! -e $root/home/config && ! -e $root/run ]] || { echo "smoke: mesh-web created files before refusing to start" >&2; exit 1; }
echo 'smoke: mesh-web runs and refuses to start without its static directory or with an invalid port'
