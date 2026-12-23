// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Batch0Mesh, skip, writeDoc} from './browser-fixtures/batch0-harness.ts';
import {openMesh, PANE_FRAME} from './browser-fixtures/batch0-session-documents.ts';

declare function openWeb(target: string): Promise<void>;

test('plain Markdown requests only the parser and sanitizer, including on reopen', {skip, timeout: 60_000}, async () => {
  const mesh = new Batch0Mesh();
  try {
    await mesh.start();
    const page = await mesh.page();
    await openMesh(page, mesh);
    const paths: string[] = [];
    page.on('request', request => {
      const path = new URL(request.url()).pathname;
      if (path.startsWith('/viewlib/')) paths.push(path);
    });
    const first = writeDoc(mesh.homeDir(), 'plain-first.md', '# First\n\nPlain text and `inline code`.');
    const second = writeDoc(mesh.homeDir(), 'plain-second.md', '# Second\n\nAnother paragraph.');
    const frame = page.frameLocator(PANE_FRAME);
    for (const [file, heading] of [[first, 'First'], [second, 'Second'], [first, 'First']]) {
      await page.evaluate(target => openWeb(target), file);
      await frame.getByRole('heading', {name: heading, exact: true}).waitFor({state: 'visible'});
    }
    assert.ok(paths.some(path => path.endsWith('/marked.min.js')));
    assert.ok(paths.some(path => path.endsWith('/purify.min.js')));
    assert.deepEqual(paths.filter(path => /mermaid|highlight|hljs/.test(path)), []);
  } finally {await mesh.stop();}
});

test('Markdown text is visible while enhancement libraries are held', {skip, timeout: 60_000}, async () => {
  const mesh = new Batch0Mesh();
  let release!: () => void;
  const hold = new Promise<void>(resolve => {release = resolve;});
  try {
    await mesh.start();
    const page = await mesh.page();
    await openMesh(page, mesh);
    const held: string[] = [];
    const match = (url: URL) => /\/viewlib\/(?:mermaid|highlight)\.min\.js$/.test(url.pathname);
    await page.route(match, async route => {
      held.push(new URL(route.request().url()).pathname);
      await hold;
      await route.continue().catch(() => {});
    });
    const doc = writeDoc(mesh.homeDir(), 'rich.md', '# Progressive\n\nText before code.\n\n```javascript\nconst n = 1;\n```\n\n```mermaid\ngraph TD\nA --> B\n```');
    const frame = page.frameLocator(PANE_FRAME);
    try {
      await page.evaluate(target => openWeb(target), doc);
      await frame.getByRole('heading', {name: 'Progressive'}).waitFor({state: 'visible', timeout: 10_000});
      assert.equal(await frame.locator('pre code').first().textContent(), 'const n = 1;');
      assert.equal(await frame.locator('pre.mermaid svg').count(), 0);
    } finally {release();}
    await frame.locator('code.hljs .hljs-keyword').waitFor({state: 'visible', timeout: 15_000});
    await frame.locator('pre.mermaid svg').waitFor({state: 'visible', timeout: 15_000});
    assert.ok(held.some(path => path.endsWith('/highlight.min.js')));
    assert.ok(held.some(path => path.endsWith('/mermaid.min.js')));
  } finally {release(); await mesh.stop();}
});

test('a failed optional library leaves escaped code and diagrams readable', {skip, timeout: 60_000}, async () => {
  const mesh = new Batch0Mesh();
  try {
    await mesh.start();
    const page = await mesh.page();
    await openMesh(page, mesh);
    let failed = 0;
    await page.route(url => /\/viewlib\/(?:mermaid|highlight)\.min\.js$/.test(url.pathname), async route => {
      failed++;
      await route.abort();
    });
    const doc = writeDoc(mesh.homeDir(), 'failed-enhancements.md',
      '# Still readable\n\n```html\n<img src=x onerror=alert(1)>\n```\n\n```mermaid\ngraph TD\nA --> B\n```');
    await page.evaluate(target => openWeb(target), doc);
    const frame = page.frameLocator(PANE_FRAME);
    await frame.getByRole('heading', {name: 'Still readable'}).waitFor({state: 'visible'});
    assert.equal(await frame.locator('pre code').textContent(), '<img src=x onerror=alert(1)>');
    assert.equal(await frame.locator('pre code img').count(), 0);
    assert.match((await frame.locator('pre.mermaid').textContent())!, /A --> B/);
    // Both requests must have failed before checking the fallback is still usable.
    for (let i = 0; i < 50 && failed < 2; i++) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(failed, 2);
    assert.equal(await frame.locator('pre code img, pre.mermaid svg').count(), 0);
  } finally {await mesh.stop();}
});
