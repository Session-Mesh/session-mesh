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
    except Exception:   # aiohttp answers an unhandled error with this plain text
        return norm(web.Response(status=500, text="500 Internal Server Error\n\nServer got itself in trouble"))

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
            def outcome(entry):
                o = step.get("stub", {"kind": "ok"})
                trace.append(entry)
                if o["kind"] == "conflict": raise launchsettings.ConflictError(o["code"], o["message"])
                if o["kind"] == "invalid": raise launchsettings.InvalidLaunchSettings(o["message"])
                if o["kind"] == "oserror": raise OSError(5, o["message"])
            def write_update(enabled, roots, revision, applied, deny=None):
                outcome(["write_update", enabled, roots, revision, applied])
                return (None, "new-revision")
            def write_options(path, changes, revision):
                outcome(["write_agent_options", {k: list(v) for k, v in changes.items()}, revision])
                return ({}, "new-options-revision")
            def write_runner(path, changes):
                outcome(["write_runner_settings", changes])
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
            if "max_length" in c:   # otherwise launchsettings' own bounds
                launchsettings.RUNNER_MAX_LENGTH = c["max_length"]; launchsettings.RUNNER_MAX_ENTRIES = c["max_entries"]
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
const FOLDERS = ['/ws/u/a', '/a', '/', '', 'rel', '/a b', '/a/../b', '/' + 'x'.repeat(1023), '/' + 'x'.repeat(1024), '/é', '/a\n', 5, null];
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
      roots: {config: '/ws/u/.codex', state: '/ws/u/.codex-state'}, executable: '/usr/bin/codex'}});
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

// ------------------------------------------------------------------- elevation and the launch routes

const SETTINGS_BODIES: unknown[] = [{settings: {operator_name: 'Ada'}}, {settings: {}}, {settings: 5}, {settings: null, x: 1},
  {revision: 'r1', enabled_agents: ['claude'], workspace_roots: ['/ws/u']}, {revision: 5, enabled_agents: [], workspace_roots: []},
  {revision: 'r1', enabled_agents: ['claude']}, {revision: 'r1', enabled_agents: [], workspace_roots: [], extra: 1}, {}, {revision: ''},
  {revision: 'é', enabled_agents: ['😀'], workspace_roots: [1, null]}];
const OPTION_BODIES: unknown[] = [
  {revision: 'o1', agent_options: {claude: '--model x', codex: ''}}, {revision: '', agent_options: {claude: '--model x'}},
  {revision: 'o1', agent_options: {claude: null}}, {revision: 'o1', agent_options: {nosuch: 'x'}},
  {revision: 'o1', agent_options: {claude: 'BAD'}}, {revision: 'o1', agent_options: {claude: '--yolo'}},
  {revision: 'o1', agent_options: {claude: 5}}, {revision: 'o1', agent_options: []}, {revision: 'o1', agent_options: 'x'},
  {revision: 'o1', agent_options: {claude: 'a', codex: 'b', shell: 'c', extra: 'd'}}, {revision: 7, agent_options: {}},
  {revision: 'o1', agent_options: {}}, {revision: 'o1'}, {agent_options: {}}, {revision: 'o1', agent_options: {codex: 'x', claude: 'y'}}];
const STUBS = [{kind: 'ok'}, {kind: 'ok'}, {kind: 'conflict', code: 'stale-revision', message: 'changed'},
  {kind: 'conflict', code: 'not-configured', message: 'nope'}, {kind: 'invalid', message: 'bad root'}, {kind: 'oserror', message: 'disk full'}];

describe('elevation and launch routes', {skip}, () => {
  test('match Python on scripted sessions', () => {
    const r = rng(14);
    const scripts: any[] = [];
    const rawBodies = ['{"token":"sekret-token"}', '{"token":"wrong"}', '{"token":5}', '{"token":""}', '{"token":null}', '{}',
      '{"token":"sekret-token","x":1}', '[]', 'x', '', '{"token":"é"}', '﻿{"token":"sekret-token"}', '{"token":"sekret-token"} ',
      '{"token":"sekret-token","token":"w"}', '{"token":"' + 'x'.repeat(4100) + '"}', '{"token":"sekret-token"}\n'];
    for (let n = 0; n < 220; n++) {
      const steps: any[] = [];
      let t = 100;
      let grants = 0;
      const count = 4 + r.int(9);
      const calm = r.chance(0.6);
      for (let i = 0; i < count; i++) {
        t += calm ? r.pick([1, 5, 30]) : r.pick([1, 5, 30, 200, 599, 600, 601, 1000]);
        const action = i === 0 && r.chance(0.7) ? 'elevate' : r.pick(['elevate', 'elevate', 'launch', 'launch', 'options', 'options', 'revoke', 'left', 'left']);
        const step: any = {action, t: [t]};
        if (r.chance(0.07)) step.authorization = r.pick(['', 'Bearer x']);
        if (r.chance(0.05)) step.cookie = false;
        if (r.chance(0.08)) step.owner_value = r.pick(['owner-B', 'owner-A']);
        if (r.chance(0.06)) step.query = true;
        if (grants > 0 && !r.chance(0.1)) step.elev_cookie = `nonce-${r.chance(0.7) ? grants : 1 + r.int(grants + (r.chance(0.2) ? 2 : 0))}`;
        else if (r.chance(0.2)) step.elev_cookie = r.pick(['', 'zzz', 'nonce-99']);
        let body: string | undefined;
        if (action === 'elevate') {
          body = i === 0 || r.chance(0.5) ? rawBodies[0] : r.pick(rawBodies);
          if (body === rawBodies[0]) grants += 1;
          else if (r.chance(0.5)) grants += 0;
        } else if (action === 'revoke') body = r.pick(['{}', '{}', '{"a":1}', '[]', '', ' {} ']);
        else if (action === 'launch') { body = JSON.stringify(r.pick(SETTINGS_BODIES)); step.t = [t, t + r.pick([0, 0, 0, 700])]; }
        else if (action === 'options') { body = JSON.stringify(r.pick(OPTION_BODIES)); step.t = [t, t + r.pick([0, 0, 0, 700])]; }
        if (body !== undefined) {
          step.body = body;
          step.content_type = r.chance(0.9) ? 'application/json' : r.pick(['text/plain', 'application/json; charset=utf-8', 'APPLICATION/JSON', '']);
          if (r.chance(0.5)) step.content_length = true;
        }
        if (action === 'launch' || action === 'options') {
          step.launch_revision = r.pick([null, 'L1']);
          step.options_revision = r.pick([null, 'O1']);
          step.stub = r.pick(STUBS);
          if (r.chance(0.04)) { step.body = '{"settings":{"x":"' + 'x'.repeat(33000) + '"}}'; }
        }
        steps.push(step);
      }
      scripts.push({known: ['claude', 'codex', 'shell'], steps});
    }
    // The rate limit: five wrong tokens, then a right one inside and after the window.
    const limit: any[] = [];
    let t = 1000;
    for (let i = 0; i < 6; i++) { t += 10; limit.push({action: 'elevate', t: [t], body: '{"token":"bad"}', content_type: 'application/json'}); }
    for (const dt of [1, 100, 289, 1, 5, 400, 1]) { t += dt; limit.push({action: 'elevate', t: [t], body: dt === 1 ? '{"token":"sekret-token"}' : '{"token":"bad"}', content_type: 'application/json'}); }
    scripts.push({known: ['claude'], steps: limit});
    const expected = python('config', scripts);
    const replies = expected.flat().filter((e: any) => e.reply);
    for (const status of [200, 400, 401, 403, 409, 413, 415, 429]) {
      assert.ok(replies.some((e: any) => e.reply.status === status), `no ${status} reply`);
    }
    console.log("statuses", JSON.stringify(Object.entries(replies.reduce((m: any, e: any) => { m[e.reply.status] = (m[e.reply.status] ?? 0) + 1; return m; }, {}))));
    assert.ok(replies.some((e: any) => e.trace.length > 0));
    check('config.json', scripts, expected);
  });
});

// ------------------------------------------------------------------- aliases and helpers

const alias = (o: object = {}) => ({id: 'work', label: 'Work', claude_config_dir: '/ws/u/c', codex_home: '/ws/u/x',
  backend_labels: {claude: 'W', codex: 'W2'}, ...o});
const ALIASES = [alias(), alias({id: 'home', label: 'Home', backend_labels: {claude: 'H', 'opencode-v2': 'HO', pi: 'HP'}}),
  alias({id: 'bare', label: 'Bare', claude_config_dir: null, codex_home: undefined, backend_labels: undefined}),
  alias({id: 'only-codex', label: 'C', claude_config_dir: undefined, backend_labels: {codex: 'C!'}})];
const TOKENS = ['--model', 'x y', "it's", '', 'a"b', '$HOME', 'é', 'plain', '--flag=1'];

describe('alias helpers', {skip}, () => {
  test('match Python', () => {
    const r = rng(15);
    const cases: any[] = [];
    const clean = (a: any) => JSON.parse(JSON.stringify(a));
    for (let i = 0; i < 400; i++) {
      const base = clean(r.pick(ALIASES));
      cases.push({fn: 'valid_account', value: i < 4 ? base : r.chance(0.05) ? r.pick(VALUES) : mutate(base, r)});
    }
    // launch profiles consistent with the aliases, then mutated
    const profilesOf = (accounts: any[]) => accounts.flatMap((a) => Object.entries(a.backend_labels ?? {}).map(([backend, label]) => ({backend, id: a.id, label})));
    for (let i = 0; i < 250; i++) {
      const accounts = ALIASES.filter(() => r.chance(0.7)).map(clean);
      let profiles: any = profilesOf(accounts);
      if (i > 0 && r.chance(0.8)) profiles = mutate(profiles, r);
      cases.push({fn: 'launch_profiles', accounts, profiles});
    }
    for (let i = 0; i < 80; i++) {
      const many = r.chance(0.3);
      const known = Array.from({length: many ? 900 + r.int(300) : r.int(6)}, (_, k) => `/h/${r.pick(['a', 'b', 'c'])}${r.int(many ? 1200 : 6)}`);
      const accounts = ALIASES.filter(() => r.chance(0.6)).map(clean);
      const roots = Array.from({length: r.int(many ? 200 : 4)}, () => r.pick(['/h/r' + r.int(many ? 300 : 3), '/h/a1', 'bad', '/a b', 5, null]));
      cases.push({fn: 'protected', known: [...new Set(known)], accounts, roots});
    }
    for (let i = 0; i < 80; i++) {
      const accounts = ALIASES.filter(() => r.chance(0.7)).map(clean).map((a) => (a.backend_labels === undefined ? a : a));
      const opencode = r.chance(0.5);
      const accs = opencode ? accounts.map((a) => ({...a, backend_labels: a.backend_labels ?? {}})) : accounts;
      const launch_profiles = r.chance(0.3) ? null : profilesOf(accs).filter(() => opencode || r.chance(0.8));
      cases.push({fn: 'projection', accounts: accs, launch_profiles: opencode || launch_profiles === null ? launch_profiles : launch_profiles.filter((p: any) => p.backend === 'claude' || p.backend === 'codex')});
    }
    for (let i = 0; i < 60; i++) {
      const accounts = ALIASES.map(clean);
      cases.push({fn: 'label', accounts, account: r.pick(['work', 'home', 'bare', 'gone', 'only-codex']), backend: r.pick([null, 'claude', 'codex', 'opencode', 'opencode-v2', 'pi', 'xyz'])});
      cases.push({fn: 'folder', accounts, account: r.pick(['work', 'home', 'bare', 'gone']), kind: r.pick(['claude', 'codex', 'pi', ''])});
    }
    for (let i = 0; i < 60; i++) {
      cases.push({fn: 'session_account', session: r.pick([{}, {meta: null}, {meta: {}}, {meta: {account: 'work'}}, {meta: {account: 'default'}},
        {meta: {account: 'Bad'}}, {meta: {account: 5}}, {meta: {account: null}}, {meta: {account: 'x'.repeat(33)}}, {meta: {account: ''}}, {meta: 0}, {meta: ''}, {meta: []}, {meta: {account: 'a-1'}}])});
    }
    for (let i = 0; i < 60; i++) {
      const environment: Record<string, string> = {};
      for (const k of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'OTHER']) if (r.chance(0.5)) environment[k] = r.pick(['/ws/u/c', '/a b/c', "it's", '', 'é', '$x', 'a;b']);
      cases.push({fn: 'with_account', command: r.pick(['claude', 'codex --resume x', 'a b', "echo 'x'"]), environment});
    }
    for (let i = 0; i < 100; i++) {
      const prepared = r.chance(0.2) ? null : r.chance(0.7) ? clean(r.pick(ALIASES)) : mutate(clean(r.pick(ALIASES)), r);
      cases.push({fn: 'environment', accounts: ALIASES.map(clean), account: r.pick([null, 'work', 'home', 'bare', 'gone', 'only-codex']),
        agent: r.pick(['claude', 'codex', 'pi', 'opencode', '']), prepare: prepared});
    }
    // native launch context
    const roots = ['/r/1', '/r/2', '/r/3', '/r/4'];
    const PROVIDER = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'OPENAI_API_KEY', 'GOOGLE_API_KEY', 'GEMINI_API_KEY', 'OPENROUTER_API_KEY',
      'AZURE_OPENAI_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY', 'OPENAI_BASE_URL', 'ANTHROPIC_BASE_URL'];
    const context = (agent: string, account: string) => {
      const backend = agent === 'opencode' ? 'opencode-v2' : agent;
      const shape: Record<string, [Record<string, string>, Record<string, string>, string[]]> = {
        claude: [{CLAUDE_CONFIG_DIR: roots[0]}, {config: roots[0], history: roots[1]}, ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN',
          'CLAUDE_CODE_OAUTH_REFRESH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'AWS_BEARER_TOKEN_BEDROCK', 'ANTHROPIC_FOUNDRY_API_KEY']],
        codex: [{CODEX_HOME: roots[0]}, {config: roots[0], state: roots[1]}, ['OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN']],
        pi: [{PI_CODING_AGENT_DIR: roots[0]}, {config: roots[0], history: roots[1]}, []],
        opencode: [{XDG_CONFIG_HOME: roots[0], XDG_DATA_HOME: roots[1], XDG_STATE_HOME: roots[2], XDG_CACHE_HOME: roots[3]},
          {config: roots[0], data: roots[1], state: roots[2], cache: roots[3]}, ['OPENCODE_DB', 'OPENCODE_CONFIG', 'OPENCODE_CONFIG_CONTENT']],
      };
      const [env, rootsOf, extra] = shape[agent];
      return {backend, id: account, label: 'Work', env, unset: [...new Set([...PROVIDER, ...extra])], roots: rootsOf,
        registry_revision: HEX('1'), context_revision: HEX('2')};
    };
    for (let i = 0; i < 500; i++) {
      const agent = r.pick(['claude', 'codex', 'pi', 'opencode', 'gemini', '']);
      const account = r.pick([null, 'work', 'work', 'work', 'default', 'Bad']);
      let ctx: any = context(agent in {claude: 1, codex: 1, pi: 1, opencode: 1} ? agent : 'claude', account ?? 'work');
      if (r.chance(0.6)) ctx = mutate(ctx, r);
      let answer: any = {context: ctx};
      if (r.chance(0.1)) answer = {unavailable: true, code: r.pick([null, 'profile-context-changed', 'other'])};
      cases.push({fn: 'launch_context', native: r.chance(0.8), account, agent, expected: r.pick([null, null, 'legacy', HEX('2'), HEX('3'), 'xyz', '']), answer});
    }
    for (let i = 0; i < 150; i++) {
      const request = {logical_id: 'L1', epoch: 2, from_account: 'a', to_account: 'b', conversation: 'ses_parent'};
      let lineage: any = {logical_id: 'L1', epoch: 2, source_profile: 'a', target_profile: 'b', parent_native_id: 'ses_parent', native_id: 'ses_child1'};
      if (i > 0 && r.chance(0.8)) lineage = mutate(lineage, r);
      let answer: any = {value: i > 0 && r.chance(0.15) ? r.pick([{}, {lineage: null}, {lineage: 'x'}, {lineage: []}]) : {lineage}};
      if (r.chance(0.12)) answer = {unavailable: true, code: r.pick([null, 'transfer_pending', 'transfer_busy', 'profile-context-changed', 'other', 'transfer_unsupported_version'])};
      cases.push({fn: 'carry', request, answer});
    }
    const expected = python('aliases', cases);
    check('aliases.json', cases, expected);
  });
});

// ------------------------------------------------------------------- the configuration report

describe('configuration report', {skip}, () => {
  test('matches Python', () => {
    const r = rng(16);
    const cases: any[] = [];
    for (const exe of ['mesh-ptyhost', 'mesh-ptyhost-linux', 'mesh_ptyhost_x', 'python3', 'python', 'pythonw', 'vim', '', 'Mesh-ptyhost', 'mesh-pty']) cases.push({fn: 'host_kind', exe});
    const caps = ['a', 'b', 'x'.repeat(64), 'x'.repeat(65), 'é'.repeat(64), 'é'.repeat(65), 5, null, 'a'];
    for (let i = 0; i < 120; i++) {
      const identity = r.chance(0.2) ? null : '123:456';
      const exe = identity === null ? null : r.pick([null, 'mesh-ptyhost', 'python3', 'vim']);
      const kind = r.pick(['not_reached', 'bad_reply', 'failed', 'value', 'value', 'value']);
      const item = () => r.pick([{pty_capabilities: Array.from({length: r.int(40)}, (_, k) => r.pick(caps) ?? `c${k}`)}, {pty_capabilities: 'x'}, {}, 5, null,
        {pty_capabilities: ['z', 'y', ...Array.from({length: 40}, (_, k) => `c${k % 33}`)]}]);
      const value = r.pick([[], [item(), item()], {}, null, 'x', 5, [item()]]);
      cases.push({fn: 'host', identity, exe, answer: kind === 'value' ? {kind, value} : {kind}});
    }
    for (let i = 0; i < 60; i++) {
      const known = ['claude', 'codex', 'shell', 'pi'];
      cases.push({fn: 'launch', configured: r.chance(0.5), roots: ['/ws/u/a', '/ws/u/b'].slice(0, r.int(3)), enabled: known.filter(() => r.chance(0.6)),
        known: known.filter(() => r.chance(0.9)), options: Object.fromEntries(known.filter(() => r.chance(0.5)).map((k) => [k, Array.from({length: r.int(4)}, () => r.pick(TOKENS))])),
        options_revision: r.pick(['', 'o1']), options_error: r.pick([null, 'corrupt']), revision: r.pick([null, 'r1']),
        defaults: {v: 1, workspace_roots: ['/ws/u'], enabled_agents: ['claude']}});
    }
    // first, before any case replaces them: launchsettings' own bounds
    cases.push({fn: 'runner', values: {operator_name: 'Ada', recent_folders: ['/a']}, usable: ['/a']});
    for (let i = 0; i < 40; i++) {
      const values = r.pick([{}, {operator_name: 'Ada'}, {operator_name: 'é', recent_folders: ['/a', '/b']}, {recent_folders: []}, {recent_folders: ['/x', '/x'], other: 1}]);
      cases.push({fn: 'runner', values, usable: r.pick([[], ['/a'], ['/a', '/b', '/a'], ['é']]), max_length: {operator_name: 40},
        max_entries: r.pick([{recent_folders: 8}, {recent_folders: 12, other: 3}])});
    }
    for (let i = 0; i < 60; i++) {
      const provisioning = r.pick([{backends: [], profiles: []}, {backends: ['codex'], profiles: [managed()]}, {backends: ['codex'], profiles: []}]);
      cases.push({fn: 'finish', report: {paths: {config_dir: '/c'}, version: {client: 'x'}, capabilities: {account_settings: true}, host: {running: true}, agents: [], launch: {}},
        accounts: r.pick([[], [{id: 'work', label: 'Work', claude: true, codex: false}]]), file: r.pick(['ok', 'refused', 'absent']), native: r.chance(0.5),
        provisioning, left: r.pick([0, 0, 5, 600])});
    }
    const expected = python('view', cases);
    check('view.json', cases, expected);
  });
});
