#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2026 Atacama <contact@atacama.tech>
set -eu
root=$(cd "$(dirname "$0")/../.." && pwd)
export MESH_RUNNER_CONSOLE="$root/ocaml/_build/mesh-runner-console"
exec node "$root/static/vendor/readonly-runner.cjs" --managed-v1 "$@"
