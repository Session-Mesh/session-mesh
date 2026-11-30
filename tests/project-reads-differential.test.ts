// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The shared vectors of the OCaml libraries ocaml/project_reads and ocaml/work_api, run through the Python
// modules they port (projectartifacts.py, projectissues.py, portfolio.py and the work relay of server.py):
// the expected values in ocaml/project_reads/test/vectors and ocaml/work_api/test/vectors are what Python
// answers, and the OCaml tests check the same files, so the two implementations cannot drift apart.
// MESH_WRITE_VECTORS=1 rewrites the expected values from Python (review the diff before committing it).
// Needs MESH_PYTHON (a Python with aiohttp).
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, describe, test} from 'node:test';

const REPO = path.resolve(import.meta.dirname, '..');
const PYTHON = process.env.MESH_PYTHON ?? '';
const skip = !PYTHON && !process.env.MESH_REQUIRE_PROJECT_READS && !process.env.CI
  ? 'MESH_PYTHON (a Python with aiohttp) is required' : false;
const WRITE = process.env.MESH_WRITE_VECTORS === '1';
const VECTORS = path.join(REPO, 'ocaml', 'project_reads', 'test', 'vectors');
const WORK_VECTORS = path.join(REPO, 'ocaml', 'work_api', 'test', 'vectors');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'project-reads-'));
after(() => fs.rmSync(scratch, {recursive: true, force: true}));

// What both implementations share: text macros, directory layouts and the placeholders of a scenario.
const PRELUDE = `
import asyncio, json, os, pathlib, re, sys, tempfile
sys.path.insert(0, ${JSON.stringify(REPO)})
SCRATCH = sys.argv[2]
FILE = pathlib.Path(sys.argv[1])
V = json.loads(FILE.read_text())

def expand(text):
    return re.sub(r"@@pad\\((\\d+),(.*?)\\)@@", lambda m: m.group(2) * int(m.group(1)), text)

def fresh_root():
    return os.path.realpath(tempfile.mkdtemp(dir=SCRATCH))

def apply_fs(root, entries):
    for e in entries:
        p = pathlib.Path(root, e["path"])
        p.parent.mkdir(parents=True, exist_ok=True)
        kind = e["kind"]
        if kind == "dir":
            p.mkdir(parents=True, exist_ok=True)
        elif kind == "file":
            p.write_text(e.get("text", ""))
            if "mode" in e:
                p.chmod(int(e["mode"], 8))
        elif kind == "symlink":
            p.symlink_to(e["target"].replace("$ROOT", root))

def long_strings(value):
    # Long strings (padding) are compared by length and digest.
    import hashlib
    if isinstance(value, str) and len(value) > 300:
        return "$long:%d:%s" % (len(value), hashlib.sha256(value.encode("utf-8", "surrogatepass")).hexdigest()[:12])
    if isinstance(value, list):
        return [long_strings(v) for v in value]
    if isinstance(value, dict):
        return {k: long_strings(v) for k, v in value.items()}
    return value

def emit(results):
    print(json.dumps(results, ensure_ascii=False))
`;

function python(driver: string, vectorFile: string, extraEnv: Record<string, string> = {}): any {
  const home = fs.mkdtempSync(path.join(scratch, 'home-'));
  const output = execFileSync(PYTHON, ['-I', '-c', PRELUDE + driver, vectorFile, scratch], {
    cwd: scratch, encoding: 'utf8', maxBuffer: 256 << 20, timeout: 120_000,
    env: {PATH: process.env.PATH ?? '', HOME: home, TMPDIR: scratch, MESH_CONF_DIR: path.join(home, 'conf'),
      MESH_CACHE_DIR: path.join(home, 'cache'), MESH_RUNTIME_DIR: path.join(home, 'run'), MESH_PORT: '1', ...extraEnv}});
  return JSON.parse(output.trim().split('\n').at(-1)!);
}

/** Compare Python's answers with the vectors' expected values, or rewrite those. */
function check(file: string, section: string, results: any[]) {
  const document = JSON.parse(fs.readFileSync(file, 'utf8'));
  const cases = document[section];
  assert.equal(results.length, cases.length);
  if (WRITE) {
    cases.forEach((c: any, i: number) => { c.expect = results[i]; });
    fs.writeFileSync(file, JSON.stringify(document, null, 1) + '\n');
    return;
  }
  cases.forEach((c: any, i: number) => assert.deepEqual(results[i], c.expect, c.name ?? JSON.stringify(c).slice(0, 80)));
}

function eachCase(file: string, section: string, results: any[]) {
  const document = JSON.parse(fs.readFileSync(file, 'utf8'));
  document[section].forEach((c: any, i: number) => {
    test(c.name ?? `${section} ${i}`, {skip}, () => {
      if (WRITE) return;
      assert.deepEqual(results()[i], c.expect);
    });
  });
}

const PURE = `
import projectartifacts as pa
import projectissues as pi
res = {k: [] for k in ("queries", "digests", "urls", "rows", "roots")}
for c in V["queries"]:
    module = pa if c["kind"] == "artifacts" else pi
    try:
        module.query(json.loads(expand(c["body"]), object_pairs_hook=pa.pairs))
        res["queries"].append({"valid": True})
    except (ValueError, UnicodeError, RecursionError):
        res["queries"].append({"valid": False})
for c in V["digests"]:
    res["digests"].append(pa.producer_source(c["root"], c["task"])["id"])
for c in V["urls"]:
    try:
        res["urls"].append(list(pi.repository(c["source"])))
    except pa.Refusal as error:
        res["urls"].append({"refusal": [error.status, error.code]})
    except (ValueError, TypeError, AttributeError):
        res["urls"].append("error")
for c in V["rows"]:
    try:
        res["rows"].append(long_strings(pi.issue(json.loads(expand(c["row"])), c["kind"], c["repo"])))
    except (ValueError, TypeError, AttributeError):
        res["rows"].append("error")
root = fresh_root()
apply_fs(root, V["fs"])
for c in V["roots"]:
    try:
        res["roots"].append({"ok": pa.safe_root(c["path"].replace("$ROOT", root)).replace(root, "$ROOT")})
    except pa.Refusal as error:
        res["roots"].append({"refusal": [error.status, error.code]})
emit(res)
`;

describe('project artifacts and issues: the pure checks', {skip}, () => {
  const file = path.join(VECTORS, 'pure.json');
  const results = skip ? {} as any : python(PURE, file);
  for (const section of ['queries', 'digests', 'urls', 'rows', 'roots']) {
    test(section, () => check(file, section, results[section]));
  }
});
