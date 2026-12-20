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
//   - the document is sanitized (when the sanitizer loads), then parsed and written out again from an
//     allowlist (neutralise): plain HTML elements and attributes only, every text escaped, no URL or
//     event-handler attribute, no element that loads or runs something, no raw-text element and no SVG,
//     MathML or form. A link becomes a span. Each layer holds without the other: without the sanitizer, the
//     written document still has no live URL once the frame parses it again, and without the frame's policy
//     the style sheets have no url(), image-set() or @import left. A srcdoc frame resolves a relative URL
//     against the page's address, so a link or image left in place would load from the page's origin: the
//     links and images of a document are therefore not followed, and the frame says so (the `omitted` text).
//     With no live link in the frame, a Ctrl, Shift or middle click opens nothing either: the empty sandbox
//     alone would not stop a modified click on a link from opening a tab. A data: or blob: image is no way around it: the page's policy
//     refuses data: images, and a sandboxed frame cannot read the page's blob: URLs.
//   - a document is read with a byte bound (DOCUMENT_MAX_BYTES), counted on the stream, not on Content-Length.
//
// Which view a document gets:
//   - Markdown (.md, .markdown): its source (`?raw`), rendered in the page by the viewer's own parser and
//     sanitizer (marked and DOMPurify from /viewlib, the application's code: static/project-markdown.ts);
//   - HTML (.html, .htm): `?static`, the bytes /view serves under a policy that runs no script, sanitized by
//     the same sanitizer (shown as text when it cannot be loaded);
//   - SVG (.svg): its source (`?raw`), shown as text: the frame keeps no SVG element;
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
const MARKUP = ['.html', '.htm'];
const HTML_NS = 'http://www.w3.org/1999/xhtml';
// The output is built by walking the parsed document and writing only what is listed here, with every text
// escaped: no URL attribute, no element that loads something, no raw-text or RCDATA element (style, xmp,
// noembed, noframes, noscript, plaintext, textarea, title...), no foreign content (svg, math) and no form.
// Parsing that output again can move these elements around (a <p> closed early, a table's content moved out)
// but cannot turn any text into markup, so the frame's document is the one written here, whatever the input
// and whether or not the sanitizer ran before.
const KEPT = new Set(['address', 'article', 'aside', 'footer', 'header', 'main', 'nav', 'section', 'hgroup',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'div', 'span', 'br', 'hr', 'wbr', 'pre', 'blockquote', 'figure', 'figcaption',
  'ul', 'ol', 'li', 'dl', 'dt', 'dd', 'em', 'strong', 'b', 'i', 'u', 's', 'del', 'ins', 'mark', 'small', 'sub', 'sup',
  'code', 'kbd', 'samp', 'var', 'abbr', 'cite', 'dfn', 'q', 'time', 'data', 'bdi', 'bdo', 'ruby', 'rt', 'rp',
  'table', 'caption', 'colgroup', 'col', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'details', 'summary', 'img', 'input']);
const VOID = new Set(['br', 'hr', 'wbr', 'col', 'img', 'input']);
// Dropped with everything they contain: they load or run something, hold raw text, or are foreign content.
const DROPPED = new Set(['script', 'style', 'template', 'iframe', 'frame', 'frameset', 'object', 'embed', 'applet',
  'portal', 'noscript', 'noembed', 'noframes', 'title', 'textarea', 'select', 'option', 'optgroup', 'datalist', 'button',
  'canvas', 'audio', 'video', 'source', 'track', 'map', 'area', 'head', 'meta', 'link', 'base', 'svg', 'math', 'fencedframe']);
// The attributes written out; every other attribute is dropped, among them every URL and event handler.
const ATTRIBUTES = new Set(['id', 'class', 'title', 'lang', 'dir', 'style', 'alt', 'width', 'height', 'colspan',
  'rowspan', 'span', 'headers', 'scope', 'abbr', 'align', 'valign', 'start', 'reversed', 'open', 'datetime', 'value',
  'role', 'aria-label', 'aria-hidden', 'aria-valuemin', 'aria-valuemax', 'aria-valuenow']);
// Attributes that name a URL the browser would load or navigate to: dropping one is said in the frame.
const URL_ATTRIBUTES = new Set(['href', 'xlink:href', 'src', 'srcset', 'imagesrcset', 'action', 'formaction', 'poster',
  'background', 'data', 'ping', 'longdesc', 'lowsrc', 'dynsrc', 'codebase', 'archive', 'manifest', 'cite', 'profile',
  'usemap', 'attributionsrc']);
// A CSS construct that loads something (url(), image-set(), @import), and escapes, which could spell one.
const CSS_LOADS = /url\s*\(|image-set\s*\(|@import|\\/gi;
const PURIFY = {USE_PROFILES: {html: true, svg: true}, ALLOW_DATA_ATTR: false,
  FORBID_TAGS: ['script', 'iframe', 'frame', 'object', 'embed', 'link', 'meta', 'base', 'form', 'template']};
const TEXT_STYLE = ':root{color-scheme:light dark}body{margin:0 auto;padding:16px 20px;max-width:900px;'
  + 'font:15px/1.55 system-ui,sans-serif;overflow-wrap:anywhere}pre{white-space:pre-wrap;font:13px/1.45 ui-monospace,monospace}'
  + '.diff .added{background:#218b3830}.diff .deleted{background:#d1242f30}'
  + '.diff .file-header{font-weight:bold}.diff .hunk-header{background:#388bfd35}'
  + 'table{border-collapse:collapse}td,th{border:1px solid #8886;padding:2px 6px}';

export type ContextualDiffLineKind = "file-header" | "hunk-header" | "added" | "deleted" | "context";
// Classification is presentation only: callers always render the original text.
export function contextualDiffLineKind(line: string): ContextualDiffLineKind {
  if (line.startsWith("+++ ") || line.startsWith("--- ") || line.startsWith("diff --git ")) return "file-header";
  if (line.startsWith("@@ ")) return "hunk-header";
  if (line.startsWith("+")) return "added";
  if (line.startsWith("-")) return "deleted";
  return "context";
}

class TooLarge extends Error {}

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

const escapeText = (text: string): string => text.replace(/[&<>"]/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'}[c]!));

/** `css` with every construct that loads something made invalid; null when it has escapes or a `<`. */
function inertCss(css: string): Readonly<{css: string | null; changed: boolean}> {
  if (css.includes('\\') || css.includes('<')) return {css: null, changed: true};
  let changed = false;
  const result = css.replace(CSS_LOADS, match => { changed = true; return match.startsWith('@') ? '@blocked' : 'blocked('; });
  return {css: result, changed};
}

/**
 * The frame's content for the parsed document `doc`: its body written out with only the elements and attributes
 * listed above (a link becomes a span, an image keeps its text alternative), and its HTML style sheets with
 * every load made invalid. `omitted` counts the links, resources and loads taken off.
 */
export function neutralise(doc: Document): Readonly<{styles: string[]; body: string; omitted: number}> {
  let omitted = 0;
  const styles: string[] = [];
  for (const style of doc.querySelectorAll('style')) {
    if (style.namespaceURI !== HTML_NS) continue;
    const kept = inertCss(style.textContent ?? '');
    if (kept.changed) omitted++;
    if (kept.css) styles.push(kept.css);
  }
  const attributes = (element: Element): string => {
    let out = '';
    for (const attribute of [...element.attributes]) {
      const key = attribute.name.toLowerCase();
      if (URL_ATTRIBUTES.has(key) || URL_ATTRIBUTES.has(attribute.localName.toLowerCase())) { omitted++; continue; }
      if (attribute.namespaceURI !== null || !ATTRIBUTES.has(key)) continue;
      let value = attribute.value;
      if (key === 'style') {
        const kept = inertCss(value);
        if (kept.changed) omitted++;
        if (kept.css === null) continue;
        value = kept.css;
      }
      out += ` ${key}="${escapeText(value)}"`;
    }
    return out;
  };
  const write = (node: Node): string => {
    if (node.nodeType === 3) return escapeText(node.nodeValue ?? '');
    if (node.nodeType !== 1) return '';
    const element = node as Element;
    const name = element.localName.toLowerCase();
    const children = () => [...element.childNodes].map(write).join('');
    if (element.namespaceURI !== HTML_NS || DROPPED.has(name)) {
      if (name !== 'title' && name !== 'head') omitted++;
      return '';
    }
    if (name === 'input') {
      // A task list's check box, shown and disabled; any other input is dropped.
      if ((element.getAttribute('type') ?? '').toLowerCase() !== 'checkbox') { omitted++; return ''; }
      return `<input type="checkbox" disabled${element.hasAttribute('checked') ? ' checked' : ''}>`;
    }
    if (name === 'a') {
      // A link leads nowhere: its text, in a span.
      return `<span${attributes(element)}>${children()}</span>`;
    }
    if (!KEPT.has(name)) {
      // Any other element (a form, xmp, font, a custom element...): its content only.
      for (const attribute of element.attributes) if (URL_ATTRIBUTES.has(attribute.name.toLowerCase())) omitted++;
      return children();
    }
    const open = `<${name}${attributes(element)}>`;
    if (VOID.has(name)) return open;
    // The parser drops a newline that directly follows <pre>: one more keeps the text's own.
    const content = children();
    return open + (name === 'pre' && content.startsWith('\n') ? '\n' : '') + content + `</${name}>`;
  };
  const body = [...doc.body.childNodes].map(write).join('');
  return {styles, body, omitted};
}

/**
 * The srcdoc of the isolated frame for `html`: the policy first, then the document's styles and body.
 * `removed` counts the links and resources a step before (the sanitizer) already took off: they too are said.
 */
export function frameDocument(html: string, texts: DocumentTexts, textStyle: boolean, doc: Document = document,
  removed = 0): string {
  const parser = new (doc.defaultView ?? window).DOMParser();
  const parsed = parser.parseFromString(html, 'text/html');
  const written = neutralise(parsed);
  const {styles, body} = written, omitted = written.omitted + removed;
  const notice = omitted > 0
    ? `<p role="note" style="font:13px/1.4 system-ui,sans-serif;margin:0 0 12px;padding:6px 10px;border:1px solid #8886;border-radius:6px">${escapeText(texts.omitted)}</p>`
    : '';
  const bodyClass = parsed.body.getAttribute('class');
  return '<!doctype html><html><head><meta charset="utf-8">'
    + `<meta http-equiv="Content-Security-Policy" content="${DOCUMENT_FRAME_POLICY}">`
    + (textStyle ? `<style>${TEXT_STYLE}</style>` : '') + styles.map(css => `<style>${css}</style>`).join('') + '</head>'
    + `<body${bodyClass ? ` class="${escapeText(bodyClass)}"` : ''}>${notice}${body}</body></html>`;
}

/** Text shown as is: the parser drops the newline right after <pre>, so one is given for it to drop. */
const preformatted = (text: string): string => `<pre>\n${escapeText(text)}</pre>`;

// Bound the number of DOM nodes even for very short lines. Preserve the full text on fallback.
function formattedDiff(text: string): string {
  const lines = text.split(/\r\n?|\n/, 10001);
  if (lines.length > 10000) return preformatted(text);
  const rows = lines.map(line => {
    const kind = contextualDiffLineKind(line);
    const escaped = escapeText(line);
    return kind === 'context' ? escaped : `<span class="${kind}">${escaped}</span>`;
  });
  return '<pre class="diff">\n' + rows.join('\n') + '</pre>';
}


type Purifier = {sanitize: (html: string, options: Record<string, unknown>) => string; removed?: unknown};

// Elements that embed other content: one the sanitizer removes is said, whatever its attributes.
const EMBEDS = new Set(['iframe', 'frame', 'object', 'embed', 'applet', 'portal', 'fencedframe']);

/**
 * `html` sanitized, and the number of links and resources the sanitizer took off, which neutralise never sees:
 * a removed URL attribute, and a removed element that embeds content, names a URL or refreshes the page. A
 * removed element that loads nothing (a charset or viewport meta, a base with only a target) is not counted.
 */
function purified(purifier: Purifier, html: string, options: Record<string, unknown>): Readonly<{html: string; removed: number}> {
  const clean = purifier.sanitize(html, options);
  let removed = 0;
  for (const entry of Array.isArray(purifier.removed) ? purifier.removed : []) {
    const {element, attribute} = (entry ?? {}) as {element?: unknown; attribute?: unknown};
    if (attribute && typeof (attribute as Attr).name === 'string') {
      if (URL_ATTRIBUTES.has((attribute as Attr).name.toLowerCase())) removed++;
    } else if (element && typeof (element as Element).localName === 'string') {
      const name = (element as Element).localName.toLowerCase();
      const attributes = [...((element as Element).attributes ?? [])];
      if (EMBEDS.has(name) || attributes.some(a => URL_ATTRIBUTES.has(a.name.toLowerCase()))
        || (name === 'meta' && (element as Element).getAttribute('http-equiv')?.trim().toLowerCase() === 'refresh')) removed++;
    }
  }
  return {html: clean, removed};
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
    const diff = source.kind === 'file' && !source.source && ['.diff', '.patch'].includes(source.ext.toLowerCase());
    return {ok: true, srcdoc: frameDocument(diff ? formattedDiff(text) : preformatted(text), texts, true, page)};
  }
  if (planned.view === 'markdown') {
    try {
      const win = await markdownLibraries(page);
      const {html, removed} = purified(win.DOMPurify!, win.marked!.parse(text, {gfm: true, async: false}), PURIFY);
      return {ok: true, srcdoc: frameDocument(html, texts, true, page, removed)};
    } catch {
      // The parser could not be loaded: the source, as text.
      return {ok: true, srcdoc: frameDocument(preformatted(text), texts, true, page)};
    }
  }
  try {
    const win = await markdownLibraries(page);
    const {html, removed} = purified(win.DOMPurify!, text, {...PURIFY, WHOLE_DOCUMENT: true});
    return {ok: true, srcdoc: frameDocument(html, texts, false, page, removed)};
  } catch {
    // Without the sanitizer, markup is not rendered: its source, as text.
    return {ok: true, srcdoc: frameDocument(preformatted(text), texts, true, page)};
  }
}
