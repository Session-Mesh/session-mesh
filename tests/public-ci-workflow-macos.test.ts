// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The informational macOS job and its capacity reader in public-ci-macos.yml: their structure and mutations that the
// `macos` profile of tests/public-ci-workflow-checks.ts must reject (a paid runner, a blocking job, a
// write token, an unpinned action, a longer timeout, a dependency other than the capacity reader, a merge queue
// trigger, a shared concurrency group). The one exception to the public rules' single runner and
// their no-`continue-on-error` rule is in tests/public-ci-macos-checks.ts; public-ci.yml (the public
// profile) must not hold the job.
import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {describe, test} from 'node:test';
import {blockOf, jobBlocks, type Line, parseLines, usesOf} from './public-ci-workflow-lib.ts';
import {checkWorkflow} from './public-ci-workflow-checks.ts';
import {MACOS_CONCURRENCY, MACOS_JOB, MACOS_JOB_NAME, MACOS_MATRIX_JOB_NAME, MACOS_SHARDS, MACOS_LIST_PATH, MACOS_RUNNER, MACOS_STEP_BUDGETS, MACOS_TIMEOUT_MINUTES,
  MACOS_WORKFLOW, macosQueueRunsOn} from './public-ci-macos-checks.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const WORKFLOWS = path.join(ROOT, '.github', 'workflows');
const text = fs.readFileSync(path.join(WORKFLOWS, MACOS_WORKFLOW), 'utf8');
const publicText = fs.readFileSync(path.join(WORKFLOWS, 'public-ci.yml'), 'utf8');

function macosBody(): string {
  const job = jobBlocks(parseLines(text)).find((item) => item.name === MACOS_JOB);
  assert.ok(job, `no macos job in ${MACOS_WORKFLOW}`);
  return job.block.map((line) => line.raw).join('\n');
}

const NODE_NATIVE_IMAGES = [
  ['MESH_PTYHOST_CMD', 'mesh_ptyhost_main.exe'],
  ['MESH_MESH_HISTORY_CMD', 'mesh_history_main.exe'],
  ['MESH_LOGOUT_ALL_CMD', 'mesh_logout_all_main.exe'],
] as const;

function assertNodeBuildImages(workflow: string): void {
  const step = workflow.split(/\n {6}- /).find((item) => item.startsWith('name: Node tests (macOS list)\n'));
  assert.ok(step, 'Node tests step is missing');
  const invocation = step.indexOf('node --experimental-strip-types --test');
  assert.ok(invocation >= 0, 'Node test invocation is missing');
  for (const [variable, target] of NODE_NATIVE_IMAGES) {
    const declaration = `export ${variable}="$PWD/ocaml/_build/default/bin/${target}"`;
    const position = step.indexOf(declaration);
    assert.ok(position >= 0 && position < invocation, `${variable} must select the default build before Node starts`);
  }
}

// The workflow with `from` replaced by `to` once, inside the macOS job only.
function mutated(from: string, to: string): string {
  const start = text.indexOf('\n  macos:\n');
  assert.ok(start >= 0, `no macos job in ${MACOS_WORKFLOW}`);
  const job = text.slice(start);
  assert.ok(job.includes(from), `${from} not found in the macos job`);
  return text.slice(0, start) + job.replace(from, () => to);
}

// The trigger lines of a workflow (comments and blank lines dropped), without merge_group and its types.
function triggerLines(workflow: string): string[] {
  const lines = parseLines(workflow);
  const onIndex = lines.findIndex((line) => line.indent === 0 && line.key === 'on');
  assert.ok(onIndex >= 0, 'no on: block');
  const block = blockOf(lines, onIndex);
  const queue = block.find((line) => line.key === 'merge_group');
  const dropped = new Set<Line>(queue ? [queue, ...blockOf(lines, lines.indexOf(queue))] : []);
  // The queue_runners input of public-ci.yml selects the extra queue runners, which the macOS job never uses.
  const dispatch = block.find((line) => line.key === 'workflow_dispatch');
  if (dispatch) for (const line of blockOf(lines, lines.indexOf(dispatch))) dropped.add(line);
  return block.filter((line) => !dropped.has(line) && line.text.trim() !== '').map((line) => line.text.trim());
}

describe('the informational macOS job', () => {
  test('is the exception, and nothing else of its workflow changes: the committed file satisfies every invariant', () => {
    assert.deepEqual(checkWorkflow(text, 'macos'), []);
  });

  test('public-ci.yml no longer holds it and no job there needs it, so the public-ci run never waits for macOS', () => {
    assert.deepEqual(checkWorkflow(publicText, 'public'), []);
    assert.ok(!jobBlocks(parseLines(publicText)).some((job) => job.name === MACOS_JOB));
    assert.ok(!publicText.includes(`name: ${MACOS_JOB_NAME}`));
  });

  test('runs on the triggers of public-ci.yml but the merge queue, with the same concurrency rule under its own group', () => {
    assert.deepEqual(triggerLines(text), triggerLines(publicText));
    assert.match(triggerLines(publicText).join('\n'), /^push:\nbranches: \[main, "release\/\*\*"\]\npull_request:\ntypes: \[/);
    assert.doesNotMatch(text.replace(/^\s*#.*$/gm, ''), /merge_group/);
    assert.ok(text.includes(`\n${MACOS_CONCURRENCY}`), 'concurrency group');
    // public-ci.yml's group is public-ci-${{ github.ref }}, with the same cancel-in-progress.
    assert.ok(publicText.includes(`\n${MACOS_CONCURRENCY.replace('public-ci-macos-', 'public-ci-')}`), 'public-ci.yml concurrency changed');
    assert.match(text, /^permissions:\n {2}contents: read\n/m);
    // The environment its tests had inside public-ci.yml.
    for (const variable of ['MESH_LEAK_PRIVATE_RULES', 'PYTHON_VERSION', 'NODE_VERSION']) {
      const line = new RegExp(`^ {2}${variable}: .*$`, 'm');
      assert.equal(line.exec(text)?.[0], line.exec(publicText)?.[0], variable);
    }
  });

  test('has the pinned name, an arm64 runner, continue-on-error, a 45-minute timeout and a read-only token', () => {
    const body = macosBody();
    assert.ok(body.split('\n').includes(`    name: ${MACOS_MATRIX_JOB_NAME}`));
    assert.ok(body.split('\n').includes(`    runs-on: ${macosQueueRunsOn()}`));
    assert.match(body, /^ {4}continue-on-error: true$/m);
    assert.match(body, new RegExp(`^ {4}timeout-minutes: ${MACOS_TIMEOUT_MINUTES}$`, 'm'));
    assert.match(body, /^ {4}permissions:\n {6}contents: read\n/m);
    assert.match(body, /^ {4}needs: capacity$/m);
    assert.match(body, /^ {4}if: "!cancelled\(\)"$/m);
  });

  test('routes internal PRs and manual feature-branch runs within the available macOS slots', () => {
    const body = macosQueueRunsOn().slice(4, -2).trim();
    const evaluate = new Function('github', 'vars', 'needs', 'matrix', 'fromJSON', 'startsWith', `return (${body});`);
    const startsWith = (value: string, prefix: string) => value.startsWith(prefix);
    for (const event of ['pull_request', 'workflow_dispatch', 'push', 'pull_request_target']) {
      for (const headRepo of ['Session-Mesh/session-mesh', 'fork/session-mesh']) {
        for (const variable of ['true', 'false']) {
          for (const slots of [0, 1, 2, 3]) {
            for (const shard of MACOS_SHARDS) {
              const github = {event_name: event, ref: 'refs/heads/feature', repository: 'Session-Mesh/session-mesh',
                run_attempt: '2', event: {pull_request: {head: {repo: {full_name: headRepo}}}}};
              const enabled = variable === 'true' && (event === 'workflow_dispatch' || (event === 'pull_request' && headRepo === github.repository));
              const selected = ['integration', 'core', 'work'].slice(0, slots).includes(shard);
              const vars = {MESH_QUEUE_RUNNERS: variable};
              const needs = {capacity: {outputs: {slots: String(slots), attempt: '2'}}};
              assert.deepEqual(evaluate(github, vars, needs, {shard}, JSON.parse, startsWith),
                enabled && selected ? ['self-hosted', 'macOS', 'ARM64', 'mesh-queue-macos'] : MACOS_RUNNER);
              needs.capacity.outputs.attempt = '1';
              assert.equal(evaluate(github, vars, needs, {shard}, JSON.parse, startsWith), MACOS_RUNNER);
            }
          }
        }
      }
    }
    const manual = {event_name: 'workflow_dispatch', run_attempt: '2'};
    for (const ref of ['refs/heads/main', 'refs/heads/release/latest', 'refs/tags/v1.0.0']) {
      assert.equal(evaluate({...manual, ref}, {MESH_QUEUE_RUNNERS: 'true'}, {capacity: {outputs: {slots: '3', attempt: '2'}}},
        {shard: 'integration'}, JSON.parse, startsWith), MACOS_RUNNER);
    }
  });

  test('fork macOS runs require the separate external switch and current external capacity', () => {
    const body = macosQueueRunsOn().slice(4, -2).trim();
    const evaluate = new Function('github', 'vars', 'needs', 'matrix', 'fromJSON', 'startsWith', `return (${body});`);
    const startsWith = (value: string, prefix: string) => value.startsWith(prefix);
    const github = {event_name: 'pull_request', ref: 'refs/heads/feature', repository: 'Session-Mesh/session-mesh',
      run_attempt: '2', event: {pull_request: {head: {repo: {full_name: 'fork/session-mesh'}}}}};
    const vars = {MESH_QUEUE_RUNNERS: 'true', MESH_EXTERNAL_RUNNERS: 'true'};
    const needs = {capacity: {outputs: {slots: '1', attempt: '2'}}};
    const matrix = {shard: 'integration'};
    assert.deepEqual(evaluate(github, vars, needs, matrix, JSON.parse, startsWith), ['self-hosted', 'macOS', 'ARM64', 'mesh-external-macos']);
    assert.equal(evaluate(github, {...vars, MESH_EXTERNAL_RUNNERS: 'false'}, needs, matrix, JSON.parse, startsWith), MACOS_RUNNER);
    assert.equal(evaluate(github, vars, {capacity: {outputs: {slots: '0', attempt: '2'}}}, matrix, JSON.parse, startsWith), MACOS_RUNNER);
    assert.equal(evaluate(github, vars, {capacity: {outputs: {slots: '1', attempt: '1'}}}, matrix, JSON.parse, startsWith), MACOS_RUNNER);
  });

  test('the capacity reader rejects stale or malformed macOS reports', (t) => {
    if (spawnSync('jq', ['--version']).status !== 0) return t.skip('jq is unavailable');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-macos-capacity-'));
    t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
    const output = path.join(dir, 'output');
    const capacity = jobBlocks(parseLines(text)).find((job) => job.name === 'capacity')!.block;
    const run = blockOf(capacity, capacity.findIndex((line) => line.key === 'run')).map((line) => line.raw).join('\n');
    const now = Math.floor(Date.now() / 1000);
    for (const [report, expected] of [
      [{time: now, macos_slots: 1}, 'slots=1\nattempt=2'],
      [{time: now, macos_slots: 0}, 'slots=0\nattempt=2'],
      [{time: now - 95, macos_slots: 3}, ''],
      [{time: now + 60, macos_slots: 3}, ''],
      [{time: now, macos_slots: 4}, ''],
      [{time: now, macos_slots: '3'}, ''],
      [{time: now}, ''],
    ] as const) {
      fs.writeFileSync(output, '');
      const result = spawnSync('bash', ['-e', '-c', run], {
        env: {...process.env, CAPACITY: JSON.stringify(report), GITHUB_OUTPUT: output, GITHUB_RUN_ATTEMPT: '2'},
        encoding: 'utf8',
      });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(fs.readFileSync(output, 'utf8').trim(), expected);
    }
  });

  test('self-hosted macOS uses the dedicated CI home before checkout and restores no shared opam root', () => {
    const body = macosBody();
    assert.ok(body.indexOf('name: Prepare the CI home') < body.indexOf('uses: actions/checkout'));
    assert.match(body, /name: Prepare the CI home\n {8}if: runner.environment != 'github-hosted'/);
    assert.match(body, /mktemp -d "\$RUNNER_TEMP\/mesh-ci-home\.XXXXXX"/);
    assert.ok(body.includes("HOME=%s\\nOPAMROOT=%s/.opam\\n"));
    assert.match(body, /name: Restore the opam state\n {8}if: runner.environment == 'github-hosted'/);
    assert.match(body, /test "\$\(opam var root\)" = "\$HOME\/\.opam"/);
    assert.match(body, /test "\$\(opam switch show\)" = "\$GITHUB_WORKSPACE"/);
  });

  test('native shards select disjoint aliases and new directories join the core shard', () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'macos-matrix-'));
    const script = path.join(ROOT, 'scripts', 'macos-native-test-targets.sh');
    try {
      for (const dir of ['new_component', 'test', 'worklog', 'work_mcp', 'work_read', '_build']) {
        fs.mkdirSync(path.join(workspace, dir));
      }
      const select = (shard: string) => execFileSync('/bin/bash', [script, shard], {
        cwd: workspace, encoding: 'utf8',
      }).trim().split('\n').sort();
      assert.deepEqual(select('integration'), ['@test/runtest']);
      assert.deepEqual(select('work'), ['@work_mcp/runtest', '@work_read/runtest', '@worklog/runtest']);
      assert.deepEqual(select('core'), ['@@runtest', '@new_component/runtest']);
    } finally {
      fs.rmSync(workspace, {recursive: true, force: true});
    }
  });

  test('every long step has a timeout of its own below the job timeout, so a hang fails the step instead of cancelling the job', () => {
    const steps = macosBody().split(/\n {6}- /).slice(1);
    for (const [label, maximum] of MACOS_STEP_BUDGETS) {
      const step = steps.find((item) => item.startsWith(label));
      assert.ok(step, `${label} missing`);
      const minutes = Number(/^ {8}timeout-minutes: (\d+)$/m.exec(step)?.[1]);
      assert.ok(minutes >= 1 && minutes <= maximum && maximum < MACOS_TIMEOUT_MINUTES, `${label}: ${minutes}`);
    }
    assert.match(macosBody(), /^ {4}continue-on-error: true$/m);
  });

  test('pins every action by SHA, builds with the release toolchain and runs no browser', () => {
    const lines = parseLines(text);
    const job = jobBlocks(lines).find((item) => item.name === MACOS_JOB);
    const actions = (job?.block ?? []).flatMap((line) => usesOf(line));
    for (const action of actions) assert.match(action, /@[0-9a-f]{40}$/, action);
    for (const prefix of ['actions/checkout@', 'actions/setup-node@', 'actions/cache/restore@',
      'actions/cache/save@', 'ocaml/setup-ocaml@']) assert.ok(actions.some((action) => action.startsWith(prefix)), `${prefix} missing`);
    const body = macosBody();
    for (const needle of ['MACOSX_DEPLOYMENT_TARGET: "13.0"', 'scripts/bootstrap.sh --deps-only', 'bash scripts/bootstrap.sh --install-only 2>&1', 'scripts/macos-native-test-targets.sh',
      'release-check-macos.sh links', 'scripts/check-copyright.sh', 'shell: /bin/bash -eo pipefail {0}']) {
      assert.ok(body.includes(needle), `${needle} missing from the macos job`);
    }
    assert.doesNotMatch(body, /chromium|playwright|requirements-browser|MESH_CHROMIUM/i);
  });

  // The release checks of mesh-web on every pull request: the pinned static GMP (its prefix in the
  // cached switch, its script and pin in the cache key) and the libSystem-only link check.
  test('builds mesh-web with the pinned GMP and checks what it links, as release.yml does', () => {
    const body = macosBody();
    assert.ok(body.includes('MESH_GMP_PREFIX: ${{ github.workspace }}/_opam/mesh-gmp'), 'GMP prefix');
    assert.ok(body.includes("'scripts/build-gmp.sh', 'scripts/bundle/gmp.sha256') }}"), 'cache key');
    assert.match(body, /release-check-macos\.sh links [^\n]*(?:\\\n[^\n]*)*"\$bin\/mesh-web"/);
  });

  test('preserves installed native commands for the build and release checks', () => {
    const build = macosBody().split(/\n {6}- /).find((item) => item.startsWith('name: Build and install '));
    assert.ok(build, 'build and install step is missing');
    for (const [variable, name] of [['MESH_PTYHOST_CMD', 'mesh-ptyhost'],
      ['MESH_MESH_HISTORY_CMD', 'mesh-history'], ['MESH_LOGOUT_ALL_CMD', 'mesh-logout-all']]) {
      assert.ok(build.includes(`echo "${variable}=$bin/${name}" >> "$GITHUB_ENV"`), variable);
    }
  });

  test('selects one default build for Node instead of mixing installed release and dev images', () => {
    assertNodeBuildImages(text);
  });

  for (const [variable, target] of NODE_NATIVE_IMAGES) {
    test(`rejects Node inheriting the installed ${variable} even while its build-phase export remains`, () => {
      const declaration = `          export ${variable}="$PWD/ocaml/_build/default/bin/${target}"\n`;
      const start = text.indexOf('      - name: Node tests (macOS list)\n');
      assert.ok(start >= 0, 'Node tests step is missing');
      const nodeStep = text.slice(start);
      assert.ok(nodeStep.includes(declaration), `${variable} Node export is missing`);
      const withoutNodeExport = text.slice(0, start) + nodeStep.replace(declaration, '');
      assert.ok(withoutNodeExport.includes(`echo "${variable}=$bin/`), 'the installed build-phase export remains');
      assert.throws(() => assertNodeBuildImages(withoutNodeExport), new RegExp(variable));
    });
  }

  test('builds both Node probes before the core Dune shard', (t) => {
    const body = macosBody();
    const probe = body.indexOf('- name: Build the core Node probes');
    const nativeTests = body.indexOf('- name: Native tests (Dune aliases)');
    assert.ok(probe >= 0, 'core Node probe step is missing');
    assert.ok(nativeTests >= 0, 'native test step is missing');
    const preparation = body.slice(probe, nativeTests);
    assert.ok(preparation.includes("matrix.shard == 'core'"));
    const run = preparation.split('run: |\n')[1]!;
    const build = run.indexOf('NATIVE_PROBES_LIST="$list" /bin/bash scripts/native-probes.sh build');
    assert.ok(build > 0, 'the core job must build the selected probes');
    assert.ok(run.includes('NATIVE_PROBES_LIST="$list" /bin/bash scripts/native-probes.sh env'));
    const script = run.slice(0, build);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'macos-probe-list-'));
    t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
    execFileSync('/bin/bash', ['-eo', 'pipefail', '-c', script], {
      cwd: ROOT, env: {...process.env, RUNNER_TEMP: dir},
    });
    const list = fs.readFileSync(path.join(dir, 'native-probes-macos.txt'), 'utf8');
    assert.deepEqual(list.trim().split('\n').map(line => line.split(/\s+/)[0]).sort(),
      ['MESH_ENVIRONMENT_PROBE', 'MESH_LAUNCH_HELPERS_PROBE']);
    assert.ok(preparation.includes('opam exec -- dune build --root ocaml test/codex_test_sleeper.exe'),
      'the macOS Node suite needs the native Codex sleeper in its own job');
    assert.ok(probe < nativeTests, 'the probes must be ready before a timed-out Dune suite can block a later Dune invocation');
  });

  test('saves its opam state from main only, as the Linux job does, and keys it on the pins', () => {
    const body = macosBody();
    const guard = "if: matrix.shard == 'core' && github.ref == 'refs/heads/main' && (github.event_name == 'push' || github.event_name == 'workflow_dispatch') && " +
      "steps.opam-cache.outputs.cache-hit != 'true'";
    assert.equal(body.split(guard).length - 1, 2, 'trim and save are guarded');
    assert.ok(body.includes("hashFiles('ocaml/session_mesh.opam', 'ocaml/dune-project', 'scripts/bootstrap.sh', 'scripts/release-pins.sh'"));
  });

  test('its name collides with no required check of CONTRIBUTING.md and no other job name', () => {
    const required = [...fs.readFileSync(path.join(ROOT, 'CONTRIBUTING.md'), 'utf8').matchAll(/^\| `([^`]+)` \| `[\w.-]+\.yml` \|/gm)]
      .map((match) => match[1]);
    assert.ok(required.length >= 8, `only ${required.length} required checks read`);
    for (const shard of MACOS_SHARDS) assert.ok(!required.includes(`${MACOS_JOB_NAME} / ${shard}`));
    const names = jobBlocks(parseLines(text)).map((job) => job.block.find((line) => line.key === 'name' && line.indent === 4)?.value);
    assert.equal(names.filter((name) => name === MACOS_MATRIX_JOB_NAME).length, 1);
  });

  describe('is rejected when', () => {
    const wf = (from: string, to: string): string[] => checkWorkflow(mutated(from, to), 'macos');
    const mutations: [string, string, string, RegExp][] = [
      ['it runs on a Linux runner', `runs-on: ${macosQueueRunsOn()}`, 'runs-on: ubuntu-24.04', /is not macos-15/],
      ['it runs on a larger paid runner', `runs-on: ${macosQueueRunsOn()}`, 'runs-on: macos-15-xlarge', /is not macos-15/],
      ['it runs on an Intel runner', `runs-on: ${macosQueueRunsOn()}`, 'runs-on: macos-13', /is not macos-15/],
      ['it runs on a self-hosted runner without the guard', `runs-on: ${macosQueueRunsOn()}`, 'runs-on: [self-hosted, macOS]', /self-hosted runner/],
      ['it blocks (continue-on-error removed)', '    continue-on-error: true\n', '', /no job-level continue-on-error: true/],
      ['it blocks (continue-on-error: false)', 'continue-on-error: true', 'continue-on-error: false', /no job-level continue-on-error: true/],
      ['a step ignores its failure', '      - name: Node tests (macOS list)\n', '      - name: Node tests (macOS list)\n        continue-on-error: true\n',
        /continue-on-error other than false/],
      ['the timeout exceeds the 45-minute safety net', 'timeout-minutes: 45', 'timeout-minutes: 46', /timeout-minutes 46 outside 1\.\.45/],
      ['the native tests lose their step timeout', '        timeout-minutes: 15\n        run: |\n          source scripts/test-tmpdir.sh', '        run: |\n          source scripts/test-tmpdir.sh', /step name: Native tests has no timeout-minutes/],
      ['the native tests get a step timeout above their budget', 'timeout-minutes: 15\n        run: |\n          source scripts/test-tmpdir.sh', 'timeout-minutes: 30\n        run: |\n          source scripts/test-tmpdir.sh', /step name: Native tests has no timeout-minutes within 1\.\.15/],
      ['setup-ocaml loses its step timeout', '        timeout-minutes: 15\n', '', /step uses: ocaml\/setup-ocaml@ has no timeout-minutes/],
      ['the Node step loses its step timeout', '- name: Node tests (macOS list)\n        if: "!cancelled() && steps.build.outcome == \'success\'"\n        timeout-minutes: 10\n',
        '- name: Node tests (macOS list)\n        if: "!cancelled() && steps.build.outcome == \'success\'"\n', /has no timeout-minutes within 1\.\.10/],
      ['the job timeout is shortened below the worst case of one hanging step', '    timeout-minutes: 45\n', '    timeout-minutes: 35\n',
        /exceeds the 35-minute job timeout/],
      ['the token may write', '      contents: read\n', '      contents: write\n', /permission contents: write is not read-only/],
      ['the job permissions are not explicit', '    permissions:\n      contents: read\n', '', /permissions must be exactly contents: read/],
      ['the job takes another scope', '      contents: read\n', '      contents: read\n      id-token: read\n', /permissions must be exactly/],
      ['an action is pinned by tag', 'actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1', 'actions/setup-node@v4',
        /actions\/setup-node@v4 not pinned/],
      ['the job waits for another job', '    needs: capacity\n', '    needs: native\n', /needs another job/],
      ['the job is conditional on an event', '    if: "!cancelled()"\n', '    if: github.event_name == \'push\'\n', /job-level condition/],
      ['one shard cancels the others on failure', 'fail-fast: false', 'fail-fast: true', /expected independent native shards/],
      ['a shard is dropped', 'shard: [core, integration, work]', 'shard: [core, integration]', /expected independent native shards/],
      ['the job is renamed', 'name: macos (arm64, informational)', 'name: macos (arm64)', /name is not/],
      ['the allow-list is not read', 'list=tests/macos-ci-tests.txt', 'list=/dev/null', /does not read tests\/macos-ci-tests\.txt/],
      ['the Node step discovers its tests', 'list="$RUNNER_TEMP/macos-node-tests.txt"', 'list="$(find tests -name \'*.test.ts\')"',
        /discovers tests|does not read the list/],
      ['the Node step ignores the list', 'list="$RUNNER_TEMP/macos-node-tests.txt"', 'list=/dev/null', /does not read the list/],
      ['the Node step runs although the build failed', "        if: \"!cancelled() && steps.build.outcome == 'success'\"\n        timeout-minutes: 10\n        run: |\n          list=\"$RUNNER_TEMP/macos-node-tests.txt\"", "        if: '!cancelled()'\n        timeout-minutes: 10\n        run: |\n          list=\"$RUNNER_TEMP/macos-node-tests.txt\"",
        /Node tests step does not run on the expected shard and build outcome/],
      ['the native tests no longer run on the build outcome', "- name: Native tests (Dune aliases)\n        if: \"!cancelled() && steps.build.outcome == 'success'\"\n", '- name: Native tests (Dune aliases)\n',
        /Native tests step does not run on the expected shard and build outcome/],
      ['the build step loses its id', '        id: build\n', '', /no id: build/],
      ['an empty node list is tolerated', '[ -s "$list" ] || { echo "empty or absent list: $list" >&2; exit 1; }\n          npm ci', 'npm ci', /does not refuse an absent or empty list/],
      ['the entry pattern is loosened', "grep -Eq '^tests/[A-Za-z0-9._/-]+\\.ts$'", "grep -Eq '.*'", /not validated against the strict pattern/],
      ['the Node runner gets no -- before the paths', '--test-concurrency=4 -- "${files[@]}"', '--test-concurrency=4 "${files[@]}"', /-- before the paths/],
      ['a script runs with a bare bash', 'run: /bin/bash scripts/check-copyright.sh', 'run: bash scripts/check-copyright.sh', /bare bash/],
      ['a secret is used', 'persist-credentials: false', 'persist-credentials: false\n          token: ${{ secrets.MAC_TOKEN }}', /secret reference/],
    ];
    for (const [label, from, to, pattern] of mutations) {
      test(label, () => {
        const problems = wf(from, to);
        assert.ok(problems.some((problem) => pattern.test(problem)), `not reported:\n${problems.join('\n')}`);
      });
    }

    // Mutations of the workflow around the job.
    const around: [string, string, string, RegExp][] = [
      ['it runs on the merge queue', '  workflow_dispatch:\n', '  merge_group:\n    types: [checks_requested]\n  workflow_dispatch:\n', /no merge_group/],
      ['it shares the concurrency group of public-ci.yml', 'group: public-ci-macos-', 'group: public-ci-', /concurrency is not/],
      ['a push run is cancelled too', "cancel-in-progress: ${{ github.event_name == 'pull_request' }}", 'cancel-in-progress: true', /concurrency is not/],
      ['the workflow is renamed', 'name: public-ci-macos\n', 'name: public-ci\n', /workflow name is not public-ci-macos/],
      ['another job joins it', 'jobs:\n', `jobs:\n  lint:\n    runs-on: ubuntu-24.04\n    timeout-minutes: 5\n    steps:\n      - run: 'true'\n`,
        /holds the capacity and macos jobs alone/],
    ];
    for (const [label, from, to, pattern] of around) {
      test(label, () => {
        assert.ok(text.includes(from), `${from} not found`);
        const problems = checkWorkflow(text.replace(from, () => to), 'macos');
        assert.ok(problems.some((problem) => pattern.test(problem)), `not reported:\n${problems.join('\n')}`);
      });
    }

    test('it moves back into public-ci.yml', () => {
      const problems = checkWorkflow(`${publicText}${text.slice(text.indexOf('\n  macos:\n') + 1)}`, 'public');
      assert.ok(problems.some((problem) => /belongs in public-ci-macos\.yml/.test(problem)), problems.join('\n'));
      assert.ok(problems.some((problem) => /self-hosted runner outside the guarded/.test(problem)), problems.join('\n'));
      assert.ok(problems.some((problem) => /continue-on-error other than false/.test(problem)), problems.join('\n'));
    });

    test('a public-ci job takes a macOS runner', () => {
      const problems = checkWorkflow(publicText.replace('runs-on: ubuntu-24.04', 'runs-on: macos-15'), 'public');
      assert.ok(problems.some((problem) => /runner macos-15 is not ubuntu-24\.04/.test(problem)), problems.join('\n'));
    });

    test('a public-ci job ignores its failure', () => {
      const problems = checkWorkflow(publicText.replace('  leaks:\n    name: leak check (public rules)\n',
        '  leaks:\n    name: leak check (public rules)\n    continue-on-error: true\n'), 'public');
      assert.ok(problems.some((problem) => /continue-on-error other than false/.test(problem)), problems.join('\n'));
    });

    test('a public-ci job needs the macOS job', () => {
      const problems = checkWorkflow(publicText.replace('  leaks:\n    name: leak check (public rules)\n',
        '  leaks:\n    name: leak check (public rules)\n    needs: macos\n'), 'public');
      assert.ok(problems.some((problem) => /job leaks: needs the informational macOS job/.test(problem)), problems.join('\n'));
    });
  });

  test('the exception is the macos profile only: other profiles refuse a macOS runner and continue-on-error', () => {
    for (const profile of ['public', 'description', 'site', 'policy'] as const) {
      const problems = checkWorkflow(text, profile);
      assert.ok(problems.some((problem) => /self-hosted runner outside the guarded/.test(problem)), `${profile}: ${problems.join('\n')}`);
      assert.ok(problems.some((problem) => /continue-on-error other than false/.test(problem)), profile);
    }
  });

  describe('the allow-list tests/macos-ci-tests.txt', () => {
    // Same grammar as the job's read loop: `#` starts a comment, blanks are removed, empty lines skipped.
    const entries = fs.readFileSync(path.join(ROOT, MACOS_LIST_PATH), 'utf8').split('\n')
      .map((line) => line.replace(/#.*/, '').replace(/\s+/g, '')).filter((line) => line !== '');

    test('the three Node lists cover the allow-list exactly once', (t) => {
      const step = text.split('      - name: Read the macOS test list\n')[1]!.split('\n      #')[0]!;
      assert.ok(step.includes('NODE_TEST_SHARD: ${{ matrix.shard }}'));
      const script = step.split('        run: |\n')[1]!;
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'macos-node-list-'));
      t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
      const all = MACOS_SHARDS.flatMap(shard => {
        execFileSync('/bin/bash', ['-eo', 'pipefail', '-c', script], {
          cwd: ROOT, env: {...process.env, RUNNER_TEMP: dir, NODE_TEST_SHARD: shard},
        });
        const files = fs.readFileSync(path.join(dir, 'macos-node-tests.txt'), 'utf8').trim().split('\n');
        assert.equal(files.includes('tests/ocaml-environment.test.ts'), shard === 'core');
        if (shard === 'integration') assert.deepEqual(files, ['tests/install-macos-pair.test.ts']);
        if (shard === 'work') assert.deepEqual(files, ['tests/install-release.test.ts']);
        return files;
      });
      assert.deepEqual(all.sort(), [...entries].sort());
    });

    test('lists tests, each once, and every listed path exists', () => {
      assert.ok(entries.length >= 10, `only ${entries.length} entries`);
      assert.deepEqual(entries.filter((entry, index) => entries.indexOf(entry) !== index), [], 'duplicate entries');
      for (const entry of entries) assert.ok(fs.statSync(path.join(ROOT, entry)).isFile(), `${entry} does not exist`);
    });

    test('names Node tests of tests/ only, none of the browser ones', () => {
      for (const entry of entries) {
        assert.match(entry, /^tests\/[A-Za-z0-9._\/-]+\.test\.(?:ts|mjs|cjs)$/, `${entry} is not a Node test of tests/`);
        assert.doesNotMatch(entry, /browser/, `${entry} drives a browser`);
        // The job refuses anything else (public-ci-macos.yml, "Read the macOS test list").
        assert.match(entry, /^tests\/[A-Za-z0-9._/-]+\.ts$/);
        assert.doesNotMatch(entry, /\.\./);
      }
    });
  });
});
