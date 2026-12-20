#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2026 Atacama <contact@atacama.tech>
set -eu
cd "$(dirname "$0")"
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
cp runner_console.ml standalone.ml "$out/"
(cd "$out" && ocamlfind ocamlopt -linkpkg -package miaou-core.helpers,miaou-core.widgets.input,qrc,yojson runner_console.ml standalone.ml -o mesh-runner-console)
mkdir -p ../_build
install -m 755 "$out/mesh-runner-console" ../_build/mesh-runner-console
