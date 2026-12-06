// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Document mode "request" (static/transport-contract.ts, DocumentMode): the UI reads a document's bytes through
// the adapter's request() and shows them in an isolated frame, so that nothing is loaded from the page's origin.
//
// What the frame gets, and what keeps it apart from the page:
//   - the frame's sandbox attribute is empty (DOCUMENT_FRAME_SANDBOX): no script, no same-origin access to the
//     page, no form, no popup, no top navigation;
//   - its document is a srcdoc string, never a URL: the frame has no src, and the capability URL the document
//     was read from appears nowhere in it;
//   - the srcdoc starts with its own Content-Security-Policy (DOCUMENT_FRAME_POLICY), which allows inline style
//     and nothing else: no script, image, font, media, frame or form target. The page's own policy also applies
//     to a srcdoc frame, so the frame never gets more than the page;
//   - every element that loads or runs something (script, frame, object, link, meta, base, template...) is
//     removed, and every attribute that names a URL (href, src, srcset, action...) or an event handler is
//     removed. A srcdoc frame resolves a relative URL against the page's address, so a link or image left in
//     place would load from the page's origin: the links and images of a document are therefore not followed,
//     and the frame says so (the `omitted` text). A data: or blob: image is no way around it: the page's policy
//     refuses data: images, and a sandboxed frame cannot read the page's blob: URLs.
//   - a document is read with a byte bound (DOCUMENT_MAX_BYTES), counted on the stream, not on Content-Length.
//
// Which view a document gets:
//   - Markdown (.md, .markdown): its source (`?raw`), rendered in the page by the viewer's own parser and
//     sanitizer (marked and DOMPurify from /viewlib, the application's code: static/project-markdown.ts);
//   - HTML and SVG (.html, .htm, .svg): `?static`, the bytes /view serves under a policy that runs no script,
//     sanitized by the same sanitizer (shown as text when it cannot be loaded);
//   - any other file that is UTF-8 text: its bytes (`?raw`), shown as preformatted text;
//   - an image, a PDF, other binary content, a folder: refused (not-viewable);
//   - a static demo scene (sandbox ""): the scene page, read with destination "iframe";
//   - an interactive demo scene and the whiteboard: refused (needs-scripts), because they run scripts and
//     the whiteboard makes its own requests.

import {markdownLibraries} from './project-markdown.ts';
import type {TransportRequestInit} from './transport-contract.ts';

/** The most bytes read for one document: /view's own bound for a rendered Markdown file. */
export const DOCUMENT_MAX_BYTES = 4 * 1024 * 1024;
/** The frame's sandbox attribute: present and empty, so every restriction applies. */
export const DOCUMENT_FRAME_SANDBOX = '';
/** The policy the frame's document carries, ahead of any content. */
export const DOCUMENT_FRAME_POLICY = "default-src 'none'; style-src 'unsafe-inline'; img-src 'none'; media-src 'none'; "
  + "font-src 'none'; frame-src 'none'; child-src 'none'; connect-src 'none'; base-uri 'none'; form-action 'none'";

export type DocumentRequest = (input: string, init?: TransportRequestInit) => Promise<Response>;
export type DocumentRefusal = 'too-large' | 'not-viewable' | 'needs-scripts' | 'failed';
export type DocumentRead = Readonly<{ok: true; srcdoc: string}> | Readonly<{ok: false; refusal: DocumentRefusal}>;
/** What a pane shows: a file /api/view described, a demo scene, or the whiteboard. */
export type DocumentSource =
  | Readonly<{kind: 'file'; url: string; ext: string; inert: boolean; source: boolean}>
  | Readonly<{kind: 'demo'; url: string; sandbox: string | null}>
  | Readonly<{kind: 'board'}>
  | Readonly<{kind: 'other'}>;
/** `omitted`: the line the frame shows when links or resources of the document were not kept. */
export type DocumentTexts = Readonly<{omitted: string}>;

const MARKDOWN = ['.md', '.markdown'];
const MARKUP = ['.html', '.htm', '.svg'];
// Elements that load or run something, or whose content the frame would parse differently (a template with
// shadowrootmode becomes a shadow root there, out of reach of the attribute pass), and the SVG animations,
// which could set a URL attribute after this pass.
const REMOVED = 'script,noscript,template,iframe,frame,frameset,object,embed,applet,portal,link,meta,base,'
  + 'audio,video,source,track,set,animate,animateMotion,animateTransform';
// Attributes that name a URL the browser would load or navigate to.
const URL_ATTRIBUTES = new Set(['href', 'src', 'srcset', 'imagesrcset', 'action', 'formaction', 'poster', 'background',
  'data', 'ping', 'longdesc', 'lowsrc', 'dynsrc', 'codebase', 'archive', 'manifest', 'cite', 'profile', 'usemap']);
const PURIFY = {USE_PROFILES: {html: true, svg: true}, ALLOW_DATA_ATTR: false,
  FORBID_TAGS: ['script', 'iframe', 'frame', 'object', 'embed', 'link', 'meta', 'base', 'form', 'template']};
const TEXT_STYLE = ':root{color-scheme:light dark}body{margin:0 auto;padding:16px 20px;max-width:900px;'
  + 'font:15px/1.55 system-ui,sans-serif;overflow-wrap:anywhere}pre{white-space:pre-wrap;font:13px/1.45 ui-monospace,monospace}'
  + 'table{border-collapse:collapse}td,th{border:1px solid #8886;padding:2px 6px}';

class TooLarge extends Error {}

const escapeText = (text: string): string => text.replace(/[&<>"]/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'}[c]!));

/** The body's bytes, at most `max`: a larger declared or streamed body throws TooLarge and stops the read. */
export async function readBounded(response: Response, max: number): Promise<Uint8Array> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > max) {
    await response.body?.cancel().catch(() => {});
    throw new TooLarge();
  }
  if (!response.body) return new Uint8Array(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > max) throw new TooLarge();
      chunks.push(part.value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const joined = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { joined.set(chunk, offset); offset += chunk.byteLength; }
  return joined;
}

/** A path on the page's origin with `flag` set and `source` taken off (the source view is read as text). */
function withFlag(url: string, flag: string): string {
  const parsed = new URL(url, 'http://document.invalid');
  parsed.searchParams.delete('source');
  parsed.searchParams.set(flag, '1');
  parsed.hash = '';
  return parsed.pathname + parsed.search;
}

type Plan = Readonly<{view: 'markdown' | 'markup' | 'text'; input: string; destination: 'empty' | 'iframe'}>;

function plan(source: DocumentSource): Plan | DocumentRefusal {
  if (source.kind === 'board') return 'needs-scripts';
  if (source.kind === 'other') return 'not-viewable';
  if (source.kind === 'demo') {
    // A scene /demo-scene serves with scripts allowed is interactive: nothing to show without them.
    return source.sandbox === '' ? {view: 'markup', input: source.url, destination: 'iframe'} : 'needs-scripts';
  }
  if (source.inert) return 'not-viewable';
  const ext = source.ext.toLowerCase();
  if (!source.source && MARKDOWN.includes(ext)) return {view: 'markdown', input: withFlag(source.url, 'raw'), destination: 'empty'};
  if (!source.source && MARKUP.includes(ext)) return {view: 'markup', input: withFlag(source.url, 'static'), destination: 'empty'};
  return {view: 'text', input: withFlag(source.url, 'raw'), destination: 'empty'};
}

/**
 * Removes from `doc` every element that loads or runs something and every URL or event-handler attribute.
 * Returns how many links and resources were taken off.
 */
export function neutralise(doc: Document): number {
  let omitted = 0;
  for (const element of [...doc.querySelectorAll(REMOVED)]) {
    if (element.isConnected) { omitted++; element.remove(); }
  }
  for (const element of [...doc.querySelectorAll('*')]) {
    for (const attribute of [...element.attributes]) {
      const name = attribute.localName.toLowerCase();
      if (name.startsWith('on')) element.removeAttributeNode(attribute);
      else if (URL_ATTRIBUTES.has(name)) { element.removeAttributeNode(attribute); omitted++; }
    }
  }
  return omitted;
}

/** The srcdoc of the isolated frame for `html`: the policy first, then the document's styles and body. */
export function frameDocument(html: string, texts: DocumentTexts, textStyle: boolean, doc: Document = document): string {
  const parser = new (doc.defaultView ?? window).DOMParser();
  const parsed = parser.parseFromString(html, 'text/html');
  const omitted = neutralise(parsed);
  const styles = [...parsed.querySelectorAll('style')].map(style => { style.remove(); return style.outerHTML; }).join('');
  const notice = omitted > 0
    ? `<p role="note" style="font:13px/1.4 system-ui,sans-serif;margin:0 0 12px;padding:6px 10px;border:1px solid #8886;border-radius:6px">${escapeText(texts.omitted)}</p>`
    : '';
  const bodyClass = parsed.body.getAttribute('class');
  return '<!doctype html><html><head><meta charset="utf-8">'
    + `<meta http-equiv="Content-Security-Policy" content="${DOCUMENT_FRAME_POLICY}">`
    + (textStyle ? `<style>${TEXT_STYLE}</style>` : '') + styles + '</head>'
    + `<body${bodyClass ? ` class="${escapeText(bodyClass)}"` : ''}>${notice}${parsed.body.innerHTML}</body></html>`;
}

/**
 * Reads `source` through `request` and returns the srcdoc of its isolated frame, or why it is not shown. A
 * request that rejects, an HTTP error and a body that is not UTF-8 where text is expected are refusals: the
 * adapter's failure is never shown as content. `signal` aborts the read.
 */
export async function readDocument(request: DocumentRequest, source: DocumentSource, texts: DocumentTexts,
  doc?: Document, signal?: AbortSignal): Promise<DocumentRead> {
  const planned = plan(source);
  if (typeof planned === 'string') return {ok: false, refusal: planned};
  let bytes: Uint8Array;
  try {
    const response = await request(planned.input, {method: 'GET', redirect: 'error', cache: 'no-store',
      destination: planned.destination, ...(signal ? {signal} : {})});
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return {ok: false, refusal: 'failed'};
    }
    bytes = await readBounded(response, DOCUMENT_MAX_BYTES);
  } catch (error) {
    return {ok: false, refusal: error instanceof TooLarge ? 'too-large' : 'failed'};
  }
  let text: string;
  try { text = new TextDecoder('utf-8', {fatal: true}).decode(bytes); }
  catch { return {ok: false, refusal: 'not-viewable'}; }
  if (planned.view === 'text' && text.includes('\u0000')) return {ok: false, refusal: 'not-viewable'};
  const page = doc ?? document;
  if (planned.view === 'text') {
    return {ok: true, srcdoc: frameDocument(`<pre>${escapeText(text)}</pre>`, texts, true, page)};
  }
  if (planned.view === 'markdown') {
    try {
      const win = await markdownLibraries(page);
      const html = win.DOMPurify!.sanitize(win.marked!.parse(text, {gfm: true, async: false}), PURIFY);
      return {ok: true, srcdoc: frameDocument(html, texts, true, page)};
    } catch {
      // The parser could not be loaded: the source, as text.
      return {ok: true, srcdoc: frameDocument(`<pre>${escapeText(text)}</pre>`, texts, true, page)};
    }
  }
  try {
    const win = await markdownLibraries(page);
    const html = win.DOMPurify!.sanitize(text, {...PURIFY, WHOLE_DOCUMENT: true});
    return {ok: true, srcdoc: frameDocument(html, texts, false, page)};
  } catch {
    // Without the sanitizer, markup is not rendered: its source, as text.
    return {ok: true, srcdoc: frameDocument(`<pre>${escapeText(text)}</pre>`, texts, true, page)};
  }
}
