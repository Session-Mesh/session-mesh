#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2026 Atacama <contact@atacama.tech>
#
# The Autobahn|Testsuite fuzzing client against mesh_websocket (ws_echo.exe on 127.0.0.1).
# Usage, from ocaml/: dune build ./websocket/test/ws_echo.exe && websocket/test/run-autobahn.sh REPORTS_DIR
# AUTOBAHN_WSTEST is the command that runs wstest with REPORTS_DIR mounted at /reports and the
# spec directory at /config, the host network shared. Default: the crossbario/autobahn-testsuite
# image with docker. Cases 12.* and 13.* (permessage-deflate) are excluded: no extension is
# negotiated. Fails when the run wrote no report (one left in REPORTS_DIR by an earlier run is
# removed first) or a report without cases, or when a case is neither OK, NON-STRICT nor
# INFORMATIONAL.
set -euo pipefail

reports=${1:?usage: run-autobahn.sh REPORTS_DIR}
here=$(cd "$(dirname "$0")" && pwd)
echo_exe=${WS_ECHO_EXE:-$here/../../_build/default/websocket/test/ws_echo.exe}
[ -x "$echo_exe" ] || { echo "run-autobahn.sh: $echo_exe is not built" >&2; exit 2; }
mkdir -p "$reports"
reports=$(cd "$reports" && pwd)
rm -f "$reports/index.json"
config=$(mktemp -d)
trap 'rm -rf "$config"; [ -n "${server:-}" ] && kill "$server" 2>/dev/null || true' EXIT

port=$(node -e 'const s=require("net").createServer().listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close();});')
cat > "$config/fuzzingclient.json" <<SPEC
{"outdir": "/reports", "servers": [{"agent": "mesh_websocket", "url": "ws://127.0.0.1:$port"}],
 "cases": ["*"], "exclude-cases": ["12.*", "13.*"], "exclude-agent-cases": {}}
SPEC
"$echo_exe" "$port" > "$config/echo.log" 2>&1 &
server=$!
for _ in 1 2 3 4 5 6 7 8 9 10; do
  grep -q listening "$config/echo.log" 2>/dev/null && break
  sleep 0.2
done

if [ -n "${AUTOBAHN_WSTEST:-}" ]; then
  REPORTS="$reports" CONFIG="$config" sh -c "$AUTOBAHN_WSTEST"
else
  docker run --rm --network host -v "$reports:/reports" -v "$config:/config:ro" \
    crossbario/autobahn-testsuite wstest -m fuzzingclient -s /config/fuzzingclient.json
fi

[ -s "$reports/index.json" ] || { echo "run-autobahn.sh: no report written" >&2; exit 1; }
node -e '
const index = require(process.argv[1]).mesh_websocket;
if (!index || Object.keys(index).length === 0) { console.log("no case in the report"); process.exit(1); }
const counts = {}; const bad = [];
for (const [id, r] of Object.entries(index)) {
  const key = r.behavior + "/" + r.behaviorClose;
  counts[key] = (counts[key] || 0) + 1;
  const fine = v => v === "OK" || v === "NON-STRICT" || v === "INFORMATIONAL";
  if (!fine(r.behavior) || !fine(r.behaviorClose)) bad.push(id + " " + key);
}
console.log(Object.keys(index).length + " cases:", JSON.stringify(counts));
if (bad.length) { console.log("failed:\n" + bad.join("\n")); process.exit(1); }
' "$reports/index.json"
