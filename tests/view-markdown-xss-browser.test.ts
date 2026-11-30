// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// A Markdown document never runs its own script (X1-X12). Each payload tries to change
// document.title, which the renderer sets to the file name, and to reach the sink.
// Replaces tests/browser/test_view_markdown_xss.py. Needs a Chromium: MESH_CHROMIUM=<path>;
// skipped without it (MESH_REQUIRE_BROWSER=1 makes the absence a failure).
import assert from 'node:assert/strict';
import {after, before, beforeEach, describe, test} from 'node:test';
import type {Page} from 'playwright-core';
import {ViewLab} from './browser-fixtures/batch1-view.ts';

const skip = !process.env.MESH_CHROMIUM && !process.env.MESH_REQUIRE_BROWSER ? 'MESH_CHROMIUM not set' : false;
const lab = new ViewLab();
const PWNED = "document.title='pwned'";

declare global {
  // eslint-disable-next-line no-var
  var __csp: string[] | undefined;
}
const cspLog = (): void => {
  document.addEventListener('securitypolicyviolation', event => {
    (window.__csp = window.__csp || []).push(`${event.effectiveDirective} ${event.blockedURI}`);
  });
};

type Lab = {page: Page; dialogs: string[]};

async function withPage(body: (opened: Lab) => Promise<void>): Promise<void> {
  const {page, dialogs, close} = await lab.page();
  try { await body({page, dialogs}); } finally { await close(); }
}

async function render({page}: Lab, name: string, text: string): Promise<string> {
  const doc = lab.write(`md/${name}.md`, text);
  await page.addInitScript(cspLog);
  await page.goto(await lab.url(doc));
  await page.waitForFunction(() => document.getElementById('doc')!.childElementCount > 0);
  return `${name}.md`;
}

async function assertInert({page, dialogs}: Lab, title: string): Promise<void> {
  await lab.sink.assertUntouched();
  assert.equal(await page.title(), title);
  assert.deepEqual(dialogs, []);
}

describe('a Markdown document never runs its own script (X1-X12) in real Chromium', {skip}, () => {
  before(() => lab.start('view-xss-'));
  after(() => lab.stop());
  beforeEach(() => lab.next());

  test('x1: img onerror', () => withPage(async opened => {
    const {page} = opened;
    const title = await render(opened, 'x1', `<img src=x onerror="${PWNED};new Image().src='${lab.sink.origin}/x1'">`);
    await assertInert(opened, title);
    assert.equal(await page.locator('#doc img[onerror]').count(), 0);
  }));

  test('x2: inline script', () => withPage(async opened => {
    const title = await render(opened, 'x2', `hi\n\n<script>${PWNED}</script>\n`);
    await assertInert(opened, title);
    assert.equal(await opened.page.locator('#doc script').count(), 0);
  }));

  test('x3: javascript link', () => withPage(async opened => {
    const title = await render(opened, 'x3', `[clique](javascript:${PWNED})\n`);
    const link = opened.page.locator('#doc a');
    assert.equal(await link.getAttribute('href'), null);
    await link.click();
    await assertInert(opened, title);
  }));

  test('x4: meta refresh', () => withPage(async opened => {
    const title = await render(opened, 'x4', `<meta http-equiv="refresh" content="0;url=${lab.sink.origin}/x4">\n\nhi\n`);
    const url = opened.page.url();
    await assertInert(opened, title);
    assert.equal(opened.page.url(), url);
    assert.equal(await opened.page.locator('#doc meta').count(), 0);
  }));

  test('x5: form', () => withPage(async opened => {
    const title = await render(opened, 'x5', `<form action="${lab.sink.origin}/x5"><input name="a"><button>ok</button></form>\n`);
    await assertInert(opened, title);
    assert.equal(await opened.page.locator('#doc form').count(), 0);
  }));

  test('x6: iframe', () => withPage(async opened => {
    const title = await render(opened, 'x6', `hi\n\n<iframe src="${lab.sink.origin}/x6"></iframe>\n`);
    await assertInert(opened, title);
    assert.equal(await opened.page.locator('#doc iframe').count(), 0);
  }));

  test('x7: code fence language attribute', () => withPage(async opened => {
    const title = await render(opened, 'x7', `\`\`\`x"onmouseover="${PWNED}"\nprint(1)\n\`\`\`\n`);
    assert.equal(await opened.page.locator('#doc [onmouseover]').count(), 0);
    await opened.page.locator('#doc pre code').hover();
    await assertInert(opened, title);
  }));

  test('x8: svg onload and svg script', () => withPage(async opened => {
    const title = await render(opened, 'x8', `<svg onload="${PWNED}"></svg>\n\n<svg><script>${PWNED}</script></svg>\n`);
    await assertInert(opened, title);
    assert.equal(await opened.page.locator('#doc [onload]').count(), 0);
    assert.equal(await opened.page.locator('#doc script').count(), 0);
  }));

  test('x9: style overlay', () => withPage(async opened => {
    const title = await render(opened, 'x9', '<div id="o" style="position:fixed;inset:0;background:red">faux mesh</div>\n');
    await assertInert(opened, title);
    assert.equal(await opened.page.locator('#doc [style]').count(), 0);
  }));

  test('x10: mermaid click and html label', () => withPage(async opened => {
    const text = '```mermaid\ngraph TD\n'
      + `  A["<img src=x onerror=${PWNED}>"] --> B\n`
      + `  click B href "javascript:${PWNED}"\n\`\`\`\n`;
    const title = await render(opened, 'x10', text);
    await opened.page.waitForSelector('pre.mermaid svg, pre.mermaid .err', {timeout: 15000});
    const nodes = opened.page.locator('pre.mermaid svg .node');
    for (let index = 0; index < await nodes.count(); index++) await nodes.nth(index).click({force: true});
    await assertInert(opened, title);
  }));

  test('x11: a remote image is not loaded', () => withPage(async opened => {
    const title = await render(opened, 'x11', `![badge](${lab.sink.origin}/badge.svg)\n`);
    await assertInert(opened, title);
  }));

  test('x12: the renderer scripts raise no CSP violation', () => withPage(async ({page}) => {
    const doc = lab.readme();
    await page.addInitScript(cspLog);
    await page.goto(await lab.url(doc));
    await page.waitForSelector('pre.mermaid svg', {timeout: 15000});
    assert.ok(await page.locator('code.hljs .hljs-keyword').count() > 0);
    const violations = await page.evaluate(() => window.__csp || []);
    assert.deepEqual(violations.filter(v => v.startsWith('script-src') || v.startsWith('eval')), [], violations.join('\n'));
  }));

  test('external links get noopener noreferrer', () => withPage(async opened => {
    await render(opened, 'links', '[ext](https://example.org/x)\n');
    assert.equal(await opened.page.locator('#doc a').getAttribute('rel'), 'noopener noreferrer');
  }));
});
