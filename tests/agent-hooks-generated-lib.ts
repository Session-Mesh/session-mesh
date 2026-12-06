// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The hook configurations Mesh generates for each agent, produced by the native launch code through its test
// probes (Claude: Launch_resume.claude_args through MESH_LAUNCH_ARGS_PROBE; Gemini and Vibe: the settings file and
// the hooks.toml Lh_gemini and Lh_vibe write through MESH_LAUNCH_HELPERS_PROBE; agy: the plugin of
// MESH_AGY_PLUGIN_PROBE) and the shipped Copilot plugin, with the installation directory replaced by @BIN@.
// Shared by the golden test (tests/agent-hooks-golden.test.ts, which also checks the answer of every case of
// SCENARIOS against what the former Python generators answered, recorded in
// tests/fixtures/golden/agent-hooks-generated.json) and the fake agent test (tests/agent-hooks-fake-agent.test.ts).
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {nativeProbe} from './native-probe.ts';

export const REPO = path.resolve(import.meta.dirname, '..');
export const GOLDEN_FILE = path.join(REPO, 'tests', 'fixtures', 'golden', 'agent-hooks-generated.json');

export interface Generated {
  claude_inline: string;
  claude_merge: string;
  gemini: unknown;
  agy: string;
  vibe: string;
  copilot: string;
}

const created: string[] = [];

/** A new private temporary directory, removed by removeTemporary. */
export function temporary(prefix: string): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  created.push(directory);
  return directory;
}

/** Remove every directory temporary and stubBin made (a test file's after hook). */
export function removeTemporary(): void {
  for (const directory of created.splice(0)) fs.rmSync(directory, {recursive: true, force: true});
}

/** A private installation directory holding executable stubs named after ``programs``. */
export function stubBin(programs: string[]): {root: string; bin: string} {
  const root = temporary('agent-hooks-');
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  for (const name of programs) fs.writeFileSync(path.join(bin, name), '#!/bin/sh\nexit 0\n', {mode: 0o755});
  return {root, bin};
}

// The user settings the merge cases start from.
const USER = {model: 'x', hooks: {
  Stop: [{hooks: [{type: 'command', command: '/home/u/own-stop', timeout: 3}]}],
  PreToolUse: [{matcher: 'Bash', hooks: [{type: 'command', command: '/old/install/bin/mesh-event claude'}]}],
  SessionStart: [{hooks: [{type: 'command', command: '/home/u/own-start'}]}]}};
const GEMINI_USER = {hooks: {BeforeAgent: [{hooks: [{type: 'command', command: '/home/u/own'}]}]}};
const VIBE_TOKEN = '123456781234567812345678';

function settingsOf(words: string[], bin: string): string {
  return words[words.indexOf('--settings') + 1]!.split(bin).join('@BIN@');
}

/** The words Launch_resume.claude_args gives for each argument list, in ``env``. */
function claudeRuns(argvs: string[][], env: Record<string, string>): string[][] {
  const input = argvs.map(args => JSON.stringify({op: 'claude_args', args})).join('\n') + '\n';
  const output = execFileSync(nativeProbe('MESH_LAUNCH_ARGS_PROBE'), [REPO], {encoding: 'utf8', input, env});
  return output.split('\n').filter(line => line !== '').map(line => {
    const words = JSON.parse(line) as unknown;
    if (!Array.isArray(words)) throw new Error(`claude_args refused: ${line}`);
    return words as string[];
  });
}

/** One launch helpers probe request; throws unless it answers ok. */
function helper(op: string, conf: string, env: Record<string, string>, fields: Record<string, unknown>): void {
  const request = {op, source_dir: REPO, conf_dir: conf, port: '47321', pty_socket: path.join(conf, 'ptyhost.sock'),
    linux: process.platform === 'linux', tokens: [VIBE_TOKEN], names: ['pinned01', 'pinned02', 'pinned03', 'pinned04'], sessions: [], env: null, ...fields};
  const answer = JSON.parse(execFileSync(nativeProbe('MESH_LAUNCH_HELPERS_PROBE'), [], {
    encoding: 'utf8', input: JSON.stringify(request), env, cwd: conf})) as Record<string, unknown>;
  if (!('ok' in answer)) throw new Error(`${op}: ${JSON.stringify(answer)}`);
}

/** What the generators produce with ``bin`` as MESH_BIN_DIR and ``extra`` added to their environment. */
export function generated(bin: string, extra: Record<string, string> = {}): Generated {
  const conf = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hooks-conf-'));
  try {
    const env = {PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: conf, TMPDIR: process.env.TMPDIR ?? '/tmp',
      MESH_BIN_DIR: bin, MESH_CONF_DIR: conf, ...extra};
    const [inline, merge] = claudeRuns([[], ['--settings', JSON.stringify(USER)]], env);
    fs.mkdirSync(path.join(conf, '.gemini'));
    fs.writeFileSync(path.join(conf, '.gemini', 'settings.json'), JSON.stringify(GEMINI_USER));
    helper('gemini', conf, env, {command: 'gemini'});
    const gemini = JSON.parse(fs.readFileSync(path.join(conf, 'gemini-home', '.gemini', 'settings.json'), 'utf8')) as
      {hooks: unknown};
    helper('vibe', conf, env, {command: 'vibe', cwd: conf});
    const vibe = fs.readFileSync(path.join(conf, 'mesh-vibe-hooks', `vibe-${VIBE_TOKEN}`, '.vibe', 'hooks.toml'), 'utf8');
    const agy = execFileSync(nativeProbe('MESH_AGY_PLUGIN_PROBE'), [], {
      encoding: 'utf8', input: JSON.stringify({source_dir: REPO, bridge: '', event: path.join(bin, 'mesh-event')}), env});
    const hooks = (JSON.parse(agy) as {ok: Record<string, string>}).ok['hooks.json']!;
    return {
      claude_inline: settingsOf(inline!, bin),
      claude_merge: settingsOf(merge!, bin),
      gemini: JSON.parse(JSON.stringify(gemini.hooks).split(bin).join('@BIN@')),
      agy: hooks.split(bin).join('@BIN@'),
      vibe: vibe.split(bin).join('@BIN@'),
      copilot: fs.readFileSync(path.join(REPO, 'copilot-mesh-plugin', 'hooks', 'hooks.json'), 'utf8'),
    };
  } finally {
    fs.chmodSync(conf, 0o700);
    for (const entry of walk(conf)) fs.chmodSync(entry, 0o700);
    fs.rmSync(conf, {recursive: true, force: true});
  }
}

/** The settings value Launch_resume.claude_args gives for ``argv``, with the installation directory as @BIN@. */
export function claudeSettings(bin: string, argv: string[], extra: Record<string, string> = {}): string {
  const env = {PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: os.tmpdir(), TMPDIR: process.env.TMPDIR ?? '/tmp',
    MESH_BIN_DIR: bin, ...extra};
  return settingsOf(claudeRuns([argv], env)[0]!, bin);
}

/** One recorded case: an installation holding ``programs``, then generated(bin, extra) or, with ``argv``,
 * claudeSettings(bin, argv(bin, recorded), extra), where recorded gives the answer of an earlier case. */
export interface Scenario {
  name: string;
  programs: string[];
  extra?: Record<string, string>;
  argv?: (bin: string, recorded: (name: string) => string) => string[];
}

const RESUMED = (bin: string, recorded: (name: string) => string) =>
  ['--settings', recorded('claude: project hook').split('@BIN@').join(bin)];

export const SCENARIOS: Scenario[] = [
  {name: 'generated: no work-read', programs: ['mesh-event']},
  {name: 'generated: work-read', programs: ['mesh-event', 'work-read']},
  ...['0', 'off', 'false', 'no', ' OFF '].map(value => ({name: `generated: switch ${JSON.stringify(value)}`,
    programs: ['mesh-event', 'work-read'], extra: {MESH_PROJECT_HOOKS: value}})),
  {name: 'claude: project hook', programs: ['mesh-event', 'work-read'], argv: () => []},
  {name: 'claude: no work-read', programs: ['mesh-event'], argv: () => []},
  {name: 'claude: no mesh-event', programs: ['work-read'], argv: () => []},
  {name: 'claude: switch off', programs: ['mesh-event', 'work-read'], extra: {MESH_PROJECT_HOOKS: '0'}, argv: () => []},
  {name: 'claude: resumed', programs: ['mesh-event', 'work-read'], argv: RESUMED},
  {name: 'claude: resumed, another installation', programs: ['mesh-event', 'work-read'],
    argv: (bin, recorded) => RESUMED(bin, recorded).map(word => word.split(bin).join('/old/install/bin'))},
  {name: 'claude: resumed, switch off', programs: ['mesh-event', 'work-read'], extra: {MESH_PROJECT_HOOKS: '0'}, argv: RESUMED},
  {name: 'claude: user work-read hook kept', programs: ['mesh-event'], argv: () => ['--settings', JSON.stringify(
    {hooks: {SessionStart: [{hooks: [{type: 'command', command: '/home/u/bin/work-read context --format text'}]}]}})]},
];

/** The answer of ``scenario`` with ``run`` as generated and ``claude`` as claudeSettings. */
export function answer(scenario: Scenario, recorded: (name: string) => string,
  run: typeof generated = generated, claude: typeof claudeSettings = claudeSettings): unknown {
  const {bin} = stubBin(scenario.programs);
  return scenario.argv ? claude(bin, scenario.argv(bin, recorded), scenario.extra) : run(bin, scenario.extra);
}

function walk(directory: string): string[] {
  const found: string[] = [];
  for (const entry of fs.readdirSync(directory, {withFileTypes: true})) {
    if (entry.isDirectory()) {
      const inner = path.join(directory, entry.name);
      found.push(inner, ...walk(inner));
    }
  }
  return found;
}
