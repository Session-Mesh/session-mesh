// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Recorded answers of a Python oracle, for the differential tests whose oracle is server.py: each answer is
// kept under a key in a JSON file of tests/fixtures/golden, so the OCaml side can still be checked against it
// once server.py is gone.
// - MESH_WRITE_VECTORS=1: the oracle runs and the file is rewritten from its answers (review the diff).
// - server.py present (and MESH_GOLDEN_ONLY unset): the oracle runs, and its answer must equal the recorded
//   one; the test goes on with the live answer.
// - server.py absent, or MESH_GOLDEN_ONLY=1: the recorded answer is used and the oracle never runs.
// Paths that change from run to run (a scratch directory, the checkout) are recorded as placeholders: every
// occurrence of the path in the answer's JSON text is replaced by its placeholder, and back when it is read.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const REPO = path.resolve(import.meta.dirname, '..', '..');
export const GOLDEN_DIR = path.join(REPO, 'tests', 'fixtures', 'golden');

/** A value computed from a string that holds run-specific paths: [candidates] lists, from an answer's JSON text,
 * the arguments it may have been computed from; [compute] computes it again from one. */
export type Derived = {name: string; candidates: (text: string) => string[]; compute: (argument: string) => string};

/** Every path under [root] in a JSON text, and every folder between it and [root], [root] included. */
export function pathsUnder(text: string, root: string): string[] {
  const found = new Set<string>([root]);
  for (const match of text.matchAll(new RegExp(`${root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[^"\\\\]*`, 'g')))
    for (let at = match[0]; at.startsWith(root) && !found.has(at); at = path.dirname(at)) found.add(at);
  return [...found];
}

export class Golden {
  readonly file: string;
  readonly write = process.env.MESH_WRITE_VECTORS === '1';
  /** Whether the oracle runs (recording, or checking its answers against the recorded ones). */
  readonly live = this.write || (process.env.MESH_GOLDEN_ONLY !== '1' && fs.existsSync(path.join(REPO, 'server.py')));
  private readonly answers: Record<string, unknown>;
  private readonly placeholders: [string, string][];
  private readonly derived: Derived[];

  /** [placeholders]: placeholder to the path it stands for in this run. [derived]: values computed from such
   * paths (a digest of a path, say), recorded as `<name(argument)>` with the argument's paths as placeholders. */
  constructor(name: string, placeholders: Record<string, string> = {}, derived: Derived[] = []) {
    this.file = path.join(GOLDEN_DIR, `${name}.json`);
    this.answers = this.write ? {} : JSON.parse(fs.readFileSync(this.file, 'utf8'));
    this.placeholders = Object.entries(placeholders).sort(([, a], [, b]) => b.length - a.length);
    this.derived = derived;
  }

  private hide(text: string): string {
    for (const [placeholder, real] of this.placeholders) text = text.replaceAll(real, placeholder);
    return text;
  }

  private show(text: string): string {
    for (const [placeholder, real] of this.placeholders) text = text.replaceAll(placeholder, real);
    return text;
  }

  private recorded(answer: unknown): unknown {
    let text = JSON.stringify(answer);
    for (const {name, candidates, compute} of this.derived)
      for (const argument of candidates(text)) {
        const value = compute(argument);
        assert.ok(value.length >= 16, `${name}: a derived value too short to be replaced safely`);
        text = text.replaceAll(value, `<${name}(${this.hide(argument)})>`);
      }
    return JSON.parse(this.hide(text));
  }

  private restored(answer: unknown): unknown {
    let text = JSON.stringify(answer);
    for (const {name, compute} of this.derived)
      text = text.replace(new RegExp(`<${name}\\(([^()<>]*(?:<[^<>]*>[^()<>]*)*)\\)>`, 'g'), (_, argument) => compute(this.show(argument)));
    return JSON.parse(this.show(text));
  }

  private check(key: string): void {
    if (!this.write && !Object.hasOwn(this.answers, key))
      throw new Error(`${path.relative(REPO, this.file)} has no answer for ${JSON.stringify(key)}: record it with MESH_WRITE_VECTORS=1`);
  }

  private keep<T>(key: string, answer: T): T {
    const recorded = this.recorded(answer);
    if (this.write) {
      assert.ok(!Object.hasOwn(this.answers, key), `two answers recorded under ${JSON.stringify(key)}`);
      this.answers[key] = recorded;
      fs.mkdirSync(GOLDEN_DIR, {recursive: true});
      fs.writeFileSync(this.file, `${JSON.stringify(this.answers, null, 1)}\n`);
    } else {
      assert.deepEqual(recorded, this.answers[key], `the oracle no longer answers as recorded for ${JSON.stringify(key)}`);
    }
    return answer;
  }

  /** The oracle's answer under [key]: computed by [oracle] when live, else the recorded one. */
  value<T>(key: string, oracle: () => T): T {
    this.check(key);
    return this.live ? this.keep(key, oracle()) : this.restored(this.answers[key]) as T;
  }

  /** As [value], for an oracle that answers asynchronously. */
  async valueAsync<T>(key: string, oracle: () => Promise<T>): Promise<T> {
    this.check(key);
    return this.live ? this.keep(key, await oracle()) : this.restored(this.answers[key]) as T;
  }
}
