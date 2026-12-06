// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The scope a /view capability grants, on mesh-web (SECURITY.md, "Viewing documents"). A capability is
// `/view/v2.<mode>.<expiry>.<mac>/<absolute path>`: mode `f` grants exactly one file, mode `d` a bounded,
// non-dot directory scope (two levels below the anchor); both expire after twelve hours.
// - which documents are issued in directory mode and which in file mode;
// - what a directory scope reaches (depth, dot entries, symbolic links, the anchor's parent);
// - protected directories are never signed;
// - expiry and tampering: an expired, re-dated, re-moded, truncated or foreign capability is 403.
// Capabilities come from POST /api/view; the expiry and tamper checks rebuild the MAC from the master token
// with the published derivation, so a capability the test signs itself is first shown to be accepted.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, before, describe, test} from 'node:test';
import {type Mesh, startMesh} from './mesh-server-lib.ts';
import {exchange, parseResponse} from './web-front-lib.ts';

let mesh: Mesh;
let home: string;

before(async () => { mesh = await startMesh('view-capability-'); home = fs.realpathSync(mesh.home); });
after(async () => { await mesh?.stop(); });

function doc(directory: string, relative: string, content = 'x'): string {
  const file = path.join(directory, relative);
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, content);
  return file;
}

const bearer = (): Record<string, string> => ({Authorization: `Bearer ${mesh.token()}`, 'Content-Type': 'application/json'});
const apiView = (target: string): Promise<Response> =>
  fetch(`${mesh.base}/api/view`, {method: 'POST', body: JSON.stringify({target}), headers: bearer()});

async function sign(target: string): Promise<string> {
  const response = await apiView(target);
  const text = await response.text();
  assert.equal(response.status, 200, text);
  return (JSON.parse(text) as {url: string}).url;
}

const capability = (url: string): string => url.split('/')[2]!;
const modeOf = (url: string): string => capability(url).split('.')[1]!;
const swap = (url: string, signed: string, other: string): string => url.slice(0, url.length - signed.length) + other;
const withCapability = (url: string, cap: string): string => {
  const parts = url.split('/');
  parts[2] = cap;
  return parts.join('/');
};

/** GET `target` verbatim (no client-side normalisation). */
async function get(target: string): Promise<{status: number; body: string}> {
  const {data} = await exchange(mesh.port, `GET ${target} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`,
    {quiet: 2000, first: 30000});
  const parsed = parseResponse(data);
  return {status: parsed.status, body: parsed.body.toString('latin1')};
}
const status = async (target: string): Promise<number> => (await get(target)).status;

/** The MAC mesh-web puts in a capability: HMAC-SHA256 under HMAC(token, "session-mesh/view/v2"), 32 hex digits. */
function mac(mode: 'f' | 'd', expiry: number, scope: string): string {
  const key = crypto.createHmac('sha256', mesh.token()).update('session-mesh/view/v2').digest();
  return crypto.createHmac('sha256', key).update(['view2', mode, String(expiry), scope].join('\0')).digest('hex').slice(0, 32);
}

describe('modes', () => {
  test('a README in a project is issued in directory mode and served', async () => {
    const readme = doc(home, 'proj/README.md', '# proj');
    const url = await sign(readme);
    assert.equal(modeOf(url), 'd');
    assert.equal(await status(url), 200);
  });

  test('a document directly in the home is file mode: no sibling, no token file', async () => {
    const page = doc(home, 'evil-cap.md', '# hi');
    const other = doc(home, 'other-cap.md', '# other');
    const url = await sign(page);
    assert.equal(modeOf(url), 'f');
    assert.equal(await status(url), 200);
    assert.equal(await status(swap(url, page, fs.realpathSync(path.join(mesh.confDir, 'token')))), 403);
    assert.equal(await status(swap(url, page, other)), 403);
  });

  test('a document directly in /tmp is file mode', async () => {
    // /tmp itself, whatever TMPDIR says: the file-mode rule is about a document directly in /tmp
    const dir = fs.realpathSync('/tmp');
    const page = doc(dir, `smesh-cap-${process.pid}.html`, '<p>x</p>');
    const image = doc(dir, `smesh-cap-${process.pid}.png`, 'png');
    try {
      const url = await sign(page);
      assert.equal(modeOf(url), 'f');
      assert.equal(await status(url), 200);
      assert.equal(await status(swap(url, page, image)), 403);
    } finally {
      fs.rmSync(page, {force: true});
      fs.rmSync(image, {force: true});
    }
  });

  test('a document under a dot directory of the home is file mode', async () => {
    const plan = doc(home, '.claude/plans/p.md', '# p');
    const sibling = doc(home, '.claude/plans/q.md', '# q');
    const url = await sign(plan);
    assert.equal(modeOf(url), 'f');
    assert.equal(await status(url), 200);
    assert.equal(await status(swap(url, plan, sibling)), 403);
  });

  test('a document inside a hidden project directory, and an inert document, are file mode', async () => {
    assert.equal(modeOf(await sign(doc(home, 'proj/.hidden/doc.html', '<p>x</p>'))), 'f');
    assert.equal(modeOf(await sign(doc(home, 'proj/doc.pdf', '%PDF'))), 'f');
  });
});

describe('a directory scope', () => {
  test('reaches two levels below the anchor, not three', async () => {
    const readme = doc(home, 'depth/README.md');
    const url = await sign(readme);
    for (const [relative, expected] of [['img/a.png', 200], ['a/b/c.png', 200], ['a/b/c/d.png', 403]] as const) {
      const target = doc(path.join(home, 'depth'), relative);
      assert.equal(await status(swap(url, readme, target)), expected, relative);
    }
  });

  test('skips dot entries', async () => {
    const readme = doc(home, 'dots/README.md');
    const url = await sign(readme);
    for (const relative of ['sub/.env', '.git/config', '.env']) {
      const answer = await get(swap(url, readme, doc(path.join(home, 'dots'), relative, 'SECRET=1')));
      assert.equal(answer.status, 403, relative);
      assert.doesNotMatch(answer.body, /SECRET/);
    }
  });

  test('a symbolic link out of the scope is 403', async () => {
    const readme = doc(home, 'links/README.md');
    const url = await sign(readme);
    const link = path.join(home, 'links', 't');
    fs.symlinkSync(fs.realpathSync(path.join(mesh.confDir, 'token')), link);
    const elsewhere = doc(home, 'elsewhere/x.html', '<p>x</p>');
    fs.symlinkSync(path.dirname(elsewhere), path.join(home, 'links', 'out'));
    const token = await get(swap(url, readme, link));
    assert.equal(token.status, 403);
    assert.ok(!token.body.includes(mesh.token()));
    assert.equal(await status(swap(url, readme, path.join(home, 'links', 'out', 'x.html'))), 403);
  });

  test("the anchor's parent is out of scope", async () => {
    const page = doc(home, 'parent/docs/page.html');
    const style = doc(home, 'parent/style.css', 'body{}');
    assert.equal(await status(swap(await sign(page), page, style)), 403);
  });
});

describe('POST /api/view', () => {
  for (const relative of ['.config/session-mesh/token', '.ssh/k', '.gnupg/k']) {
    test(`a protected directory is never signed: ${relative}`, async () => {
      const target = path.join(home, relative);
      if (!fs.existsSync(target)) doc(home, relative, 'secret');
      const response = await apiView(target);
      assert.equal(response.status, 403);
      assert.doesNotMatch(await response.text(), /\/view\//);
    });
  }

  test('a directory target resolves to its index.html', async () => {
    const index = doc(home, 'site/index.html', '<p>index</p>');
    const response = await apiView(path.dirname(index));
    const data = await response.json() as {target: string; url: string};
    assert.equal(data.target, index);
    assert.equal(await status(data.url), 200);
  });

  test('POST /api/open with the master token returns a capability that serves the document', async () => {
    const report = doc(home, 'proj/report.html', '<p>report</p>');
    const response = await fetch(`${mesh.base}/api/open`, {method: 'POST', body: JSON.stringify({target: report}), headers: bearer()});
    assert.equal(response.status, 200);
    const data = await response.json() as {target: string; url: string};
    assert.equal(data.target, report);
    assert.equal(await status(data.url), 200);
  });
});

describe('expiry and tampering', () => {
  test('a capability lasts twelve hours; an expired one is 403 "Link expired"', async () => {
    const page = doc(home, 'ttl/page.html', '<p>x</p>');
    const before = Math.floor(Date.now() / 1000);
    const url = await sign(page);
    const expiry = Number(capability(url).split('.')[2]);
    assert.ok(expiry >= before + 12 * 3600 && expiry <= Math.floor(Date.now() / 1000) + 12 * 3600 + 1, String(expiry));
    const scope = path.dirname(page);
    assert.equal(modeOf(url), 'd');
    assert.equal(capability(url).split('.')[3], mac('d', expiry, scope), 'the derivation the test signs with');
    const soon = Math.floor(Date.now() / 1000) + 60;
    assert.equal(await status(withCapability(url, `v2.d.${soon}.${mac('d', soon, scope)}`)), 200);
    const past = Math.floor(Date.now() / 1000) - 1;
    const expired = await get(withCapability(url, `v2.d.${past}.${mac('d', past, scope)}`));
    assert.equal(expired.status, 403);
    assert.match(expired.body, /Link expired/);
  });

  test('a tampered capability is 403', async () => {
    const page = doc(home, 'tamper/page.html', '<p>x</p>');
    const other = doc(home, 'tamper2/other.html', '<p>y</p>');
    const url = await sign(page);
    const [, mode, exp, signature] = capability(url).split('.') as [string, string, string, string];
    const otherMac = capability(await sign(other)).split('.')[3];
    const flipped = mode === 'd' ? 'f' : 'd';
    const legacy = crypto.createHmac('sha256', mesh.token()).update(`view:${path.dirname(page)}`).digest('hex').slice(0, 32);
    for (const cap of [`v2.${mode}.${Number(exp) + 3600}.${signature}`, `v2.${flipped}.${exp}.${signature}`,
      `v2.${mode}.${exp}.${otherMac}`, `v2.${mode}.${exp}`, `v3.${mode}.${exp}.${signature}`, `v2.${mode}.-1.${signature}`,
      `v2.${mode}.0${exp}.${signature}`, '', legacy]) {
      assert.equal(await status(withCapability(url, cap)), 403, cap);
    }
  });
});

describe('a home reached through a symbolic link', () => {
  test('is still a root: a document directly in it is file mode and served', async () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'view-linked-home-'));
    const real = path.join(scratch, 'real');
    const link = path.join(scratch, 'link');
    fs.mkdirSync(real);
    fs.symlinkSync(real, link);
    const linked = await startMesh('view-capability-link-', {HOME: link});
    try {
      const top = doc(real, 'top.md', '# top');
      const signed = await fetch(`${linked.base}/api/view`, {method: 'POST', body: JSON.stringify({target: top}),
        headers: {Authorization: `Bearer ${linked.token()}`, 'Content-Type': 'application/json'}});
      const text = await signed.text();
      assert.equal(signed.status, 200, text);
      const url = (JSON.parse(text) as {url: string}).url;
      assert.equal(modeOf(url), 'f');
      const served = await fetch(`${linked.base}${url}`);
      assert.equal(served.status, 200);
    } finally {
      await linked.stop();
      fs.rmSync(scratch, {recursive: true, force: true});
    }
  });
});
