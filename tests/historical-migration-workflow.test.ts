// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {HISTORICAL_CAPACITY, HISTORICAL_GATE, HISTORICAL_RUNNERS_GUARD, historicalQueueRunsOn} from './ci-runner-pools.ts';

test('scheduled migration checks run isolated on main and do not skip historical scenarios', () => {
  const workflow = readFileSync('.github/workflows/historical-migrations.yml', 'utf8');
  const fetcher = readFileSync('tools/fetch-historical-releases.ts', 'utf8');
  assert.match(workflow, /^  schedule:$/m);
  assert.match(workflow, /^  workflow_dispatch:$/m);
  assert.match(workflow, /^  pull_request:$/m);
  for (const covered of ["'ocaml/**'", "'tests/**'"])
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

test('historical migration PRs select only qualified capacity within their own trust pool', () => {
  const workflow = readFileSync('.github/workflows/historical-migrations.yml', 'utf8');
  assert.ok(workflow.includes(`    if: ${HISTORICAL_RUNNERS_GUARD}`));
  assert.ok(workflow.includes(`          CAPACITY: ${HISTORICAL_CAPACITY}`));
  assert.ok(workflow.includes(`    needs: capacity\n    if: ${HISTORICAL_GATE}\n    runs-on: ${historicalQueueRunsOn()}`));
  const evaluate = new Function('github', 'vars', 'needs', 'fromJSON', `return (${historicalQueueRunsOn().slice(4, -2).trim()});`);
  const vars = {MESH_QUEUE_RUNNERS: 'true', MESH_EXTERNAL_RUNNERS: 'true'};
  const needs = {capacity: {outputs: {available: 'true', attempt: '2'}}};
  const github = {event_name: 'pull_request', repository: 'Session-Mesh/session-mesh', run_attempt: '2',
    event: {pull_request: {head: {repo: {full_name: 'Session-Mesh/session-mesh'}}}}};
  assert.deepEqual(evaluate(github, vars, needs, JSON.parse), ['self-hosted', 'Linux', 'X64', 'mesh-queue-historical']);
  assert.equal(evaluate(github, vars, {capacity: {outputs: {available: 'false', attempt: '2'}}}, JSON.parse), 'ubuntu-24.04');
  assert.equal(evaluate(github, vars, {capacity: {outputs: {available: 'true', attempt: '1'}}}, JSON.parse), 'ubuntu-24.04');
  const fork = {...github, event: {pull_request: {head: {repo: {full_name: 'fork/session-mesh'}}}}};
  assert.deepEqual(evaluate(fork, vars, needs, JSON.parse), ['self-hosted', 'Linux', 'X64', 'mesh-external-historical']);
  assert.equal(evaluate(fork, {...vars, MESH_EXTERNAL_RUNNERS: 'false'}, needs, JSON.parse), 'ubuntu-24.04');
  for (const event of ['schedule', 'workflow_dispatch', 'push', 'merge_group']) {
    assert.equal(evaluate({...github, event_name: event}, vars, needs, JSON.parse), 'ubuntu-24.04');
  }
});
