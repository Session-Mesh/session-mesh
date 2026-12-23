// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Invariants of the public CI (.github/workflows/): GitHub-hosted runners, plus the extra queue runners
// through one guarded expression (merge queue and manual runs only, see below), no secret, a
// read-only token, third-party actions pinned by full commit SHA, `pull_request` and never
// `pull_request_target`, no ignored failure, container images pinned by digest, bounded jobs,
// and the leak check with the public rules only. The release workflow has its own profile and
// tests (tests/release-workflow.test.ts); the checks are in tests/public-ci-workflow-checks.ts.
// No YAML parser is available without a new dependency: the checker reads the text line by line,
// refuses every construct it does not resolve (see UNPARSED), and is shown to reject faults below.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {describe, test} from 'node:test';
import {blockOf, jobBlocks, parseLines, stepOf, usesOf} from './public-ci-workflow-lib.ts';
import {checkWorkflow, type Profile, QUEUE_RUNNERS_GUARD, TEST_RUNNERS_GUARD, TEST_RUNNERS_CAPACITY, nativeQueueRunsOn, ocamlQueueRunsOn, frontendQueueRunsOn, browserQueueRunsOn, leaksQueueRunsOn, summaryQueueRunsOn} from './public-ci-workflow-checks.ts';
import {gitleaksAvailable} from '../tools/leak-guard/gitleaks.ts';
import {partition} from '../.github/scripts/chromium-shards.ts';

const ROOT = path.resolve(import.meta.dirname, '..');

test('Node shards report skips, retain failures and finish with the isolated OpenCode case', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-files-'));
  const runner = path.join(ROOT, '.github/scripts/run-test-files.ts');
  const isolated = 'tests/web-front-session-opencode.test.ts';
  const env = {...process.env};
  delete env.NODE_TEST_CONTEXT;
  try {
    fs.mkdirSync(path.join(cwd, 'tests'));
    fs.writeFileSync(path.join(cwd, 'tests/skip.test.mjs'), "import {test} from 'node:test'; test.skip('browser');");
    fs.writeFileSync(path.join(cwd, 'tests/fail.test.cjs'), "throw new Error('fixture failure');");
    fs.writeFileSync(path.join(cwd, isolated), "import {test} from 'node:test'; test('alone', () => {});");
    const run = (...files: string[]) => spawnSync(process.execPath,
      ['--experimental-strip-types', runner, 'node', ...files], {cwd, env, encoding: 'utf8', timeout: 30_000});
    const skipped = run('tests/skip.test.mjs');
    assert.equal(skipped.status, 0, skipped.stderr);
    assert.match(skipped.stdout, /^# skipped 1$/m);
    const failed = run(isolated, 'tests/fail.test.cjs', 'tests/skip.test.mjs');
    assert.equal(failed.status, 1, failed.stderr);
    assert.match(failed.stdout, /fixture failure/);
    const events = failed.stderr.split('\n').filter(line => line.startsWith('node-file '))
      .map(line => JSON.parse(line.slice('node-file '.length)));
    assert.equal(events.length, 6);
    assert.deepEqual(events.slice(-2).map(({file, status}) => [file, status]), [[isolated, 'start'], [isolated, 'pass']]);
    assert.ok(events.some(event => event.file === 'tests/fail.test.cjs' && event.status === 'fail'));
  } finally { fs.rmSync(cwd, {force: true, recursive: true}); }
});

const WORKFLOWS = path.join(ROOT, '.github', 'workflows');
const PUBLIC_WORKFLOW = 'public-ci.yml';
// The informational macOS job, alone in its workflow: the `macos` profile, its own rules in
// tests/public-ci-workflow-macos.test.ts.
const MACOS_WORKFLOW = 'public-ci-macos.yml';
const DESCRIPTION_WORKFLOW = 'pr-description.yml';
// The site deployment: the `site` profile here, its own rules in tests/site-workflow.test.ts.
const SITE_WORKFLOW = 'site.yml';
// The site previews (the one `pull_request` workflow with a secret, a deploy key): the `preview` profile,
// its own rules in tests/site-preview-workflow.test.ts.
const PREVIEW_WORKFLOW = 'site-preview.yml';
const PREVIEW_CLEANUP_WORKFLOW = 'site-preview-cleanup.yml';
// The backport workflows (the `pull_request_target` workflows: the `backport` profile, tests/backport-workflow.test.ts,
// and the `register` profile, tests/backport-register-workflow.test.ts) and the branch policy checks (the `policy` profile, tests/branch-policy.test.ts).
const BACKPORT_WORKFLOW = 'backport.yml';
const REGISTER_WORKFLOW = 'backport-register.yml';
const POLICY_WORKFLOW = 'branch-policy.yml';
const HISTORICAL_WORKFLOW = 'historical-migrations.yml';
// The nightly pre-release: the `nightly` profile, its own rules in tests/nightly-workflow.test.ts.
const NIGHTLY_WORKFLOW = 'nightly.yml';
// The issue triage: the `triage` profile, its own rules in tests/issue-triage-workflow-checks.ts.
const TRIAGE_WORKFLOW = 'issue-triage.yml';
// Checked by tests/release-workflow.test.ts, with its own profile.
const RELEASE_WORKFLOW = 'release.yml';

function workflowFiles(): string[] {
  if (!fs.existsSync(WORKFLOWS)) return [];
  return fs.readdirSync(WORKFLOWS).filter((name) => /\.ya?ml$/.test(name)).sort();
}

const FAULTY = `name: faulty
on:
  pull_request_target:
  push:
permissions:
  contents: write
jobs:
  build:
    runs-on: [self-hosted, linux]
    permissions: write-all
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4.2.0 # a tag, not a SHA
      - run: echo "\${{ secrets.DEPLOY_KEY }}" "\${{ github.event.pull_request.title }}"
        env:
          MESH_LEAK_PRIVATE_RULES: /etc/rules.private.json
  other:
    runs-on: \${{ matrix.os }}
    timeout-minutes: 90
    permissions: {contents: read, pull-requests: write}
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1
`;

describe('public CI workflow checker', () => {
  test('rejects each faulty construct of a bad workflow', () => {
    const problems = checkWorkflow(FAULTY);
    const expected: [string, RegExp][] = [
      ['self-hosted runner', /line 9: self-hosted runner/],
      ['runner outside ubuntu-24.04', /runner \$\{\{ matrix\.os \}\} is not ubuntu-24\.04/],
      ['pull_request_target', /line 3: privileged trigger pull_request_target/],
      ['top-level write permission', /line 6: permission contents: write is not read-only/],
      ['write-all on a job', /permission \*: write-all is not read-only/],
      ['inline write permission', /permission pull-requests: write is not read-only/],
      ['action pinned by major tag', /actions\/checkout@v4 not pinned/],
      ['action pinned by full tag', /actions\/setup-node@v4\.2\.0 not pinned/],
      ['secret reference', /line 14: secret reference/],
      ['event text in an expression', /line 14: untrusted event data/],
      ['private leak rules', /private leak rules/],
      ['checkout keeping credentials', /checkout without persist-credentials: false/],
      ['missing timeout', /job build: no timeout-minutes/],
      ['excessive timeout', /job other: timeout-minutes 90/],
    ];
    for (const [label, pattern] of expected) {
      assert.ok(problems.some((problem) => pattern.test(problem)), `${label} not reported:\n${problems.join('\n')}`);
    }
  });

  const GOOD_HEAD = 'on:\n  pull_request:\npermissions:\n  contents: read\njobs:\n  a:\n    runs-on: ubuntu-24.04\n' +
    '    timeout-minutes: 5\n    steps:\n';
  // Constructs that a comment-stripping, dot-only reading let through, and constructs a YAML
  // parser would resolve (quotes, escapes, anchors), refused since no parser is available.
  const JOB_HEAD = GOOD_HEAD.slice(0, GOOD_HEAD.indexOf('    steps:\n'));
  const JOB_TAIL = '    steps:\n      - run: echo hi\n';
  const PINNED = `actions/checkout@${'a'.repeat(40)}`;
  const BACKSLASH = /line 10: unparsed YAML construct \(backslash outside a block scalar\)/;
  const bypasses: [string, string, RegExp][] = [
    ['event text after a # inside a run block (GitHub substitutes before bash)',
      GOOD_HEAD + '      - run: |\n          echo hello # ${{ github.event.pull_request.title }}\n', /line 11: untrusted event data/],
    ['event text after a quoted }} in the expression',
      GOOD_HEAD + '      - run: echo "${{ format(\'}}{0}\', github.event.pull_request.title) }}"\n', /line 10: untrusted event data/],
    ['an expression that never closes', GOOD_HEAD + '      - run: echo "${{ format(\'}}\', github.event.pull_request.title) "\n', /line 10: expression never closed/],
    ['event text read with brackets',
      GOOD_HEAD + '      - run: echo "${{ github.event[\'pull_request\'][\'title\'] }}"\n', /line 10: untrusted event data/],
    ['the whole secrets context serialised',
      GOOD_HEAD + '      - run: echo "${{ toJSON(secrets) }}"\n', /line 10: secret reference/],
    ['secrets in a condition',
      GOOD_HEAD + '      - run: echo hi\n        if: secrets != null\n', /line 11: secret reference/],
    ['an action in an inline mapping',
      GOOD_HEAD + '      - {uses: actions/setup-node@v4}\n', /line 10: action actions\/setup-node@v4 not pinned/],
    ['the whole github context serialised', GOOD_HEAD + '      - run: echo "${{ toJSON(github) }}"\n',
      /line 10: github context read whole or by a computed index/],
    ['the github context read by a computed index', GOOD_HEAD + '      - run: echo "${{ github[matrix.k] }}"\n',
      /line 10: github context read whole or by a computed index/],
    ['event text with an upper-case context name', GOOD_HEAD + '      - run: echo "${{ GITHUB.EVENT.pull_request.title }}"\n',
      /line 10: untrusted event data/],
    ['secrets with an upper-case context name', GOOD_HEAD + '      - run: echo "${{ Secrets.KEY }}"\n',
      /line 10: secret reference/],
    ['${{ written \\x24{{ in a double-quoted string',
      GOOD_HEAD + '      - name: "\\x24{{ github.event.pull_request.title }}"\n        run: echo hi\n',
      BACKSLASH],
    ['${{ written \\u0024{{ in a double-quoted string',
      GOOD_HEAD + '      - name: "\\u0024{{ github.event.pull_request.title }}"\n        run: echo hi\n',
      BACKSLASH],
    ['${{ split by an escaped line break in a double-quoted string',
      GOOD_HEAD + '      - name: "$\\\n          {{ github.event.pull_request.title }}"\n        run: echo hi\n',
      BACKSLASH],
    ['a quoted uses key', GOOD_HEAD + '      - "uses": actions/checkout@v4\n',
      /line 10: unparsed YAML construct \(quoted key\)/],
    ['a quoted permissions key', JOB_HEAD + '    "permissions": write-all\n' + JOB_TAIL,
      /line 9: unparsed YAML construct \(quoted key\)/],
    ['an escaped pull_request_target key',
      'on:\n  "pull_request\\x5Ftarget":\n' + GOOD_HEAD.slice('on:\n  pull_request:\n'.length) + '      - run: echo hi\n',
      /line 2: unparsed YAML construct/],
    ['an anchor and an alias', GOOD_HEAD + `      - &step {uses: ${PINNED}}\n      - *step\n`,
      /line 10: unparsed YAML construct \(anchor or alias\)/],
    ['persist-credentials outside with:', GOOD_HEAD + `      - uses: ${PINNED}\n        env:\n          persist-credentials: false\n`,
      /line 10: checkout without persist-credentials: false/],
    ['continue-on-error on a step', GOOD_HEAD + '      - run: echo hi\n        continue-on-error: true\n',
      /line 11: continue-on-error/],
    ['continue-on-error on a job', JOB_HEAD + '    continue-on-error: true\n' + JOB_TAIL, /line 9: continue-on-error/],
    ['a container image by tag', JOB_HEAD + '    container: node:24\n' + JOB_TAIL,
      /line 9: image node:24 not pinned by @sha256 digest/],
    ['a container image block by tag', JOB_HEAD + '    container:\n      image: node:24\n' + JOB_TAIL,
      /line 10: image node:24 not pinned by @sha256 digest/],
    ['a service image by tag', JOB_HEAD + '    services:\n      db:\n        image: postgres:17\n' + JOB_TAIL,
      /line 11: image postgres:17 not pinned by @sha256 digest/],
    ['a docker:// action by tag', GOOD_HEAD + '      - uses: docker://alpine:3.20\n',
      /line 10: image docker:\/\/alpine:3\.20 not pinned by @sha256 digest/],
    ['secrets in a folded condition', GOOD_HEAD + '      - run: echo hi\n        if: >-\n          secrets != null\n',
      /line 11: secret reference/],
    ['the token read with brackets', GOOD_HEAD + '      - run: echo "${{ github[\'token\'] }}"\n',
      /line 10: explicit token/],
    ['a docker run of an image by tag', GOOD_HEAD + '      - run: docker run --rm bash:3.2 bash -n install.sh\n',
      /line 10: docker command whose image is not a digest-pinned \*_IMAGE variable/],
    ['a docker pull by tag in a run block', GOOD_HEAD + '      - run: |\n          docker pull -q bash:3.2\n',
      /line 11: docker command whose image is not a digest-pinned \*_IMAGE variable/],
    ['an image variable by tag', GOOD_HEAD + '      - run: docker pull "$TOOL_IMAGE"\n        env:\n          TOOL_IMAGE: bash:3.2\n',
      /line 12: TOOL_IMAGE not pinned by @sha256 digest/],
  ];
  for (const [label, text, pattern] of bypasses) {
    test(`rejects ${label}`, () => {
      const problems = checkWorkflow(text);
      assert.ok(problems.some((problem) => pattern.test(problem)), `not reported:\n${problems.join('\n')}`);
    });
  }

  test('accepts event_name, a pinned inline action, digest-pinned images, continue-on-error: false', () => {
    const digest = `@sha256:${'c'.repeat(64)}`;
    const text = JOB_HEAD + `    container: node${digest}\n    services:\n      db:\n        image: postgres${digest}\n` +
      `    continue-on-error: false\n    steps:\n      - uses: docker://alpine${digest}\n` +
      `      - uses: ${PINNED}\n        with: {persist-credentials: false}\n` +
      `      - {uses: actions/setup-node@${'b'.repeat(40)}}\n      - run: echo "\${{ github.event_name }}"\n`;
    assert.deepEqual(checkWorkflow(text), []);
  });

  test('accepts docker commands through a digest-pinned image variable', () => {
    const text = GOOD_HEAD + `      - run: |\n          docker pull -q "$TOOL_IMAGE"\n          docker run --rm \\\n` +
      `            "\${TOOL_IMAGE}" true\n        env:\n          TOOL_IMAGE: bash:3.2@sha256:${'d'.repeat(64)}\n`;
    assert.deepEqual(checkWorkflow(text), []);
  });

  test('accepts a minimal conforming workflow', () => {
    const good = `on:\n  pull_request:\npermissions:\n  contents: read\njobs:\n  a:\n    runs-on: ubuntu-24.04\n` +
      `    timeout-minutes: 5\n    steps:\n      - uses: actions/checkout@${'a'.repeat(40)} # v1\n` +
      `        with:\n          persist-credentials: false\n`;
    assert.deepEqual(checkWorkflow(good), []);
  });
});

// The extra queue runners (docs/development.md, "Extra queue runners"): a `runs-on:` names them only through
// the guarded expression, which gives them a job on `merge_group` with the repository variable
// MESH_QUEUE_RUNNERS set to 'true', and on `workflow_dispatch` of a branch (not a tag) other than main and release/**
// with that variable or the input queue_runners. The jobs routed there are pinned: routing another one
// is a deliberate change.
export const QUEUE_ROUTED_JOBS = ['ocaml', 'frontend_parts', 'browser_parts', 'native', 'browser', 'frontend', 'leaks'];

// Evaluates a `${{ }}` runs-on expression of this form the way GitHub does: `&&` and `||` return an
// operand, a missing property is null, and `==`, `!=` and startsWith ignore the case of strings (the
// context's strings are lower-cased here; the expression's own literals are lower case already).
function evaluateRunsOn(value: string, context: {event: string; ref?: string; headRepo?: string; variable?: string; external?: string; input?: boolean; native?: string; ocaml?: string; leaks?: string; light?: string; lightSlots?: string; nativeSlots?: string; browserSlots?: string; refreshed?: string; slots?: string; internalReport?: string; externalReport?: string; shard?: number; previous?: 'scope' | 'native' | 'frontend_capacity' | 'light_capacity'}): unknown {
  const body = /^\$\{\{ (.*) \}\}$/.exec(value)?.[1];
  assert.ok(body, `not an expression: ${value}`);
  assert.doesNotMatch(body, /[;`]|=>|\bfunction\b/, 'unexpected syntax in the expression');
  const evaluate = new Function('github', 'vars', 'inputs', 'needs', 'matrix', 'fromJSON', 'startsWith', `return (${body});`);
  const startsWith = (text: unknown, prefix: unknown) => String(text ?? '').toLowerCase().startsWith(String(prefix ?? '').toLowerCase());
  const vars = {MESH_QUEUE_RUNNERS: context.variable?.toLowerCase(), MESH_EXTERNAL_RUNNERS: context.external?.toLowerCase(),
    MESH_QUEUE_CAPACITY: context.internalReport, MESH_EXTERNAL_CAPACITY: context.externalReport};
  const inputs = context.input === undefined ? {} : {queue_runners: context.input};
  const ref = (context.ref ?? 'refs/heads/feature').toLowerCase();
  const currentAttempt = '2';
  const attempt = (job: string) => context.previous === job ? '1' : currentAttempt;
  const needs = {scope: {outputs: {native_available: context.native, ocaml_available: context.ocaml, leaks_available: context.leaks, capacity_attempt: attempt('scope')}},
    native: {outputs: {frontend_slots: context.nativeSlots, browser_slots: context.browserSlots, capacity_attempt: attempt('native')}},
    frontend_capacity: {outputs: {browser_slots: context.refreshed, slots: context.slots, capacity_attempt: attempt('frontend_capacity')}},
    light_capacity: {outputs: {slots: context.lightSlots ?? (context.light === 'true' ? '1' : '0'), attempt: attempt('light_capacity')}}};
  const github = {event_name: context.event, ref, run_attempt: currentAttempt, repository: 'session-mesh/session-mesh',
    event: {pull_request: {head: {repo: {full_name: context.headRepo?.toLowerCase()}}}}};
  return evaluate(github, vars, inputs, needs, {shard: context.shard ?? 0}, JSON.parse, startsWith);
}

describe('the extra queue runners', () => {
  const head = 'on:\n  merge_group:\n  workflow_dispatch:\npermissions:\n  contents: read\njobs:\n';
  const job = (name: string, runsOn: string) => `${head}  ${name}:\n    runs-on: ${runsOn}\n    timeout-minutes: 5\n    steps:\n      - run: echo hi\n`;
  const summary = summaryQueueRunsOn();
  const browserSummary = summaryQueueRunsOn('browser');
  const native = nativeQueueRunsOn();
  const ocaml = ocamlQueueRunsOn();
  const frontend = frontendQueueRunsOn();
  const browser = browserQueueRunsOn();
  const leaks = leaksQueueRunsOn();
  const hosted = 'ubuntu-24.04';

  test('only the intended jobs may use their guarded queue expressions', () => {
    for (const [name, expression] of [['ocaml', ocaml], ['native', native], ['frontend_parts', frontend], ['browser_parts', browser], ['browser', browserSummary], ['frontend', summary], ['leaks', leaks]]) {
      assert.deepEqual(checkWorkflow(job(name, expression)), []);
      for (const other of ['scope', 'leaks', 'cla', name === 'browser_parts' ? 'frontend_parts' : 'browser_parts',
        name === 'native' ? 'frontend_parts' : 'native'].filter(other => other !== name)) {
        assert.match(checkWorkflow(job(other, expression)).join('\n'), /self-hosted runner outside the guarded/);
      }
      for (const profile of ['site', 'macos', 'description', 'policy', 'nightly'] as Profile[]) {
        assert.match(checkWorkflow(job(name, expression), profile).join('\n'), /self-hosted runner/);
      }
    }
  });

  test('ordinary pull requests from a repository branch can use available test runners', () => {
    const context = {event: 'pull_request', ocaml: "true", light: "true", native: 'true', nativeSlots: '2', shard: 2, browserSlots: '4'};
    for (const [headRepo, variable, enabled] of [
      ['Session-Mesh/session-mesh', 'true', true],
      ['Session-Mesh/session-mesh', 'false', false],
      ['fork/session-mesh', 'true', false],
      [undefined, 'true', false],
    ] as const) {
      const pr = {...context, headRepo, variable};
      assert.deepEqual(evaluateRunsOn(native, pr), enabled ? ['self-hosted', 'mesh-queue'] : hosted);
      assert.deepEqual(evaluateRunsOn(frontend, {...pr, shard: 0}), enabled ? ['self-hosted', 'mesh-queue-vm'] : hosted);
      assert.deepEqual(evaluateRunsOn(browser, pr), enabled ? ['self-hosted', 'mesh-queue-vm'] : hosted);
      assert.deepEqual(evaluateRunsOn(summary, pr), enabled ? ['self-hosted', 'mesh-queue-light'] : hosted);
      assert.deepEqual(evaluateRunsOn(ocaml, pr), enabled ? ['self-hosted', 'mesh-queue-ocaml'] : hosted);
    }
    const withoutRepositoryCheck = native.replace('github.event.pull_request.head.repo.full_name == github.repository && ', '');
    assert.match(checkWorkflow(job('native', withoutRepositoryCheck)).join('\n'), /self-hosted runner outside the guarded/);
  });

  test('fork PRs use only independently enabled external pools with current capacity', () => {
    const context = {event: 'pull_request', headRepo: 'fork/session-mesh', variable: 'true', native: 'true', nativeSlots: '2', browserSlots: '4', shard: 0};
    for (const expression of [native, frontend, browser]) assert.equal(evaluateRunsOn(expression, context), hosted);
    const external = {...context, external: 'true'};
    assert.deepEqual(evaluateRunsOn(native, external), ['self-hosted', 'Linux', 'X64', 'mesh-external-native']);
    for (const expression of [frontend, browser]) assert.deepEqual(evaluateRunsOn(expression, external), ['self-hosted', 'Linux', 'X64', 'mesh-external-vm']);
    for (const expression of [native, frontend, browser]) {
      assert.equal(evaluateRunsOn(expression, {...external, native: undefined, nativeSlots: undefined, browserSlots: undefined}), hosted);
      assert.equal(evaluateRunsOn(expression, {...external, headRepo: undefined}), hosted);
      assert.equal(evaluateRunsOn(expression, {...external, headRepo: 'session-mesh/session-mesh', variable: 'false'}), hosted);
    }
    assert.equal(evaluateRunsOn(TEST_RUNNERS_CAPACITY, {...external, internalReport: 'internal'}), '');
    assert.equal(evaluateRunsOn(TEST_RUNNERS_CAPACITY, {...external, internalReport: 'internal', externalReport: 'external'}), 'external');
    assert.equal(evaluateRunsOn(TEST_RUNNERS_CAPACITY, {...external, headRepo: 'session-mesh/session-mesh', internalReport: 'internal', externalReport: 'external'}), 'internal');
    assert.deepEqual(evaluateRunsOn(ocaml, {...external, ocaml: 'true'}), ['self-hosted', 'Linux', 'X64', 'mesh-external-ocaml']);
    assert.deepEqual(evaluateRunsOn(summary, {...external, light: 'true'}), ['self-hosted', 'Linux', 'X64', 'mesh-external-light']);
    for (const expression of [ocaml, summary]) {
      assert.equal(evaluateRunsOn(expression, {...external, ocaml: 'false', light: 'false'}), hosted);
      assert.equal(evaluateRunsOn(expression, {...external, external: 'false', ocaml: 'true', light: 'true'}), hosted);
    }
  });

  test('leak checks need dedicated capacity from the corresponding trust pool', () => {
    const internal = {event: 'pull_request', headRepo: 'session-mesh/session-mesh', variable: 'true', leaks: 'true'};
    assert.deepEqual(evaluateRunsOn(leaks, internal), ['self-hosted', 'Linux', 'X64', 'mesh-queue-leaks']);
    assert.equal(evaluateRunsOn(leaks, {...internal, leaks: 'false'}), hosted);
    assert.equal(evaluateRunsOn(leaks, {...internal, previous: 'scope'}), hosted);
    const external = {...internal, headRepo: 'fork/session-mesh', external: 'true'};
    assert.deepEqual(evaluateRunsOn(leaks, external), ['self-hosted', 'Linux', 'X64', 'mesh-external-leaks']);
    assert.equal(evaluateRunsOn(leaks, {...external, external: 'false'}), hosted);
  });

  test('only opted-in queue and feature-branch runs use available capacity', () => {
    const cases: [string, string | undefined, boolean | undefined, boolean][] = [
      ['merge_group', 'true', undefined, true],
      ['merge_group', 'TRUE', undefined, true],
      ['merge_group', undefined, undefined, false],
      ['merge_group', 'false', undefined, false],
      ['merge_group', 'yes', undefined, false],
      ['workflow_dispatch', 'true', false, true],
      ['workflow_dispatch', undefined, true, true],
      ['workflow_dispatch', 'false', true, true],
      ['workflow_dispatch', undefined, false, false],
      ['pull_request', 'true', true, false],
      ['pull_request_target', 'true', true, false],
      ['push', 'true', true, false],
      ['schedule', 'true', true, false],
    ];
    for (const [event, variable, input, enabled] of cases) {
      const context = {event, variable, input, native: 'true', ocaml: 'true', light: 'true', slots: '2', refreshed: '0'};
      assert.deepEqual(evaluateRunsOn(ocaml, context), enabled ? ['self-hosted', 'mesh-queue-ocaml'] : hosted, context.event);
      assert.deepEqual(evaluateRunsOn(native, context), enabled ? ['self-hosted', 'mesh-queue'] : hosted, context.event);
      assert.deepEqual(evaluateRunsOn(summary, context), enabled ? ['self-hosted', 'mesh-queue-light'] : hosted, context.event);
      assert.deepEqual(evaluateRunsOn(frontend, context), enabled && event !== 'merge_group' ? ['self-hosted', 'mesh-queue-vm'] : hosted, context.event);
      assert.deepEqual(evaluateRunsOn(browser, {...context, shard: 2, nativeSlots: '2', browserSlots: '1'}),
        enabled && event !== 'merge_group' ? ['self-hosted', 'mesh-queue-vm'] : hosted, context.event);
    }
    for (const ref of ['refs/heads/main', 'refs/heads/MAIN', 'refs/heads/release/latest', 'refs/tags/v1.0.0']) {
      const context = {event: 'workflow_dispatch', variable: 'true', input: true, ref, light: "true", ocaml: "true", native: 'true', slots: '2'};
      for (const expression of [native, ocaml, frontend, summary]) assert.equal(evaluateRunsOn(expression, context), hosted, ref);
      assert.equal(evaluateRunsOn(browser, {...context, shard: 2, browserSlots: '4'}), hosted, ref);
    }
  });

  test('uses available Chromium slots in order of expected shard duration', () => {
    const context = {event: 'workflow_dispatch', variable: 'true', shard: 2, nativeSlots: '2'};
    assert.equal(evaluateRunsOn(browser, context), hosted);
    assert.equal(evaluateRunsOn(browser, {...context, browserSlots: '0'}), hosted);
    assert.equal(evaluateRunsOn(browser, {...context, browserSlots: '4', previous: 'native'}), hosted);
    const capacity = {...context, slots: '2', refreshed: '1'};
    const vm = ['self-hosted', 'mesh-queue-vm'];
    assert.deepEqual(evaluateRunsOn(browser, capacity), vm);
    assert.deepEqual(evaluateRunsOn(browser, {...capacity, browserSlots: '0', previous: 'native'}), vm);
    assert.equal(evaluateRunsOn(browser, {...capacity, browserSlots: '0'}), hosted);
    assert.equal(evaluateRunsOn(browser, {...capacity, previous: 'frontend_capacity'}), hosted);
    assert.equal(evaluateRunsOn(browser, {...capacity, event: 'pull_request', headRepo: 'fork/session-mesh'}), hosted);
    for (let slots = 0; slots <= 4; slots++) {
      const selected = [2, 0, 3, 1].slice(0, slots);
      for (const shard of [0, 1, 2, 3]) {
        assert.deepEqual(evaluateRunsOn(browser, {...context, shard, browserSlots: String(slots)}),
          selected.includes(shard) ? ['self-hosted', 'mesh-queue-vm'] : hosted);
        assert.deepEqual(evaluateRunsOn(browser, {...context, event: 'merge_group', shard, browserSlots: String(slots)}),
          shard !== 2 && selected.includes(shard) ? vm : hosted);
      }
    }
  });

  test('uses GitHub when the pool has no capacity and sends at most one shard per available VM', () => {
    const context = {event: 'merge_group', variable: 'true'};
    assert.equal(evaluateRunsOn(native, context), hosted);
    assert.equal(evaluateRunsOn(native, {...context, native: 'false'}), hosted);
    for (const slots of [undefined, '0', '1', '2']) {
      for (const shard of [0, 1]) {
        assert.deepEqual(evaluateRunsOn(frontend, {...context, slots, refreshed: '0', shard}),
          hosted, `slots=${slots} shard=${shard}`);
      }
    }
  });

  test('reuses a fresh native report, including zero, before consulting the hosted capacity job', () => {
    const context = {event: 'workflow_dispatch', variable: 'true', slots: '2', refreshed: '0', browserSlots: '0'};
    assert.equal(evaluateRunsOn(frontend, {...context, nativeSlots: '0'}), hosted);
    assert.deepEqual(evaluateRunsOn(frontend, {...context, nativeSlots: '1'}), ['self-hosted', 'mesh-queue-vm']);
    assert.equal(evaluateRunsOn(frontend, {...context, nativeSlots: '1', shard: 1}), hosted);
    assert.deepEqual(evaluateRunsOn(frontend, {...context, nativeSlots: '0', previous: 'native'}), ['self-hosted', 'mesh-queue-vm']);
    assert.equal(evaluateRunsOn(frontend, {...context, previous: 'frontend_capacity'}), hosted);
    assert.equal(evaluateRunsOn(native, {...context, native: 'true', previous: 'scope'}), hosted);
  });

  test('queue frontend checks stay on GitHub even with a full native capacity report', () => {
    const context = {event: 'merge_group', variable: 'true', nativeSlots: '2', browserSlots: '4'};
    assert.equal(evaluateRunsOn(frontend, {...context, shard: 0}), hosted);
    assert.equal(evaluateRunsOn(frontend, {...context, shard: 1}), hosted);
  });

  test('both VM matrices use the same complete capacity snapshot', () => {
    const context = {event: 'workflow_dispatch', variable: 'true', nativeSlots: '1', slots: '2', refreshed: '4'};
    assert.deepEqual(evaluateRunsOn(frontend, {...context, shard: 1}), ['self-hosted', 'mesh-queue-vm']);
    assert.deepEqual(evaluateRunsOn(browser, {...context, shard: 1}), ['self-hosted', 'mesh-queue-vm']);
    assert.equal(evaluateRunsOn(frontend, {...context, shard: 0, previous: 'frontend_capacity'}), hosted);
    assert.equal(evaluateRunsOn(browser, {...context, shard: 2, previous: 'frontend_capacity'}), hosted);
  });

  test('rejects weaker event and availability guards and different labels', () => {
    for (const [name, expression, availability] of [
      ['ocaml', ocaml, "needs.scope.outputs.ocaml_available == 'true' && "],
      ['native', native, "needs.scope.outputs.native_available == 'true' && "],
      ['frontend_parts', frontend, "matrix.shard < fromJSON((needs.native.outputs.capacity_attempt == github.run_attempt && needs.native.outputs.frontend_slots && needs.native.outputs.browser_slots && needs.native.outputs.frontend_slots) || (needs.frontend_capacity.outputs.capacity_attempt == github.run_attempt && needs.frontend_capacity.outputs.slots && needs.frontend_capacity.outputs.browser_slots && needs.frontend_capacity.outputs.slots) || '0') && "],
      ['browser_parts', browser, "fromJSON('[1,3,0,2]')[matrix.shard] < fromJSON((needs.native.outputs.capacity_attempt == github.run_attempt && needs.native.outputs.frontend_slots && needs.native.outputs.browser_slots && needs.native.outputs.browser_slots) || (needs.frontend_capacity.outputs.capacity_attempt == github.run_attempt && needs.frontend_capacity.outputs.slots && needs.frontend_capacity.outputs.browser_slots && needs.frontend_capacity.outputs.browser_slots) || '0') && "],
    ]) {
      for (const altered of [
        "[self-hosted, mesh-queue]",
        expression.replace("github.event_name == 'merge_group'", "github.event_name == 'pull_request'"),
        expression.replace("github.event_name == 'merge_group'", "github.event_name == 'push'"),
        expression.replace('vars.MESH_QUEUE_RUNNERS', 'vars.OTHER_SWITCH'),
        expression.replace("github.ref != 'refs/heads/main' && ", ''),
        expression.replace("startsWith(github.ref, 'refs/heads/') && ", ''),
        expression.replace("!startsWith(github.ref, 'refs/heads/release/') && ", ''),
        expression.replace(availability, ''),
        expression.replace(/mesh-queue(?:-vm)?/, 'other-pool'),
        expression.replace('ubuntu-24.04', 'ubuntu-22.04'),
      ]) {
        assert.notEqual(altered, expression);
        assert.match(checkWorkflow(job(name, altered)).join('\n'), /self-hosted runner outside the guarded/);
      }
      const text = job(name, expression) + '        env:\n          LABEL: self-hosted\n';
      assert.ok(checkWorkflow(text).includes('self-hosted label outside runs-on'));
    }
  });

  const text = fs.readFileSync(path.join(WORKFLOWS, PUBLIC_WORKFLOW), 'utf8');
  const jobs = jobBlocks(parseLines(text));

  test('capacity helpers reject unguarded routing and keep classification on the PR path', () => {
    for (const name of ['scope', 'frontend_capacity']) {
      const altered = summary.replace("github.event_name == 'merge_group'", "github.event_name == 'pull_request'");
      assert.match(checkWorkflow(job(name, altered)).join('\n'), /self-hosted runner outside the guarded/);
    }
    const scope = jobs.find(item => item.name === 'scope')!.block;
    for (const key of ['Check out pull request merge commit', 'scope']) {
      const index = scope.findIndex(line => line.value === key);
      assert.ok(index >= 0);
      assert.ok(stepOf(scope, index).some(line => line.key === 'if' && line.value === "github.event_name == 'pull_request'"));
    }
  });

  test('light jobs fall back to hosted workers without a current idle runner', (t) => {
    const context = {event: 'merge_group', variable: 'true'};
    assert.equal(evaluateRunsOn(summary, context), hosted);
    assert.equal(evaluateRunsOn(summary, {...context, light: 'false'}), hosted);
    assert.equal(evaluateRunsOn(summary, {...context, light: 'true', previous: 'light_capacity'}), hosted);
    for (let slots = 0; slots <= 5; slots++) {
      assert.deepEqual(evaluateRunsOn(summary, {...context, lightSlots: String(slots)}), slots > 0 ? ['self-hosted', 'mesh-queue-light'] : hosted);
      for (const shard of [0, 1, 2, 3]) {
        assert.deepEqual(evaluateRunsOn(browserSummary, {...context, lightSlots: String(slots), shard}), shard + 1 < slots ? ['self-hosted', 'mesh-queue-light'] : hosted);
      }
    }
    if (spawnSync('jq', ['--version']).status !== 0) return t.skip('jq is unavailable');
    for (const [status, busy, expected] of [['online', false, true], ['online', true, false], ['offline', false, false]]) {
      const labels = ['self-hosted', 'mesh-queue-light'].map(name => ({name}));
      const result = spawnSync('bash', ['-c', 'gh() { cat; }; source scripts/ci-runner-capacity.sh owner/repo'], {
        cwd: ROOT, encoding: 'utf8', input: JSON.stringify([{runners: [{status, busy, labels}]}]),
      });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout).light_available, expected);
    }
  });

  test('light capacity is read after the test matrices with a fresh bounded slot count', (t) => {
    if (spawnSync('jq', ['--version']).status !== 0) return t.skip('jq is unavailable');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-light-capacity-'));
    t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
    const output = path.join(dir, 'output');
    const job = jobs.find((item) => item.name === 'light_capacity')!.block;
    assert.ok(job.some(line => line.key === 'needs' && line.value === '[frontend_parts, browser_parts]'));
    for (const name of ['frontend', 'browser']) assert.ok(jobs.find(item => item.name === name)!.block.some(line => line.key === 'needs' && line.value.includes('light_capacity')));
    const step = stepOf(job, job.findIndex(line => line.key === 'id' && line.value === 'capacity'));
    const run = blockOf(step, step.findIndex(line => line.key === 'run')).map(line => line.raw).join('\n');
    const time = Math.floor(Date.now() / 1000);
    for (const [report, expected] of [[{time, light_slots: 5}, 'slots=5\nattempt=2'],
      [{time, light_slots: 0, light_available: true}, 'slots=0\nattempt=2'],
      [{time, light_available: true}, 'slots=1\nattempt=2'], [{time, light_slots: 6}, 'slots=0\nattempt=2'],
      [{time: time - 95, light_slots: 5}, ''], [{time: time + 60, light_slots: 5}, ''], [null, '']] as const) {
      fs.writeFileSync(output, '');
      const result = spawnSync('bash', ['-c', run], {cwd: ROOT, encoding: 'utf8', env: {...process.env,
        CAPACITY: JSON.stringify(report), GITHUB_OUTPUT: output, GITHUB_RUN_ATTEMPT: '2'}});
      assert.equal(result.status, 0, result.stderr);
      assert.equal(fs.readFileSync(output, 'utf8').trim(), expected);
    }
  });

  test('OCaml requires its own current capacity and a disjoint pool', (t) => {
    const context = {event: 'merge_group', variable: 'true', native: 'true'};
    assert.equal(evaluateRunsOn(ocaml, context), hosted);
    assert.equal(evaluateRunsOn(ocaml, {...context, ocaml: 'true', previous: 'scope'}), hosted);
    if (spawnSync('jq', ['--version']).status !== 0) return t.skip('jq is unavailable');
    const runner = (pool: string[], busy = false, status = 'online') =>
      ({status, busy, labels: ['self-hosted', ...pool].map(name => ({name}))});
    const label = 'mesh-queue-ocaml';
    const available = (...runners: ReturnType<typeof runner>[]) => {
      const result = spawnSync('bash', ['-c', 'gh() { cat; }; source scripts/ci-runner-capacity.sh owner/repo'], {
        cwd: ROOT, encoding: 'utf8', input: JSON.stringify(runners.map(r => ({runners: [r]}))),
      });
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout).ocaml_available;
    };
    assert.equal(available(runner(['mesh-queue']), runner([label])), true);
    assert.equal(available(runner([label], true)), false);
    assert.equal(available(runner([label], false, 'offline')), false);
    assert.equal(available(runner(['mesh-queue'])), false);
    for (const other of ['mesh-queue', 'mesh-queue-vm', 'mesh-queue-light']) {
      assert.equal(available(runner([label]), runner([label, other], true)), false);
    }
  });

  test('capacity readers accept fresh reports and ignore stale or invalid input', (t) => {
    if (spawnSync('jq', ['--version']).status !== 0) return t.skip('jq is unavailable');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-ci-capacity-'));
    t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
    const output = path.join(dir, 'output');
    const now = Math.floor(Date.now() / 1000);
    const fresh = {time: now - 5, native_available: true, frontend_slots: 1};
    for (const [name, expected] of [['scope', 'ocaml_available=false\nnative_available=true\nleaks_available=false'], ['frontend_capacity', 'frontend_slots=1\nbrowser_available=false\nbrowser_slots=0']]) {
      const job = jobs.find((item) => item.name === name)!;
      const step = stepOf(job.block, job.block.findIndex((line) => line.key === 'id' && line.value === 'capacity'));
      const runIndex = step.findIndex((line) => line.key === 'run');
      const run = step[runIndex].value === '|' ? blockOf(step, runIndex).map((line) => line.raw).join('\n') :
        step[runIndex].value;
      for (const [report, result] of [
        [JSON.stringify(fresh), expected + '\nattempt=2'],
        [JSON.stringify({...fresh, browser_available: true}), expected + '\nattempt=2'],
        [JSON.stringify({...fresh, frontend_slots: 2, browser_available: true}),
          (name === 'scope' ? expected : 'frontend_slots=2\nbrowser_available=true\nbrowser_slots=1') + '\nattempt=2'],
        [JSON.stringify({...fresh, frontend_slots: 2, browser_slots: 4}),
          (name === 'scope' ? expected : 'frontend_slots=2\nbrowser_available=true\nbrowser_slots=4') + '\nattempt=2'],
        [JSON.stringify({...fresh, frontend_slots: 1, browser_slots: 4}), expected + '\nattempt=2'],
        [JSON.stringify({...fresh, frontend_slots: 2, browser_slots: 5}),
          (name === 'scope' ? expected : 'frontend_slots=2\nbrowser_available=false\nbrowser_slots=0') + '\nattempt=2'],
        [JSON.stringify({...fresh, time: now - 95}), ''],
        [JSON.stringify({...fresh, light_available: true}), expected.replace('light_available=false', 'light_available=true') + '\nattempt=2'],
        [JSON.stringify({...fresh, light_available: 'true'}), expected + '\nattempt=2'],
        [JSON.stringify({...fresh, ocaml_available: true}), expected.replace('ocaml_available=false', 'ocaml_available=true') + '\nattempt=2'],
        [JSON.stringify({...fresh, ocaml_available: 'true'}), expected + '\nattempt=2'],
        [JSON.stringify({...fresh, time: now - 95, ocaml_available: true}), ''],
        [JSON.stringify({...fresh, time: now + 60}), ''],
        [JSON.stringify({...fresh, native_available: 'true', frontend_slots: 9}), ''],
        [JSON.stringify(fresh) + '\n' + JSON.stringify(fresh), ''],
        ['invalid', ''],
        ['', ''],
      ]) {
        fs.writeFileSync(output, '');
        const executed = spawnSync('bash', ['-e', '-c', run], {
          env: {...process.env, CAPACITY: report, GITHUB_OUTPUT: output, GITHUB_RUN_ATTEMPT: '2'},
          cwd: ROOT,
          encoding: 'utf8',
        });
        assert.equal(executed.status, 0, executed.stderr);
        assert.equal(fs.readFileSync(output, 'utf8').trim(), result, name);
      }
    }
  });

  test('the publisher offers up to four Chromium slots after reserving two idle frontend VMs', (t) => {
    if (spawnSync('jq', ['--version']).status !== 0) return t.skip('jq is unavailable');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-ci-capacity-publisher-'));
    t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
    fs.writeFileSync(path.join(dir, 'gh'), '#!/bin/sh\nprintf "%s\\n" "$RUNNER_PAGES"\n', {mode: 0o755});
    const vm = {status: 'online', busy: false, labels: [{name: 'self-hosted'}, {name: 'mesh-queue-vm'}]};
    const native = {...vm, labels: [{name: 'self-hosted'}, {name: 'mesh-queue'}]};
    const dedicated = {...vm, labels: [{name: "self-hosted"}, {name: "mesh-queue-ocaml"}]};
    const mac = {...vm, labels: [{name: 'self-hosted'}, {name: 'mesh-queue-macos'}, {name: 'macOS'}, {name: 'ARM64'}]};
    for (const idleVms of [0, 1, 2, 3, 4, 5, 6, 7]) {
      const runners = [native, dedicated, ...Array(idleVms).fill(vm), {...vm, busy: true}, {...vm, status: 'offline'},
        mac, {...mac, busy: true}, {...mac, labels: mac.labels.filter(label => label.name !== 'ARM64')}];
      const result = spawnSync('bash', ['scripts/ci-runner-capacity.sh', 'org/repo'], {
        cwd: ROOT,
        env: {...process.env, PATH: `${dir}:${process.env.PATH}`, RUNNER_PAGES: JSON.stringify([{runners}])},
        encoding: 'utf8',
      });
      assert.equal(result.status, 0, result.stderr);
      const report = JSON.parse(result.stdout);
      assert.equal(report.native_available, true);
      assert.equal(report.frontend_slots, Math.min(idleVms, 2));
      assert.equal(report.browser_available, idleVms >= 3);
      assert.equal(report.browser_slots, Math.min(4, Math.max(0, idleVms - 2)));
      assert.equal(report.ocaml_available, true);
      assert.equal(report.macos_slots, 1);
      assert.equal(report.leaks_available, false);
    }

    const leak = {...vm, labels: [{name: 'self-hosted'}, {name: 'Linux'}, {name: 'X64'}, {name: 'mesh-queue-leaks'}]};
    const publish = (runners: typeof vm[]) => {
      const result = spawnSync('bash', ['scripts/ci-runner-capacity.sh', 'org/repo'], {
        cwd: ROOT,
        env: {...process.env, PATH: `${dir}:${process.env.PATH}`, RUNNER_PAGES: JSON.stringify([{runners}])},
        encoding: 'utf8',
      });
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout);
    };
    assert.equal(publish([native, leak]).leaks_available, true);
    assert.equal(publish([native, leak, {...leak, busy: true, labels: [...leak.labels, {name: 'mesh-queue-vm'}]}]).leaks_available, false);
    const conflicted = publish([native, vm, mac, leak, {...native, busy: true, labels: [...native.labels, {name: 'mesh-external-native'}]}]);
    assert.equal(conflicted.native_available, false);
    assert.equal(conflicted.frontend_slots, 0);
    assert.equal(conflicted.leaks_available, false);
    assert.equal(conflicted.macos_slots, 0);
  });

  test('the shared macOS host is available only when both services and the lock report are free', (t) => {
    if (spawnSync('jq', ['--version']).status !== 0) return t.skip('jq is unavailable');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-macos-peer-capacity-'));
    t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
    fs.writeFileSync(path.join(dir, 'gh'), `#!/bin/sh
case "$*" in
  *variables/MESH_MACOS_HOST_CAPACITY*) printf '%s\\n' "$LOCK_REPORT" ;;
  *repos/peer/repo/actions/runners*) printf '%s\\n' "$PEER_PAGES" ;;
  *) printf '%s\\n' "$RUNNER_PAGES" ;;
esac
`, {mode: 0o755});
    const mac = {name: 'local-mac', status: 'online', busy: false, labels:
      [{name: 'self-hosted'}, {name: 'mesh-queue-macos'}, {name: 'macOS'}, {name: 'ARM64'}]};
    const peer = {name: 'peer-mac', status: 'online', busy: false};
    const now = Math.floor(Date.now() / 1000);
    const lock = {runner: mac.name, time: now, available: true};
    const otherMac = {...mac, name: 'other-mac'};
    for (const [peers, report, expected] of [
      [[peer], lock, 1],
      [[{...peer, busy: true}], lock, 0],
      [[{...peer, status: 'offline'}], lock, 0],
      [[], lock, 0],
      [[peer], {...lock, available: false}, 0],
      [[peer], {...lock, time: now - 95}, 0],
      [[peer], null, 0],
    ] as const) {
      for (const additional of [[], [otherMac]]) {
        const result = spawnSync('bash', ['scripts/ci-runner-capacity.sh', 'org/repo'], {
          cwd: ROOT,
          env: {...process.env, PATH: `${dir}:${process.env.PATH}`, RUNNER_PAGES: JSON.stringify([{runners: [mac, ...additional]}]),
            PEER_PAGES: JSON.stringify([{runners: peers}]), LOCK_REPORT: JSON.stringify(report),
            MESH_QUEUE_MACOS_PEER_REPOSITORY: 'peer/repo', MESH_QUEUE_MACOS_PEER_RUNNER: peer.name,
            MESH_QUEUE_MACOS_SHARED_RUNNER: mac.name},
          encoding: 'utf8',
        });
        assert.equal(result.status, 0, result.stderr);
        assert.equal(JSON.parse(result.stdout).macos_slots, expected ? expected + additional.length : 0);
      }
    }
  });

  test('the native job reads frontend capacity and the hosted helper only fills in a missing result', () => {
    const nativeJob = jobs.find((job) => job.name === 'native')!.block;
    const hostedJob = jobs.find((job) => job.name === 'frontend_capacity')!.block;
    const input = 'bash .github/scripts/read-frontend-runner-capacity.sh';
    assert.ok(nativeJob.some((line) => line.key === 'run' && line.value === input));
    assert.ok(hostedJob.some((line) => line.key === 'run' && line.value === input));
    assert.ok(hostedJob.some((line) => line.key === 'browser_slots' && line.value === '${{ steps.capacity.outputs.browser_slots }}'));
    assert.ok(hostedJob.some((line) => line.key === 'if' &&
      line.value === `(needs.native.outputs.frontend_slots == '' || needs.native.outputs.browser_slots == '' || needs.native.outputs.capacity_attempt != github.run_attempt) && ${TEST_RUNNERS_GUARD}`));
  });

  for (const name of ['native', 'ocaml']) test(name + ' installs GPG before setup-ocaml verifies the opam download', () => {
    const native = jobs.find((job) => job.name === name)!.block;
    const setup = native.findIndex((line) => /uses: ocaml\/setup-ocaml@/.test(line.raw));
    assert.ok(setup > 0);
    assert.ok(native.slice(0, setup).some((line) => /bash \.github\/scripts\/apt-install\.sh\b.*\bgnupg\b/.test(line.raw)),
      'a minimal runner needs gpg even when the opam state is restored from cache');
  });

  test('public-ci.yml routes exactly the pinned jobs, each through the guarded expression', () => {
    const routed = jobs.filter((item) => item.block.some((line) => line.key === 'runs-on' && line.value !== 'ubuntu-24.04'));
    assert.deepEqual(routed.map((item) => item.name).sort(), [...QUEUE_ROUTED_JOBS].sort());
    for (const item of routed) {
      const value = item.block.find((line) => line.key === 'runs-on')!.value;
      assert.ok(value.includes(QUEUE_RUNNERS_GUARD), `${item.name}: ${value}`);
    }
    const runsOn = (name: string) => jobs.find((item) => item.name === name)!.block.find((line) => line.key === 'runs-on')!.value;
    assert.equal(runsOn('browser_parts'), browser);
    assert.equal(runsOn('frontend'), summary);
    assert.equal(runsOn('browser'), browserSummary);
    assert.equal(runsOn('scope'), 'ubuntu-24.04');
    assert.equal(runsOn('ocaml'), ocamlQueueRunsOn());
    assert.equal(runsOn('native'), nativeQueueRunsOn());
    assert.equal(runsOn('frontend_parts'), frontendQueueRunsOn());
  });

  // The extra queue runners appear in public-ci.yml alone: the checker's public profile also covers
  // other workflow files, which must not name them.
  test('only the three test workflows name the extra queue runners', () => {
    for (const name of workflowFiles().filter((file) => file !== PUBLIC_WORKFLOW && file !== 'public-ci-macos.yml' && file !== HISTORICAL_WORKFLOW)) {
      const other = fs.readFileSync(path.join(WORKFLOWS, name), 'utf8');
      assert.doesNotMatch(other, /mesh-queue|mesh-external|MESH_QUEUE_RUNNERS|MESH_EXTERNAL_RUNNERS|queue_runners/i, name);
    }
  });

  // The runners are unprivileged containers: no docker daemon, no AppArmor, no systemd.
  test('only the VM pool can receive jobs requiring Docker, AppArmor or systemd', () => {
    for (const item of jobs.filter((job) => QUEUE_ROUTED_JOBS.includes(job.name) && job.name !== 'frontend_parts')) {
      const body = item.block.filter((line) => !/^\s*#/.test(line.raw)).map((line) => line.raw).join('\n');
      assert.doesNotMatch(body, /\bdocker\s|apparmor|systemctl|\bservices:|\bcontainer:/, item.name);
    }
  });

  test('the queue_runners input is a boolean that defaults to false', () => {
    assert.match(text, /^ {2}workflow_dispatch:\n {4}inputs:\n {6}queue_runners:\n {8}description: .+\n {8}type: boolean\n {8}default: false\n/m);
  });
});

describe('the public CI as committed', () => {
  test('historical release download receives no token or secret', () => {
    const text = fs.readFileSync(path.join(WORKFLOWS, HISTORICAL_WORKFLOW), 'utf8');
    assert.deepEqual(checkWorkflow(text, 'historical'), []);
    assert.doesNotMatch(text, /github\.token|GITHUB_TOKEN|MESH_GITHUB_API_TOKEN|secrets\s*[.[]/);
    const cases = [
      text.replace('        run: node --experimental-strip-types tools/fetch-historical-releases.ts',
        '        env:\n          GITHUB_TOKEN: ${{ github.token }}\n        run: node --experimental-strip-types tools/fetch-historical-releases.ts'),
      text.replace('        run: node --experimental-strip-types tools/fetch-historical-releases.ts',
        '        env:\n          MESH_GITHUB_API_TOKEN: ${{ github.token }}\n        run: node --experimental-strip-types tools/fetch-historical-releases.ts'),
      text.replace('        run: node --experimental-strip-types tools/fetch-historical-releases.ts',
        '        env:\n          EXTRA: ${{ secrets.DEPLOY_KEY }}\n        run: node --experimental-strip-types tools/fetch-historical-releases.ts'),
    ];
    for (const [index, altered] of cases.entries()) {
      assert.notEqual(altered, text, `mutation ${index} must change the workflow`);
      assert.notDeepEqual(checkWorkflow(altered, 'historical'), [], `unsafe mutation ${index} was accepted`);
    }
  });
  test('xterm development runs Mesh tests separately from required checks', () => {
    const text = fs.readFileSync(path.join(WORKFLOWS, 'xterm-next.yml'), 'utf8');
    assert.match(text, /^on:\n  schedule:\n    - cron: '[^']+'\n  workflow_dispatch:\n\npermissions:/m);
    assert.ok(text.includes('@xterm/$name@beta'));
    assert.ok(text.includes('static/vendor/$name.min.js'));
    assert.ok(text.includes('static/vendor/xterm.css'));
    // test-node exports MESH_PTYHOST_CMD alone. Projects needs the explicit
    // native host to exercise terminal focus and scrollback across view changes.
    assert.ok(text.includes([
      '          native_bin=$(opam var bin)',
      '          export MESH_NATIVE_PTYHOST="$native_bin/mesh-ptyhost" MESH_REQUIRE_NATIVE_PROJECTS=1',
      '          scripts/test-local.sh test-node "${files[@]}" | tee "$report" || status=$?',
    ].join('\n')));
    assert.ok(text.includes('::warning::'));
  });

  test('only the public workflows exist (no private workflow left)', () => {
    assert.deepEqual(workflowFiles(), [REGISTER_WORKFLOW, BACKPORT_WORKFLOW, POLICY_WORKFLOW, HISTORICAL_WORKFLOW, TRIAGE_WORKFLOW, NIGHTLY_WORKFLOW, DESCRIPTION_WORKFLOW, MACOS_WORKFLOW, PUBLIC_WORKFLOW, RELEASE_WORKFLOW, PREVIEW_CLEANUP_WORKFLOW, PREVIEW_WORKFLOW, SITE_WORKFLOW, 'xterm-next.yml']);
  });

  for (const name of workflowFiles().filter((file) => file !== RELEASE_WORKFLOW)) {
    const profiles: Record<string, Profile> = {[DESCRIPTION_WORKFLOW]: 'description', [SITE_WORKFLOW]: 'site', [PREVIEW_WORKFLOW]: 'preview', [PREVIEW_CLEANUP_WORKFLOW]: 'preview-cleanup', [BACKPORT_WORKFLOW]: 'backport',
      [REGISTER_WORKFLOW]: 'register',
      [POLICY_WORKFLOW]: 'policy', [NIGHTLY_WORKFLOW]: 'nightly', [TRIAGE_WORKFLOW]: 'triage', [MACOS_WORKFLOW]: 'macos',
      [HISTORICAL_WORKFLOW]: 'historical'};
    const profile: Profile = profiles[name] ?? 'public';
    const text = fs.readFileSync(path.join(WORKFLOWS, name), 'utf8');

    test(`${name} satisfies every invariant`, () => {
      assert.deepEqual(checkWorkflow(text, profile), []);
    });

    if (name !== PUBLIC_WORKFLOW) continue;

    test(`${name} runs on push and pull_request, with a read-only token`, () => {
      const lines = parseLines(text);
      const onIndex = lines.findIndex((line) => line.indent === 0 && line.key === 'on');
      assert.ok(onIndex >= 0, 'no on: block');
      const triggers = blockOf(lines, onIndex).filter((line) => line.indent === 2).map((line) => line.key);
      assert.ok(triggers.includes('push') && triggers.includes('pull_request'), `triggers: ${triggers.join(', ')}`);
      assert.match(text, /^permissions:\n {2}contents: read\n/m);
    });

    // main and the maintenance branches are tested after every push (CONTRIBUTING.md, "Branches and versions").
    test(`${name} also runs on every push to a release/** branch`, () => {
      assert.match(text, /^ {2}push:\n(?: {4}#.*\n)* {4}branches: \[main, "release\/\*\*"\]\n/m);
    });

    test(`${name} gives the Node tests a bash 3.2 (MESH_BASH32), so the installer parse test runs`, () => {
      const frontend = jobBlocks(parseLines(text)).find((job) => job.name === 'frontend_parts');
      assert.ok(frontend, 'no frontend job');
      const raw = frontend.block.map((line) => line.raw);
      const exported = raw.findIndex((line) => line.includes('echo "MESH_BASH32=$wrapper" >> "$GITHUB_ENV"'));
      const nodeTests = raw.findIndex((line) => line.includes('- name: Node tests'));
      assert.ok(exported >= 0 && exported < nodeTests, `MESH_BASH32 at ${exported}, Node tests at ${nodeTests}`);
      assert.ok(raw.some((line) => line.includes('docker run --rm -v "$PWD:$PWD:ro" -w "$PWD" "$BASH32_IMAGE" bash "$@"')));
      assert.match(text, /^ {2}BASH32_IMAGE: bash:3\.2@sha256:[0-9a-f]{64}$/m);
      const image = text.match(/^  BASH32_IMAGE: (.+)$/m)![1];
      assert.equal(text.match(/^  BASH32_MIRROR_IMAGE: (.+)$/m)?.[1], 'mirror.gcr.io/library/' + image);
      const fallback = raw.findIndex(line => line.includes('if docker pull -q "$BASH32_MIRROR_IMAGE"; then'));
      assert.ok(fallback > 0 && fallback < exported);
      assert.equal(raw[fallback + 1].trim(), 'BASH32_IMAGE="$BASH32_MIRROR_IMAGE"');
      assert.equal(raw[fallback + 2].trim(), 'echo "BASH32_IMAGE=$BASH32_IMAGE" >> "$GITHUB_ENV"');
    });

    test(`${name} saves the opam state from main only, before the project build`, () => {
      const guard = "if: github.ref == 'refs/heads/main' && (github.event_name == 'push' || " +
        "github.event_name == 'workflow_dispatch') && steps.opam-cache.outputs.cache-hit != 'true'";
      const lines = parseLines(text);
      const save = lines.findIndex((line) => usesOf(line).some((action) => action.startsWith('actions/cache/save@')));
      const trim = lines.findIndex((line) => line.text.includes('opam clean'));
      const deps = lines.findIndex((line) => line.text.includes('--deps-only'));
      const build = lines.findIndex((line) => line.text.includes('bash scripts/bootstrap.sh') && !line.text.includes('--deps-only'));
      assert.ok(deps >= 0 && deps < trim && trim < save && save < build, `order: deps ${deps}, trim ${trim}, save ${save}, build ${build}`);
      for (const step of [trim, save]) {
        const conditions = stepOf(lines, step).filter((line) => line.key === 'if').map((line) => line.text.trim());
        assert.deepEqual(conditions, [guard]);
      }
    });

    // The demo compiler test (bubblewrap) finds what it needs in the job that runs it, set up before
    // it runs; no job sets up a Python for the Node tests.
    test(`${name} gives the Node tests a working bubblewrap and no Python`, () => {
      const runner = 'node --experimental-strip-types .github/scripts/run-test-files.ts node "${selected[@]}"';
      const job = jobBlocks(parseLines(text)).find((item) => item.block.some((line) => line.raw.includes(runner)));
      assert.ok(job, 'no job runs the Node test files');
      const body = job.block.map((line) => line.raw).join('\n');
      const at = (needle: string): number => body.indexOf(needle);
      const before = (needle: string, limit: string): void =>
        assert.ok(at(needle) >= 0 && at(needle) < at(limit), `${needle} missing before ${limit} in job ${job.name}`);
      for (const needle of ['actions/setup-python@', 'pip install', 'MESH_PYTHON']) {
        assert.ok(!text.includes(needle), `${needle} in public-ci.yml`);
      }
      for (const needle of ['bash .github/scripts/apt-install.sh bubblewrap apparmor-profiles',
        'apparmor_parser -r /etc/apparmor.d/bwrap-userns-restrict', '/usr/bin/bwrap --unshare-all']) {
        before(needle, 'npm test --prefix demo-compiler');
      }
    });

    test(`${name} runs the local suite and the leak check with public rules`, () => {
      for (const needle of ['scripts/bootstrap.sh', 'npm run check',
        'node --experimental-strip-types --test', 'tools/leak-guard/cli.ts worktree']) {
        assert.ok(text.includes(needle), `${needle} missing`);
      }
      assert.match(text, /^ {2}MESH_LEAK_PRIVATE_RULES: ""$/m);
    });

    // The Node tests that drive a Chromium skip themselves wherever there is none (the frontend
    // job). Every shard of the browser job has one: it runs its part of them, discovered by the
    // same grep this test applies, and fails rather than skips.
    test(`${name} runs every Node browser test in each Chromium shard, failing rather than skipping`, () => {
      const lines = parseLines(text);
      const at = lines.findIndex((line) => line.key === 'name' && line.value.startsWith('Node browser tests'));
      assert.ok(at >= 0, 'no Node browser tests step');
      const step = stepOf(lines, at);
      assert.deepEqual(step.filter((line) => line.key === 'if').map(line => line.value), [], 'the step runs on every shard');
      const body = step.map((line) => line.raw).join('\n');
      for (const needle of ['MESH_REQUIRE_BROWSER=1',
        "grep -lZE 'MESH_CHROMIUM|terminal-browser-lib' -- tests/*.test.ts", 'xargs -0 -r grep -LZ MESH_NATIVE_PTYHOST --',
        'LC_ALL=C sort -z', "mapfile -d '' -t candidates", 'set -o pipefail',
        'node --experimental-strip-types .github/scripts/run-test-files.ts chromium "${candidates[@]}"']) {
        assert.ok(body.includes(needle), `${needle} missing from the step`);
      }
      const runner = fs.readFileSync(path.join(ROOT, '.github/scripts/run-test-files.ts'), 'utf8');
      assert.ok(runner.includes('/^# skipped 0$/m') && runner.includes('/^# pass [1-9]\\d*$/m'));
      const tests = fs.readdirSync(path.join(ROOT, 'tests')).filter((file) => file.endsWith('.test.ts'));
      const source = (file: string): string => fs.readFileSync(path.join(ROOT, 'tests', file), 'utf8');
      const needsChromium = tests.filter((file) => /MESH_CHROMIUM|terminal-browser-lib/.test(source(file)));
      assert.ok(needsChromium.length >= 16, `only ${needsChromium.length} Chromium tests found: the discovery grep is broken`);
    });

    test(`${name} retains the required browser checks and partitions the browser tests exactly once`, () => {
      const jobs = jobBlocks(parseLines(text));
      const body = (name: string) => jobs.find(job => job.name === name)!.block.map(line => line.raw).join('\n');
      const parts = body('browser_parts'), gate = body('browser');
      assert.match(parts, /shard: \[0, 1, 2, 3\]/);
      assert.match(parts, /SHARDS: 4/);
      assert.doesNotMatch(parts, /matrix\.kind/);
      assert.match(gate, /name: browser tests \(Chromium, shard \$\{\{ matrix\.shard \}\} of 4\)/);
      assert.match(gate, /needs: \[scope, browser_parts, light_capacity\]/);
      assert.match(gate, /needs\.browser_parts\.result/);
      assert.match(gate, /\"\$PARTS_RESULT\" != success/);
      assert.match(gate, /if: \"!cancelled\(\)\"/);
      const guard = (gate + '\n').match(/run: \|\n((?:          .*\n)+)/)?.[1];
      assert.ok(guard, 'missing required-check guard');
      for (const [parts, expected] of [['success', 0], ['failure', 1], ['skipped', 1], ['cancelled', 1]]) {
        const result = spawnSync('bash', ['-c', guard], {env: {...process.env, GITHUB_EVENT_NAME: 'merge_group', DOCS_ONLY: 'true', PARTS_RESULT: String(parts)}});
        assert.equal(result.status, expected, `guard accepted ${parts}`);
      }
      for (const [event, docsOnly, parts, expected] of [
        ['pull_request', 'true', 'skipped', 0],
        ['pull_request', 'true', 'failure', 1],
        ['pull_request', '', 'skipped', 1],
        ['push', 'true', 'skipped', 1],
      ] as const) {
        const result = spawnSync('bash', ['-c', guard], {
          env: {...process.env, GITHUB_EVENT_NAME: event, DOCS_ONLY: docsOnly, PARTS_RESULT: parts},
        });
        assert.equal(result.status, expected, `${event}, docs=${docsOnly}: ${parts}`);
      }
      assert.match(parts, /needs: \[scope, native, frontend_capacity\]/);
      assert.match(parts, /needs\.native\.result/);
      assert.match(parts, /\"\$NATIVE_RESULT\" != success/);
      const files = fs.readdirSync(path.join(ROOT, 'tests')).filter(file => file.endsWith('.test.ts'));
      const read = (file: string) => fs.readFileSync(path.join(ROOT, 'tests', file), 'utf8');
      const candidates = files.filter(file => /MESH_CHROMIUM|terminal-browser-lib/.test(read(file)))
        .filter(file => !/MESH_NATIVE_PTYHOST/.test(read(file))).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
      const paths = candidates.map(file => 'tests/' + file);
      const plan = partition(paths, 4);
      const assigned = plan.flatMap(shard => shard.files);
      assert.ok(plan.every(shard => shard.files.length > 0));
      assert.deepEqual(assigned.sort(), [...paths].sort());
      assert.equal(new Set(assigned).size, paths.length);
      const loads = plan.map(shard => shard.weight);
      assert.ok(Math.max(...loads) <= 1.1 * Math.min(...loads), 'balance the estimated duration across shards');
    });

    test(`${name} partitions all Node files and gates the required check`, () => {
      const jobs = jobBlocks(parseLines(text));
      const body = (id: string) => jobs.find(job => job.name === id)!.block.map(line => line.raw).join('\n');
      const parts = body('frontend_parts'), gate = body('frontend');
      assert.match(parts, /shard: \[0, 1\]/);
      assert.match(parts, /fail-fast: false/);
      assert.match(parts, /i % 2 == shard/);
      assert.match(parts, /\$\{#selected\[@\]\} > 0/);
      assert.ok(parts.includes('node --experimental-strip-types .github/scripts/run-test-files.ts node "${selected[@]}"'));
      assert.match(gate, /name: frontend and Node tests/);
      assert.match(gate, /needs: \[scope, frontend_parts, light_capacity\]/);
      assert.match(gate, /if: "!cancelled\(\)"/);
      const guard = (gate + '\n').match(/run: \|\n((?:          .*\n)+)/)?.[1];
      assert.ok(guard);
      for (const [result, status] of [['success', 0], ['failure', 1], ['skipped', 1], ['cancelled', 1]]) {
        assert.equal(spawnSync('bash', ['-c', guard], {env: {...process.env, GITHUB_EVENT_NAME: 'merge_group', DOCS_ONLY: 'true', PARTS_RESULT: String(result)}}).status, status);
      }
      // Enumerate portably: this test is also run by the macOS job, whose
      // bash 3.2 has no mapfile and whose sort has no -z option.
      const discover = (dir: string): string[] => fs.readdirSync(path.join(ROOT, dir), {withFileTypes: true})
        .flatMap(entry => {
          const relative = `${dir}/${entry.name}`;
          if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : discover(relative);
          return entry.isFile() && /\.test\.(?:ts|mjs|cjs)$/.test(entry.name) ? [relative] : [];
        });
      const all = discover('tests').sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
      const shards = [0, 1].map(shard => all.filter((_, index) => index % 2 === shard));
      assert.ok(shards.every(shard => shard.length > 0));
      assert.deepEqual(shards.flat().sort(), all.sort());
      assert.equal(new Set(shards.flat()).size, all.length);
    });

    test(`${name} runs the native catalog ratchet in the job that builds the native host`, () => {
      const job = jobBlocks(parseLines(text)).find((item) => item.block.some((line) => line.raw.includes('bash scripts/bootstrap.sh\n') || line.raw.trim() === 'bash scripts/bootstrap.sh'));
      assert.ok(job, 'no job builds the native host');
      const body = job.block.map((line) => line.raw).join('\n');
      for (const needle of ['tests/project-native-catalog-ratchet.test.ts', 'MESH_REQUIRE_NATIVE_PROJECTS=1',
        'MESH_NATIVE_PTYHOST="$(opam var bin)/mesh-ptyhost"', "grep -qx '# skipped 0'"]) {
        assert.ok(body.includes(needle), `${needle} missing from job ${job.name}`);
      }
    });

    // mesh-history is built by the same bootstrap.sh: its protocol test must run against that build,
    // failing rather than skipping, after the build and in the same job.
    test(`${name} runs the History index protocol test against the built mesh-history, failing rather than skipping`, () => {
      const lines = parseLines(text);
      const job = jobBlocks(lines).find((item) => item.block.some((line) => line.raw.trim() === 'bash scripts/bootstrap.sh'));
      assert.ok(job, 'no job builds the native host');
      const body = job.block.map((line) => line.raw).join('\n');
      for (const needle of ['name: History index protocol', 'MESH_HISTORY_CMD="$(opam var bin)/mesh-history"', 'MESH_REQUIRE_NATIVE_HISTORY=1',
        'tests/history-db-protocol.test.ts', "grep -qx '# skipped 0'", "grep -Eqx '# pass [1-9][0-9]*'"]) {
        assert.ok(body.includes(needle), `${needle} missing from job ${job.name}`);
      }
      assert.ok(body.indexOf('bash scripts/bootstrap.sh') < body.indexOf('name: History index protocol'), 'the step runs after the build');
    });

    // The Projects tests (work-read and work-write behind the server) skip without the programs: the
    // native job hands them over, and the jobs that run those tests require them, failing rather than skipping.
    test(`${name} hands work-read and work-write to the frontend and browser jobs, failing rather than skipping`, () => {
      const jobs = jobBlocks(parseLines(text));
      const body = (jobName: string): string => {
        const job = jobs.find((item) => item.name === jobName);
        assert.ok(job, `no ${jobName} job`);
        return job.block.map((line) => line.raw).join('\n');
      };
      const native = body('native');
      for (const needle of ['native-host/work-read', 'native-host/work-write', 'name: mesh-work-programs-linux-x86_64',
        'key: native-programs-']) {
        assert.ok(native.includes(needle), `${needle} missing from the native job`);
      }
      for (const jobName of ['frontend_parts', 'browser_parts']) {
        const job = body(jobName);
        for (const needle of ['name: mesh-work-programs-linux-x86_64', 'MESH_WORK_READ_CMD=$RUNNER_TEMP/native-work/work-read',
          'MESH_WORK_WRITE_CMD=$RUNNER_TEMP/native-work/work-write', 'MESH_REQUIRE_WORK_READ=1']) {
          assert.ok(job.includes(needle), `${needle} missing from the ${jobName} job`);
        }
      }
    });

    // The account alias and update image tests skip without mesh-platform: it travels with the work programs,
    // and the test jobs require it. Cache compatibility is checked separately for the whole artifact set.
    test(`${name} hands mesh-platform to the frontend and browser jobs, failing rather than skipping`, () => {
      const jobs = jobBlocks(parseLines(text));
      const body = (jobName: string): string => {
        const job = jobs.find((item) => item.name === jobName);
        assert.ok(job, `no ${jobName} job`);
        return job.block.map((line) => line.raw).join('\n');
      };
      const native = body('native');
      for (const needle of ['cp -L ocaml/_build/install/default/bin/mesh-platform native-host/mesh-platform',
        'test -x native-host/mesh-platform', '            native-host/mesh-platform']) {
        assert.ok(native.includes(needle), `${needle} missing from the native job`);
      }
      for (const jobName of ['frontend_parts', 'browser_parts']) {
        const job = body(jobName);
        for (const needle of ['MESH_MESH_PLATFORM_CMD=$RUNNER_TEMP/native-work/mesh-platform', 'MESH_REQUIRE_MESH_PLATFORM=1',
          'MESH_REQUIRE_UPDATE_IMAGE=1']) {
          assert.ok(job.includes(needle), `${needle} missing from the ${jobName} job`);
        }
      }
    });

    // The profile and account settings tests need the native helper from the work programs artifact.
    test(`${name} hands mesh-profile to frontend and browser jobs, failing rather than skipping`, () => {
      const jobs = jobBlocks(parseLines(text));
      const body = (jobName: string): string => {
        const job = jobs.find((item) => item.name === jobName);
        assert.ok(job, `no ${jobName} job`);
        return job.block.map((line) => line.raw).join('\n');
      };
      const native = body('native');
      for (const needle of ['cp -L ocaml/_build/install/default/bin/mesh-profile native-host/mesh-profile',
        'test -x native-host/mesh-profile', '            native-host/mesh-profile']) {
        assert.ok(native.includes(needle), `${needle} missing from the native job`);
      }
      const frontend = body('frontend_parts');
      for (const needle of ['"$RUNNER_TEMP/native-work/mesh-profile"', 'MESH_PROFILE_CMD=$RUNNER_TEMP/native-work/mesh-profile',
        'MESH_REQUIRE_MESH_PROFILE=1']) {
        assert.ok(frontend.includes(needle), `${needle} missing from the frontend job`);
      }
    });
    test(`${name} supplies the native conversation registry to every server test job`, () => {
      const jobs = jobBlocks(parseLines(text));
      const body = (jobName: string): string => {
        const job = jobs.find((item) => item.name === jobName);
        assert.ok(job, `no ${jobName} job`);
        return job.block.map((line) => line.raw).join('\n');
      };
      const native = body('native');
      for (const needle of ['cp -L ocaml/_build/install/default/bin/mesh-history native-host/mesh-history',
        'test -x native-host/mesh-history', '            native-host/mesh-history', 'key: native-programs-v5-']) {
        assert.ok(native.includes(needle), `${needle} missing from the native job`);
      }
      for (const jobName of ['frontend_parts', 'browser_parts']) {
        const job = body(jobName);
        assert.ok(job.includes('"$RUNNER_TEMP/native-host/mesh-history"'), `mesh-history not made executable in ${jobName}`);
        assert.ok(job.includes('MESH_MESH_HISTORY_CMD=$RUNNER_TEMP/native-host/mesh-history'), `mesh-history not selected in ${jobName}`);
      }
    });
    test(`${name} requires the real account helper for the running-app browser tests`, () => {
      const browser = jobBlocks(parseLines(text)).find(item => item.name === 'browser_parts');
      assert.ok(browser);
      const body = browser.block.map(line => line.raw).join('\n');
      for (const needle of ['"$RUNNER_TEMP/native-work/mesh-profile"',
        'MESH_PROFILE_CMD=$RUNNER_TEMP/native-work/mesh-profile', 'MESH_REQUIRE_MESH_PROFILE=1',
        'MESH_BACKEND_ACCOUNT_HELPER=$RUNNER_TEMP/native-work/mesh-profile', 'MESH_REQUIRE_BACKEND_ACCOUNT_APP=1']) {
        assert.ok(body.includes(needle), `${needle} missing from browser helper staging`);
      }
    });

    test(`${name} partitions the native cache and synthetic browser artifact by their contents`, () => {
      const jobs = jobBlocks(parseLines(text));
      const native = jobs.find(job => job.name === 'native')!.block;
      const cache = native.findIndex(line => line.key === 'name' && line.value === 'Restore the built host');
      assert.ok(cache >= 0);
      const restore = blockOf(native, cache);
      assert.equal(restore.find(line => line.key === 'path')?.value, 'native-host');
      assert.ok(!restore.some(line => line.key === 'restore-keys'), 'no fallback to a bundle without the fixture');
      const key = restore.find(line => line.key === 'key')?.value ?? '';
      assert.match(key, /^native-programs-v5-\$\{\{ runner\.os \}\}-\$\{\{ runner\.arch \}\}/);
      assert.match(key, /hashFiles\('ocaml\/\*\*', '!ocaml\/test\/\*\*', 'ocaml\/test\/provision_runner\/\*\*', '!ocaml\/_build\/\*\*'/);
      const raw = (job: string) => jobs.find(item => item.name === job)!.block.map(line => line.raw).join('\n');
      const artifact = 'mesh-managed-profile-test-linux-x86_64';
      assert.match(raw('native'), new RegExp(`name: ${artifact}\\s+path: native-host/mesh-profile-fixture\\s+if-no-files-found: error`));
      assert.match(raw('browser_parts'), new RegExp(`name: ${artifact}\\s+path: \\$\\{\\{ runner.temp \\}\\}/native-test`));
      assert.ok(raw('browser_parts').includes('MESH_REQUIRE_MANAGED_PROFILE=1'));
      assert.ok(!raw('frontend_parts').includes(artifact));
      const ordinary = /name: mesh-work-programs-linux-x86_64\s+path: \|\s*\n([\s\S]*?)\n\s*if-no-files-found:/.exec(raw('native'));
      assert.ok(ordinary, 'ordinary work-program artifact must have explicit multiline paths');
      assert.deepEqual(ordinary[1]!.trim().split('\n').map(line => line.trim()),
        ['native-host/work-read', 'native-host/work-write', 'native-host/mesh-platform', 'native-host/mesh-profile']);
    });

    test(`${name} supplies mesh-open to the Node tests`, () => {
      const jobs = jobBlocks(parseLines(text));
      const body = (job: string) => jobs.find(item => item.name === job)!.block.map(line => line.raw).join('\n');
      for (const needle of ['cp -L ocaml/_build/install/default/bin/mesh-open native-host/mesh-open',
        'test -x native-host/mesh-open', 'name: mesh-open-linux-x86_64', 'path: native-host/mesh-open']) {
        assert.ok(body('native').includes(needle), `${needle} missing from the native job`);
      }
      for (const needle of ['name: mesh-open-linux-x86_64', 'MESH_OPEN_CMD=$RUNNER_TEMP/native-open/mesh-open']) {
        assert.ok(body('frontend_parts').includes(needle), `${needle} missing from the frontend job`);
      }
    });

    // The native test probes of tests/native-probes.txt (docs/development.md, "Native test probes"): the
    // native job builds the list with scripts/native-probes.sh, caches the probes with the other programs
    // under a key that covers the list and the script, checks them and uploads them with the copy of the
    // list; the Node jobs download them and set every listed variable, failing on a missing probe.
    test(`${name} builds the native test probes and hands them to the Node jobs, failing rather than skipping`, () => {
      const jobs = jobBlocks(parseLines(text));
      const body = (job: string) => jobs.find(item => item.name === job)!.block.map(line => line.raw).join('\n');
      const native = body('native');
      const build = 'bash scripts/native-probes.sh build native-host/probes opam exec -- dune';
      const check = 'bash scripts/native-probes.sh env "$PWD/native-host/probes" > "$RUNNER_TEMP/native-probes.env"';
      for (const needle of [build, check, 'ldd "$probe"']) {
        assert.ok(native.includes(needle), `${needle} missing from the native job`);
      }
      assert.ok(native.indexOf(build) < native.indexOf('name: Save the built host'), 'probes built before the cache is saved');
      assert.match(native, /name: mesh-native-probes-linux-x86_64\s+path: native-host\/probes\/\s+if-no-files-found: error/);
      const block = jobs.find(job => job.name === 'native')!.block;
      const restore = blockOf(block, block.findIndex(line => line.key === 'name' && line.value === 'Restore the built host'));
      const key = restore.find(line => line.key === 'key')?.value ?? '';
      assert.ok(key.includes("'scripts/native-probes.sh', 'tests/native-probes.txt'"), `cache key ignores the probe list: ${key}`);
      for (const [job, step] of [['frontend_parts', 'Node tests'], ['browser_parts', 'Node browser tests']]) {
        const consumer = body(job);
        assert.match(consumer, /name: mesh-native-probes-linux-x86_64\s+path: \$\{\{ runner\.temp \}\}\/native-probes/);
        const exported = 'bash scripts/native-probes.sh env "$RUNNER_TEMP/native-probes" > "$RUNNER_TEMP/native-probes.env"';
        assert.ok(consumer.includes(exported), `${job} does not export the probes`);
        assert.ok(consumer.includes('cat "$RUNNER_TEMP/native-probes.env" >> "$GITHUB_ENV"'));
        assert.ok(consumer.indexOf(exported) < consumer.indexOf(`name: ${step}`), `probes exported before ${step}`);
      }
    });
  }
});

describe('the PR description workflow', () => {
  const text = fs.readFileSync(path.join(WORKFLOWS, DESCRIPTION_WORKFLOW), 'utf8');
  const jobs = jobBlocks(parseLines(text)).map((item) => item.block.map((line) => line.raw).join('\n'));

  test('the body expression is allowed on the BODY line of this workflow only', () => {
    assert.ok(checkWorkflow(text).some((problem) => /untrusted event data/.test(problem)), 'strict mode refuses it');
    const elsewhere = text + '      - run: echo "${{ github.event.pull_request.body }}"\n';
    assert.ok(checkWorkflow(elsewhere, 'description').some((problem) => /untrusted event data/.test(problem)));
    const title = text.replace('github.event.pull_request.body', 'github.event.pull_request.title');
    assert.ok(checkWorkflow(title, 'description').some((problem) => /untrusted event data/.test(problem)));
  });

  test('triggers on pull_request and the merge queue only, with the four types and a read-only token', () => {
    assert.match(text, /^on:\n {2}pull_request:\n {4}types: \[opened, edited, reopened, synchronize\]\n(?: {2}#.*\n)* {2}merge_group:\n {4}types: \[checks_requested\]\n/m);
    assert.match(text, /^permissions:\n {2}contents: read\n/m);
    assert.doesNotMatch(text.replace(/^\s*#.*$/gm, ''), /pull_request_target|workflow_run|pull-requests|issues:/);
  });

  test('has one job with the exact check name', () => {
    assert.equal(jobs.length, 1);
    assert.match(jobs[0], /^ {4}name: PR description \(no personal details\)$/m);
  });

  test('hands the body over in the environment and writes it with printf, never in script text', () => {
    const body = jobs[0];
    assert.match(body, /^ {10}BODY: \$\{\{ github\.event\.pull_request\.body \}\}$/m);
    assert.ok(body.includes('printf \'%s\' "$BODY" > "$RUNNER_TEMP/pr-body.md"'));
    assert.doesNotMatch(body.split(/^ {8}run: \|\n/m).slice(-1)[0], /\$\{\{/);
    assert.ok(body.includes('cli.ts pr-body "$RUNNER_TEMP/pr-body.md"'));
    assert.doesNotMatch(body, /--private/);
  });

  // Warning mode is explicit: the step captures the tool status, exits 0 on findings (status 1) and
  // fails on a tool error (status 2 or more, secrets not checked, status 1 without a finding line),
  // instead of hiding a failure with continue-on-error.
  test('warning mode is explicit: status captured, findings exit 0, tool errors fail, no continue-on-error', () => {
    const body = jobs[0];
    assert.doesNotMatch(body, /continue-on-error/);
    for (const needle of ['warn_only=true', '|| status=$?', 'cat "$RUNNER_TEMP/report.txt"',
      'if [[ "$status" -ne 0 && "$status" -ne 1 ]]; then', 'exit "$status"', "grep -q 'secrets were NOT checked'",
      "if ! grep -q '^<pr-body>'",
      '::warning title=PR description::', '>> "$GITHUB_STEP_SUMMARY"', '.github/pull_request_template.md',
      'if [[ "$warn_only" == true ]]; then']) assert.ok(body.includes(needle), `${needle} missing`);
  });

  // Runs the step script with `node` replaced by `node` (default: this Node) and extra environment.
  function withStep(check: (run: (bodyText: string, node?: string, env?: NodeJS.ProcessEnv) =>
    {status: number | null; out: string; summary: string}, dir: string) => void): void {
    const body = jobs[0];
    const script = body.slice(body.indexOf('          warn_only=true')).replace(/^ {10}/gm, '');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-desc-'));
    try {
      check((bodyText, node = process.execPath, env = {}) => {
        const summary = path.join(dir, 'summary.md');
        fs.writeFileSync(summary, '');
        const bin = path.join(dir, 'fakebin');
        fs.rmSync(bin, {recursive: true, force: true});
        fs.mkdirSync(bin);
        fs.symlinkSync(node, path.join(bin, 'node'));
        const result = spawnSync('bash', ['-eo', 'pipefail', '-c', script], {cwd: ROOT, encoding: 'utf8',
          env: {...process.env, PATH: `${bin}:${process.env.PATH}`, BODY: bodyText, RUNNER_TEMP: dir,
            GITHUB_STEP_SUMMARY: summary, MESH_LEAK_PRIVATE_RULES: '', ...env}});
        return {status: result.status, out: result.stdout, summary: fs.readFileSync(summary, 'utf8')};
      }, dir);
    } finally {
      fs.rmSync(dir, {recursive: true, force: true});
    }
  }

  test('the step script behaves: clean and empty pass, a finding warns with exit 0, a tool failure fails',
    {skip: gitleaksAvailable() ? false : 'gitleaks is not installed'}, () => {
      withStep((run, dir) => {
        assert.equal(run('').status, 0);
        const clean = run('## What\n\nA clean description.');
        assert.equal(clean.status, 0, clean.out);
        assert.match(clean.out, /^leak-guard pr-body: 0 finding\(s\)$/m, 'the report is printed');
        const leaky = run('## What\n\nSee /ho' + 'me/zed/projects');
        assert.equal(leaky.status, 0, leaky.out);
        assert.match(leaky.out, /^leak-guard pr-body: 1 finding\(s\)$/m, 'the report is printed');
        assert.match(leaky.out, /^::warning title=PR description::<pr-body>:3 /m);
        assert.match(leaky.summary, /pull_request_template\.md/);
        const broken = path.join(dir, 'broken-node');
        fs.writeFileSync(broken, '#!/bin/sh\nexit 2\n', {mode: 0o755});
        assert.equal(run('text', broken).status, 2);
      });
    });

  test('the step script fails when secrets were not checked, or on exit 1 without a finding line', () => {
    withStep((run, dir) => {
      for (const bodyText of ['## What\n\nA clean description.', '## What\n\nSee /ho' + 'me/zed/projects']) {
        const unchecked = run(bodyText, process.execPath, {MESH_LEAK_GITLEAKS: path.join(dir, 'no-gitleaks')});
        assert.equal(unchecked.status, 2, unchecked.out);
        assert.match(unchecked.out, /^warning: gitleaks not found .*: secrets were NOT checked$/m, 'the report is printed');
        assert.match(unchecked.out, /could not check secrets: tool failure/);
      }
      const silent = path.join(dir, 'silent-node');
      fs.writeFileSync(silent, '#!/bin/sh\necho "leak-guard pr-body: 1 finding(s)"\nexit 1\n', {mode: 0o755});
      const noFinding = run('text', silent);
      assert.equal(noFinding.status, 2, noFinding.out);
      assert.match(noFinding.out, /exited 1 without any finding line: tool failure/);
      assert.doesNotMatch(noFinding.out, /::warning/);
    });
  });
});
