// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// One side of the lifecycle replay (tests/lifecycle-replay-lib.ts) as an implementation process of
// ocaml-quint-connect's protocol "ocaml-quint-connect/step v1" (its docs/process-restarts.md): the OCaml check
// ocaml/web/lifecycle/test/lifecycle_replay_itf.ml starts it, sends each step of the replayed scenario, and asks
// for the state after each. Usage: node --experimental-strip-types tests/lifecycle-replay-impl.ts --side front|python.
// Stdout carries the protocol only; logs go to stderr. At the end of stdin, the side is stopped and the process
// exits 0.
import readline from 'node:readline';
import {itf, ReplaySide, type SideKind} from './lifecycle-replay-lib.ts';

const PROTOCOL = 'ocaml-quint-connect/step v1';
const at = process.argv.indexOf('--side');
const kind = process.argv[at + 1] as SideKind;
if (at < 0 || (kind !== 'front' && kind !== 'python')) {
  process.stderr.write('usage: lifecycle-replay-impl.ts --side front|python\n');
  process.exit(2);
}

const send = (message: unknown): void => { process.stdout.write(`${JSON.stringify(message)}\n`); };

/** A step's choices (the pick's value, or null when not consulted) as the picks of the ITF trace. */
function picks(choices: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(choices).map(([name, value]) => {
    if (value === null) return [name, {tag: 'None'}];
    const variant = value as {tag?: string; value?: unknown};
    if (variant && typeof variant === 'object' && (variant.tag === 'Some' || variant.tag === 'None')) return [name, variant];
    return [name, {tag: 'Some', value}];
  }));
}

const side = new ReplaySide(kind);
let started = false;
const lines = readline.createInterface({input: process.stdin});
try {
  for await (const line of lines) {
    const message = JSON.parse(line) as {type: string; action?: string; choices?: Record<string, unknown>};
    if (message.type === 'hello') {
      if (!started) { await side.start(); started = true; }
      send({type: 'ready', protocol: PROTOCOL});
    } else if (message.type === 'step') {
      try {
        await side.step(message.action!, picks(message.choices ?? {}));
        send({type: 'done'});
      } catch (error) {
        send({type: 'failed', message: String((error as Error).message ?? error).split('\n')[0]});
      }
    } else if (message.type === 'state') {
      send({type: 'state', state: {s: {view: itf(await side.view())}}});
    } else {
      process.stderr.write(`unexpected message ${message.type}\n`);
    }
  }
} finally {
  if (process.env.REPLAY_DEBUG) process.stderr.write(side.output());
  await side.stop();
}
process.exit(0);
