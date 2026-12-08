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
// `deploy` job alone may hold `pages: write` and `id-token: write`; no secret), `preview` (site-preview.yml:
// the shared rules, read-only tokens, and the one deploy key of tests/site-preview-workflow-checks.ts),
// `preview-cleanup` (site-preview-cleanup.yml: the same checks, other triggers and jobs) and
// `release` (release.yml: the shared rules plus the checks of tests/release-workflow-checks.ts).
import {blockOf, commandAt, expressions, githubProperties, jobBlocks, type Line, MAX_TIMEOUT_MINUTES, parseLines, permissionValues, stepOf, timeoutProblems,
  usesOf} from './public-ci-workflow-lib.ts';
import {allowedContinueOnError, checkMacosWorkflow, checkNoMacosJob, runnerFor, timeoutCap} from './public-ci-macos-checks.ts';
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
// cache scope that releases and hosted jobs restore from. Every other event, and an unset variable, gives the hosted
// runner. An optional matrix term in front (`matrix.kind == 'node' && `) routes part of a matrix only.
// Any other form, and any other self-hosted runner, is refused.
export const QUEUE_RUNNERS_GUARD = "((github.event_name == 'merge_group' && vars.MESH_QUEUE_RUNNERS == 'true') || " +
  "(github.event_name == 'workflow_dispatch' && startsWith(github.ref, 'refs/heads/') && github.ref != 'refs/heads/main' && " +
  "!startsWith(github.ref, 'refs/heads/release/') && " +
  "(vars.MESH_QUEUE_RUNNERS == 'true' || inputs.queue_runners == true)))";
export const QUEUE_RUNNERS_LABELS = `fromJSON('["self-hosted","mesh-queue"]')`;
const MATRIX_TERM = /^matrix\.[a-z_]+ == '[a-z0-9_-]+' && $/;

// The guarded `runs-on:` value; `matrixTerm` is '' or `matrix.<key> == '<value>' && `.
export function queueRunsOn(matrixTerm = ''): string {
  return `\${{ ${matrixTerm}${QUEUE_RUNNERS_GUARD} && ${QUEUE_RUNNERS_LABELS} || '${RUNNER}' }}`;
}

export function isQueueRunsOn(value: string): boolean {
  const head = '${{ ', tail = `${QUEUE_RUNNERS_GUARD} && ${QUEUE_RUNNERS_LABELS} || '${RUNNER}' }}`;
  if (!value.startsWith(head) || !value.endsWith(tail)) return false;
  const term = value.slice(head.length, value.length - tail.length);
  return term === '' || MATRIX_TERM.test(term);
}

// `runnerOf`: the one runner a `runs-on:` line may name (the public profile gives the macOS job its own).
// `queueRunners`: the guarded expression of the extra queue runners is accepted too (public profile only).
function checkRunners(lines: Line[], runnerOf: (line: Line) => string = () => RUNNER, queueRunners = false): string[] {
  const problems: string[] = [];
  const guarded = new Set<Line>();
  lines.forEach((line, index) => {
    if (line.key !== 'runs-on') return;
    const value = line.value || blockOf(lines, index).map((item) => item.text.trim()).join(' ');
    const expected = runnerOf(line);
    if (queueRunners && expected === RUNNER && isQueueRunsOn(value)) guarded.add(line);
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

// Untrusted pull-request text (titles, branch names) never enters an expression, whether read
// with dots or brackets (`github.event.x`, `github.event['x']`, `github['event']`), and the
// github context is never read whole or by a computed index, which would hide which part.
function checkInjection(lines: Line[], allowBodyEnv = false, allowQueueEnv = false): string[] {
  const problems: string[] = [];
  for (const {number, body, unparsable} of expressions(lines)) {
    if (unparsable) problems.push(`line ${number}: expression never closed (a quoted }} is not its end)`);
    if (allowBodyEnv && body.trim() === 'github.event.pull_request.body' && BODY_ENV_LINE.test(lines[number - 1].raw)) continue;
    if (allowQueueEnv && /^github\.event\.merge_group\.(base|head)_sha$/.test(body.trim()) && QUEUE_ENV_LINE.test(lines[number - 1].raw)) continue;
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

// Only the historical download step may name the run token. PR code receives an empty
// value: authentication is restricted to scheduled or manually dispatched main runs.
const HISTORICAL_TOKEN = "${{ github.ref == 'refs/heads/main' && (github.event_name == 'schedule' || github.event_name == 'workflow_dispatch') && github.token || '' }}";
const HISTORICAL_COMMAND = 'node --experimental-strip-types tools/fetch-historical-releases.ts "$RUNNER_TEMP/migration-releases"';

function historicalTokenLines(lines: Line[]): Set<Line> {
  const allowed = new Set<Line>();
  // Neither workflow nor job defaults may change the shell or working directory.
  if (lines.some(line => !line.inBlock && line.key === 'defaults')) return allowed;
  const permissions = lines.filter(line => line.indent === 0 && line.key === 'permissions');
  if (permissions.length !== 1) return allowed;
  const scopes = permissionValues(lines, lines.indexOf(permissions[0]));
  if (scopes.length !== 1 || scopes[0].scope !== 'contents' || scopes[0].value !== 'read') return allowed;
  const jobs = jobBlocks(lines);
  if (jobs.length !== 1 || jobs[0].name !== 'historical-migrations') return allowed;
  const job = jobs[0].block;
  if (job.some(line => line.key === 'permissions')) return allowed;
  const checkout = job.filter(line => usesOf(line).some(action => action.startsWith('actions/checkout@')));
  if (checkout.length !== 1) return allowed;
  const checkoutStep = stepOf(lines, lines.indexOf(checkout[0]));
  if (checkoutStep.length !== 3 || checkoutStep[0] !== checkout[0]
      || checkoutStep[1].key !== 'with' || checkoutStep[1].indent !== 8 || checkoutStep[1].value !== ''
      || checkoutStep[2].key !== 'persist-credentials' || checkoutStep[2].indent !== 10
      || checkoutStep[2].value !== 'false') return allowed;
  const guard = job.filter(line => line.key === 'if' && line.indent === 4);
  if (guard.length !== 1 || guard[0].value !== "github.event_name == 'pull_request' || github.ref == 'refs/heads/main'") return allowed;
  const entries = job.filter(line => line.key === 'MESH_GITHUB_API_TOKEN' && !line.inBlock);
  if (entries.length !== 1 || entries[0].value !== HISTORICAL_TOKEN) return allowed;
  const entry = entries[0];
  const env = job.find(line => line.key === 'env' && blockOf(lines, lines.indexOf(line)).includes(entry));
  // A workflow or job env could also replace PATH, NODE_OPTIONS or shell startup.
  const allEnvs = lines.filter(line => line.key === 'env' && !line.inBlock);
  if (!env || allEnvs.length !== 1 || allEnvs[0] !== env
      || blockOf(lines, lines.indexOf(env)).length !== 1) return allowed;
  const step = stepOf(lines, lines.indexOf(env));
  if (step.length !== 4 || step[0].key !== 'name' || step[0].value !== 'Download and verify the latest releases'
      || step[1] !== env || step[1].indent !== 8 || step[1].value !== '' || step[2] !== entry
      || step[2].indent !== 10 || step[3].key !== 'run' || step[3].indent !== 8
      || step[3].value !== HISTORICAL_COMMAND) return allowed;
  allowed.add(entry);
  return allowed;
}

function checkHistoricalSecrets(lines: Line[]): string[] {
  const allowed = historicalTokenLines(lines);
  return [...checkSecrets(lines, allowed), ...(allowed.size === 1 ? [] : ['historical: guarded token step missing or invalid'])];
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
      return {...shared, permissions: checkSitePermissions};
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
      return {...shared, secrets: checkHistoricalSecrets};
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
