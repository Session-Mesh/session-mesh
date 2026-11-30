// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Differential vectors of the OCaml library `mesh_g5_routes` (ocaml/g5_routes): the cases below are generated from
// fixed seeds, run through the real Python code of server.py (the account routes, the helper-envelope check, the
// elevation window, the launch-settings routes, the alias helpers, the config projections) with `python3 -I` from
// a scratch directory, and compared with the vectors committed in ocaml/g5_routes/test/vectors, which
// `dune runtest ocaml/g5_routes` replays through the OCaml code. Regenerate the committed files with
// MESH_WRITE_VECTORS=1. The Python interpreter is MESH_PYTHON (python3 by default) and must have the server's
// dependencies (aiohttp). The routes run as handlers on aiohttp's mocked requests, with the helper, the clock, the
// nonce source and the writes of launchsettings replaced by stubs the vectors describe.
import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {describe, test} from 'node:test';

const REPO = path.resolve(import.meta.dirname, '..');
const DIR = path.join(REPO, 'ocaml', 'g5_routes', 'test', 'vectors');
const WRITE = process.env.MESH_WRITE_VECTORS === '1';
const PYTHON = process.env.MESH_PYTHON || 'python3';
const skip = spawnSync(PYTHON, ['-I', '-c', 'import aiohttp'], {encoding: 'utf8'}).status === 0 || WRITE
  ? false : `${PYTHON} lacks aiohttp (set MESH_PYTHON)`;

const DRIVER = String.raw`
import asyncio, secrets, shlex, types, time as _time
from unittest import mock
import server, launchsettings, launchplan, ptyhost
from aiohttp import web, streams
from aiohttp.test_utils import make_mocked_request

HOST = "h.test"

def norm(resp):
    cookie = None
    for name, m in resp.cookies.items():
        cookie = {"name": name, "value": m.value, "max_age": m["max-age"], "path": m["path"],
                  "secure": bool(m["secure"]), "httponly": bool(m["httponly"]), "samesite": m["samesite"]}
    ctype = resp.content_type
    text = resp.text if resp.text is not None else (resp.body or b"").decode()
    is_json = ctype == "application/json"
    return {"status": resp.status, "json": is_json, "body": text,
            "no_store": resp.headers.get("Cache-Control") == "no-store",
            "retry_after": resp.headers.get("Retry-After"), "cookie": cookie}

async def mk(method, path, headers, body):
    loop = asyncio.get_running_loop()
    payload = streams.StreamReader(mock.Mock(_reading_paused=False), 2**16, loop=loop)
    if body:
        payload.feed_data(body)
    payload.feed_eof()
    return make_mocked_request(method, path, headers=headers, payload=payload)

def owner_headers(r):
    h = {"Host": HOST}
    if r.get("authorization") is not None:
        h["Authorization"] = r["authorization"]
    if r.get("cookie", True):
        h["Cookie"] = server.COOKIE + "=" + server.cookie_value()
    if r.get("origin") is not None:
        h["Origin"] = r["origin"]
    if r.get("sec_fetch_site") is not None:
        h["Sec-Fetch-Site"] = r["sec_fetch_site"]
    if r.get("content_type") is not None:
        h["Content-Type"] = r["content_type"]
    return h

async def call(handler, request):
    try:
        return norm(await handler(request))
    except web.HTTPException as exc:
        return norm(exc)

# ---- envelope ----
def sec_envelope(cases):
    out = []
    for c in cases:
        reply = server._profile_envelope(c["op"], c["exit"], c["out"].encode("utf-8"))
        out.append(None if reply is None else [reply["http_status"], reply["ok"]])
    return out

# ---- accounts handler ----
async def sec_accounts(cases):
    out = []
    for c in cases:
        r = c["request"]
        server.ACCOUNTS_QUEUE["pending"] = c["pending"]
        seen = []
        async def fake_run(authority, op=None, body=None, **kw):
            seen.append([authority, op, body.decode()])
            return None if c["ran"] is None else (c["ran"][0], c["ran"][1].encode("utf-8"))
        async def fake_host(_):
            return []
        server._profile_run = fake_run
        server.host = fake_host
        server._qualify_profiles = lambda profiles, sessions: list(reversed(profiles))
        server.NATIVE_SWITCH_QUALIFIED = c["qualify"]
        headers = owner_headers(r)
        path = c["op"] + ("?a=1" if r.get("query") else "")
        body = r["body"].encode("utf-8") if r.get("body") is not None else b""
        req = await mk(r["method"], path, headers, body)
        res = await call(server.api_accounts, req)
        out.append({"reply": res, "pending": server.ACCOUNTS_QUEUE["pending"], "ran": seen})
    return out

# ---- managed launch and provision capabilities ----
async def sec_managed(cases):
    out = []
    for c in cases:
        server.ACCOUNTS_QUEUE["pending"] = c["pending"]
        async def fake_run(authority, op=None, body=None, *, managed_ref=None):
            if authority == "managed-launch" and not server._managed_profile_ref(managed_ref):
                raise ValueError("unexpected")
            return None if c["ran"] is None else (c["ran"][0], c["ran"][1].encode("utf-8"))
        server._profile_run = fake_run
        if c["kind"] == "capabilities":
            out.append(await server._provision_capabilities())
        else:
            try:
                out.append({"ok": await server._managed_launch_context(c["ref"])})
            except web.HTTPConflict as exc:
                out.append({"refused": exc.text})
    return out

# ---- elevation and launch routes ----
class Clock:
    def __init__(self): self.values = [0.0]
    def monotonic(self):
        return self.values.pop(0) if len(self.values) > 1 else self.values[0]
    def __getattr__(self, name): return getattr(_time, name)

async def sec_config(scripts):
    out = []
    clock = Clock()
    server.time = clock
    server.TOKEN = "sekret-token"
    counter = [0]
    def token_urlsafe(n=32):
        counter[0] += 1
        return "nonce-%d" % counter[0]
    secrets.token_urlsafe = token_urlsafe
    server.launch_projection = lambda: {"stub": "launch"}
    server.runner_settings_projection = lambda values=None: {"stub_runner": values}
    server.apply_launch_settings = lambda s, r: None
    server.apply_agent_options = lambda s, r: None
    server.parse_launch_options = lambda kind, value, agents=None: stub_parse(kind, value)
    launchplan.refusal = lambda kind, tokens: "--yolo" if "--yolo" in tokens else None
    for script in scripts:
        server.ELEVATIONS.clear(); server.ELEVATION_FAILURES.clear()
        counter[0] = 0
        results = []
        for step in script["steps"]:
            clock.values = list(step["t"])
            trace = []
            def conflict(code, message): return launchsettings.ConflictError(code, message)
            def outcome(name):
                o = step.get("stub", {"kind": "ok"})
                trace.append(name)
                if o["kind"] == "conflict": raise conflict(o["code"], o["message"])
                if o["kind"] == "invalid": raise launchsettings.InvalidLaunchSettings(o["message"])
                if o["kind"] == "oserror": raise OSError(5, o["message"])
                return o
            def write_update(enabled, roots, revision, applied, deny=None):
                outcome("write_update"); trace[-1] = ["write_update", enabled, roots, revision, applied]
                return (None, "new-revision")
            def write_options(path, changes, revision):
                o = outcome("write_agent_options"); trace[-1] = ["write_agent_options", {k: list(v) for k, v in changes.items()}, revision]
                return ({}, "new-options-revision")
            def write_runner(path, changes):
                outcome("write_runner_settings"); trace[-1] = ["write_runner_settings", changes]
                return {"written": changes}
            launchsettings.write_update = write_update
            launchsettings.write_agent_options = write_options
            launchsettings.write_runner_settings = write_runner
            server.LAUNCH_REVISION = step.get("launch_revision")
            server.AGENT_OPTIONS_REVISION = step.get("options_revision")
            owner = step.get("owner_value", "owner-A")
            server.cookie_value = lambda: owner
            r = {"cookie": step.get("cookie", True), "authorization": step.get("authorization")}
            headers = owner_headers(r)
            if step.get("elev_cookie") is not None:
                headers["Cookie"] = "; ".join(x for x in (headers.get("Cookie"), "mesh_elev=" + step["elev_cookie"]) if x)
            body = step["body"].encode("utf-8") if step.get("body") is not None else b""
            if step.get("content_type") is not None: headers["Content-Type"] = step["content_type"]
            if step.get("content_length"): headers["Content-Length"] = str(len(body))
            path = {"elevate": "/api/config/elevate", "revoke": "/api/config/elevate/revoke", "launch": "/api/config/launch",
                    "options": "/api/config/launch-options", "left": "/api/config"}[step["action"]]
            if step.get("query"): path += "?a=1"
            req = await mk("POST", path, headers, body)
            if step["action"] == "left":
                results.append({"left": server.elevation_seconds_left(req)}); continue
            handler = {"elevate": server.api_config_elevate, "revoke": server.api_config_elevate_revoke,
                       "launch": server.api_config_launch, "options": server.api_config_launch_options}[step["action"]]
            if step["action"] == "options":
                server.launchsettings.KNOWN_AGENTS = frozenset(script["known"])
            res = await call(handler, req)
            results.append({"reply": res, "trace": trace})
        out.append(results)
    return out

def stub_parse(kind, value):
    if value is None: return ()
    if not isinstance(value, str): raise web.HTTPBadRequest(text="Options must be a string")
    if "BAD" in value: raise web.HTTPBadRequest(text="stub bad options")
    return tuple(value.split())


# ---- aliases and helpers ----
def err(f, *a):
    try: return {"ok": f(*a)}
    except server.AccountsUnavailable as exc: return {"error": str(exc)}

async def sec_aliases(cases):
    out = []
    for c in cases:
        k = c["fn"]
        if k == "valid_account":
            r = err(server._valid_account, c["value"])
            out.append({"error": r["error"]} if "error" in r else {"ok": True})
        elif k == "launch_profiles":
            r = err(server._valid_launch_profiles, c["profiles"], c["accounts"])
            out.append({"error": r["error"]} if "error" in r else {"ok": True})
        elif k == "protected":
            server._ACCOUNTS["protected"] = list(c["known"])
            server.ACCOUNTS_PROTECTED_FILE = pathlib.Path(SCRATCH) / "protected.json"
            out.append(server._protected_folders(c["accounts"], c["roots"]))
        elif k == "projection":
            server._ACCOUNTS.update(accounts=c["accounts"], launch_profiles=c["launch_profiles"])
            out.append(server.accounts_projection())
        elif k == "label":
            server._ACCOUNTS.update(accounts=c["accounts"])
            out.append(server.account_label(c["account"], c["backend"]))
        elif k == "session_account":
            out.append(server.session_account(c["session"]))
        elif k == "folder":
            server._ACCOUNTS.update(accounts=c["accounts"])
            out.append(server.account_folder(c["account"], c["kind"]))
        elif k == "with_account":
            out.append(server.with_account(c["command"], c["environment"]))
        elif k == "environment":
            server._ACCOUNTS.update(accounts=c["accounts"], signature=server._ACCOUNTS["signature"])
            async def declared(): return c["accounts"]
            server.declared_accounts = declared
            async def prog(*args, **kw):
                if c["prepare"] is None: raise server.AccountsUnavailable("refused")
                return {"account": c["prepare"]}
            server._accounts_program = prog
            try: out.append({"ok": await server.account_environment(c["account"], c["agent"])})
            except web.HTTPBadRequest as exc: out.append({"refused": exc.text})
        elif k == "launch_context":
            server._native_profile_mode = lambda: c["native"]
            async def prog(*args, **kw):
                a = c["answer"]
                if a.get("unavailable"): raise server.AccountsUnavailable("x", code=a["code"])
                return {"context": a["context"]}
            server._accounts_program = prog
            try:
                ctx = await server._profile_launch_context(c["account"], c["agent"], c["expected"])
                out.append({"ok": ctx})
            except web.HTTPException as exc: out.append({"status": exc.status, "text": exc.text})
        elif k == "carry":
            async def prog(*args, **kw):
                if c["answer"].get("unavailable"): raise server.AccountsUnavailable("x", code=c["answer"]["code"])
                return c["answer"]["value"]
            server._accounts_program = prog
            try: out.append({"ok": await server._carry_opencode_request(c["request"], program="p", env={})})
            except server.AccountsUnavailable as exc: out.append({"code": exc.code})
    return out

import pathlib


# ---- config view ----
async def sec_view(cases):
    out = []
    for c in cases:
        k = c["fn"]
        if k == "host":
            async def hid():
                if c["identity"] is None: raise OSError("none")
                return c["identity"]
            ptyhost.host_identity = hid
            server._exe_name = lambda pid: c["exe"]
            async def fake_host(_):
                o = c["answer"]
                if o["kind"] == "not_reached": raise server.HostNotReached()
                if o["kind"] == "bad_reply": raise server.HostBadReply()
                if o["kind"] == "failed": raise web.HTTPBadGateway()
                return o["value"]
            server.host = fake_host
            out.append(await server._config_host())
        elif k == "host_kind":
            out.append(server._host_kind(c["exe"]))
        elif k == "launch":
            server.LAUNCH_SETTINGS = types.SimpleNamespace(configured=c["configured"], roots=c["roots"], enabled_agents=set(c["enabled"]), source=None)
            launchsettings.KNOWN_AGENTS = frozenset(c["known"])
            server.AGENT_OPTIONS.clear(); server.AGENT_OPTIONS.update({k2: tuple(v) for k2, v in c["options"].items()})
            server.AGENT_OPTIONS_REVISION = c["options_revision"] or None
            server.AGENT_OPTIONS_ERROR = c["options_error"]
            server.LAUNCH_REVISION = c["revision"]
            launchsettings.defaults = lambda: c["defaults"]
            out.append(server.launch_projection())
        elif k == "runner":
            server._usable_recent_folders = lambda folders: list(c["usable"])
            out.append(server.runner_settings_projection(c["values"]))
        elif k == "finish":
            server.config_report = lambda origin, host_report: json.loads(json.dumps(c["report"]))
            async def ch(): return {}
            server._config_host = ch
            async def da(): return []
            server.declared_accounts = da
            server.accounts_projection = lambda: c["accounts"]
            server._ACCOUNTS["file"] = c["file"]
            server._native_profile_mode = lambda: c["native"]
            async def pc(): return c["provisioning"]
            server._provision_capabilities = pc
            server.elevation_seconds_left = lambda r: c["left"]
            req = await mk("GET", "/api/config", owner_headers({}), b"")
            out.append(await call(server.api_config, req))
    return out

SECTIONS = {"envelope": sec_envelope, "accounts": sec_accounts, "managed": sec_managed, "config": sec_config,
            "aliases": sec_aliases, "view": sec_view}
res = SECTIONS[INPUT["section"]](INPUT["cases"])
if asyncio.iscoroutine(res): res = asyncio.run(res)
print(json.dumps(res))
`;

/** Run the probe with the repository's modules importable, from a fresh scratch directory. */
function python(section: string, cases: unknown[]): any {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'g5-'));
  try {
    const output = execFileSync(PYTHON, ['-I', '-c', `
import json, os, sys
sys.path.insert(0, ${JSON.stringify(REPO)})
SCRATCH = ${JSON.stringify(scratch)}
INPUT = json.load(sys.stdin)
${DRIVER}`], {
      cwd: scratch, input: JSON.stringify({section, cases}), encoding: 'utf8', maxBuffer: 1 << 28,
      env: {PATH: process.env.PATH, HOME: scratch, TMPDIR: scratch, MESH_CONF_DIR: path.join(scratch, 'conf'),
        MESH_CACHE_DIR: path.join(scratch, 'cache'), MESH_PORT: '39671'},
    });
    return JSON.parse(output.trim().split('\n').at(-1)!.replaceAll(scratch, '/scratch'));
  } finally {
    fs.rmSync(scratch, {recursive: true, force: true});
  }
}

function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n: number) => Math.floor(next() * n);
  const pick = <T>(l: readonly T[]): T => l[int(l.length)];
  const chance = (p: number) => next() < p;
  return {int, pick, chance};
}
type Rng = ReturnType<typeof rng>;

function check(name: string, cases: unknown[], expected: unknown[]) {
  const file = path.join(DIR, name);
  const vector = {cases, expected};
  if (WRITE) {
    fs.mkdirSync(DIR, {recursive: true});
    fs.writeFileSync(file, `${JSON.stringify(vector)}\n`);
    return;
  }
  assert.deepStrictEqual(JSON.parse(JSON.stringify(vector)), JSON.parse(fs.readFileSync(file, 'utf8')));
}

// ------------------------------------------------------------------- values

const HEX = (c: string) => c.repeat(64);
const DIGESTS = [HEX('a'), HEX('0'), HEX('f'), 'A'.repeat(64), 'a'.repeat(63), 'a'.repeat(65), '', 5, null];
const IDS = ['work', 'home-2', 'a', 'default', 'Work', 'x'.repeat(32), 'x'.repeat(33), '', 'é', 'a b', 'a\n', 5, null];
const LABELS = ['Work', 'x'.repeat(24), 'x'.repeat(25), '', 'é'.repeat(24), 'é'.repeat(25), '😀'.repeat(24), '😀'.repeat(25), 5, null];
const BACKENDS = ['claude', 'codex', 'opencode-v2', 'pi', 'opencode', 'Claude', '', 5, null];
const FOLDERS = ['/home/u/a', '/a', '/', '', 'rel', '/a b', '/a/../b', '/' + 'x'.repeat(1023), '/' + 'x'.repeat(1024), '/é', '/a\n', 5, null];
const BIG = [0, 1, 7, -1, 1.0, 2.5, 99999999999999999999999, true, false, '1', null];

const profile = (o: object = {}) => ({id: 'work', label: 'Work', backend: 'claude', enabled: true,
  context_revision: HEX('a'), switch_qualified: false, ...o});
const managed = (o: object = {}) => profile({backend: 'codex', managed: true, ...o});
const account = (o: object = {}) => ({backend: 'claude', id: 'work', context_revision: HEX('b'), ...o});
const policy = (o: object = {}) => ({version: 1, revision: 3, global: 'ask', pairs: [
  {a: account(), b: account({id: 'home'}), confirmation: 'skip'}], ...o});
const ok = (data: unknown, status = 200) => ({http_status: status, version: 1, ok: true, data});
const bad = (code: string, status: number) => ({http_status: status, version: 1, ok: false, code});
const PROOF = `1:2:3:4:${HEX('c')}`;

const OPS: Record<string, () => unknown> = {
  'profiles.list': () => ok({configured: true, registry_revision: HEX('d'), profiles: [profile(), managed({id: 'm1'})]}),
  'profiles.create': () => ok({registry_revision: HEX('d'), profile: profile()}),
  'profiles.provision': () => ok({registry_revision: HEX('d'), profile: managed()}),
  'profiles.provision-inspect': () => ok({proof: PROOF, outcome: 'published', operation: 'a1'.repeat(16)}),
  'profiles.provision-acknowledge': () => ok({outcome: 'unpublished'}),
  'profiles.provision-receipts': () => ok({receipts: [{proof: PROOF, outcome: 'published', operation: null}]}),
  'profiles.provision-forget-receipt': () => ok({forgotten: true}),
  'profiles.provision-capabilities': () => ok({backends: ['codex'], profiles: [managed()]}),
  'consent.get': () => ok(policy()),
  'consent.set_global': () => ok(policy({global: 'skip'})),
  'consent.set_pair': () => ok(policy()),
  'consent.remove_pair': () => ok(policy({pairs: []})),
  'consent.reset': () => ok(policy({revision: 0, pairs: []})),
};
const ROUTE_OF: Record<string, string> = {
  'profiles.list': '/api/accounts/profiles', 'profiles.create': '/api/accounts/profiles/create',
  'profiles.provision': '/api/accounts/profiles/provision', 'profiles.provision-inspect': '/api/accounts/profiles/provision-inspect',
  'profiles.provision-acknowledge': '/api/accounts/profiles/provision-acknowledge',
  'profiles.provision-receipts': '/api/accounts/profiles/provision-receipts',
  'profiles.provision-forget-receipt': '/api/accounts/profiles/provision-forget-receipt',
  'consent.get': '/api/accounts/consent', 'consent.set_global': '/api/accounts/consent/set-global',
  'consent.set_pair': '/api/accounts/consent/set-pair', 'consent.remove_pair': '/api/accounts/consent/remove-pair',
  'consent.reset': '/api/accounts/consent/reset',
};
const CODES: [string, number][] = [['invalid-request', 400], ['consent-revision-conflict', 409], ['unknown-profile', 404],
  ['request-too-large', 413], ['backend-unavailable', 503], ['x', 503], ['invalid-request', 409], ['Bad Code', 503],
  ['profiles-unconfigured', 404], ['c'.repeat(64), 503], ['c'.repeat(65), 503], ['', 503], ['profile-already-exists', 409]];

type Node = unknown;
function clone<T>(v: T): T { return JSON.parse(JSON.stringify(v)); }
function paths(v: Node, prefix: (string | number)[] = [], out: (string | number)[][] = []) {
  out.push(prefix);
  if (Array.isArray(v)) v.forEach((x, i) => paths(x, [...prefix, i], out));
  else if (v && typeof v === 'object') for (const k of Object.keys(v)) paths((v as any)[k], [...prefix, k], out);
  return out;
}
const VALUES: unknown[] = [null, true, false, 0, 1, -1, 1.0, 2.5, 'a', '', [], {}, 'default', HEX('a'), HEX('E'), 'x'.repeat(300), 'claude',
  'codex', 'pi', 'opencode-v2', 'ask', 'skip', 'published', {x: 1}, [1], 99999999999999999999999, '😀'];
function mutate(root: Node, r: Rng): Node {
  const v = clone(root);
  const ps = paths(v);
  const p = r.pick(ps);
  if (p.length === 0) return r.pick(VALUES);
  const parent = p.slice(0, -1).reduce((x: any, k) => x[k], v) as any;
  const key = p[p.length - 1];
  const kind = r.int(5);
  if (kind === 0 && !Array.isArray(parent)) delete parent[key];
  else if (kind === 1 && !Array.isArray(parent)) parent[r.pick(['extra', 'managed', 'proof', 'x'])] = r.pick(VALUES);
  else if (kind === 2 && Array.isArray(parent)) parent.splice(Number(key), 0, clone(parent[Number(key)]));
  else if (kind === 3 && !Array.isArray(parent)) { const ks = Object.keys(parent); parent[key] = parent[r.pick(ks)]; }
  else parent[key] = r.pick(VALUES);
  return v;
}

function textOf(obj: Node, r: Rng): string {
  let text = JSON.stringify(obj);
  const dup = r.int(40);
  if (dup === 0) text = text.replace(/"(version|ok|http_status|data|code)":(\d+|true|false|"[^"]*"|\{|\[)/, (m) => m + ',' + m.replace(/[\{\[]$/, m.endsWith('{') ? '}' : ']').replace(/^("[^"]*":)[\{\[]/, '$1null'));
  else if (dup === 1) text = text.replace(/"(enabled|id|label|backend|managed|outcome|revision|global)":(true|false|\d+|"[^"]*")/, (m) => m + ',' + m);
  else if (dup === 2) text = text.replace(/"(\w+)":/, (m) => m.slice(0, -1) + ':' ).replace(/^\{/, '{ ');
  else if (dup === 3) text = '﻿' + text;
  else if (dup === 4) text = text.replace(/\{/, '{"a": NaN,"b":1, ').replace(/NaN,"b":1, /, 'NaN,');
  return text + (r.int(25) === 0 ? '' : r.int(15) === 0 ? '\n\n' : '\n');
}

// ------------------------------------------------------------------- envelope

describe('profile envelope', {skip}, () => {
  test('matches Python on valid and mutated replies', () => {
    const r = rng(11);
    const cases: any[] = [];
    for (const op of Object.keys(OPS)) {
      for (let i = 0; i < 70; i++) {
        let obj: Node = OPS[op]();
        if (i > 0) {
          const roll = r.int(10);
          if (roll === 0) { const [code, status] = r.pick(CODES); obj = bad(code, status); }
          else if (roll === 1) obj = {...(obj as object), http_status: r.pick([200, 400, 404, 409, 413, 503, 500, 201, '200', 200.0, null])};
          else { obj = mutate(obj, r); if (r.chance(0.3)) obj = mutate(obj, r); }
        }
        const exit = i === 0 || r.chance(0.8) ? ((obj as any)?.ok === true ? 0 : 1) : r.pick([0, 1, 2, -1]);
        cases.push({op, exit, out: i === 0 ? JSON.stringify(obj) + '\n' : textOf(obj, r)});
      }
    }
    for (const [code, status] of CODES) cases.push({op: 'consent.get', exit: 1, out: JSON.stringify(bad(code, status)) + '\n'});
    const expected = python('envelope', cases);
    assert.ok(expected.some((e: unknown) => e !== null) && expected.some((e: unknown) => e === null));
    check('envelope.json', cases, expected);
  });
});

// ------------------------------------------------------------------- the account routes

describe('account routes', {skip}, () => {
  test('match Python on requests, helper answers and the busy counter', () => {
    const r = rng(12);
    const cases: any[] = [];
    const ops = Object.keys(ROUTE_OF);
    for (let i = 0; i < 400; i++) {
      const op = r.pick(ops);
      const post = r.chance(0.5);
      const request: any = {method: post ? 'POST' : 'GET'};
      if (r.chance(0.08)) request.authorization = r.pick(['', 'Bearer x']);
      if (r.chance(0.08)) request.cookie = false;
      if (r.chance(0.2)) request.origin = r.pick(['http://h.test', 'HTTP://H.TEST', 'http://evil.test', 'https://h.test', '']);
      if (r.chance(0.2)) request.sec_fetch_site = r.pick(['same-origin', 'none', 'cross-site', 'same-site', '']);
      if (r.chance(0.08)) request.query = true;
      if (post || r.chance(0.2)) {
        request.content_type = r.pick(['application/json', 'application/json; charset=utf-8', 'APPLICATION/JSON', 'text/plain', 'application/x-www-form-urlencoded', 'application/jsonx', 'json', '', undefined, 'application/json;']);
        request.body = r.pick(['{}', '{"expected_revision":0}', ' \n{"a":1}', '\x0b{}', '\x0c{}', '[]', '', 'x', '{', '{"a":"' + 'x'.repeat(16370) + '"}', '{"a":"' + 'x'.repeat(16371) + '"}', '{"a":"' + 'x'.repeat(16372) + '"}', '{"é":"😀"}']);
      }
      const roll = r.int(10);
      let ran: [number, string] | null;
      const base = OPS[op]() as any;
      if (roll === 0) ran = null;
      else if (roll === 1) ran = [0, 'not json\n'];
      else if (roll === 2) { const [code, status] = r.pick(CODES); ran = [1, JSON.stringify(bad(code, status)) + '\n']; }
      else if (roll === 3) ran = [0, textOf(mutate(base, r), r)];
      else ran = [0, JSON.stringify(base) + '\n'];
      cases.push({op: ROUTE_OF[op], request, ran, pending: r.pick([0, 0, 0, 3, 11, 12, 13]), qualify: r.chance(0.4)});
    }
    const expected = python('accounts', cases);
    assert.ok(expected.some((e: any) => e.reply.status === 200) && expected.some((e: any) => e.reply.status === 401));
    assert.ok(expected.some((e: any) => e.reply.status === 503) && expected.some((e: any) => e.reply.status === 415));
    check('accounts.json', cases, expected);
  });
});

// ------------------------------------------------------------------- managed launch and provision capabilities

describe('managed launch', {skip}, () => {
  test('matches Python on references and helper answers', () => {
    const r = rng(13);
    const cases: any[] = [];
    const goodRef = {backend: 'codex', id: 'work', context_revision: HEX('a')};
    const reply = (ref: any) => ({version: 1, ok: true, data: {profile: managed({id: ref?.id, context_revision: ref?.context_revision}),
      roots: {config: '/home/u/.codex', state: '/home/u/.codex-state'}, executable: '/usr/bin/codex'}});
    for (let i = 0; i < 300; i++) {
      let ref: any = {...goodRef};
      if (i > 0 && r.chance(0.25)) ref = mutate(ref, r);
      let obj: Node = reply(ref);
      if (i > 0 && r.chance(0.8)) obj = mutate(obj, r);
      if (i > 0 && r.chance(0.1)) obj = {...(obj as object), ok: r.pick([false, 1, 'true'])};
      cases.push({kind: 'launch', ref, pending: r.pick([0, 0, 0, 12]),
        ran: r.chance(0.07) ? null : [r.chance(0.9) ? 0 : 1, textOf(obj, r)]});
    }
    for (let i = 0; i < 120; i++) {
      let obj: Node = OPS['profiles.provision-capabilities']();
      if (i > 0 && r.chance(0.8)) obj = mutate(obj, r);
      cases.push({kind: 'capabilities', pending: r.pick([0, 0, 0, 12]),
        ran: r.chance(0.07) ? null : [r.chance(0.9) ? 0 : 1, textOf(obj, r)]});
    }
    const expected = python('managed', cases);
    check('managed.json', cases, expected);
  });
});
