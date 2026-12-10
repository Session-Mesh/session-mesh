// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';

test('scheduled migration checks run isolated on main and do not skip historical scenarios', () => {
  const workflow = readFileSync('.github/workflows/historical-migrations.yml', 'utf8');
  const fetcher = readFileSync('tools/fetch-historical-releases.ts', 'utf8');
  assert.match(workflow, /^  schedule:$/m);
  assert.match(workflow, /^  workflow_dispatch:$/m);
  assert.match(workflow, /^  pull_request:$/m);
  for (const covered of ["'**/*.py'", "'ocaml/**'", "'tests/**'", "'requirements*.txt'"])
    assert.ok(workflow.includes(covered), `migration-sensitive path ${covered} must trigger the check`);
  assert.match(workflow, /github\.ref == 'refs\/heads\/main'/);
  assert.match(workflow, /persist-credentials: false/);
  assert.match(workflow, /permissions:\n  contents: read/);
  assert.doesNotMatch(workflow, /github\.token|secrets\.|workflow_run|pull_request_target/);
  assert.match(fetcher, /'ls-remote'/);
  assert.match(fetcher, /releases\/download\/\$\{tag\}\/SHA256SUMS/);
  assert.doesNotMatch(fetcher, /api\.github\.com|MESH_GITHUB_API_TOKEN|github\.token/);
  assert.match(workflow, /set -o pipefail/);
  assert.match(workflow, /MESH_HISTORICAL_DYNAMIC=1 MESH_REQUIRE_HISTORICAL_MIGRATION=1/);
  assert.match(workflow, /grep -qx '# skipped 0'/);
  assert.match(workflow, /grep -qx '# pass 4'/);
});
