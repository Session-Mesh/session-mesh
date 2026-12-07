// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Document mode "request" (static/transport-documents.ts), the parts that need no page: the frame's sandbox and
// policy, the byte bound counted on the stream, which request a document gets, and the refusals that are
// decided before any rendering. tests/transport-documents-browser.test.ts renders documents in Chromium.
import assert from 'node:assert/strict';
import {describe, test} from 'node:test';
import {DOCUMENT_FRAME_POLICY, DOCUMENT_FRAME_SANDBOX, DOCUMENT_MAX_BYTES, readBounded, readDocument,
  type DocumentSource} from '../static/transport-documents.ts';
import type {TransportRequestInit} from '../static/transport-contract.ts';

const texts = {omitted: 'omitted'};
const stream = (sizes: number[]) => new ReadableStream<Uint8Array>({
  pull(controller) {
    const size = sizes.shift();
    if (size === undefined) controller.close();
    else controller.enqueue(new Uint8Array(size));
  },
});

describe('document mode "request"', () => {
  test('the frame gets every sandbox restriction and a policy that allows inline style only', () => {
    assert.equal(DOCUMENT_FRAME_SANDBOX, '');
    const directives = new Map(DOCUMENT_FRAME_POLICY.split(';').map(part => part.trim().split(/\s+/))
      .map(([name, ...values]) => [name!, values]));
    assert.deepEqual(directives.get('default-src'), ["'none'"]);
    assert.deepEqual(directives.get('style-src'), ["'unsafe-inline'"]);
    for (const name of ['img-src', 'media-src', 'font-src', 'frame-src', 'child-src', 'connect-src', 'base-uri', 'form-action'])
      assert.deepEqual(directives.get(name), ["'none'"], name);
    assert.ok(!DOCUMENT_FRAME_POLICY.includes("'self'") && !/script-src/.test(DOCUMENT_FRAME_POLICY),
      "no 'self' (the page's origin, in a srcdoc frame) and no script source");
    assert.ok(!/[\"<>]/.test(DOCUMENT_FRAME_POLICY), 'safe inside the content attribute');
  });

  test('the bound is counted on the stream and on a declared length', async () => {
    const exact = await readBounded(new Response(stream([3, 4])), 7);
    assert.equal(exact.byteLength, 7);
    await assert.rejects(readBounded(new Response(stream([4, 4])), 7));
    // A declared length over the bound is refused on the header alone: the body itself is under the bound.
    await assert.rejects(readBounded(new Response(stream([3]), {headers: {'Content-Length': '8'}}), 7));
    assert.equal(DOCUMENT_MAX_BYTES, 4 * 1024 * 1024);
  });

  test('each file gets the view it is shown with, read through the adapter as GET with no redirect', async () => {
    const asked: [string, TransportRequestInit | undefined][] = [];
    const request = async (input: string, init?: TransportRequestInit) => { asked.push([input, init]); return new Response('x'.repeat(10), {status: 404}); };
    const file = (url: string, ext: string, source = false): DocumentSource => ({kind: 'file', url, ext, inert: false, source});
    for (const source of [file('/view/c/a.md', '.md'), file('/view/c/a.html', '.html'), file('/view/c/a.svg', '.svg'), file('/view/c/a.py?source=1', '.py', true),
      file('/view/c/a.md?source=1', '.md', true), {kind: 'demo', url: '/demo-scene/a/3?created=1', sandbox: ''} as const]) {
      assert.deepEqual(await readDocument(request, source, texts), {ok: false, refusal: 'failed'}, 'an HTTP error is a refusal');
    }
    assert.deepEqual(asked.map(([input, init]) => [input, init?.method, init?.redirect, init?.destination]), [
      ['/view/c/a.md?raw=1', 'GET', 'error', 'empty'],
      ['/view/c/a.html?static=1', 'GET', 'error', 'empty'],
      ['/view/c/a.svg?raw=1', 'GET', 'error', 'empty'],
      ['/view/c/a.py?raw=1', 'GET', 'error', 'empty'],
      ['/view/c/a.md?raw=1', 'GET', 'error', 'empty'],
      ['/demo-scene/a/3?created=1', 'GET', 'error', 'iframe'],
    ]);
  });

  test('refusals: scripts, binary content, an oversize body and a failed request', async () => {
    let calls = 0;
    const never = async () => { calls++; return new Response(''); };
    assert.deepEqual(await readDocument(never, {kind: 'board'}, texts), {ok: false, refusal: 'needs-scripts'});
    assert.deepEqual(await readDocument(never, {kind: 'demo', url: '/demo-scene/a/3', sandbox: 'allow-scripts'}, texts),
      {ok: false, refusal: 'needs-scripts'});
    assert.deepEqual(await readDocument(never, {kind: 'demo', url: '/demo-scene/a/3', sandbox: null}, texts),
      {ok: false, refusal: 'needs-scripts'}, 'an unknown sandbox reads as one that runs scripts');
    assert.deepEqual(await readDocument(never, {kind: 'file', url: '/view/c/a.png', ext: '.png', inert: true, source: false}, texts),
      {ok: false, refusal: 'not-viewable'});
    assert.deepEqual(await readDocument(never, {kind: 'other'}, texts), {ok: false, refusal: 'not-viewable'});
    assert.equal(calls, 0, 'refused before any request');

    const text = (body: BodyInit) => async () => new Response(body);
    const py = {kind: 'file', url: '/view/c/a.py', ext: '.py', inert: false, source: false} as const;
    assert.deepEqual(await readDocument(text(stream([DOCUMENT_MAX_BYTES, 1])), py, texts), {ok: false, refusal: 'too-large'});
    assert.deepEqual(await readDocument(text(new Uint8Array([0xff, 0xfe])), py, texts), {ok: false, refusal: 'not-viewable'});
    assert.deepEqual(await readDocument(text('a\u0000b'), py, texts), {ok: false, refusal: 'not-viewable'});
    assert.deepEqual(await readDocument(async () => { throw new TypeError('network'); }, py, texts), {ok: false, refusal: 'failed'});
  });
});
