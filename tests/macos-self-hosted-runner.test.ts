// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {test} from 'node:test';
import {checkWorkflow} from './public-ci-workflow-checks.ts';

const workflow = fs.readFileSync(new URL('../.github/workflows/public-ci-macos.yml', import.meta.url), 'utf8');
const expression = /^    runs-on: (.+)$/m.exec(workflow)![1];
const guard = "github.event_name == 'workflow_dispatch' && startsWith(github.ref, 'refs/heads/') && github.ref != 'refs/heads/main' && !startsWith(github.ref, 'refs/heads/release/') && inputs.self_hosted == true";
const labels = ['self-hosted', 'macOS', 'ARM64', 'mesh-macos'];
const expected = `\${{ ${guard} && fromJSON('${JSON.stringify(labels)}') || 'macos-15' }}`;

test('macOS selects its dedicated ARM64 pool only for an explicitly requested work-branch dispatch', () => {
  assert.equal(expression, expected);
  const body = expression.slice(4, -3);
  const evaluate = new Function('github', 'inputs', 'startsWith', 'fromJSON', `return (${body});`);
  const startsWith = (value: string, prefix: string) => value.toLowerCase().startsWith(prefix.toLowerCase());
  for (const event of ['workflow_dispatch', 'pull_request', 'push', 'merge_group']) {
    for (const ref of ['refs/heads/ci/example', 'refs/heads/main', 'refs/heads/MAIN', 'refs/heads/release/latest', 'refs/heads/RELEASE/latest', 'refs/tags/example']) {
      for (const input of [true, false, undefined]) {
        const selected = evaluate({event_name: event, ref: ref.toLowerCase()}, {self_hosted: input}, startsWith, JSON.parse);
        assert.deepEqual(selected, event === 'workflow_dispatch' && ref === 'refs/heads/ci/example' && input === true ? labels : 'macos-15', `${event} ${ref} ${input}`);
      }
    }
  }
});

test('the self-hosted macOS input is opt-in and never replaces the test job', () => {
  assert.match(workflow, /workflow_dispatch:\n    inputs:\n      self_hosted:\n        description: .+\n        type: boolean\n        default: false/);
  assert.match(workflow, /name: Native tests \(dune runtest\)/);
  assert.match(workflow, /name: Node tests \(macOS list\)/);
});

test('the macOS job selects a private opam root and workspace switch before restoring caches', () => {
  const preparation = workflow.indexOf('      - name: Select the isolated opam environment');
  assert.ok(preparation >= 0 && preparation < workflow.indexOf('      - name: Restore the opam state'));
  assert.ok(workflow.includes('echo "OPAMROOT=$RUNNER_TEMP/mesh-macos-opam" >> "$GITHUB_ENV"'));
  assert.ok(workflow.includes('mkdir -p "$RUNNER_TEMP/mesh-macos-home"'));
  assert.ok(workflow.includes('echo "HOME=$RUNNER_TEMP/mesh-macos-home" >> "$GITHUB_ENV"'));
  for (const variable of ['OPAMSWITCH', 'MESH_OPAM_SWITCH']) {
    assert.ok(workflow.includes(`echo "${variable}=$GITHUB_WORKSPACE" >> "$GITHUB_ENV"`), variable);
  }
  assert.doesNotMatch(workflow, /~\/\.opam/);
  assert.equal((workflow.match(/            \$\{\{ env.OPAMROOT \}\}/g) ?? []).length, 2);
  const keys = workflow.split('\n').filter(line => /^\s+(?:key: )?opam-\$\{\{/.test(line));
  assert.equal(keys.length, 2);
  for (const line of keys) assert.ok(line.includes('macos15-isolated-v1-${{ runner.environment }}-'), line);
});

test('workflow validation rejects a missing event/ref/opt-in guard or different pool', () => {
  assert.deepEqual(checkWorkflow(workflow, 'macos'), []);
  for (const [from, to] of [
    ["github.event_name == 'workflow_dispatch' && ", ''],
    ["startsWith(github.ref, 'refs/heads/') && ", ''],
    ["github.ref != 'refs/heads/main' && ", ''],
    ["!startsWith(github.ref, 'refs/heads/release/') && ", ''],
    ['inputs.self_hosted == true', 'true'],
    ['"ARM64"', '"X64"'],
    ['"mesh-macos"', '"mesh-queue"'],
    ['default: false', 'default: true'],
    ['type: boolean', 'type: string'],
  ]) {
    assert.ok(checkWorkflow(workflow.replace(from, to), 'macos').some(problem => /runner/.test(problem)), from);
  }
});
