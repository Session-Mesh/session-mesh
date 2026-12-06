// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Every request and terminal socket of the UI goes through the transport adapter
// (static/transport-contract.ts): no code of static/ calls fetch, opens a WebSocket or uses another
// network API outside the local adapter of static/app.js, except the sites listed in ALLOWED, each with
// its reason. A new call fails here; route it through the injected `request` (requestLocal in app.js).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {describe, test} from 'node:test';

const root = path.resolve(import.meta.dirname, '..');
const STATIC = path.join(root, 'static');
// Third-party libraries, and the board bundle built from static/board-src.mjs (scanned below as source).
const SKIPPED_DIRS = new Set(['vendor']);
const SCANNED = /\.(?:js|mjs|ts|html)$/;

// The scan is lexical, not a list of call shapes: comments, string contents and regular expression
// literals are blanked out (offsets kept), then every remaining identifier token naming a network API
// is a site, however it is reached: a call, a property (env.fetch, window.WebSocket), fetch.bind/call/
// apply, an optional call, a cast, a destructuring key or a value handed on. A string literal that is
// exactly such a name (window["fetch"]) is a site as well. Only the WebSocket state constants
// (WebSocket.OPEN, CLOSED, ...) are not. A name built at run time escapes the scan; this is a ratchet
// against accidental bypasses, not a sandbox.
const NETWORK_NAMES = new Set(['fetch', 'WebSocket', 'XMLHttpRequest', 'EventSource', 'sendBeacon']);
const IDENTIFIER = /(?<![\w$])(?:fetch|WebSocket|XMLHttpRequest|EventSource|sendBeacon)(?![\w$])/g;
const SOCKET_CONSTANT = /^\s*\.\s*(?:CONNECTING|OPEN|CLOSING|CLOSED)(?![\w$])/;
// After these, a `/` starts a regular expression literal rather than a division.
const REGEX_AFTER_CHAR = new Set([...'(,=:[!&|?{};+-*%<>~^']);
const REGEX_AFTER_WORD = new Set(['return', 'typeof', 'case', 'do', 'else', 'in', 'of', 'new', 'delete', 'void',
  'throw', 'yield', 'await', 'instanceof']);

const blank = (chars: string[], from: number, to: number) => {
  for (let i = from; i < to; i++) if (chars[i] !== '\n') chars[i] = ' ';
};

// Returns `text` with comments, string and template text, and regular expression bodies replaced by
// spaces (newlines and the code inside template `${}` kept), and the offsets of string literals that
// are exactly a network API name.
function lex(text: string): {code: string; named: number[]} {
  const chars = text.split(''); // UTF-16 units, as string offsets count
  const named: number[] = [];
  const templates: number[] = []; // per open `${`, the depth of `{` inside it
  let last = ''; // last significant code character, or a word
  let i = 0;
  const readTemplate = () => { // from just after a backquote or a `}` closing `${`; stops after `${` or the closing backquote
    const start = i;
    while (i < text.length) {
      if (text[i] === '\\') { i += 2; continue; }
      if (text[i] === '`') { blank(chars, start, i); i++; last = ')'; return; }
      if (text[i] === '$' && text[i + 1] === '{') { blank(chars, start, i); i += 2; templates.push(0); last = '{'; return; }
      i++;
    }
    blank(chars, start, i);
  };
  while (i < text.length) {
    const c = text[i]!;
    if (c === '/' && text[i + 1] === '/') { const end = text.indexOf('\n', i); blank(chars, i, end === -1 ? text.length : end); i = end === -1 ? text.length : end; continue; }
    if (c === '/' && text[i + 1] === '*') { const end = text.indexOf('*/', i + 2); const stop = end === -1 ? text.length : end + 2; blank(chars, i, stop); i = stop; continue; }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < text.length && text[j] !== c && text[j] !== '\n') j += text[j] === '\\' ? 2 : 1;
      if (NETWORK_NAMES.has(text.slice(i + 1, j))) named.push(i);
      blank(chars, i + 1, j); i = j + 1; last = ')'; continue;
    }
    if (c === '`') { i++; readTemplate(); continue; }
    if (c === '/' && (last === '' || REGEX_AFTER_CHAR.has(last) || REGEX_AFTER_WORD.has(last))) {
      let j = i + 1, inClass = false;
      while (j < text.length && text[j] !== '\n' && (inClass || text[j] !== '/')) {
        if (text[j] === '\\') j++; else if (text[j] === '[') inClass = true; else if (text[j] === ']') inClass = false;
        j++;
      }
      blank(chars, i + 1, j); i = j + 1; last = ')'; continue;
    }
    if (templates.length && c === '{') templates[templates.length - 1]!++;
    if (templates.length && c === '}') {
      if (templates[templates.length - 1] === 0) { templates.pop(); i++; readTemplate(); continue; }
      templates[templates.length - 1]!--;
    }
    if (/[\w$]/.test(c)) {
      let j = i;
      while (j < text.length && /[\w$]/.test(text[j]!)) j++;
      last = text.slice(i, j); i = j; continue;
    }
    if (!/\s/.test(c)) last = c;
    i++;
  }
  return {code: chars.join(''), named};
}

// HTML files: only the bodies of their <script> elements are code.
function scriptsOnly(html: string): string {
  const chars = html.split('');
  let kept = 0;
  for (const match of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)) {
    const start = match.index + match[0].indexOf('>') + 1;
    blank(chars, kept, start);
    kept = start + match[1]!.length;
  }
  blank(chars, kept, html.length);
  return chars.join('');
}

interface Allowed {file: string; fn: string | null; count: number; reason: string}
const ALLOWED: Allowed[] = [
  {file: 'static/app.js', fn: 'localRequest', count: 1,
    reason: 'the local adapter: every request of the UI (requestLocal) ends here'},
  {file: 'static/app.js', fn: 'localTerminalSocket', count: 1,
    reason: 'the local adapter: the only terminal socket; it moves behind openTerminal with the terminal channel'},
  // Four tokens: the runtime's env.fetch (its type check and its call) and the page's own fetch handed
  // to it (`fetch: root.fetch?.bind(root)`, a key and a value).
  {file: 'static/i18n.js', fn: null, count: 4,
    reason: 'interface catalogs, loaded before the UI starts and served with the page, like its scripts'},
  {file: 'static/sw.js', fn: null, count: 3,
    reason: 'the push service worker: a local-only capability (capabilities.push), outside the page'},
  {file: 'static/board-src.mjs', fn: null, count: 3,
    reason: 'the whiteboard runs in its own frame document, loaded as a document (capabilities.documents)'},
];

function sources(dir: string): string[] {
  const found: string[] = [];
  for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) { if (!SKIPPED_DIRS.has(entry.name)) found.push(...sources(full)); }
    else if (SCANNED.test(entry.name)) found.push(full);
  }
  return found;
}

// The top-level function (a line starting with `function` or `async function`, ending at the first
// line that is a lone `}`) that holds `offset`, or null.
function enclosingFunction(text: string, offset: number): string | null {
  const head = /^(?:async\s+)?function\*?\s+([\w$]+)\s*\(/gm;
  let name: string | null = null;
  for (let match; (match = head.exec(text)) && match.index < offset;) {
    const end = text.indexOf('\n}\n', match.index);
    name = end === -1 || end > offset ? match[1]! : null;
  }
  return name;
}

function networkSites(text: string, html = false): {offset: number; fn: string | null; found: string}[] {
  const {code, named} = lex(html ? scriptsOnly(text) : text);
  const sites = new Map<number, string>();
  for (const match of code.matchAll(IDENTIFIER)) {
    if (match[0] === 'WebSocket' && SOCKET_CONSTANT.test(code.slice(match.index + match[0].length))) continue;
    sites.set(match.index, match[0]);
  }
  for (const offset of named) sites.set(offset, text.slice(offset, text.indexOf(text[offset]!, offset + 1) + 1));
  return [...sites].sort(([a], [b]) => a - b)
    .map(([offset, found]) => ({offset, found, fn: enclosingFunction(text, offset)}));
}

const lineOf = (text: string, offset: number) => text.slice(0, offset).split('\n').length;

describe('transport ratchet', () => {
  test('the scan sees every network API it bans', () => {
    const banned = ['fetch("/x")', 'env.fetch(url)', 'globalThis.fetch', 'const f = fetch;', 'use({request: fetch})',
      'fetch.bind(window)', 'fetch?.("/x")', 'fetch.call(null, "/x")', 'fetch.apply(null, ["/x"])',
      '(window as any).fetch("/x")', 'const {fetch: ff} = window;', 'window["fetch"]("/x")', "self['fetch']",
      'const f = root.fetch?.bind(root);', 'const s = `${fetch("/x")}`;', 'const r = /a/.test(s) && fetch(u);',
      'new WebSocket(url)', 'new globalThis.WebSocket(url)', 'new window.WebSocket(url)', 'new self.WebSocket(url)',
      'const W = WebSocket;', 'new XMLHttpRequest()', 'new EventSource(url)', 'navigator.sendBeacon(url)'];
    for (const line of banned) assert.equal(networkSites(`${line}\n`).length, 1, `not detected: ${line}`);
    for (const line of ['// a fetch in the background', '/* new WebSocket(url) */', 'const fetchNotes = 1;', 'prefetch(x)',
      'WebSocket.OPEN', 'ws.readyState === WebSocket.CLOSED', 'flash("could not fetch the list")', 'const s = `fetch ${x}`;',
      'const ok = /fetch\\(/.test(s);', 'const half = a / fetchCount / 2;'])
      assert.equal(networkSites(`${line}\n`).length, 0, `false positive: ${line}`);
    const page = '<p title="don\'t fetch it">fetch</p>\n<script>\n  fetch("/x");\n</script>\n<p>it\'s new WebSocket</p>\n';
    assert.deepEqual(networkSites(page, true).map(site => site.found), ['fetch']);
    const text = 'function a() {\n  fetch(x);\n}\nfunction b() {\n  return 1;\n}\nfetch(y);\n';
    assert.deepEqual(networkSites(text).map(site => site.fn), ['a', null]);
  });

  test('no request or socket outside the local adapter and the allow-list', () => {
    const counts = new Map<string, number>();
    const unexpected: string[] = [];
    const files = sources(STATIC);
    assert.ok(files.includes(path.join(STATIC, 'app.js')) && files.some(file => file.endsWith('.ts')), 'static/ was scanned');
    for (const file of files) {
      const relative = path.relative(root, file).split(path.sep).join('/');
      const text = fs.readFileSync(file, 'utf8');
      for (const site of networkSites(text, relative.endsWith('.html'))) {
        const allowed = ALLOWED.find(entry => entry.file === relative && (entry.fn === null || entry.fn === site.fn));
        if (!allowed) { unexpected.push(`${relative}:${lineOf(text, site.offset)}: ${site.found}`); continue; }
        counts.set(`${allowed.file}|${allowed.fn}`, (counts.get(`${allowed.file}|${allowed.fn}`) ?? 0) + 1);
      }
    }
    assert.deepEqual(unexpected, [],
      'requests and sockets go through the transport adapter (requestLocal), see static/transport-contract.ts');
    for (const entry of ALLOWED)
      assert.equal(counts.get(`${entry.file}|${entry.fn}`) ?? 0, entry.count,
        `${entry.file}${entry.fn ? ` (${entry.fn})` : ''}: the allow-list count is stale (${entry.reason})`);
  });

  // Browser storage in the modules bundled apart (static/*.ts) goes through static/page-persistence.ts, which
  // keeps it in the page's memory under another adapter than the local one. The sites below are the exceptions.
  test('the modules reach browser storage through page-persistence only', () => {
    const STORAGE = /(?<![\w$])(?:localStorage|sessionStorage|indexedDB)(?![\w$])/g;
    const allowed = new Map([
      ['static/page-persistence.ts', 2],                  // the helper: the browser's own storage for the local mesh
      ['static/themes.ts', 1],                            // the theme and palette the owner chose; no session data
      ['static/backend-account-panel.ts', 3],             // the provisioning journals, not opened when memoryOnly
      ['static/backend-account-provision-journal.ts', 4], // the journals, given their storage by the panel
    ]);
    const found = new Map<string, number>();
    for (const file of sources(STATIC).filter(file => file.endsWith('.ts'))) {
      const relative = path.relative(root, file).split(path.sep).join('/');
      const count = [...lex(fs.readFileSync(file, 'utf8')).code.matchAll(STORAGE)].length;
      if (count) found.set(relative, count);
    }
    assert.deepEqual(Object.fromEntries(found), Object.fromEntries(allowed));
  });

  test('the local adapter carries requestLocal', () => {
    const app = fs.readFileSync(path.join(STATIC, 'app.js'), 'utf8');
    const funnel = app.slice(app.indexOf('function requestLocal('), app.indexOf('\n}\n', app.indexOf('function requestLocal(')));
    assert.match(funnel, /return meshContext\.transport\.request\(\.\.\.args\);$/);
    assert.match(app, /const localTransport = Object\.freeze\(\{[^]*?open: \(\) => Promise\.resolve\(\), request: localRequest,/);
    // MeshUI.start: without a transport option, the local adapter; with one, the checked adapter. No other.
    assert.match(app, /const transport = local \? localTransport : MeshPaneActions\.transport\.checkTransport\(options\.transport\);/);
    assert.match(app, /startMesh\(\{ inventory: loadLocalInventory, storagePrefix, transport, unauthenticated \}\)/);
  });
});
