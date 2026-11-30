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
    return re.sub(r"@@pad\\((\\d+),(.*?)\\)@@", lambda m: m.group(2) * int(m.group(1)), text).replace("@@at@@", "@")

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

/** One line per case: the vectors are data, and the diff of a changed case stays readable. */
function format(document: Record<string, unknown>): string {
  const entries = Object.entries(document).map(([key, value]) => Array.isArray(value)
    ? `${JSON.stringify(key)}: [\n${value.map(item => JSON.stringify(item)).join(',\n')}\n]`
    : `${JSON.stringify(key)}: ${JSON.stringify(value)}`);
  return `{\n${entries.join(',\n')}\n}\n`;
}

/** Compare Python's answers with the vectors' expected values, or rewrite those. */
function check(file: string, section: string, results: any[]) {
  const document = JSON.parse(fs.readFileSync(file, 'utf8'));
  const cases = document[section];
  assert.equal(results.length, cases.length);
  if (WRITE) {
    cases.forEach((c: any, i: number) => { c.expect = results[i]; });
    fs.writeFileSync(file, format(document));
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
        res["urls"].append(list(pi.repository(json.loads(expand(json.dumps(c["source"]))))))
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

const CTX = {project_id: 'project_one', source_id: 'roster', boot: 'a'.repeat(64), machine_id: 'machine_one',
  revision: 'cfg1_' + 'b'.repeat(64)};

// A scenario: the native host and the producer are scripted; what Python answers, and what it asked of both,
// is the expected value.
const SCENARIO = `
class Scripted:
    def __init__(self, root):
        self.root, self.digests = root, {}

    def subst(self, v):
        if isinstance(v, str):
            return v.replace("$ROOT", self.root)
        if isinstance(v, list):
            return [self.subst(x) for x in v]
        if isinstance(v, dict):
            if set(v) == {"$source"}:
                root, task = v["$source"]
                source = pa.producer_source(self.subst(root), task)
                self.digests.setdefault(source["id"], "$source[%d]" % len(self.digests))
                return source
            if set(v) == {"$float"}:
                return float(v["$float"])
            if set(v) == {"$pad"}:
                n, unit = v["$pad"]
                return unit * n
            return {self.subst(k): self.subst(x) for k, x in v.items()}
        return v

    def normal(self, v):
        if isinstance(v, str):
            return self.digests.get(v, v.replace(self.root, "$ROOT"))
        if isinstance(v, list):
            return [self.normal(x) for x in v]
        if isinstance(v, dict):
            return {self.normal(k): self.normal(x) for k, x in v.items()}
        return v

def host_reply(case, s, request, target, step):
    by_kind = case.get("by_kind", {})
    selector = case.get("selector")
    defaults = {"project": {"kind": "project", "plan": {"repository": False, "source_ids": ["roster"]}},
                "source": {"kind": "source", "source": {"id": "roster", "kind": "roster", "label": "Configured", "selector": selector}}}
    settings = by_kind.get(target["kind"], defaults[target["kind"]]) if target["kind"] in by_kind else defaults[target["kind"]]
    if step and ("by_kind_" + target["kind"]) in step:
        settings = step["by_kind_" + target["kind"]]
    reply = {"kind": "mesh-project-reply", "version": 1, "op": "project_read", "status": "ok", "boot": request["boot"],
             "machine_id": request["machine_id"], "revision": request["revision"], "project": {"id": request["project_id"]},
             "observation_settings": settings}
    if step:
        if "replace" in step:
            return s.subst(step["replace"])
        reply.update(s.subst(step.get("patch", {})))
        for key in step.get("drop", []):
            reply.pop(key, None)
    return s.subst(reply)

async def scenario(case):
    from aiohttp import web
    from types import SimpleNamespace
    root = fresh_root()
    apply_fs(root, case.get("fs", V.get("fs", [])))
    s = Scripted(root)
    for name in ("MESH_PROJECT_ROSTER_CLI", "MESH_PROJECT_ROSTER_PIPELINE_CLI"):
        os.environ.pop(name, None)
    os.environ.update(case.get("env", {}))
    request = {**CTX, **case["query"]}
    request = {**request, **{k: s.subst(v) for k, v in request.items() if isinstance(v, str)}}
    host_calls, cli_calls = [], []
    steps, script = list(case.get("host_seq", [])), [dict(item) for item in case.get("cli", [])]

    async def host(body):
        assert body["op"] == "project_read" and body["version"] == 1
        host_calls.append(body["settings"])
        step = steps.pop(0) if steps else None
        if case.get("hang"):
            await asyncio.Future()
        if step and "http" in step:
            raise web.HTTPServiceUnavailable(text=step["http"])
        return host_reply(case, s, request, body["settings"], step)

    async def run(self, executable, args, *, allow_list=False):
        cli_calls.append({"exe": executable.replace(root, "$ROOT") if executable else executable, "argv": [a.replace(root, "$ROOT") for a in args]})
        if not script:
            raise ValueError("script exhausted")
        item = script.pop(0)
        if "refuse" in item:
            raise pa.Refusal(*item["refuse"])
        return s.subst(item["result"])

    pa.Reader.run = run
    pa.DEADLINE = case.get("deadline", 30)
    reader = pa.Reader(host)
    transport = SimpleNamespace(is_closing=lambda: True) if case.get("closed") else None
    out = {"reply": None, "http": None}
    try:
        out["reply"] = await reader.request(pa.query(request), transport)
    except web.HTTPException as error:
        out["http"] = [error.status, error.text]
    out["reply"] = s.normal(long_strings(out["reply"]))
    out["host_calls"] = host_calls
    out["cli_calls"] = cli_calls
    out["left_over"] = {"host": len(steps), "cli": len(script)}
    return out
`;

const ARTIFACT_SCENARIOS = `
import projectartifacts as pa
CTX = ${JSON.stringify(CTX)}
${SCENARIO}
async def main():
    return [await scenario(case) for case in V["scenarios"]]
emit(asyncio.run(main()))
`;

describe('project artifacts: the reader against scripted hosts and producers', {skip}, () => {
  const file = path.join(VECTORS, 'artifacts.json');
  const results = skip ? [] : python(ARTIFACT_SCENARIOS, file);
  test('scenarios', () => check(file, 'scenarios', results));
});

const ISSUES = `
import re
import projectartifacts as pa
import projectissues as pi
CTX = ${JSON.stringify(CTX)}
${SCENARIO}
ISO = re.compile(r"^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d(\\.\\d{6})?\\+00:00$")

def prepare(case, root):
    entries = [{"path": "bin/" + name, "kind": "file", "text": "#!/bin/sh\\n", "mode": "755"} for name in case.get("bins", [])]
    apply_fs(root, case.get("fs", V.get("fs", [])) + entries)
    os.environ["PATH"] = os.path.join(root, "bin")

def issue_host(case, s, request, target, step, calls):
    source = (step or {}).get("by_source", case["source"])
    case = {**case, "by_kind": case.get("by_kind", {"source": {"kind": "source", "source": source}})}
    if step and "by_source" in step:
        step = {**step, "by_kind_source": {"kind": "source", "source": step["by_source"]}}
    return host_reply(case, s, request, target, step)

def scripted_run(s, root, script, cli_calls):
    async def run(self, executable, args, *, allow_list=False):
        cli_calls.append({"exe": executable.replace(root, "$ROOT") if executable else executable, "argv": [a.replace(root, "$ROOT") for a in args]})
        if not script:
            raise ValueError("script exhausted")
        item = script.pop(0)
        if "refuse" in item:
            raise pa.Refusal(*item["refuse"])
        return s.subst(item["result"])
    return run

def iso_normal(value):
    if isinstance(value, dict):
        return {k: ("$iso" if k == "observed_at" and isinstance(x, str) and ISO.match(x) else iso_normal(x)) for k, x in value.items()}
    return value

async def issue_scenario(case):
    from aiohttp import web
    from types import SimpleNamespace
    root = fresh_root()
    prepare(case, root)
    s = Scripted(root)
    request = {**CTX, "source_id": "forge", "page": 1, **case.get("query", {})}
    request.pop("kind", None)
    host_calls, cli_calls = [], []
    steps, script = list(case.get("host_seq", [])), [dict(item) for item in case.get("cli", [])]
    async def host(body):
        host_calls.append(body["settings"])
        step = steps.pop(0) if steps else None
        if step and "http" in step:
            raise web.HTTPServiceUnavailable(text=step["http"])
        return issue_host(case, s, request, body["settings"], step, host_calls)
    pa.Reader.run = scripted_run(s, root, script, cli_calls)
    reader = pi.Reader(host)
    transport = SimpleNamespace(is_closing=lambda: True) if case.get("closed") else None
    out = {"reply": None, "http": None}
    try:
        out["reply"] = await reader.request(pi.query(request), transport)
    except web.HTTPException as error:
        out["http"] = [error.status, error.text]
    out["reply"] = iso_normal(s.normal(long_strings(out["reply"])))
    out["host_calls"], out["cli_calls"] = host_calls, cli_calls
    out["left_over"] = {"host": len(steps), "cli": len(script)}
    return out

async def main():
    return [await issue_scenario(case) for case in V["scenarios"]]
emit(asyncio.run(main()))
`;

describe('project issues: the reader against scripted hosts and providers', {skip}, () => {
  const file = path.join(VECTORS, 'issues.json');
  const results = skip ? [] : python(ISSUES, file);
  test('scenarios', () => check(file, 'scenarios', results));
});

const ROUTES = `
import projectartifacts as pa
import projectissues as pi
from aiohttp import web, streams
from aiohttp.test_utils import make_mocked_request
from unittest import mock
from types import SimpleNamespace
CTX = ${JSON.stringify(CTX)}
${SCENARIO}
ISO = re.compile(r"^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d(\\.\\d{6})?\\+00:00$")

def iso_normal(value):
    if isinstance(value, dict):
        return {k: ("$iso" if k == "observed_at" and isinstance(x, str) and ISO.match(x) else iso_normal(x)) for k, x in value.items()}
    return value

async def route(case):
    root = fresh_root()
    entries = [{"path": "bin/" + name, "kind": "file", "text": "#!/bin/sh\\n", "mode": "755"} for name in case.get("bins", [])]
    apply_fs(root, V["fs"] + entries)
    s = Scripted(root)
    issues = case["route"] == "issues"
    for name in ("MESH_PROJECT_ROSTER_CLI", "MESH_PROJECT_ROSTER_PIPELINE_CLI"):
        os.environ.pop(name, None)
    os.environ.update(case.get("env", {}))
    os.environ["PATH"] = os.path.join(root, "bin")
    request = {**CTX, **({"page": 1, "source_id": "forge"} if issues else {}), **case.get("query", {})}
    if issues:
        request.pop("kind", None)
    steps, script, cli_calls = list(case.get("host_seq", [])), [dict(item) for item in case.get("cli", [])], []
    async def host(body):
        step = steps.pop(0) if steps else None
        if step and "http" in step:
            raise web.HTTPServiceUnavailable(text=step["http"])
        if issues:
            by = {"source": {"kind": "source", "source": case["source"]}}
            return host_reply({**case, "by_kind": case.get("by_kind", by)}, s, request, body["settings"], step)
        return host_reply({**case, "selector": case.get("selector")}, s, request, body["settings"], step)
    async def run(self, executable, args, *, allow_list=False):
        if not script:
            raise ValueError("script exhausted")
        item = script.pop(0)
        if "refuse" in item:
            raise pa.Refusal(*item["refuse"])
        return s.subst(item["result"])
    pa.Reader.run = run
    app = web.Application()
    module = pi if issues else pa
    app[pi.KEY if issues else pa.READER] = (pi if issues else pa).Reader(host)
    data = (expand(case["body"]) if "body" in case else json.dumps(request)).encode()
    payload = streams.StreamReader(mock.Mock(), 2 ** 16, loop=asyncio.get_running_loop())
    payload.feed_data(data)
    payload.feed_eof()
    transport = mock.Mock()
    transport.is_closing = lambda: False
    http = make_mocked_request("POST", "/x", payload=payload, app=app, transport=transport)
    try:
        response = await module.handle(http)
    except web.HTTPException as error:
        return {"status": error.status, "text": None if error.status == 413 else error.text}
    body = json.loads(response.body)
    wire = response.body
    return {"status": response.status, "content_type": response.content_type, "cache": response.headers.get("Cache-Control"),
            "body": iso_normal(s.normal(long_strings(body))), "ascii_wire": all(b < 128 for b in wire) if issues and "issue-result-capacity" in wire.decode() else None}

async def main():
    return [await route(case) for case in V["routes"]]
emit(asyncio.run(main()))
`;

describe('project artifacts and issues: the routes', {skip}, () => {
  const file = path.join(VECTORS, 'routes.json');
  const results = skip ? [] : python(ROUTES, file);
  test('routes', () => check(file, 'routes', results));
});

// The real runner of public programs: scripts under /bin/sh, never the network or the user's configuration.
const RUNNER = `
import projectartifacts as pa
import time

def result(run):
    try:
        return {"ok": long_strings(run)}
    except pa.Refusal as error:
        return {"refusal": [error.status, error.code]}

async def main():
    root = fresh_root()
    os.mkdir(os.path.join(root, "bin"))
    pathlib.Path(root, "plain").write_text("#!/bin/sh\\nprintf '{}'\\n")
    pathlib.Path(root, "noshebang").write_text("printf '{}'\\n")
    pathlib.Path(root, "noshebang").chmod(0o755)
    reader = pa.Reader(None)
    out = {"cases": [], "raws": []}
    for i, case in enumerate(V["cases"]):
        script = os.path.join(root, "case%d.sh" % i)
        pathlib.Path(script).write_text("#!/bin/sh\\n" + case["script"] + "\\n")
        pathlib.Path(script).chmod(0o755)
        try:
            value = await reader.run(script, case["args"], allow_list=case["allow_list"])
            out["cases"].append({"ok": long_strings(value)})
        except pa.Refusal as error:
            out["cases"].append({"refusal": [error.status, error.code]})
    for case in V["raws"]:
        executable = case["executable"].replace("$ROOT", root) if case["executable"] else case["executable"]
        try:
            value = await reader.run(executable, case["args"], allow_list=case["allow_list"])
            out["raws"].append({"ok": value})
        except pa.Refusal as error:
            out["raws"].append({"refusal": [error.status, error.code]})
    return out
emit(asyncio.run(main()))
`;

describe('the public program runner', {skip}, () => {
  const file = path.join(VECTORS, 'runner.json');
  const results = skip ? {} as any : python(RUNNER, file);
  test('programs', () => check(file, 'cases', results.cases));
  test('executables', () => check(file, 'raws', results.raws));
});

const PORTFOLIO = `
import base64
import portfolio

def inventory_of(case):
    return portfolio.observed_inventory(case["sessions"], listed=case.get("listed", True), observed_at=case.get("observed_at", 1.5))

def mutate(selector, op):
    kind, arg = op.get("mutate"), op.get("arg")
    if kind == "suffix":
        return selector + arg
    if kind == "prefix":
        return arg + selector
    nonce, mac = selector.split(".")
    if kind == "nonce":
        return arg + "." + mac
    if kind == "mac":
        return nonce + "." + arg
    if kind == "truncate":
        return selector[:-arg]
    return selector

def write_observer(root, name, mode, script=None):
    bin_dir = os.path.join(root, "_opam", "bin")
    os.makedirs(bin_dir, exist_ok=True)
    path = os.path.join(bin_dir, name)
    pathlib.Path(path).write_text("#!/bin/sh\\n" + (script or "printf '{}'") + "\\n")
    pathlib.Path(path).chmod(0o755 if mode == "script" else 0o644)

async def collect(case):
    inv = inventory_of(case)
    root = fresh_root()
    if case["results"] is None:
        runner = None
        if case.get("installed") in ("plain", "script"):
            write_observer(root, "gitwright-worktree-observe", case["installed"], case.get("script"))
    else:
        async def runner(executable, cwd):
            result = case["results"].get(cwd, case["results"].get("default"))
            if result == "raise":
                raise RuntimeError("observer failed")
            return result
    await portfolio.collect_worktrees(inv, root=root, observed_at=case["observed_at"], runner=runner)
    return inv["worktrees"]

async def run_diffs():
    root = fresh_root()
    out = []
    for i, case in enumerate(V["diffRuns"]):
        write_observer(root, "gitwright-contextual-diff", "script", case["script"])
        out.append(await portfolio._run_contextual_diff(portfolio.contextual_diff_path(root), "/cwd with space"))
    return out

def selectors(case):
    portfolio._diff_selectors.clear()
    key = case["key"].encode()
    inv = portfolio.observed_inventory(case["sessions"], listed=True, observed_at=1.5)
    inv["worktrees"] = {"state": "observed", "directories": [{"cwd": c, "state": "observed"} for c in case["observed"]]}
    portfolio.attach_diff_selectors(inv, key=key, now=case["now"])
    issued = [row["diff_selector"] for row in inv["mesh_sessions"]["directories"] if "diff_selector" in row]
    out = {"issued": len(issued), "shapes": sorted({(len(x), x.count(".")) for x in issued}), "ops": []}
    for op in case["ops"]:
        selector = op["literal"] if "literal" in op else mutate(issued[op["issued"]], op)
        live = case["sessions"] if op.get("live") == "sessions" else op.get("live", [])
        got = portfolio.revalidate_diff_selector(selector, live, key=key, now=op.get("now", case["now"]))
        entry = {"cwd": got}
        if op.get("check") == "opaque":
            entry["leaks"] = any(w in issued[0] for w in ("/only/observed", "diff"))
        out["ops"].append(entry)
    return out

res = {"inventories": [inventory_of(c) for c in V["inventories"]],
       "observer": [portfolio.parse_observer_output(c["raw"]) for c in V["observer"]],
       "diff": [portfolio.parse_contextual_diff_output(c["raw"]) for c in V["diff"]],
       "collects": [asyncio.run(collect(c)) for c in V["collects"]],
       "diffRuns": asyncio.run(run_diffs()),
       "selectors": [selectors(c) for c in V["selectors"]]}
emit(res)
`;

describe('portfolio: inventory, observers and diff selectors', {skip}, () => {
  const file = path.join(VECTORS, 'portfolio.json');
  const results = skip ? {} as any : python(PORTFOLIO, file);
  for (const section of ['inventories', 'observer', 'diff', 'collects', 'diffRuns', 'selectors']) {
    test(section, () => check(file, section, results[section]));
  }
});

// The work relay of server.py (work_program, work_child_env, api_work, api_projects) and the lookup of the
// work programs, with fake programs under /bin/sh and a scripted project host.
const WORK = `
import re
import server
import fsutil
from aiohttp import web, streams
from aiohttp.test_utils import make_mocked_request
from unittest import mock

def request_of(case, data, path="/api/work/v1"):
    headers = {}
    if case.get("authorization"):
        headers["Authorization"] = "Bearer x"
    if case.get("content_type") is not None:
        headers["Content-Type"] = case["content_type"]
    payload = streams.StreamReader(mock.Mock(), 2 ** 16, loop=asyncio.get_running_loop())
    payload.feed_data(data)
    payload.feed_eof()
    server.has_owner_cookie = lambda request: case.get("cookie", True)
    return make_mocked_request("POST", path, headers=headers, payload=payload)

def programs():
    async def main():
        out = []
        for case in V["programs"]:
            request = request_of(case, b"")
            try:
                out.append(server.work_program(request, expand(case["body"]).encode()))
            except web.HTTPException as error:
                out.append(error.status)
        return out
    return asyncio.run(main())

def envs():
    out = []
    for case in V["envs"]:
        os.environ.clear()
        os.environ.update(case["environ"])
        out.append(server.work_child_env())
    return out

def helpers(root):
    out = []
    for case in V["helpers"]:
        shutil_root = os.path.join(root, "case%d" % len(out))
        os.makedirs(shutil_root)
        apply_fs(shutil_root, case["fs"])
        os.environ.clear()
        os.environ.update({k: v.replace("$ROOT", shutil_root) for k, v in case["environ"].items()})
        try:
            found = fsutil.helper_command(case["program"])
            out.append(found.replace(shutil_root, "$ROOT") if found else found)
        except ValueError:
            out.append("error")
    return out

def relays(root):
    async def one(case, index):
        base = os.path.join(root, "relay%d" % index)
        os.makedirs(os.path.join(base, "bin"))
        for name in ("read", "write"):
            if case.get(name) is not None:
                path = os.path.join(base, "bin", "work-" + name)
                pathlib.Path(path).write_text("#!/bin/sh\\n" + case[name] + "\\n")
                pathlib.Path(path).chmod(int(case.get("mode", "755"), 8))
        os.environ.clear()
        os.environ.update(case.get("env", {}))
        os.environ["MESH_BIN_DIR"] = case.get("env_bin", os.path.join(base, "bin"))
        text = os.environ.get("MESH_WORK_READ_TIMEOUT", "5").strip()
        server.WORK_TIMEOUT = (float(text) if re.fullmatch(r"\\d{1,5}(\\.\\d+)?", text) else 0) or 5.0
        data = expand(case["body"]).encode()
        request = request_of(case, data)
        try:
            response = await server.api_work(request)
        except web.HTTPException as error:
            return {"status": error.status, "text": error.text}
        except ValueError:
            return {"status": 500}
        return {"status": response.status, "content_type": response.content_type, "cache": response.headers.get("Cache-Control"),
                "body": response.body.decode("utf-8", "replace") if len(response.body) < 5000 else "$long:%d" % len(response.body)}
    async def main():
        return [await one(case, i) for i, case in enumerate(V["relays"])]
    return asyncio.run(main())

def projects():
    async def one(case):
        seen = []
        async def host(body):
            seen.append(body)
            if "http" in case:
                raise web.HTTPServiceUnavailable(text=case["http"])
            return case.get("reply")
        server.host = host
        request = request_of(case, expand(case["body"]).encode(), "/api/projects/v1")
        try:
            response = await server.api_projects(request)
        except web.HTTPException as error:
            return {"status": error.status, "text": None if error.status == 413 else error.text, "host_calls": len(seen)}
        out = {"status": response.status, "content_type": response.content_type, "cache": response.headers.get("Cache-Control"),
               "body": json.loads(response.body), "host_calls": len(seen)}
        if case.get("echo"):
            out["host_received"] = seen[0]
        return out
    async def main():
        return [await one(case) for case in V["projects"]]
    return asyncio.run(main())

root = fresh_root()
emit({"programs": programs(), "envs": envs(), "helpers": helpers(root), "relays": relays(root), "projects": projects()})
`;

describe('the work relay and the project host relay', {skip}, () => {
  const file = path.join(WORK_VECTORS, 'work.json');
  const results = skip ? {} as any : python(WORK, file);
  for (const section of ['programs', 'envs', 'helpers', 'relays', 'projects']) {
    test(section, () => check(file, section, results[section]));
  }
});
