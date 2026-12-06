// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The launch arguments of the native port (ocaml/launch), read through its probe
// (MESH_LAUNCH_ARGS_PROBE, tests/native-probes.txt): one JSON case per line in, one JSON result per line out.
// Shared by the per-agent resume tests; the probe is required, never skipped.
import {execFileSync} from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import {nativeProbe} from '../native-probe.ts';

export const REPO = path.resolve(import.meta.dirname, '..', '..');

/** The answers of the probe to `cases`, in order, with `env` added to a minimal environment. */
export function launchArgs(cases: Record<string, unknown>[], env: NodeJS.ProcessEnv = {}): unknown[] {
  const output = execFileSync(nativeProbe('MESH_LAUNCH_ARGS_PROBE'), [REPO], {
    cwd: REPO, encoding: 'utf8', timeout: 30_000,
    input: cases.map(c => JSON.stringify(c)).join('\n') + '\n',
    env: {PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR ?? '/tmp', ...env},
  });
  const answers = output.trimEnd().split('\n').map(line => JSON.parse(line) as Record<string, unknown>);
  for (const answer of answers) {
    if (answer && typeof answer === 'object' && 'probe_error' in answer) throw new Error(`probe: ${answer.probe_error}`);
  }
  return answers;
}

/** The resumed command line of a `kind` agent saved as `argv`, or {refused} with the refusal message. */
export function resumeArgv(kind: string, argv: string[], sid: string, env: NodeJS.ProcessEnv = {}): string[] | {refused: string} {
  const [answer] = launchArgs([{op: 'resume', kind, argv, sid}], env) as Record<string, unknown>[];
  if (answer && 'ok' in answer) return answer.ok as string[];
  if (answer && 'refused' in answer) return {refused: answer.refused as string};
  throw new Error(`resume ${kind}: ${JSON.stringify(answer)}`);
}

/** The fresh launch vector of every preset (Launch_plan.catalogue), by preset name. */
export function catalogue(env: NodeJS.ProcessEnv = {}): Record<string, string[]> {
  return launchArgs([{op: 'catalogue'}], env)[0] as Record<string, string[]>;
}

/** The option tables of the resume grammar, by agent kind. */
export type GrammarTable = {categories: Record<string, string[]>; restrictive: string[]; subcommands: string[]};
export function grammarTables(): Record<string, GrammarTable> {
  return launchArgs([{op: 'tables'}])[0] as Record<string, GrammarTable>;
}

/** The outcome of one launch helper run (ocaml/launch_helpers, MESH_LAUNCH_HELPERS_PROBE): `op` with `command`
 * for a mesh on `port` with its configuration in `confDir`, in an environment of `env` alone. */
export function launchHelper(op: string, command: string, env: NodeJS.ProcessEnv,
  {confDir = '/c', port = '7701'}: {confDir?: string; port?: string} = {}): Record<string, unknown> {
  const output = execFileSync(nativeProbe('MESH_LAUNCH_HELPERS_PROBE'), [], {
    cwd: REPO, encoding: 'utf8', timeout: 30_000, env: {PATH: process.env.PATH, ...env},
    input: JSON.stringify({op, command, source_dir: REPO, conf_dir: confDir, port, pty_socket: '/run/mesh/ptyhost.sock',
      linux: process.platform === 'linux'}),
  });
  return JSON.parse(output) as Record<string, unknown>;
}

/** The words of a POSIX shell line made of plain words, single-quoted and double-quoted strings (no expansion). */
export function shellWords(line: string): string[] {
  const words: string[] = [];
  let word: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (c === ' ' || c === '\t' || c === '\n') {
      if (word !== null) words.push(word);
      word = null;
    } else if (c === "'") {
      const end = line.indexOf("'", i + 1);
      if (end < 0) throw new Error(`unclosed quote in ${line}`);
      word = (word ?? '') + line.slice(i + 1, end);
      i = end;
    } else if (c === '"') {
      word = word ?? '';
      for (i++; i < line.length && line[i] !== '"'; i++) {
        if (line[i] === '\\' && '"\\$`\n'.includes(line[i + 1] ?? '')) i++;
        word += line[i];
      }
      if (i >= line.length) throw new Error(`unclosed quote in ${line}`);
    } else if (c === '\\') {
      word = (word ?? '') + (line[++i] ?? '');
    } else {
      word = (word ?? '') + c;
    }
  }
  if (word !== null) words.push(word);
  return words;
}

/** What Mesh adds to the command line of a `kind` agent it launches or restores (Launch_inject.inject, through
 * MESH_RESTORE_LAUNCH_PROBE), with the installation read from `env` alone. */
export function inject(kind: string, argv: string[], env: NodeJS.ProcessEnv): string[] {
  const output = execFileSync(nativeProbe('MESH_RESTORE_LAUNCH_PROBE'), [REPO], {
    cwd: REPO, encoding: 'utf8', timeout: 30_000, env: {PATH: process.env.PATH, HOME: os.tmpdir(), ...env},
    input: JSON.stringify([{op: 'inject', kind, argv}]),
  });
  const [answer] = JSON.parse(output) as Record<string, unknown>[];
  if (!answer || !('ok' in answer)) throw new Error(`inject ${kind}: ${JSON.stringify(answer)}`);
  return answer.ok as string[];
}

/** A TOML document read by the native reader (Launch_toml), as plain values (dates as their text). */
export function toml(text: string): unknown {
  const plain = (v: any): unknown => {
    if (Array.isArray(v)) return v.map(plain);
    if ('tbl' in v) return Object.fromEntries((v.tbl as [string, unknown][]).map(([k, x]) => [k, plain(x)]));
    if ('s' in v) return v.s;
    if ('b' in v) return v.b;
    if ('i' in v) return Number(v.i);
    if ('f' in v) return Number(v.f);
    return Object.values(v)[0];
  };
  const read = launchArgs([{op: 'toml', text}])[0] as Record<string, unknown>;
  if ('error' in read) throw new Error(`TOML ${read.error}: ${text}`);
  return plain(read);
}
