// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Recorded answers of a Python oracle, for the differential tests whose oracle was server.py or another Python
// program: each answer is kept under a key in a JSON file of tests/fixtures/golden, and the OCaml side is checked
// against it. The oracles are gone with the Python code, so these files are frozen: they are read, never rewritten.
// (The web-front tests that record what the server the harness starts answers keep their own files in GOLDEN_DIR,
// rewritten by MESH_WRITE_VECTORS=1; they do not go through this class.)
// Paths that change from run to run (a scratch directory, the checkout) were recorded as placeholders: every
// placeholder in an answer's JSON text is replaced by the path it stands for in this run.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';

const REPO = path.resolve(import.meta.dirname, '..', '..');
export const GOLDEN_DIR = path.join(REPO, 'tests', 'fixtures', 'golden');

/** The Markdown viewer changed to progressive loading. Keep the recorded
 * escaped title, nonce and JSON source, and substitute them once into the
 * current template; do not rewrite the historic oracle. The caller supplies
 * the template in the same character encoding as the recorded body. */
export function renderRecordedMarkdown(body: string, template: string): string {
  const title = /<title>([^]*?)<\/title>/.exec(body);
  const nonce = /<script nonce="([^"]+)" src="\/viewlib\/marked\.min\.js">/.exec(body);
  const src = /<script type="application\/json" id="src">([^]*?)<\/script>/.exec(body);
  assert.ok(title && nonce && src, 'the recorded Markdown page contains all template substitutions');
  const substitutions = {title: title[1], nonce: nonce[1], src: src[1]};
  return template.replace(/\{\{(title|nonce|src)\}\}/g,
    (_, name: keyof typeof substitutions) => substitutions[name]);
}

/** A value computed from a string that holds run-specific paths, recorded as `<name(argument)>` with the argument's
 * paths as placeholders: [compute] computes it again from the argument. */
export type Derived = {name: string; compute: (argument: string) => string};

export class Golden {
  readonly file: string;
  private readonly answers: Record<string, unknown>;
  private readonly placeholders: [string, string][];
  private readonly derived: Derived[];

  /** [placeholders]: placeholder to the path it stands for in this run. [derived]: values computed from such
   * paths (a digest of a path, say). */
  constructor(name: string, placeholders: Record<string, string> = {}, derived: Derived[] = []) {
    this.file = path.join(GOLDEN_DIR, `${name}.json`);
    this.answers = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    this.placeholders = Object.entries(placeholders).sort(([, a], [, b]) => b.length - a.length);
    this.derived = derived;
  }

  private show(text: string): string {
    for (const [placeholder, real] of this.placeholders) text = text.replaceAll(placeholder, real);
    return text;
  }

  /** The answer recorded under [key], its placeholders replaced by this run's paths. */
  value<T>(key: string): T {
    if (!Object.hasOwn(this.answers, key))
      throw new Error(`${path.relative(REPO, this.file)} has no answer for ${JSON.stringify(key)}`);
    let text = JSON.stringify(this.answers[key]);
    for (const {name, compute} of this.derived)
      text = text.replace(new RegExp(`<${name}\\(([^()<>]*(?:<[^<>]*>[^()<>]*)*)\\)>`, 'g'), (_, argument) => compute(this.show(argument)));
    return JSON.parse(this.show(text)) as T;
  }
}
