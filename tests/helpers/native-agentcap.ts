// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The agent capability matrix and entry arguments of the native port (ocaml/claude_wake), asked through the
// program mesh-claude-wake (MESH_CLAUDE_WAKE_CMD, tests/native-probes.txt): one JSON request on standard input,
// one JSON answer on standard output.
import {spawnSync} from 'node:child_process';
import {nativeProbe} from '../native-probe.ts';

export const FEATURES = ['board_mcp', 'history', 'resume', 'structured_output'] as const;

/** The answer of mesh-claude-wake to `request`; a refused request (exit 2) throws. */
export function claudeWake(request: Record<string, unknown>): Record<string, unknown> {
  const result = spawnSync(nativeProbe('MESH_CLAUDE_WAKE_CMD'), [], {input: JSON.stringify(request), encoding: 'utf8',
    env: {PATH: process.env.PATH}, timeout: 30_000});
  if (result.status !== 0) throw new Error(`mesh-claude-wake ${JSON.stringify(request)}: exit ${result.status} ${result.stderr}`);
  return JSON.parse(result.stdout) as Record<string, unknown>;
}

/** The capability row of `agent`: each feature with its status. */
export function capabilityRow(agent: string): Record<string, string> {
  return Object.fromEntries(FEATURES.map(feature => [feature, claudeWake({op: 'capability', agent, feature}).status as string]));
}

/** The arguments after the entry point when `argv` starts `agent`, or null when it is not its entry point. */
export function entryArgs(agent: string, argv: string[]): string[] | null {
  return claudeWake({op: 'entry-args', agent, argv}).args as string[] | null;
}
