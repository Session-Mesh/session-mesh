// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Differential vectors of the OCaml library `mesh_webpush` (ocaml/webpush): the scenarios below are generated from a
// fixed seed, run through the real webpush.py with `python3 -I` from a scratch directory, and compared with the
// vectors committed in ocaml/webpush/test/vectors, which `dune runtest ocaml/webpush` replays through the OCaml code.
// Regenerate the committed files with MESH_WRITE_VECTORS=1.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {describe, test} from 'node:test';

const REPO = path.resolve(import.meta.dirname, '..');
const DIR = path.join(REPO, 'ocaml', 'webpush', 'test', 'vectors');
const WRITE = process.env.MESH_WRITE_VECTORS === '1';

function python(script: string, input: unknown): any {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'webpush-'));
  try {
    const output = execFileSync(process.env.MESH_PYTHON || 'python3', ['-I', '-c', `
import json, os, sys
sys.path.insert(0, ${JSON.stringify(REPO)})
SCRATCH = ${JSON.stringify(scratch)}
os.environ["MESH_CONF_DIR"] = SCRATCH
INPUT = json.load(sys.stdin)
${script}`], {
      cwd: scratch, input: JSON.stringify(input), encoding: 'utf8', maxBuffer: 1 << 28,
      env: {PATH: process.env.PATH, HOME: scratch, TMPDIR: scratch, MESH_CONF_DIR: scratch},
    });
    return JSON.parse(output.trim().split('\n').at(-1)!);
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

function check(name: string, vector: unknown) {
  const file = path.join(DIR, name);
  if (WRITE) {
    fs.mkdirSync(DIR, {recursive: true});
    fs.writeFileSync(file, `${JSON.stringify(vector)}\n`);
    return;
  }
  // ECDSA signatures are randomised in Python: the committed ones stay (the OCaml test verifies them), the rest must agree
  const unsigned = (v: any) => !Array.isArray(v.result?.vapid) ? v : ({...v, result: {...v.result, vapid: v.result.vapid.map((h: string) => h.replace(/\.[^.]*, k=/, '.<signature>, k='))}});
  assert.deepStrictEqual(unsigned(JSON.parse(JSON.stringify(vector))), unsigned(JSON.parse(fs.readFileSync(file, 'utf8'))));
}

const FCM = 'https://fcm.googleapis.com/fcm/send/abc';
// no '=' inside the random texts: CPython before 3.14 stops at a complete padded quad, 3.14 goes on (the port follows 3.14)
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_+/';

const PROBE = `
import webpush, base64
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives import serialization
def hexs(b): return b.hex()
def decode(t):
    try: return webpush.unb64u(t).hex()
    except Exception: return None
# {AT} stands for the at sign: the vectors hold no text shaped like an e-mail address (as tests/test_push.py)
def at(e): return e.replace("{AT}", chr(64)) if isinstance(e, str) else e
res = {"b64": [decode(t) for t in INPUT["b64"]],
       "endpoints": [webpush.valid_endpoint(at(e)) for e in INPUT["endpoints"]]}
subs = []
for s in INPUT["subscriptions"]:
    try: res_s = webpush.parse_subscription(s)
    except ValueError as e: res_s = {"error": str(e)}
    subs.append(res_s)
res["subscriptions"] = subs
# fixed keys: a browser's, the application server's, the VAPID key
def key(n): return ec.derive_private_key(int.from_bytes(bytes.fromhex(n), "big"), ec.SECP256R1())
browser = key(INPUT["browser"])
pub = webpush.b64u(browser.public_key().public_bytes(serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint))
res["browser_public"] = pub
enc = []
for c in INPUT["encrypt"]:
    body = webpush.encrypt(bytes.fromhex(c["payload"]), pub, webpush.b64u(bytes.fromhex(c["auth"])),
                           salt=bytes.fromhex(c["salt"]), sender=key(c["sender"]), pad=c["pad"])
    enc.append(body.hex())
res["encrypt"] = enc
vk = key(INPUT["vapid_key"])
pem = vk.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()).decode()
webpush._key = vk
res["vapid_der_b64"] = "".join(pem.strip().split(chr(10))[1:-1])
res["vapid"] = [webpush.vapid_header(e, now=n) for e, n in INPUT["vapid"]]
res["dumps"] = [json.dumps(v, ensure_ascii=False) for v in INPUT["dumps"]]
# stored subscriptions
import time
from pathlib import Path
webpush.SUBS_FILE = Path(SCRATCH) / "push.json"
stores = []
for case in INPUT["stores"]:
    if webpush.SUBS_FILE.exists(): webpush.SUBS_FILE.unlink()
    if case.get("initial") is not None: webpush.SUBS_FILE.write_text(case["initial"])
    log = []
    for op in case["ops"]:
        time.time = lambda t=op.get("now", 0): t
        if op["op"] == "add":
            sub = webpush.parse_subscription(op["sub"])
            log.append(webpush.add_sub(sub, op["detail"]))
        elif op["op"] == "detail": log.append(webpush.set_detail(op["endpoint"], op["detail"]))
        elif op["op"] == "remove": log.append(webpush.remove_sub(op["endpoint"]))
        elif op["op"] == "load": log.append(None)
    log.append(webpush.load_subs())
    stores.append(log)
res["stores"] = stores
# send_all against a double
import asyncio
class Resp:
    def __init__(self, st): self.status = st
    async def __aenter__(self): return self
    async def __aexit__(self, *a): return False
class Session:
    def __init__(self, table): self.table = table
    def post(self, url, data, headers, allow_redirects):
        v = self.table.get(url, 201)
        if v == "oserror": raise OSError("x")
        if v == "boom": raise RuntimeError("x")
        return Resp(v)
sends = []
for case in INPUT["sends"]:
    if webpush.SUBS_FILE.exists(): webpush.SUBS_FILE.unlink()
    for sub in case["subs"]:
        webpush.add_sub(webpush.parse_subscription(sub), None)
    count = asyncio.run(webpush.send_all(Session(case["table"]), {"title": "t"}))
    sends.append({"count": count, "left": [s["endpoint"] for s in webpush.load_subs()]})
res["sends"] = sends
print(json.dumps(res))
`;


const ACTIONS_PROBE = `
import asyncio, time, secrets
import server
CLOCK = {"now": 0.0}
TOKEN = ["tok"]
time.time = lambda: CLOCK["now"]
secrets.token_urlsafe = lambda n=0: TOKEN[0]
server.notify.message = lambda event, detail: {"event": event, "detail": detail}
class App(dict): pass
class Req:
    def __init__(self): self.app = {"organisation_lock": None}
typed = []
async def type_into(name, data):
    typed.append([name, data.decode()])
    if CASE["type_fails"]: raise OSError("boom")
server.type_into = type_into
out = []
for CASE in INPUT["cases"]:
    server.ACTIONS.clear()
    server.ANSWER_BUTTONS = CASE["enabled"]
    log = []
    for op in CASE["ops"]:
        CLOCK["now"] = op["now"]
        TOKEN[0] = op.get("token", "tok")
        if op["op"] == "with":
            r = server.with_actions(dict(op["message"]), op["session"])
            log.append([r, len(server.ACTIONS)])
        elif op["op"] == "deliveries":
            server.ANSWER_BUTTONS = CASE["enabled"]
            r = server.deliveries(op["event"], op["session"], op["subs"])
            log.append([[m, [s["endpoint"] for s in g]] for m, g in r])
        else:
            async def json_object(request, body=op["body"]): return body
            async def sessions(organisation_lock=None, op=op): return {"mesh": op["mesh"]}
            server.json_object = json_object
            server.sessions = sessions
            typed.clear()
            try:
                r = asyncio.run(server.api_push_act(Req()))
                log.append({"ok": json.loads(r.text), "typed": list(typed)})
            except server.web.HTTPException as e:
                log.append({"status": e.status, "text": e.text, "typed": list(typed)})
    out.append(log)
print(json.dumps(out))
`;

function actionsVector() {
  const r = rng(404);
  const session = (): Record<string, unknown> => {
    const good = r.chance(0.7);
    const agent: Record<string, unknown> = good ? {status: 'waiting', waiting_for: 'input needed', choices: r.pick([['A', 'B'], ['A', 'B', 'C'], ['only']]), ask_id: r.pick(['q1', 'q2'])}
      : {status: r.pick(['waiting', 'busy', 'waiting']), waiting_for: r.pick(['input needed', 'permission prompt', null])};
    if (!good && r.chance(0.9)) agent.choices = r.pick([['A', 'B'], ['A', 'B', 'C'], ['only'], [], null]);
    if (!good && r.chance(0.9)) agent.ask_id = r.pick(['q1', 'q2', '', null]);
    return {id: r.pick(['s1', 's2']), kind: r.pick(['mesh', 'mesh', 'mesh', 'external']), agent: r.chance(0.95) ? agent : r.pick([null, {}])};
  };
  const cases: unknown[] = [];
  for (let c = 0; c < 80; c++) {
    let now = 1000;
    const ops: unknown[] = [];
    const issued: {token: string, session: Record<string, unknown>}[] = [];
    for (let i = 0; i < 14; i++) {
      now += r.pick([0, 0, 0, 0, 1, 1, 1, 5, 10, 100, 250, 601]);
      const k = r.int(6);
      if (k < 3) {
        const sess = session();
        issued.push({token: `tok${i}`, session: sess});
        ops.push({op: 'with', now, token: `tok${i}`, message: r.pick([{title: 'T', body: 'B'}, {title: 'T', token: 'old', actions: []}]), session: sess});
      } else if (k === 3) {
        const sess = session();
        issued.push({token: `tok${i}`, session: sess});
        ops.push({op: 'deliveries', now, token: `tok${i}`, event: {id: 's1', kind: 'waiting'}, session: sess, subs: ['a', 'b', 'c'].map((n) => ({endpoint: `https://fcm.googleapis.com/${n}`, detail: r.pick([true, false, 'yes', 1, null, undefined])})).filter(() => r.chance(0.8))});
      } else {
        const pick = issued.length && r.chance(0.85) ? issued.splice(r.int(issued.length), 1)[0] : null;
        const sess = pick ? pick.session : session();
        const mesh = r.chance(0.85) ? [sess] : r.chance(0.5) ? [{...sess, id: 's9'}] : [{...sess, agent: {...(sess.agent as object), ask_id: 'other'}}];
        ops.push({op: 'act', now, body: {token: pick ? pick.token : r.pick(['nope', '', null, 5]), action: r.pick([0, 1, 0, 1, 2, -1, '0', '1', ' 1 ', '1_0', 'x', '', null, true, false, 1.9, 0.5, [], {}, 1e30])}, mesh});
      }
    }
    cases.push({enabled: r.chance(0.9), type_fails: r.chance(0.2), ops});
  }
  // out-of-range actions (beyond the machine integer, also wrapping to 0 or 1): the token is consumed, no choice made
  for (const action of ['9223372036854775807', '-9223372036854775807', '4611686018427387905', '-4611686018427387905',
    '9223372036854775809', '18446744073709551617', '-18446744073709551615', 4.7e18, -4.7e18, 9.3e18, 1e19]) {
    const sess = {id: 's1', kind: 'mesh', agent: {status: 'waiting', waiting_for: 'input needed', choices: ['A', 'B'], ask_id: 'q1'}};
    cases.push({enabled: true, type_fails: false, ops: [
      {op: 'with', now: 1000, token: 'tokR', message: {title: 'T', body: 'B'}, session: sess},
      {op: 'act', now: 1001, body: {token: 'tokR', action}, mesh: [sess]},
      {op: 'act', now: 1002, body: {token: 'tokR', action: 1}, mesh: [sess]}]});
  }
  const input = {cases};
  return {input, result: python(ACTIONS_PROBE, input)};
}

function browserSub(r: ReturnType<typeof rng>, endpoint: string, pub: string) {
  return {endpoint, keys: {p256dh: pub, auth: 'AAAAAAAAAAAAAAAAAAAAAA'}, expirationTime: null};
}

describe('webpush differential vectors', () => {
  test('vectors equal webpush.py', () => {
    const r = rng(7);
    // test material uses small byte values: nothing in the vectors looks like a secret
    const hex = (n: number) => Array.from({length: n}, () => r.int(4).toString(16).padStart(2, '0')).join('');
    const scalar = () => (r.int(0xfff) + 1).toString(16).padStart(64, '0');
    const browser = scalar();
    // b64u: random strings over the alphabet, with junk and padding in odd places
    const b64: string[] = ['', 'AAAA', 'AA', 'A', 'AAA', 'AAAAA', 'AA==', 'AAA=', 'A===', '====',
      'AB', 'AC', 'a b c d', 'éAAA', 'AAAA\nAAAA', '-_-_', '+/+/'];
    for (let i = 0; i < 400; i++) {
      const n = r.int(14);
      let t = '';
      for (let j = 0; j < n; j++) t += r.chance(0.08) ? r.pick([' ', '!', '\n', 'é', '.', '*']) : B64[r.int(B64.length)];
      b64.push(t);
    }
    const hosts = ['fcm.googleapis.com', 'updates.push.services.mozilla.com', 'web.push.apple.com', 'push.apple.com',
      'a.notify.windows.com', 'notify.windows.com', 'evil.example', 'fcm.googleapis.com.evil.example', 'fcm.googleapis.com.',
      'FCM.GOOGLEAPIS.COM', 'x.PUSH.APPLE.COM', '127.0.0.1', '[::1]', 'fcm.googleapis.com:443', 'fcm.googleapis.com:',
      'fcm.googleapis.com:80a', 'u{AT}fcm.googleapis.com', '{AT}fcm.googleapis.com', 'u:p{AT}fcm.googleapis.com', '', 'fcm.googleapis.com\\{AT}evil'];
    const endpoints: unknown[] = [];
    for (const h of hosts) for (const scheme of ['https', 'http', 'HTTPS', 'ftp', 'https ']) {
      for (const tail of ['', '/', '/x', '?q=1', '#f', '/a b', '\t/x']) endpoints.push(`${scheme}://${h}${tail}`);
    }
    endpoints.push(null, 5, ['x'], {}, 'https://fcm.googleapis.com/' + 'a'.repeat(1000), 'https://fcm.googleapis.com/' + 'a'.repeat(1001),
      'https://fcm.googleapis.com/' + 'é'.repeat(1000), 'https:\n//fcm.googleapis.com/',
      'https://fcm.googleapis.com/x\u0000', '//fcm.googleapis.com/', 'https:/fcm.googleapis.com/', 'https://');
    const subscriptions: unknown[] = [];
    const first = python(`
import webpush
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives import serialization
k = ec.derive_private_key(int(INPUT["k"], 16), ec.SECP256R1())
print(json.dumps(webpush.b64u(k.public_key().public_bytes(serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint))))`,
      {k: browser}) as string;
    const goodAuth = 'AAAAAAAAAAAAAAAAAAAAAA';
    subscriptions.push(browserSub(r, FCM, first), {endpoint: FCM, keys: {p256dh: first}}, {endpoint: FCM},
      {endpoint: FCM, keys: 'x'}, {endpoint: FCM, keys: {p256dh: 'AAAA', auth: goodAuth}},
      {endpoint: FCM, keys: {p256dh: first, auth: 'short'}}, {endpoint: FCM, keys: {p256dh: '!!not base64!!', auth: goodAuth}},
      {endpoint: FCM, keys: {p256dh: first.replace(/^./, 'A'), auth: goodAuth}},
      {endpoint: 'https://evil.example/x', keys: {p256dh: first, auth: goodAuth}}, null, 5, 'x', [], {endpoint: 5},
      {endpoint: FCM, keys: {p256dh: first + '=', auth: goodAuth + '=='}}, {endpoint: FCM, keys: {p256dh: null, auth: goodAuth}},
      {endpoint: FCM, keys: {p256dh: first, auth: goodAuth}, extra: 1},
      {endpoint: FCM, keys: {p256dh: first.replace(/-/g, '+').replace(/_/g, '/'), auth: goodAuth.replace(/A/g, 'A')}});
    const encrypt = [] as unknown[];
    for (const length of [0, 1, 2, 100, 509, 510, 511, 512, 1000, 1021, 1022, 1023, 2000, 3070, 3071, 3072, 4000]) {
      for (const pad of [false, true]) encrypt.push({payload: hex(length), auth: hex(16), salt: hex(16), sender: scalar(), pad});
    }
    const vapidKey = scalar();
    const vapid = [[FCM, 1000], ['https://Updates.Push.Services.Mozilla.com/wpush/v2/x', 1700000000.7], ['https://web.push.apple.com/a', 12345678901]];
    const dumps: unknown[] = [{title: 'Session Mesh', body: 'Notifications enabled.', id: ''},
      {a: [1, 2.5, -3, true, null, 'x'], b: {c: 'é\n"\\\u0001\u007f '}}, [], {}, 1e21, 0.1, 1.0, -0.0, 123456789.123456789, 'é€𝄞',
      {k: 10000000000000000, f: 1e-7, g: 1.5e300}];
    // stored subscriptions
    const rawSub = (i: number) => browserSub(r, `${FCM}${i}`, first);
    const stores: unknown[] = [];
    const corpus = [undefined, '', 'not json', '{}', '[]', '[1, "x", null, {"endpoint": 5}]', '[{"endpoint": "https://evil.example/", "detail": true}]',
      JSON.stringify([{endpoint: FCM + 'a', p256dh: 'p', auth: 'a', added: 1, detail: true, extra: [1]}, {endpoint: FCM + 'b'},
        {endpoint: FCM + 'c', detail: 'true'}, {endpoint: FCM + 'd', detail: 1}, {endpoint: FCM + 'e', detail: false}]),
      '[{"endpoint": "' + FCM + 'a", "endpoint": "' + FCM + 'b"}]'];
    for (const initial of corpus) {
      const ops: unknown[] = [];
      for (let i = 0; i < 40; i++) {
        const k = r.int(24);
        const now = 1000 + i;
        const e = r.pick([`${FCM}a`, `${FCM}b`, `${FCM}c`, `${FCM}${k}`, 'nope', '']);
        const t = r.int(3);
        if (t === 0) ops.push({op: 'add', sub: rawSub(k), detail: r.pick([null, true, false]), now});
        else if (t === 1) ops.push({op: 'detail', endpoint: e, detail: r.chance(0.5), now});
        else ops.push({op: 'remove', endpoint: e, now});
      }
      stores.push({initial, ops});
    }
    const sends: unknown[] = [];
    for (let i = 0; i < 12; i++) {
      const subs = [], table: Record<string, unknown> = {};
      for (let j = 0; j < 1 + r.int(5); j++) {
        subs.push(rawSub(j + 100 * i));
        const v = r.pick([201, 200, 202, 410, 404, 403, 401, 500, 429, 301, 0, 'oserror', 'boom', 299, 300]);
        table[`${FCM}${j + 100 * i}`] = v;
      }
      sends.push({subs, table});
    }
    const input = {b64, endpoints, subscriptions, browser, encrypt, vapid_key: vapidKey, vapid, dumps, stores, sends};
    const result = python(PROBE, input);
    check('webpush.json', {input, result});
  });
  test('answer buttons equal server.py', () => check('actions.json', actionsVector()));
});
