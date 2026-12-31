// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Branch policy of pull requests, run by .github/workflows/branch-policy.yml (CONTRIBUTING.md,
// "Branches and versions"):
//
//   semver-label   A pull request to main carries exactly one of the labels `semver: patch` and
//                  `semver: minor`. Any other base branch is not judged by this command.
//   release-guard  A pull request whose base branch is release/** is a backport: it carries the
//                  label `semver: patch`, and its description says "Backport of #<number>" for each
//                  pull request it backports, every one merged to main with the label `semver: patch`.
//                  A backport that changes only the CLA register files (REGISTER_FILES) may also
//                  reference a merged pull request without that label that changed one of them.
//                  Any other base branch is not judged by this command.
//
// Usage: node --experimental-strip-types tools/branch-policy/branch-policy.ts semver-label|release-guard
// The pull request is read from the event file (GITHUB_EVENT_PATH), never from an expression of the
// workflow. On GitHub's merge queue (GITHUB_EVENT_NAME=merge_group) the event holds no pull request:
// its number is parsed from `merge_group.head_ref` (gh-readonly-queue/<base>/pr-<number>-<sha>) with a
// strict pattern, the pull request is read again through the API (current labels, base, description),
// its base must still be the one the queue built on, and the same rules are applied to those facts.
// A layer of a GitHub stack targets the layer below it: the base of its stack, as the API reports it,
// must then be the one the queue built on, and the layer is judged as a pull request to that branch.
// To main, neither such a layer nor the one directly below it may carry `semver: patch` or change a
// CLA register file: the two backport workflows only handle a pull request whose own base is main,
// and what they read is not established for layers that land together. The layer below must also carry
// `semver: minor`. As every layer above the lowest is judged this way, a batch holds no such change at
// all; alone, the lowest layer may hold one. This relies on the queue's setting "Only merge
// non-failing pull requests" (grouping strategy ALLGREEN): each entry only looks one layer down.
// What does not parse or cannot be read is an error, never an acceptance.
// The referenced pull requests and the lists of files are read through the GitHub API with
// GITHUB_TOKEN, which the workflow gives read access only (GITHUB_REPOSITORY names the repository).
// Exit status: 0 accepted, 1 refused, 2 usage error or an API or event file that cannot be read.
//
// Everything read from the event (labels, description, branch names) is data: it is matched with
// fixed patterns and never evaluated, and only constants and pull request numbers are printed.
// Self-contained (Node built-ins only).
import fs from 'node:fs';
import {pathToFileURL} from 'node:url';

export const PATCH_LABEL = 'semver: patch';
export const MINOR_LABEL = 'semver: minor';
export const MAIN_BRANCH = 'main';
export const RELEASE_PREFIX = 'release/';
// "Backport of #12": the line the backport workflow writes, which a manual backport repeats.
export const BACKPORT_REFERENCE = /\bBackport of #([0-9]+)\b/g;
// A description naming more pull requests than this is refused rather than looked up one by one.
export const MAX_REFERENCES = 5;
// The files the `cla` check reads on the base branch (.github/workflows/backport-register.yml): a
// backport of these alone follows main whatever the label of the pull request that changed them.
export const REGISTER_FILES = ['CONTRIBUTORS.md', 'CLA.md', 'CLA-SIGNATORIES.md', 'tools/cla-check/MAINTAINERS', '.github/CODEOWNERS'];
// GitHub lists at most 3000 files of a pull request, 100 per page.
const MAX_FILE_PAGES = 30;

// stackBaseRef: the branch the whole stack targets, for a pull request that belongs to a GitHub stack.
// layerBelow: the branch of the layer below, for a pull request on the queue that still targets it.
export type PullRequestFacts = {baseRef: string; labels: string[]; body: string; number?: number; stackBaseRef?: string; layerBelow?: string};
export type SourcePull = {merged: boolean; baseRef: string; labels: string[]};
// The pull request of this repository with that number, or null when there is none.
export type LookupPull = (number: number) => Promise<SourcePull | null>;
// The paths a pull request changes, a renamed file under both names.
export type LookupFiles = (number: number) => Promise<string[]>;

export function semverLabelProblems(pull: PullRequestFacts): string[] {
  if (pull.baseRef !== MAIN_BRANCH) return [];
  const present = [PATCH_LABEL, MINOR_LABEL].filter((label) => pull.labels.includes(label));
  const rule = `a pull request to main must carry exactly one of the labels "${PATCH_LABEL}" (a fix, backported to the ` +
    `maintenance branch) and "${MINOR_LABEL}" (everything else)`;
  if (present.length === 1) return [];
  return [present.length === 0 ? `${rule}; it carries neither` : `${rule}; it carries both`];
}

export const isRegisterFile = (file: string): boolean => REGISTER_FILES.includes(file);

// The open pull request of this repository whose head is that branch; anything but exactly one is an error.
export type LookupLayer = (branch: string) => Promise<PullRequestFacts>;

// A layer queued to main while its own base is the layer below it: it and that layer may hold nothing
// that is backported, and that layer must carry `semver: minor` (semverLabelProblems judges the
// queued one). Nothing is looked up for any other pull request.
export async function queuedLayerProblems(pull: PullRequestFacts, lookupFiles: LookupFiles, lookupLayer: LookupLayer): Promise<string[]> {
  if (pull.layerBelow === undefined || pull.baseRef !== MAIN_BRANCH) return [];
  const problems: string[] = [];
  for (const layer of [pull, await lookupLayer(pull.layerBelow)]) {
    if (layer.number === undefined) throw new Error('a layer of the stack has no number');
    const reason = layer.labels.includes(PATCH_LABEL) ? `carries the label "${PATCH_LABEL}"`
      : (await lookupFiles(layer.number)).some(isRegisterFile) ? 'changes a CLA register file' : null;
    if (layer !== pull && reason === null && !layer.labels.includes(MINOR_LABEL)) {
      problems.push(`#${layer.number} does not carry the label "${MINOR_LABEL}": every layer that lands with others must`);
    }
    if (reason !== null) problems.push(`#${layer.number} ${reason}: it must target main itself and land without the layers above it, so that it is backported`);
  }
  return problems;
}

// A source without `semver: patch` is accepted only for a backport that changes the register files
// and nothing else, from a source that changed one of them.
async function sourceProblems(number: number, source: SourcePull | null, registerOnly: () => Promise<boolean>,
  sourceFiles: () => Promise<string[]>): Promise<string[]> {
  if (source === null) return [`#${number} is not a pull request of this repository`];
  if (!source.merged) return [`#${number} is not merged`];
  if (source.baseRef !== MAIN_BRANCH) return [`#${number} was not merged to ${MAIN_BRANCH}`];
  if (source.labels.includes(PATCH_LABEL)) return [];
  if (await registerOnly() && (await sourceFiles()).some(isRegisterFile)) return [];
  return [`#${number} does not carry the label "${PATCH_LABEL}"`];
}

// The files of the pull request itself are looked up only when a source lacks `semver: patch`.
// Without its number (an event file without one) or without a files lookup, it is not register-only.
export async function releaseGuardProblems(pull: PullRequestFacts, lookup: LookupPull,
  lookupFiles: LookupFiles = async () => []): Promise<string[]> {
  if (!pull.baseRef.startsWith(RELEASE_PREFIX)) return [];
  const problems: string[] = [];
  if (!pull.labels.includes(PATCH_LABEL)) {
    problems.push(`a pull request to a release branch is a backport and must carry the label "${PATCH_LABEL}"`);
  }
  const numbers = [...new Set([...pull.body.matchAll(BACKPORT_REFERENCE)].map((match) => Number(match[1])))];
  if (numbers.length === 0) {
    problems.push('the description must say "Backport of #<number>" for the pull request to main it backports');
  } else if (numbers.length > MAX_REFERENCES) {
    problems.push(`the description references ${numbers.length} pull requests, more than the ${MAX_REFERENCES} a backport may name`);
  } else {
    let registerOnly: Promise<boolean> | undefined;
    const isRegisterOnly = (): Promise<boolean> => registerOnly ??= pull.number === undefined ? Promise.resolve(false)
      : lookupFiles(pull.number).then((files) => files.length > 0 && files.every(isRegisterFile));
    for (const number of numbers) {
      problems.push(...await sourceProblems(number, await lookup(number), isRegisterOnly, () => lookupFiles(number)));
    }
  }
  return problems;
}

type Json = Record<string, unknown>;

function object(value: unknown): Json | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Json : null;
}

// `merge_group.head_ref`, with or without the `refs/heads/` GitHub prints: the queue's own branch.
// The base may hold slashes (release/latest); the number has no leading zero.
const QUEUE_HEAD_REF = /^(?:refs\/heads\/)?gh-readonly-queue\/(.+)\/pr-([1-9][0-9]{0,8})-[0-9a-f]{40}$/;

// The number of the queued pull request and the base branch the queue built on, or null when the
// event is not the merge group event of a queue entry.
export function queueEntryFromEvent(event: unknown): {number: number; baseRef: string} | null {
  const headRef = object(object(event)?.merge_group)?.head_ref;
  const match = typeof headRef === 'string' ? QUEUE_HEAD_REF.exec(headRef) : null;
  return match === null ? null : {baseRef: match[1], number: Number(match[2])};
}

// The current facts of a pull request, read through the API; null when there is no such pull request.
export type LookupFacts = (number: number) => Promise<PullRequestFacts | null>;

export function githubFactsLookup(apiUrl: string, repository: string, token: string, fetchImpl: typeof fetch = fetch): LookupFacts {
  return async (number) => {
    const response = await fetchImpl(`${apiUrl}/repos/${repository}/pulls/${number}`, {headers: API_HEADERS(token)});
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`GitHub answered ${response.status} for pull request #${number}`);
    const body = object(await response.json());
    const labels = Array.isArray(body?.labels) ? body.labels.map((label) => object(label)?.name) : null;
    const baseRef = object(body?.base)?.ref;
    const stacked = body?.stack !== undefined && body.stack !== null;
    const stackBaseRef = object(object(body?.stack)?.base)?.ref;
    if (body === null || typeof baseRef !== 'string' || labels === null || !labels.every((name) => typeof name === 'string') ||
      (body.body !== null && typeof body.body !== 'string') || body.number !== number ||
      (stacked && typeof stackBaseRef !== 'string')) {
      throw new Error(`unexpected answer of GitHub for pull request #${number}`);
    }
    const facts: PullRequestFacts = {baseRef, labels: labels as string[], body: body.body ?? '', number};
    if (stacked) facts.stackBaseRef = stackBaseRef as string;
    return facts;
  };
}

export function githubLayerLookup(apiUrl: string, repository: string, token: string, fetchImpl: typeof fetch = fetch): LookupLayer {
  return async (branch) => {
    const query = new URLSearchParams({state: 'open', per_page: '100', head: `${repository.split('/')[0]}:${branch}`});
    const response = await fetchImpl(`${apiUrl}/repos/${repository}/pulls?${query}`, {headers: API_HEADERS(token)});
    if (!response.ok) throw new Error(`GitHub answered ${response.status} for the layer below`);
    const entries: unknown = await response.json();
    const found = Array.isArray(entries) ? entries.map(object).filter((entry) => object(entry?.head)?.ref === branch) : [];
    if (found.length !== 1) throw new Error('the layer below is not the branch of exactly one open pull request');
    const facts = factsFromEvent({pull_request: found[0]});
    if (facts === null) throw new Error('unexpected answer of GitHub for the layer below');
    return facts;
  };
}

// The facts of the queued pull request: its number from the queue's branch name, its labels, base and
// description from the API now. A pull request whose base is no longer the queue's is an error, unless
// it is a layer of a stack to that branch: the rules of that branch then apply to it.
export async function factsFromQueue(event: unknown, lookup: LookupFacts): Promise<PullRequestFacts> {
  const entry = queueEntryFromEvent(event);
  if (entry === null) throw new Error('merge_group.head_ref is not a merge queue branch of a pull request');
  const facts = await lookup(entry.number);
  if (facts === null) throw new Error(`#${entry.number} is not a pull request of this repository`);
  if (facts.baseRef === entry.baseRef) return facts;
  if (facts.stackBaseRef !== entry.baseRef) throw new Error(`#${entry.number} no longer targets the branch the queue built on`);
  return {...facts, baseRef: entry.baseRef, layerBelow: facts.baseRef};
}

// The facts of the pull request in an event file, or null when it is not a pull request event.
export function factsFromEvent(event: unknown): PullRequestFacts | null {
  const pull = object(object(event)?.pull_request);
  const baseRef = object(pull?.base)?.ref;
  const labels = pull?.labels;
  if (!pull || typeof baseRef !== 'string' || !Array.isArray(labels)) return null;
  const names = labels.map((label) => object(label)?.name);
  if (!names.every((name): name is string => typeof name === 'string')) return null;
  const facts: PullRequestFacts = {baseRef, labels: names, body: typeof pull.body === 'string' ? pull.body : ''};
  if (Number.isSafeInteger(pull.number) && (pull.number as number) > 0) facts.number = pull.number as number;
  return facts;
}

const API_HEADERS = (token: string) => ({Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'X-GitHub-Api-Version': '2022-11-28'});

// Every page of the list, or an error: a partial list could call a pull request register-only.
export function githubFilesLookup(apiUrl: string, repository: string, token: string, fetchImpl: typeof fetch = fetch): LookupFiles {
  return async (number) => {
    const files: string[] = [];
    for (let page = 1; page <= MAX_FILE_PAGES; page++) {
      const response = await fetchImpl(`${apiUrl}/repos/${repository}/pulls/${number}/files?per_page=100&page=${page}`, {headers: API_HEADERS(token)});
      if (!response.ok) throw new Error(`GitHub answered ${response.status} for the files of pull request #${number}`);
      const entries: unknown = await response.json();
      if (!Array.isArray(entries)) throw new Error(`unexpected answer of GitHub for the files of pull request #${number}`);
      for (const entry of entries.map(object)) {
        if (typeof entry?.filename !== 'string') throw new Error(`unexpected answer of GitHub for the files of pull request #${number}`);
        files.push(entry.filename);
        if (typeof entry.previous_filename === 'string') files.push(entry.previous_filename);
      }
      if (entries.length < 100) return files;
    }
    throw new Error(`pull request #${number} changes more files than GitHub lists`);
  };
}

export function githubLookup(apiUrl: string, repository: string, token: string, fetchImpl: typeof fetch = fetch): LookupPull {
  return async (number) => {
    const response = await fetchImpl(`${apiUrl}/repos/${repository}/pulls/${number}`, {headers: API_HEADERS(token)});
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`GitHub answered ${response.status} for pull request #${number}`);
    const body = object(await response.json());
    const labels = Array.isArray(body?.labels) ? body.labels.map((label) => object(label)?.name) : [];
    if (typeof body?.merged !== 'boolean' || typeof object(body.base)?.ref !== 'string' || !labels.every((name) => typeof name === 'string')) {
      throw new Error(`unexpected answer of GitHub for pull request #${number}`);
    }
    return {merged: body.merged, baseRef: object(body.base)?.ref as string, labels: labels as string[]};
  };
}

const USAGE = 'usage: branch-policy.ts semver-label|release-guard';
const DEFAULT_API_URL = 'https://api.github.com';
const REPOSITORY = /^[\w.-]+\/[\w.-]+$/;

function report(command: string, problems: string[]): number {
  for (const problem of problems) console.log(`::error title=${command}::${problem}`);
  if (problems.length === 0) console.log(`${command}: ok`);
  return problems.length === 0 ? 0 : 1;
}

function readEvent(env: NodeJS.ProcessEnv): unknown {
  try {
    return JSON.parse(fs.readFileSync(env.GITHUB_EVENT_PATH ?? '', 'utf8'));
  } catch {
    return null;
  }
}

export async function run(argv: string[], env: NodeJS.ProcessEnv, lookup?: LookupPull, lookupFiles?: LookupFiles,
  lookupFacts?: LookupFacts): Promise<number> {
  const [command, ...rest] = argv;
  if ((command !== 'semver-label' && command !== 'release-guard') || rest.length > 0) {
    console.error(USAGE);
    return 2;
  }
  const queued = env.GITHUB_EVENT_NAME === 'merge_group';
  const event = readEvent(env);
  const repository = env.GITHUB_REPOSITORY ?? '';
  const apiUrl = env.GITHUB_API_URL ?? DEFAULT_API_URL;
  const token = env.GITHUB_TOKEN ?? '';
  const needsApi = queued || (command === 'release-guard' && (factsFromEvent(event)?.baseRef ?? '').startsWith(RELEASE_PREFIX));
  if (needsApi && lookup === undefined && lookupFacts === undefined && (!REPOSITORY.test(repository) || !token)) {
    console.error(`${command}: GITHUB_REPOSITORY and GITHUB_TOKEN are required`);
    return 2;
  }
  try {
    // The same two rules judge a pull request at its own event and again, as it is then, on the queue.
    const facts = queued ? await factsFromQueue(event, lookupFacts ?? githubFactsLookup(apiUrl, repository, token)) : factsFromEvent(event);
    if (facts === null) {
      console.error(`${command}: GITHUB_EVENT_PATH is not the event file of a pull request`);
      return 2;
    }
    const filesOf = lookupFiles ?? githubFilesLookup(apiUrl, repository, token);
    if (command === 'semver-label') return report(command, [...semverLabelProblems(facts), ...await queuedLayerProblems(facts, filesOf, githubLayerLookup(apiUrl, repository, token))]);
    if (!facts.baseRef.startsWith(RELEASE_PREFIX)) return report(command, []);
    return report(command, await releaseGuardProblems(facts, lookup ?? githubLookup(apiUrl, repository, token), filesOf));
  } catch (error) {
    console.error(`${command}: ${error instanceof Error ? error.message : 'cannot read the referenced pull requests'}`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await run(process.argv.slice(2), process.env);
}
