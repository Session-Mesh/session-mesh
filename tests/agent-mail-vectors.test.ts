// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The shared vectors of ocaml/agent_mail (agent mail store, wake dispatcher, Codex queue wake, Pi wake
// connections) run through the Python modules: every scenario's recorded results are what agentmail.py,
// agentwake.py and piwake.py answer, and the OCaml tests (ocaml/agent_mail/test) check the OCaml library
// against the same files. UPDATE_VECTORS=1 rewrites the recorded results from Python.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {describe, test} from 'node:test';

const REPO = path.resolve(import.meta.dirname, '..');
const DIR = path.join(REPO, 'ocaml', 'agent_mail', 'test', 'vectors');
const FILES = ['mail.json', 'dispatch.json', 'codex-queue.json', 'pi-wake.json'];

const PROBE = String.raw`
import asyncio, collections, hashlib, itertools, json, os, pathlib, re, sys, tempfile, time, types
repo, vector_path, scratch = sys.argv[1], sys.argv[2], sys.argv[3]
sys.path.insert(0, repo)
os.environ["MESH_CONF_DIR"] = scratch
os.environ["HOME"] = scratch
doc = json.load(open(vector_path))

def sub(value):
    if isinstance(value, str) and re.fullmatch(r"#[0-9]+", value):
        return "%032x" % int(value[1:])
    if isinstance(value, list):
        return [sub(v) for v in value]
    if isinstance(value, dict):
        return {k: sub(v) for k, v in value.items()}
    return value

def fresh_dir():
    return pathlib.Path(tempfile.mkdtemp(dir=scratch))

# ---------------------------------------------------------------- mail
def mail_scenario(sc):
    import agentmail, secrets, respawn
    root = fresh_dir()
    agentmail.FILE = root / "conf" / "agent-mail.json"
    agentmail._pruning_held = False
    counter = itertools.count(1)
    secrets.token_hex = lambda n: "%032x" % next(counter)
    time.time = lambda: 1000.0
    offers = {"v": []}
    respawn.mail_offers = lambda *a, **k: offers["v"]
    classes = [(agentmail.MailInvalidRequest, "invalid"), (agentmail.MailNotLive, "not_live"),
               (agentmail.MailNotFound, "not_found"), (agentmail.MailFull, "full"),
               (agentmail.MailStorageError, "storage")]
    def code(exc):
        if isinstance(exc, agentmail.MailConsentPending):
            return {"error": "consent_pending", "request": exc.request}
        for cls, name in classes:
            if isinstance(exc, cls):
                return {"error": name}
        if type(exc) is agentmail.MailError:
            return {"error": "not_claimed"}
        raise exc
    results = []
    for raw in sc["ops"]:
        op = sub(raw)
        call = op["call"]
        now = op.get("now")
        try:
            if call == "send":
                out = agentmail.send(op["source"], op["target"], op["kind"], op["text"], op["live"], now=now)
            elif call == "reply":
                out = agentmail.reply(op["target"], op["reply_to"], op["kind"], op["text"], op["live"], now=now)
            elif call == "read":
                out = agentmail.read(op["target"], op["message_id"], op["live"], now=now)
            elif call == "inbox":
                out = agentmail.inbox(op["target"], op["live"])
            elif call == "peers":
                out = agentmail.peers(op["source"], op["live"])
            elif call == "acknowledge":
                out = agentmail.acknowledge(op["target"], op["ids"], op["live"])
            elif call == "claim_wake":
                out = agentmail.claim_wake(op["target"], op["live"])
            elif call == "mark_injected":
                out = agentmail.mark_wake_injected(op["target"], op["notification_id"], op["live"])
            elif call == "decide":
                out = agentmail.decide_consent(op["request_id"], op["decision"], now=now)
            elif call == "revoke":
                out = agentmail.revoke_consent(op["policy_id"])
            elif call == "projection":
                out = agentmail.consent_projection()
            elif call == "overview":
                out = agentmail.owner_overview(op["live"])
            elif call == "mailbox":
                out = agentmail.owner_mailbox(op["identity"], op["live"])
            elif call == "transfer":
                out = agentmail.transfer_incarnation(op["old"], op["new"])
            elif call == "recover":
                digest = op["digest"]
                if digest == "$file":
                    digest = hashlib.sha256(agentmail.FILE.read_bytes()).hexdigest()
                out = agentmail.recover_legacy_wakes(notification_ids=op["ids"], expected_digest=digest,
                                                     acknowledge_manual_handling=op["ack"])
            elif call == "hold":
                agentmail.hold_pruning(); out = None
            elif call == "release":
                agentmail.release_pruning(); out = None
            elif call == "offers":
                offers["v"] = op["value"]; out = None
            elif call == "write_file":
                agentmail.FILE.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
                agentmail.FILE.write_text(json.dumps(op["json"]))
                out = None
            elif call == "write_named":
                agentmail.FILE.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
                (agentmail.FILE.parent / op["name"]).write_text(op["text"])
                out = None
            elif call == "read_named":
                out = (agentmail.FILE.parent / op["name"]).read_text()
            elif call == "state":
                out = json.loads(agentmail.FILE.read_text()) if agentmail.FILE.exists() else None
            elif call == "files":
                out = sorted(re.sub(r"corrupt-[0-9]+", "corrupt-N", p.name) for p in agentmail.FILE.parent.iterdir()
                             if p.name != "agent-mail.json.lock")
            else:
                raise SystemExit("unknown call " + call)
            results.append({"ok": out})
        except agentmail.MailError as exc:
            results.append(code(exc))
    return results

# ---------------------------------------------------------------- dispatcher
def dispatch_scenario(sc):
    import agentmail, agentwake, secrets, respawn
    root = fresh_dir()
    agentmail.FILE = root / "conf" / "agent-mail.json"
    agentmail._pruning_held = False
    counter = itertools.count(1)
    secrets.token_hex = lambda n: "%032x" % next(counter)
    time.time = lambda: 1000.0
    respawn.mail_offers = lambda *a, **k: []
    results = []
    for raw in sc["ops"]:
        op = sub(raw)
        call = op["call"]
        if call == "dispatch":
            replies = collections.deque(op.get("replies", []))
            requests = []
            async def listed():
                return op["targets"]
            async def notify(request):
                requests.append(request)
                reply = replies.popleft() if replies else {"ok": True, "accepted": True}
                if reply == "fail":
                    raise RuntimeError("transport")
                return reply
            dispatcher = agentwake.Dispatcher(listed, notify)
            try:
                outcome = asyncio.run(dispatcher._dispatch_once_locked())
                results.append({"ok": {"outcome": outcome, "requests": requests}})
            except Exception as exc:
                results.append({"ok": {"outcome": "error", "requests": requests}})
        elif call == "send":
            try:
                out = agentmail.send(op["source"], op["target"], op["kind"], op["text"], op["live"], now=op.get("now"))
                results.append({"ok": out})
            except agentmail.MailError:
                results.append({"error": "mail"})
        elif call == "decide":
            results.append({"ok": agentmail.decide_consent(op["request_id"], op["decision"], now=op.get("now"))})
        elif call == "claim_wake":
            results.append({"ok": agentmail.claim_wake(op["target"], op["live"])})
        elif call == "revoke":
            results.append({"ok": agentmail.revoke_consent(op["policy_id"])})
        elif call == "acknowledge":
            results.append({"ok": agentmail.acknowledge(op["target"], op["ids"], op["live"])})
        elif call == "plan":
            # the run loop's schedule, from the source: transport doubles the wait, readiness and delivery reset it
            base, cap = op["retry_seconds"], max(op["retry_seconds"], op["max_retry_seconds"])
            retry, out = op["retry"], op["outcome"]
            if out == "transport-deferred":
                results.append({"ok": {"wait": ["deadline", retry], "retry": min(retry * 2, cap), "rerun": True}})
            elif out == "readiness-deferred":
                results.append({"ok": {"wait": ["trigger_up_to", base], "retry": base, "rerun": True}})
            else:
                results.append({"ok": {"wait": ["trigger"], "retry": base, "rerun": False}})
        else:
            raise SystemExit("unknown call " + call)
    return results

# ---------------------------------------------------------------- codex queue
def codex_scenario(sc):
    import agentwake
    root = fresh_dir()
    state_path = root / "codex-queue.json"
    clock = itertools.count(100)
    ctl = {"verify": {}, "run": [], "exe": "/usr/bin/codex"}
    # Monotonic time: 10 s further at every read unless a "mono" op fixes it, so only a fixed time can throttle.
    mono = {"fixed": None, "auto": 0.0}
    def monotonic():
        if mono["fixed"] is not None:
            return mono["fixed"]
        mono["auto"] += 10.0
        return mono["auto"]
    runs = []
    logs = []
    agentwake.print = lambda *a, **k: logs.append(" ".join(str(x) for x in a))
    queue = None
    results = []
    def make(op):
        nonlocal queue
        if "limit" in op:
            os.environ["MESH_CODEX_QUEUE_MAX_TRACKED"] = str(op["limit"])
        else:
            os.environ.pop("MESH_CODEX_QUEUE_MAX_TRACKED", None)
        async def verify(name, created):
            return ctl["verify"].get(name)
        queue = agentwake.CodexQueue(state_path, lambda: {"PATH": "/usr/bin", "HOME": "/h", "MESH_X": "no"}, verify,
                                     clock=lambda: float(next(clock)), enabled=op.get("enabled", True),
                                     monotonic=monotonic)
        queue.executable = lambda: ctl["exe"]
        async def run(binary, thread):
            runs.append([binary, thread])
            return ctl["run"].pop(0) if ctl["run"] else True
        queue._run = run
    for raw in sc["ops"]:
        op = sub(raw)
        call = op["call"]
        if call == "write_file":
            state_path.write_text(op["text"]); out = None
        elif call == "block_state":
            state_path.mkdir(); out = None   # a directory where the file goes: every save fails
        elif call == "unblock_state":
            state_path.rmdir(); out = None
        elif call == "create":
            make(op); out = {"damaged": queue._damaged, "pending": queue._doubt_pending}
        elif call == "set":
            ctl.update({k: v for k, v in op.items() if k in ("verify", "run", "exe")}); out = None
        elif call == "mono":
            mono["fixed"] = op["now"]; out = None
        elif call == "retain":
            queue.retain([tuple(x) for x in op["live"]]); out = None
        elif call == "post":
            req = {"name": op["name"], "created": op["created"], "notification_id": op["notification_id"]}
            out = asyncio.run(queue.post(req, {"thread": op["thread"]} if "thread" in op else None))
        elif call == "unconfirmed":
            out = sorted([n, c] for n, c in queue.unconfirmed())
        elif call == "read_inbox":
            queue.note_inbox_read(op["name"], op["created"]); out = None
        elif call == "state":
            out = None
            if state_path.exists():
                text = state_path.read_text()
                try:
                    out = json.loads(text)
                except ValueError:
                    out = {"raw": text}
        elif call == "files":
            out = sorted(re.sub(r"damaged-[0-9]+", "damaged-N", p.name) for p in root.iterdir())
        elif call == "runs":
            out = list(runs)
        elif call == "logs":
            out = len(logs)
        else:
            raise SystemExit("unknown call " + call)
        results.append({"ok": out})
    return results

# ---------------------------------------------------------------- Pi wake
def pi_scenario(sc):
    if "aiohttp.web" in sys.modules:
        web = sys.modules["aiohttp.web"]
        responses = web.responses
        responses.clear()
        import piwake
        return pi_run(sc, piwake, web, responses)
    web = types.ModuleType("aiohttp.web")
    class _Http(Exception):
        def __init__(self, text=None): self.text = text
    class HTTPServiceUnavailable(_Http): pass
    class HTTPConflict(_Http): pass
    responses = []
    class StreamResponse:
        def __init__(self, headers=None):
            self.lines = []
            responses.append(self)
        async def prepare(self, request): pass
        async def write(self, data): self.lines.append(data.decode())
    web.HTTPServiceUnavailable, web.HTTPConflict, web.StreamResponse = HTTPServiceUnavailable, HTTPConflict, StreamResponse
    web.responses = responses
    aiohttp = types.ModuleType("aiohttp"); aiohttp.web = web
    sys.modules["aiohttp"], sys.modules["aiohttp.web"] = aiohttp, web
    import piwake
    return pi_run(sc, piwake, web, responses)

async def settle():
    for _ in range(30):
        await asyncio.sleep(0)

PI_TTL_SECONDS = {}

def pi_run(sc, piwake, web, responses):
    # A notice expires after 1 s only in a scenario that waits for it (the "expire" step sleeps 1.2 s). The
    # other scenarios keep the module's time to live: a slow host must not expire notices in the middle of one.
    PI_TTL_SECONDS.setdefault("default", piwake.WAKE_TTL_SECONDS)
    expires = any(raw["call"] == "expire" for raw in sc["ops"])
    piwake.WAKE_TTL_SECONDS = 1.0 if expires else PI_TTL_SECONDS["default"]
    HTTPServiceUnavailable = web.HTTPServiceUnavailable
    async def drive():
        changes = [0]
        conns = piwake.Connections(lambda: changes.__setitem__(0, changes[0] + 1))
        streams = {}
        results = []
        for raw in sc["ops"]:
            op = sub(raw)
            call = op["call"]
            ident = op.get("identity")
            if call == "connect":
                response = None
                async def go(ident=ident):
                    return await conns.stream(None, ident)
                task = asyncio.ensure_future(go())
                await settle()
                if task.done() and task.exception() is not None:
                    exc = task.exception()
                    out = "closing" if isinstance(exc, HTTPServiceUnavailable) else "already_connected"
                else:
                    streams[(ident["id"], ident["created"])] = [task, responses[-1], 0]
                    out = "connected"
            elif call == "take":
                entry = streams[(ident["id"], ident["created"])]
                await settle()
                new = entry[1].lines[entry[2]:]
                entry[2] += len(new)
                out = {"lines": [json.loads(line) for line in new], "ended": entry[0].done()}
            elif call == "disconnect":
                task = streams[(ident["id"], ident["created"])][0]
                task.cancel()
                try: await task
                except BaseException: pass
                out = None
            elif call == "close":
                await conns.close(); await settle(); out = None
            elif call == "notify":
                out = await conns.notify({"name": op["name"], "created": op["created"],
                                          "notification_id": op["notification_id"], "count": op["count"]})
                await settle()
            elif call == "ack":
                out = conns.acknowledge(ident, op["notification_id"])
            elif call == "expire":
                await asyncio.sleep(1.2); out = None
            elif call == "connected":
                out = conns.connected(ident)
            elif call == "changes":
                out = changes[0]
            else:
                raise SystemExit("unknown call " + call)
            results.append({"ok": out})
        return results
    return asyncio.run(drive())

runner = {"mail": mail_scenario, "dispatch": dispatch_scenario, "codex": codex_scenario, "pi": pi_scenario}[doc["kind"]]
print(json.dumps([{"name": sc["name"], "results": runner(sc)} for sc in doc["scenarios"]]))
`;

function python(file: string): any[] {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-mail-vectors-'));
  try {
    const out = execFileSync(process.env.MESH_PYTHON || 'python3', ['-I', '-c', PROBE, REPO, path.join(DIR, file), scratch],
      {encoding: 'utf8', cwd: scratch, env: {PATH: process.env.PATH, HOME: scratch, MESH_CONF_DIR: scratch, TMPDIR: scratch},
       maxBuffer: 1 << 28});
    return JSON.parse(out);
  } finally {
    fs.rmSync(scratch, {recursive: true, force: true});
  }
}

for (const file of FILES) {
  describe(`vectors ${file}, through the Python modules`, () => {
    const full = path.join(DIR, file);
    if (!fs.existsSync(full)) return;
    const doc = JSON.parse(fs.readFileSync(full, 'utf8'));
    const ran = python(file);
    if (process.env.UPDATE_VECTORS === '1') {
      for (const sc of doc.scenarios) sc.expect = ran.find((r) => r.name === sc.name)!.results;
      fs.writeFileSync(full, JSON.stringify(doc, null, 1) + '\n');
    }
    for (const sc of doc.scenarios) {
      test(sc.name, () => {
        assert.ok(sc.expect, 'no recorded results: run with UPDATE_VECTORS=1');
        assert.deepStrictEqual(ran.find((r) => r.name === sc.name)!.results, sc.expect);
      });
    }
  });
}
