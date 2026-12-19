// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Invariant checks of the workflows in .github/workflows/, shared by tests/public-ci-workflow.test.ts
// and tests/release-workflow.test.ts. No YAML parser is available without a new dependency: the checks
// read the text line by line and refuse every construct they do not resolve (see UNPARSED).
// The profiles include `public` (public-ci.yml: one hosted runner, plus the extra queue runners through
// the one guarded expression of checkRunners, read-only token, 15-minute jobs, docker
// commands through digest-pinned *_IMAGE variables, no macOS job), `macos` (public-ci-macos.yml: the
// public rules with one exception, the informational macOS job of tests/public-ci-macos-checks.ts),
// `description` (the public rules plus the one allowed use of the pull request body), `site` (site.yml: the public rules, except that the
// `deploy` job alone may hold `pages: write` and `id-token: write`; one approved issuer secret), `preview` (site-preview.yml:
// the shared rules, read-only tokens, and the one deploy key of tests/site-preview-workflow-checks.ts),
// `preview-cleanup` (site-preview-cleanup.yml: the same checks, other triggers and jobs) and
// `release` (release.yml: the shared rules plus the checks of tests/release-workflow-checks.ts).
import {blockOf, commandAt, expressions, githubProperties, jobBlocks, type Line, MAX_TIMEOUT_MINUTES, parseLines, permissionValues, stepOf, timeoutProblems,
  usesOf} from './public-ci-workflow-lib.ts';
import {allowedContinueOnError, checkMacosWorkflow, checkNoMacosJob, MACOS_TEST_RUNNERS_CAPACITY, MACOS_TEST_RUNNERS_GUARD, MACOS_RUNNER, macosQueueRunsOn, runnerFor, timeoutCap} from './public-ci-macos-checks.ts';
import {EXTERNAL_TEST_RUNNERS_GUARD, HISTORICAL_CAPACITY, HISTORICAL_RUNNERS_GUARD, historicalQueueRunsOn} from './ci-runner-pools.ts';
import {BACKPORT_CHECKS, checkBackportEvent, checkBackportPermissions, checkBackportSecrets, checkBackportTriggers} from './backport-workflow-checks.ts';
import {checkRegisterEvent, checkRegisterPermissions, checkRegisterSecrets, checkRegisterTriggers, REGISTER_CHECKS} from './backport-register-workflow-checks.ts';
import {checkCleanupTriggers, checkPreviewActions, checkPreviewEvent, checkPreviewSecrets, checkPreviewTriggers, CLEANUP_CHECKS, PREVIEW_CHECKS} from './site-preview-workflow-checks.ts';
import {checkTriageEvent, checkTriagePermissions, checkTriageSecrets, checkTriageTriggers, TRIAGE_CHECKS} from './issue-triage-workflow-checks.ts';
import {checkReleasePermissions, checkReleaseRunners, checkReleaseTimeouts, RELEASE_CHECKS, releaseTokenLines} from './release-workflow-checks.ts';
import {checkNightlyPermissions, checkNightlyTriggers, NIGHTLY_CHECKS, nightlyTokenLines} from './nightly-workflow-checks.ts';

export type Profile = 'public' | 'macos' | 'description' | 'release' | 'site' | 'preview' | 'preview-cleanup' | 'policy' | 'backport' | 'register' | 'nightly' | 'triage' | 'historical';

// The one place where untrusted event text may enter an expression: the description workflow hands
// the pull request body to its script through an environment variable.
// The merge queue's commit ids, which the cla job and branch-policy read from the event into an environment
// variable: allowed in the public and policy profiles only.
export const QUEUE_ENV_LINE = /^\s+QUEUE_(?:BASE|HEAD)_SHA: \$\{\{ github\.event\.merge_group\.(?:base|head)_sha \}\}\s*$/;
export const BODY_ENV_LINE = /^\s+BODY: \$\{\{ github\.event\.pull_request\.body \}\}\s*$/;
export const RUNNER = 'ubuntu-24.04';

const UNPARSED: [RegExp, string, 'raw' | 'text'][] = [
  [/\\/, 'backslash outside a block scalar', 'raw'],
  [/(?:^|[\s{,[-])(['"])[^'"]*\1\s*:(?:\s|$)/, 'quoted key', 'text'],
  [/(?:^|[\s[{,:-])[&*][\w-]+/, 'anchor or alias', 'text'],
  [/(?:^|[\s{,])<<\s*:/, 'merge key', 'text'],
  [/(?:^|[:[{,-])\s*!/, 'tag', 'text'],
  [/^\s*(?:-\s+)?\?(?:\s|$)/, 'complex key', 'text'],
  [/^(?:---|\.\.\.)(?:\s|$)/, 'document marker', 'text'],
];

// Constructs a YAML parser would resolve and this line reader does not: refused outright.
function checkUnparsed(lines: Line[]): string[] {
  return lines.filter((line) => !line.inBlock).flatMap((line) => UNPARSED.filter(([pattern, , field]) => pattern.test(line[field]))
    .map(([, label]) => `line ${line.number}: unparsed YAML construct (${label})`));
}

// A failing step or job never passes as green.
function checkContinueOnError(lines: Line[], allowed: Set<Line> = new Set()): string[] {
  return lines.filter((line) => !line.inBlock && !allowed.has(line) &&
      /(?:^|[\s{,])continue-on-error\s*:(?!\s*false\s*(?:[,}]|$))/.test(line.text))
    .map((line) => `line ${line.number}: continue-on-error other than false`);
}

const PINNED_IMAGE = /@sha256:[0-9a-f]{64}$/;

// Job containers, service containers and docker:// actions are pinned by image digest.
function checkImages(lines: Line[]): string[] {
  const problems: string[] = [];
  for (const line of lines) {
    if (line.inBlock) continue;
    const images = [...line.text.matchAll(/(?:^|[\s{,])image\s*:\s*(['"]?)([^\s,}'"]*)\1/g)].map((match) => match[2]);
    if (line.key === 'container' && line.value !== '') images.push(line.value);
    if (line.key === 'services' && line.value !== '') problems.push(`line ${line.number}: services in flow form not analysed`);
    images.push(...usesOf(line).filter((action) => action.startsWith('docker://')));
    for (const image of images) {
      if (!PINNED_IMAGE.test(image)) problems.push(`line ${line.number}: image ${image || '(empty)'} not pinned by @sha256 digest`);
    }
  }
  return problems;
}

// A docker command of a run script names its image only through a `<NAME>_IMAGE` variable, and every
// such variable is declared with an @sha256 digest (release.yml runs no docker command: checkReleaseNoDocker).
function checkDockerImages(lines: Line[]): string[] {
  const problems: string[] = [];
  const pinned = new Set<string>();
  for (const line of lines) {
    if (line.inBlock || !line.key?.endsWith('_IMAGE')) continue;
    if (PINNED_IMAGE.test(line.value)) pinned.add(line.key);
    else problems.push(`line ${line.number}: ${line.key} not pinned by @sha256 digest`);
  }
  lines.forEach((line, index) => {
    if (/^\s*#/.test(line.raw) || !/\bdocker\s+(?:run|pull|create)\b/.test(line.raw)) return;
    const names = [...commandAt(lines, index).matchAll(/\$\{?([A-Z0-9_]+_IMAGE)\b/g)].map((match) => match[1]);
    if (names.length === 0 || names.some((name) => !pinned.has(name))) {
      problems.push(`line ${line.number}: docker command whose image is not a digest-pinned *_IMAGE variable`);
    }
  });
  return problems;
}

// The extra queue runners (docs/development.md, "Extra queue runners"): self-hosted runners labelled
// `mesh-queue` that add capacity to the merge queue. In the public profile only (and a test of
// tests/public-ci-workflow.test.ts keeps the label out of every workflow file but public-ci.yml), a
// `runs-on:` may name them through exactly this expression: the merge queue (`merge_group`) with the
// repository variable MESH_QUEUE_RUNNERS set to 'true', or a manual run (`workflow_dispatch`, writers
// only) of a branch, not a tag, other than main and release/** with that variable or the input queue_runners. A
// manual run of main, of a release branch or of a tag never runs there, so no routed job runs in the
// cache scope that releases and hosted jobs restore from. Each routed job has an exact expression
// and falls back to the hosted runner when its routing conditions are unmet.
export const QUEUE_RUNNERS_GUARD = "((github.event_name == 'merge_group' && vars.MESH_QUEUE_RUNNERS == 'true') || " +
  "(github.event_name == 'workflow_dispatch' && startsWith(github.ref, 'refs/heads/') && github.ref != 'refs/heads/main' && " +
  "!startsWith(github.ref, 'refs/heads/release/') && " +
  "(vars.MESH_QUEUE_RUNNERS == 'true' || inputs.queue_runners == true)))";
// A source branch in the repository already requires write access. Such pull requests have the
// same trust boundary as an explicitly dispatched feature branch and a separate PR cache ref.
export const QUEUE_TEST_RUNNERS_GUARD = `(${QUEUE_RUNNERS_GUARD} || (github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository && vars.MESH_QUEUE_RUNNERS == 'true'))`;
export const TEST_RUNNERS_GUARD = `(${QUEUE_TEST_RUNNERS_GUARD} || ${EXTERNAL_TEST_RUNNERS_GUARD})`;
export const TEST_RUNNERS_CAPACITY = `\${{ ${QUEUE_TEST_RUNNERS_GUARD} && vars.MESH_QUEUE_CAPACITY || ${EXTERNAL_TEST_RUNNERS_GUARD} && vars.MESH_EXTERNAL_CAPACITY || '' }}`;

function testPool(internal: string, external: string): string {
  return `fromJSON(${EXTERNAL_TEST_RUNNERS_GUARD} && '["self-hosted","Linux","X64","${external}"]' || '["self-hosted","${internal}"]')`;
}
export function summaryQueueRunsOn(job: 'frontend' | 'browser' = 'frontend'): string {
  const rank = job === 'frontend' ? '0' : "fromJSON('[1,2,3,4]')[matrix.shard]";
  return `\${{ ${TEST_RUNNERS_GUARD} && needs.light_capacity.outputs.attempt == github.run_attempt && ${rank} < fromJSON(needs.light_capacity.outputs.slots || '0') && ${testPool('mesh-queue-light', 'mesh-external-light')} || '${RUNNER}' }}`;
}

export function nativeQueueRunsOn(): string {
  return `\${{ ${TEST_RUNNERS_GUARD} && needs.scope.outputs.capacity_attempt == github.run_attempt && needs.scope.outputs.native_available == 'true' && ${testPool('mesh-queue', 'mesh-external-native')} || '${RUNNER}' }}`;
}

export function ocamlQueueRunsOn(): string {
  return `\${{ ${TEST_RUNNERS_GUARD} && needs.scope.outputs.capacity_attempt == github.run_attempt && needs.scope.outputs.ocaml_available == 'true' && ${testPool('mesh-queue-ocaml', 'mesh-external-ocaml')} || '${RUNNER}' }}`;
}

export function leaksQueueRunsOn(): string {
  return `\${{ ${TEST_RUNNERS_GUARD} && needs.scope.outputs.capacity_attempt == github.run_attempt && needs.scope.outputs.leaks_available == 'true' && fromJSON(${EXTERNAL_TEST_RUNNERS_GUARD} && '["self-hosted","Linux","X64","mesh-external-leaks"]' || '["self-hosted","Linux","X64","mesh-queue-leaks"]') || '${RUNNER}' }}`;
}

export function frontendQueueRunsOn(): string {
  return `\${{ ${TEST_RUNNERS_GUARD} && (github.event_name != 'merge_group' || matrix.shard == 1) && matrix.shard < fromJSON((needs.native.outputs.capacity_attempt == github.run_attempt && needs.native.outputs.frontend_slots && needs.native.outputs.browser_slots && needs.native.outputs.frontend_slots) || (needs.frontend_capacity.outputs.capacity_attempt == github.run_attempt && needs.frontend_capacity.outputs.slots && needs.frontend_capacity.outputs.browser_slots && needs.frontend_capacity.outputs.slots) || '0') && ${testPool('mesh-queue-vm', 'mesh-external-vm')} || '${RUNNER}' }}`;
}

export function browserQueueRunsOn(): string {
  return `\${{ ${TEST_RUNNERS_GUARD} && (github.event_name != 'merge_group' || matrix.shard != 2) && fromJSON('[1,3,0,2]')[matrix.shard] < fromJSON((needs.native.outputs.capacity_attempt == github.run_attempt && needs.native.outputs.frontend_slots && needs.native.outputs.browser_slots && needs.native.outputs.browser_slots) || (needs.frontend_capacity.outputs.capacity_attempt == github.run_attempt && needs.frontend_capacity.outputs.slots && needs.frontend_capacity.outputs.browser_slots && needs.frontend_capacity.outputs.browser_slots) || '0') && ${testPool('mesh-queue-vm', 'mesh-external-vm')} || '${RUNNER}' }}`;
}

// `runnerOf`: the one runner a `runs-on:` line may name (the public profile gives the macOS job its own).
// `queueRunners`: the guarded expression of the extra queue runners is accepted too (public profile only).
function checkRunners(lines: Line[], runnerOf: (line: Line) => string = () => RUNNER, queueRunners = false, historical = false): string[] {
  const problems: string[] = [];
  const guarded = new Set<Line>();
  const queueExpressions = new Map<Line, string>();
  for (const job of jobBlocks(lines)) {
    const expression = historical ? (job.name === 'historical-migrations' ? historicalQueueRunsOn() : undefined) :
      job.name === 'native' ? nativeQueueRunsOn() :
      job.name === 'ocaml' ? ocamlQueueRunsOn() :
      job.name === 'leaks' ? leaksQueueRunsOn() :
      job.name === 'frontend_parts' ? frontendQueueRunsOn() :
      job.name === 'browser_parts' ? browserQueueRunsOn() :
      job.name === 'browser' || job.name === 'frontend' ? summaryQueueRunsOn(job.name) : undefined;
    if (expression !== undefined) {
      for (const line of job.block.filter((item) => item.key === 'runs-on')) queueExpressions.set(line, expression);
    }
  }
  lines.forEach((line, index) => {
    if (line.key !== 'runs-on') return;
    const value = line.value || blockOf(lines, index).map((item) => item.text.trim()).join(' ');
    const expected = runnerOf(line);
    if ((queueRunners || historical) && expected === RUNNER && value === queueExpressions.get(line)) guarded.add(line);
    else if (expected === MACOS_RUNNER && value === macosQueueRunsOn()) guarded.add(line);
    else if (/self-hosted|mesh-queue/i.test(value)) problems.push(`line ${line.number}: self-hosted runner outside the guarded queue runner expression`);
    else if (value !== expected) problems.push(`line ${line.number}: runner ${value || '(empty)'} is not ${expected}`);
  });
  if (/self-hosted|mesh-queue/i.test(lines.filter((line) => !guarded.has(line)).map((line) => line.text).join('\n')) &&
      problems.every((problem) => !problem.includes('self-hosted'))) problems.push('self-hosted label outside runs-on');
  return problems;
}

// `allowedToken`: lines where the run's own token may be named (the release profile's gh step).
function checkSecrets(lines: Line[], allowedToken: Set<Line> = new Set()): string[] {
  const problems = new Set<string>();
  for (const line of lines) {
    if (/\bsecrets\s*[.[]/i.test(line.raw) || line.key === 'secrets') problems.add(`line ${line.number}: secret reference`);
    if (/\bgithub\.token\b|\bGITHUB_TOKEN\b/i.test(line.raw) && !allowedToken.has(line)) problems.add(`line ${line.number}: explicit token`);
  }
  // Any use of the secrets context in an expression: toJSON(secrets), secrets['X'], conditions.
  for (const {number, body} of expressions(lines)) {
    if (/\bsecrets\b/i.test(body)) problems.add(`line ${number}: secret reference`);
    if (githubProperties(body).includes('token') && !allowedToken.has(lines[number - 1])) problems.add(`line ${number}: explicit token`);
  }
  return [...problems];
}

// The site may read one separately managed issuer approval secret only in its staging step.
// Everything else still follows the public workflow's no-secret rule.
function checkSiteSecrets(lines: Line[]): string[] {
  const expected = "          MESH_SITE_APPROVED_ACCOUNT_ISSUER: ${{ vars.MESH_SITE_ACCOUNT_ISSUER && secrets.MESH_SITE_APPROVED_ACCOUNT_ISSUER || '' }}";
  const matches = lines.filter((line) => line.raw === expected);
  const stageIndex = lines.findIndex((line) => line.raw === '      - name: Stage the publishable files (not site/tools, not site/README.md)');
  const stage = stageIndex >= 0 ? blockOf(lines, stageIndex) : [];
  const build = jobBlocks(lines).find((job) => job.name === 'build')?.block ?? [];
  const problems = checkSecrets(lines.filter((line) => !matches.includes(line)));
  if (matches.length !== 1 || !stage.includes(matches[0]) || !build.includes(matches[0])) {
    problems.push('site: approved issuer secret must occur once in the build staging step');
  }
  return problems;
}

// Untrusted pull-request text (titles, branch names) never enters an expression, whether read
// with dots or brackets (`github.event.x`, `github.event['x']`, `github['event']`), and the
// github context is never read whole or by a computed index, which would hide which part.
function checkInjection(lines: Line[], allowBodyEnv = false, allowQueueEnv = false): string[] {
  const problems: string[] = [];
  for (const {number, body, unparsable} of expressions(lines)) {
    if (unparsable) problems.push(`line ${number}: expression never closed (a quoted }} is not its end)`);
    if (allowBodyEnv && body.trim() === 'github.event.pull_request.body' && BODY_ENV_LINE.test(lines[number - 1].raw)) continue;
    if (allowQueueEnv && /^github\.event\.merge_group\.(base|head)_sha$/.test(body.trim()) && QUEUE_ENV_LINE.test(lines[number - 1].raw)) continue;
    const line = lines[number - 1];
    // The pinned runner selectors compare repository identities at scheduling time. The value
    // cannot enter a shell command, and checkRunners also pins the permitted jobs and profiles.
    if (!line.inBlock && line.key === 'runs-on' &&
        [nativeQueueRunsOn(), frontendQueueRunsOn(), browserQueueRunsOn(), ocamlQueueRunsOn(), summaryQueueRunsOn(), summaryQueueRunsOn('browser'), leaksQueueRunsOn(), macosQueueRunsOn(), historicalQueueRunsOn()].includes(line.value)) continue;
    if (!line.inBlock && line.key === 'if' &&
        [TEST_RUNNERS_GUARD, MACOS_TEST_RUNNERS_GUARD, HISTORICAL_RUNNERS_GUARD, `\${{ cancelled() == false && ${TEST_RUNNERS_GUARD} }}`, "runner.environment == 'github-hosted'",
          "runner.environment != 'github-hosted'", `(needs.native.outputs.frontend_slots == '' || needs.native.outputs.browser_slots == '' || needs.native.outputs.capacity_attempt != github.run_attempt) && ${TEST_RUNNERS_GUARD}`].includes(line.value)) continue;
    if (!line.inBlock && line.key === 'CAPACITY' && [TEST_RUNNERS_CAPACITY, MACOS_TEST_RUNNERS_CAPACITY, HISTORICAL_CAPACITY].includes(line.value)) continue;
    const properties = githubProperties(body);
    if (properties.includes(null)) problems.push(`line ${number}: github context read whole or by a computed index`);
    if (properties.some((name) => name === 'event' || name === 'head_ref')) {
      problems.push(`line ${number}: untrusted event data in an expression`);
    }
  }
  return problems;
}

const PINNED_ACTION = /^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/;

const FLOW_WITH_NO_CREDENTIALS = /\bwith\s*:\s*\{[^}]*persist-credentials\s*:\s*['"]?false['"]?\s*[,}]/;

// True unless `persist-credentials: false` is a direct input under the step's own `with:`.
function keepsCredentials(lines: Line[], index: number): boolean {
  const line = lines[index];
  if (/\{[^}]*\buses\s*:/.test(line.text)) return !FLOW_WITH_NO_CREDENTIALS.test(line.text);
  const withLine = stepOf(lines, index).find((item) => item.key === 'with' && item.column === line.column);
  if (!withLine) return true;
  if (withLine.value.startsWith('{')) return !FLOW_WITH_NO_CREDENTIALS.test(withLine.text);
  const inputs = blockOf(lines, lines.indexOf(withLine));
  const inputColumn = Math.min(...inputs.map((input) => input.column));
  return !inputs.some((input) => input.column === inputColumn && input.key === 'persist-credentials' && input.value === 'false');
}

// `keepsNoCredentials`: every checkout drops its credentials (the backport and register profiles are the exceptions).
function checkActions(lines: Line[], keepsNoCredentials = true): string[] {
  const problems: string[] = [];
  lines.forEach((line, index) => {
    if (line.inBlock) return;
    for (const action of usesOf(line)) {
      if (action.startsWith('./') || action.startsWith('docker://')) continue;
      if (!PINNED_ACTION.test(action)) {
        problems.push(`line ${line.number}: action ${action} not pinned by full commit SHA`);
      } else if (keepsNoCredentials && action.startsWith('actions/checkout@') && keepsCredentials(lines, index)) {
        problems.push(`line ${line.number}: checkout without persist-credentials: false`);
      }
    }
  });
  return problems;
}

function checkTriggers(lines: Line[]): string[] {
  return lines.filter((line) => /\b(pull_request_target|workflow_run)\b/.test(line.text))
    .map((line) => `line ${line.number}: privileged trigger ${/pull_request_target/.test(line.text) ? 'pull_request_target' : 'workflow_run'}`);
}

function checkPermissions(lines: Line[]): string[] {
  const problems: string[] = [];
  let topLevel = false;
  lines.forEach((line, index) => {
    if (line.key !== 'permissions') return;
    if (line.indent === 0) topLevel = true;
    for (const {scope, value, number} of permissionValues(lines, index)) {
      const allowed = scope === '*' ? value === 'read-all' || value === '{}' : value === 'read' || value === 'none';
      if (!allowed) problems.push(`line ${number}: permission ${scope}: ${value || '(empty)'} is not read-only`);
    }
  });
  if (!topLevel) problems.push('no top-level permissions block');
  return problems;
}

// The `site` profile: the top-level token stays read-only, and the Pages deployment job (and no
// other job) may hold exactly `pages: write` and `id-token: write` in its own permissions block.
export const SITE_DEPLOY_JOB = 'deploy';
const SITE_DEPLOY_SCOPES = new Set(['pages', 'id-token']);

function checkSitePermissions(lines: Line[]): string[] {
  const deployLines = new Set(jobBlocks(lines).filter((job) => job.name === SITE_DEPLOY_JOB).flatMap((job) => job.block));
  const problems: string[] = [];
  lines.forEach((line, index) => {
    if (line.key !== 'permissions') return;
    const inDeploy = deployLines.has(line);
    for (const {scope, value, number} of permissionValues(lines, index)) {
      const readOnly = scope === '*' ? value === 'read-all' || value === '{}' : value === 'read' || value === 'none';
      const deployWrite = inDeploy && SITE_DEPLOY_SCOPES.has(scope) && value === 'write';
      if (!readOnly && !deployWrite) problems.push(`line ${number}: permission ${scope}: ${value || '(empty)'} is not read-only`);
    }
  });
  if (!lines.some((line) => line.key === 'permissions' && line.indent === 0)) problems.push('no top-level permissions block');
  return problems;
}

function checkTimeouts(lines: Line[]): string[] {
  return timeoutProblems(lines, () => MAX_TIMEOUT_MINUTES);
}

// The leak check never receives the private list (file, option or non-empty variable).
function checkLeakRules(lines: Line[]): string[] {
  const problems: string[] = [];
  for (const line of lines) {
    if (/--private\b|rules\.private/.test(line.text)) problems.push(`line ${line.number}: private leak rules`);
    if (line.key === 'MESH_LEAK_PRIVATE_RULES' && line.value !== '') problems.push(`line ${line.number}: private leak rules variable`);
  }
  return problems;
}

// The `policy` profile (branch-policy.yml): the public rules, and the run's token named in one place,
// `GITHUB_TOKEN: ${{ github.token }}` in the env of a script step (no action) of the two jobs
// (the label job only on the merge queue), which read pull requests with a read-only token.
export const POLICY_TOKEN_JOBS = ['semver-label', 'release-guard'];
const POLICY_TOKEN_LINE = /^\s+GITHUB_TOKEN: \$\{\{ github\.token \}\}\s*$/;

function policyTokenLines(lines: Line[]): Set<Line> {
  const job = jobBlocks(lines).filter((item) => POLICY_TOKEN_JOBS.includes(item.name)).flatMap((item) => item.block);
  const allowed = new Set<Line>();
  for (const env of job.filter((line) => line.key === 'env' && !line.inBlock)) {
    const step = stepOf(lines, lines.indexOf(env));
    if (!step.some((item) => item.key === 'run') || step.some((item) => usesOf(item).length > 0)) continue;
    for (const line of blockOf(lines, lines.indexOf(env))) if (POLICY_TOKEN_LINE.test(line.raw)) allowed.add(line);
  }
  return allowed;
}

type Check = (items: Line[]) => string[];

// The checks that differ from one profile to the next.
function profileChecks(profile: Profile): {runners: Check; secrets: Check; injection: Check; actions: Check; triggers: Check;
  permissions: Check; timeouts: Check; continueOnError: Check} {
  const shared = {runners: (items: Line[]) => checkRunners(items), secrets: (items: Line[]) => checkSecrets(items),
    injection: (items: Line[]) => checkInjection(items), actions: (items: Line[]) => checkActions(items), triggers: checkTriggers,
    permissions: checkPermissions, timeouts: checkTimeouts, continueOnError: (items: Line[]) => checkContinueOnError(items)};
  switch (profile) {
    case 'release':
      return {...shared, runners: checkReleaseRunners, secrets: (items) => checkSecrets(items, releaseTokenLines(items)),
        permissions: checkReleasePermissions, timeouts: checkReleaseTimeouts};
    case 'nightly':
      return {...shared, secrets: (items) => checkSecrets(items, nightlyTokenLines(items)), triggers: checkNightlyTriggers, permissions: checkNightlyPermissions};
    case 'triage':
      return {...shared, secrets: checkTriageSecrets, injection: checkTriageEvent, triggers: checkTriageTriggers, permissions: checkTriagePermissions};
    case 'site':
      return {...shared, secrets: checkSiteSecrets, permissions: checkSitePermissions};
    case 'preview':
      return {...shared, secrets: checkPreviewSecrets, injection: checkPreviewEvent, actions: checkPreviewActions, triggers: checkPreviewTriggers};
    case 'preview-cleanup':
      return {...shared, secrets: checkPreviewSecrets, injection: checkPreviewEvent, actions: checkPreviewActions, triggers: checkCleanupTriggers};
    case 'description':
      return {...shared, injection: (items) => checkInjection(items, true)};
    case 'policy':
      return {...shared, injection: (items) => checkInjection(items, false, true), secrets: (items) => checkSecrets(items, policyTokenLines(items))};
    case 'backport':
      return {...shared, secrets: checkBackportSecrets, injection: checkBackportEvent, actions: (items) => checkActions(items, false),
        triggers: checkBackportTriggers, permissions: checkBackportPermissions};
    case 'register':
      return {...shared, secrets: checkRegisterSecrets, injection: checkRegisterEvent, actions: (items) => checkActions(items, false),
        triggers: checkRegisterTriggers, permissions: checkRegisterPermissions};
    case 'historical':
      // The historical asset fetcher uses only public endpoints; the shared checker rejects every token.
      return {...shared, runners: (items) => checkRunners(items, () => RUNNER, false, true)};
    case 'public':
      return {...shared, runners: (items) => checkRunners(items, () => RUNNER, true), injection: (items) => checkInjection(items, false, true)};
    case 'macos':
      // public-ci-macos.yml: the informational macOS job is the one exception (tests/public-ci-macos-checks.ts).
      return {...shared, runners: (items) => checkRunners(items, runnerFor(items, RUNNER)),
        timeouts: (items) => timeoutProblems(items, (job) => timeoutCap(job, MAX_TIMEOUT_MINUTES)),
        continueOnError: (items) => checkContinueOnError(items, allowedContinueOnError(items))};
    default:
      return shared;
  }
}

export function checkWorkflow(text: string, profile: Profile = 'public'): string[] {
  const lines = parseLines(text);
  const picked = profileChecks(profile);
  const checks: Check[] = [checkUnparsed, picked.runners, picked.secrets, picked.injection, picked.actions, checkImages, picked.continueOnError,
    picked.triggers, picked.permissions, picked.timeouts, checkLeakRules];
  if (profile === 'public') checks.push(checkNoMacosJob);
  if (profile === 'macos') checks.push(checkMacosWorkflow);
  if (profile !== 'release') checks.push(checkDockerImages);
  if (profile === 'release') checks.push(...RELEASE_CHECKS);
  if (profile === 'backport') checks.push(...BACKPORT_CHECKS);
  if (profile === 'register') checks.push(...REGISTER_CHECKS);
  if (profile === 'nightly') checks.push(...NIGHTLY_CHECKS);
  if (profile === 'triage') checks.push(...TRIAGE_CHECKS);
  if (profile === 'preview') checks.push(...PREVIEW_CHECKS);
  if (profile === 'preview-cleanup') checks.push(...CLEANUP_CHECKS);
  return checks.flatMap((check) => check(lines));
}
