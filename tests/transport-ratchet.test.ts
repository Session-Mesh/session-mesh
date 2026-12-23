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
// exactly such a name (window["fetch"], window[`fetch`]) is a site as well, and so is a chain of string
// literals joined by `+` that spells one (window["fe" + "tch"]). Only the WebSocket state constants
// (WebSocket.OPEN, CLOSED, ...) are not. A name built otherwise at run time (from a variable, a template
// substitution or a call) escapes the scan; this is a ratchet against accidental bypasses, not a sandbox.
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
// spaces (newlines and the code inside template `${}` kept), and the offsets of the literals that are
// exactly one of `names` (a network API name by default): a string, a template without substitution, or
// a chain of these joined by `+` (offset of its first literal).
function lex(text: string, names: ReadonlySet<string> = NETWORK_NAMES): {code: string; named: number[]} {
  const chars = text.split(''); // UTF-16 units, as string offsets count
  const named: number[] = [];
  const literals: {start: number; end: number; value: string}[] = []; // whole string and plain template literals
  const templates: number[] = []; // per open `${`, the depth of `{` inside it
  let last = ''; // last significant code character, or a word
  let i = 0;
  const readTemplate = (opened = false) => { // from just after a backquote (opened) or a `}` closing `${`; stops after `${` or the closing backquote
    const start = i;
    while (i < text.length) {
      if (text[i] === '\\') { i += 2; continue; }
      if (text[i] === '`') {
        if (opened) {
          if (names.has(text.slice(start, i))) named.push(start - 1);
          literals.push({start: start - 1, end: i + 1, value: text.slice(start, i)});
        }
        blank(chars, start, i); i++; last = ')'; return;
      }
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
      if (names.has(text.slice(i + 1, j))) named.push(i);
      literals.push({start: i, end: j + 1, value: text.slice(i + 1, j)});
      blank(chars, i + 1, j); i = j + 1; last = ')'; continue;
    }
    if (c === '`') { i++; readTemplate(true); continue; }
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
  for (let k = 0; k < literals.length; k++) {
    let value = literals[k]!.value;
    for (let m = k + 1; m < literals.length && /^\s*\+\s*$/.test(text.slice(literals[m - 1]!.end, literals[m]!.start)); m++) {
      value += literals[m]!.value;
      if (names.has(value)) { named.push(literals[k]!.start); break; }
    }
  }
  return {code: chars.join(''), named: [...new Set(named)].sort((a, b) => a - b)};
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
    reason: 'the local adapter: the only terminal socket, behind its openTerminal (localOpenTerminal)'},
  {file: 'static/app.js', fn: 'localControlSocket', count: 1,
    reason: 'the local adapter: one page connection for the native interactive control projections'},
  // Four tokens: the runtime's env.fetch (its type check and its call) and the page's own fetch handed
  // to it (`fetch: root.fetch?.bind(root)`, a key and a value).
  {file: 'static/i18n.js', fn: null, count: 4,
    reason: 'interface catalogs, loaded before the UI starts and served with the page, like its scripts'},
  {file: 'static/sw.js', fn: null, count: 3,
    reason: 'the push service worker: a local-only capability (capabilities.push), outside the page'},
  {file: 'static/board-src.mjs', fn: null, count: 3,
    reason: 'the whiteboard runs in its own frame document, loaded as a document (capabilities.documents)'},
  {file: 'static/hosted-account-connector.ts', fn: null, count: 2,
    reason: 'the explicit hosted Account connector uses same-origin POST for login context and runner discovery'},
  {file: 'static/account-host-connector.js', fn: null, count: 2,
    reason: 'the built hosted Account connector contains its opt-in fetch boundary and signaling type'},
  {file: 'static/account-host-connector.ts', fn: null, count: 1,
    reason: 'the Account entry passes same-origin fetch to the explicit hosted connector'},
  {file: 'static/hosted-runner-signaling.ts', fn: null, count: 1,
    reason: 'the browser signaling adapter types its injected same-origin fetch capability'},
  {file: 'static/runner-coordination-client.ts', fn: null, count: 1,
    reason: 'native read-only runner only: authenticated HTTPS signaling to the coordination service, never loaded by the UI'},
  {file: 'static/public-account-auth.ts', fn: null, count: 1,
    reason: 'public auth code exchange: only the validated issuer token endpoint, PKCE verifier, no cookies, no redirects'},
  {file: 'static/public-account-bearer.ts', fn: null, count: 1,
    reason: 'public Account adapter: only the configured issuer and fixed discovery/coordination route set, no cookies'},
  {file: 'static/public-account-entry.js', fn: null, count: 2,
    reason: 'built public Account bundle contains the two narrowly scoped auth and bearer transports above'},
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

// The UI reaches a terminal through the handle openTerminalHandle returns (static/app.js): paste and input
// identity is the handle, readiness its state, closing its closeConnection() or close(). No code of
// static/ reaches the socket behind it outside the local adapter: no `ws` or `socket` property, key or
// name (`.ws`, `?.socket`, `{socket: ...}`, `["ws"]`), no `readyState`, no WebSocket state constant and
// no use of the adapter's socket registry (localTerminalSockets). The scan reuses lex(); a built bundle
// (a .js file built from the .ts file of the same name) is scanned for properties and keys only, since a
// minifier may name a local variable `ws`.
const SOCKET_NAMES = new Set(['ws', 'socket', 'readyState', 'localTerminalSockets']);
const SOCKET_SOURCE = /(?<![\w$])(?:ws|socket|readyState|localTerminalSockets)(?![\w$])|(?<![\w$])WebSocket\s*\??\.\s*(?:CONNECTING|OPEN|CLOSING|CLOSED)(?![\w$])/g;
const SOCKET_BUNDLE = /\.\s*(?:ws|socket|readyState|localTerminalSockets)(?![\w$])|(?<![\w$])(?:ws|socket|readyState|localTerminalSockets)\s*:|(?<![\w$])WebSocket\s*\??\.\s*(?:CONNECTING|OPEN|CLOSING|CLOSED)(?![\w$])/g;

interface SocketAllowed {file: string; fn: string | null; line?: string; found?: string; count: number; reason: string}
const SOCKET_ALLOWED: SocketAllowed[] = [
  {file: 'static/runner-camera.ts', fn: null, line: 'if (w && h && video.readyState >= 2) {', count: 1,
    reason: 'camera decoding requires a current HTMLVideoElement frame before drawing to the canvas'},
  {file: 'static/public-runner-provider.js', fn: null, found: '.readyState', count: 1,
    reason: 'the built QR scanner checks the same media element readiness before frame capture'},
  {file: 'static/app.js', fn: 'localTerminalSocketReady', count: 4, reason: 'the local adapter: a socket is open'},
  {file: 'static/app.js', fn: 'localTerminalSocket', count: 4, reason: 'the local adapter: it opens the socket ("ws" scheme)'},
  {file: 'static/app.js', fn: 'localControlSocket', count: 1, reason: 'the local adapter: it opens the page control socket ("ws" scheme)'},
  {file: 'static/app.js', fn: 'startControlEvents', count: 7, reason: 'the local-only page control channel receives snapshots and observes closure'},
  {file: 'static/app.js', fn: 'stopControlEvents', count: 3, reason: 'the page control channel closes with the native page lifecycle'},
  {file: 'static/app.js', fn: 'localOpenTerminal', count: 15,
    reason: 'the local adapter: its channel over the socket, and the registry entry for local diagnostics'},
  {file: 'static/app.js', fn: 'localTerminalSocketAlias', count: 5,
    reason: 'the local adapter: the registry entry of the handle over a local channel, for local diagnostics'},
  {file: 'static/app.js', fn: null, line: 'const localTerminalSockets = new WeakMap();', count: 1,
    reason: 'the registry of the local adapter (channel and handle to socket), read by browser tests only'},
  {file: 'static/account-host-connector.js', fn: null, found: '.readyState', count: 17,
    reason: 'the built Account connector checks verified output and opt-in direct DataChannel state'},
  {file: 'static/browser-pairing-v1.ts', fn: 'outputBridge', count: 2,
    reason: 'the verified pairing bridge exposes only the output DataChannel state'},
  {file: 'static/browser-pairing-v1.ts', fn: null, count: 5,
    reason: 'pairing proof and handoff check the verified output DataChannel state'},
  {file: 'static/browser-runner-follow.ts', fn: 'connectRunner', count: 2,
    reason: 'the browser runner follow adapter checks its output DataChannel state'},
  {file: 'static/public-account-entry.js', fn: null, found: '.readyState', count: 17,
    reason: 'the built public Account entry checks only verified direct runner DataChannels'},
  {file: 'static/runner-interactive-v3.ts', fn: null, count: 4,
    reason: 'the scoped interactive controller checks its selected DataChannel state'},
  {file: 'static/runner-inventory-v3.ts', fn: null, count: 4,
    reason: 'the scoped inventory controller checks its selected DataChannel state'},
  {file: 'static/runner-output-source.ts', fn: null, count: 5,
    reason: 'the selected runner source checks its DataChannel state, including scoped control disposal'},
];

function socketSites(text: string, bundle = false, html = false): {offset: number; fn: string | null; found: string; line: string}[] {
  const {code, named} = lex(html ? scriptsOnly(text) : text, SOCKET_NAMES);
  const sites = new Map<number, string>();
  for (const match of code.matchAll(bundle ? SOCKET_BUNDLE : SOCKET_SOURCE)) sites.set(match.index, match[0]);
  for (const offset of named) sites.set(offset, text.slice(offset, text.indexOf(text[offset]!, offset + 1) + 1));
  return [...sites].sort(([a], [b]) => a - b).map(([offset, found]) => {
    const start = text.lastIndexOf('\n', offset) + 1, end = text.indexOf('\n', offset);
    // A minified bundle can start with a function and never have a standalone closing brace.
    // Attribute its sites to the bundle. Check original function names in the source files.
    return {offset, found, fn: bundle ? null : enclosingFunction(text, offset), line: text.slice(start, end === -1 ? text.length : end).trim()};
  });
}
const builtBundle = (file: string) => file.endsWith('.js') && fs.existsSync(file.slice(0, -3) + '.ts');

describe('transport ratchet', () => {
  test('the scan sees every network API it bans', () => {
    const banned = ['fetch("/x")', 'env.fetch(url)', 'globalThis.fetch', 'const f = fetch;', 'use({request: fetch})',
      'fetch.bind(window)', 'fetch?.("/x")', 'fetch.call(null, "/x")', 'fetch.apply(null, ["/x"])',
      '(window as any).fetch("/x")', 'const {fetch: ff} = window;', 'window["fetch"]("/x")', "self['fetch']",
      'const f = root.fetch?.bind(root);', 'window[`fetch`]("/x")', 'window["fe" + \'tch\']', 'window[`Web` + "Socket"]', 'const s = `${fetch("/x")}`;', 'const r = /a/.test(s) && fetch(u);',
      'new WebSocket(url)', 'new globalThis.WebSocket(url)', 'new window.WebSocket(url)', 'new self.WebSocket(url)',
      'const W = WebSocket;', 'new XMLHttpRequest()', 'new EventSource(url)', 'navigator.sendBeacon(url)'];
    for (const line of banned) assert.equal(networkSites(`${line}\n`).length, 1, `not detected: ${line}`);
    for (const line of ['// a fetch in the background', '/* new WebSocket(url) */', 'const fetchNotes = 1;', 'prefetch(x)',
      'WebSocket.OPEN', 'ws.readyState === WebSocket.CLOSED', 'flash("could not fetch the list")', 'const s = `fetch ${x}`;',
      'const ok = /fetch\\(/.test(s);', 'const half = a / fetchCount / 2;', 'const s = "fe" + "x";',
      'f("fe" + x + "tch")', 'const u = `${"fe"}tch`;'])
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

  test('the native coordination client is not imported by the browser interface', () => {
    const importers = sources(STATIC).filter(file => file !== path.join(STATIC, 'runner-coordination-client.ts'))
      .filter(file => /(?:from\s*|import\s*\()['"`]\.\/runner-coordination-client(?:\.ts)?['"`]/.test(fs.readFileSync(file, 'utf8')))
      .map(file => path.relative(root, file).split(path.sep).join('/'));
    assert.deepEqual(importers, []);
  });

  // Browser storage in the modules bundled apart (static/*.ts) goes through static/page-persistence.ts, which
  // keeps it in the page's memory under another adapter than the local one. The sites below are the exceptions.
  // The added page-persistence site returns native tab storage only for PKCE state/verifier, which must survive
  // the identity redirect and is consumed before exchanging the code; no access token is stored there.
  test('the modules reach browser storage through page-persistence only', () => {
    const STORAGE = /(?<![\w$])(?:localStorage|sessionStorage|indexedDB)(?![\w$])/g;
    const allowed = new Map([
      ['static/page-persistence.ts', 4],                  // local storage, tab-only PKCE and one-use QR digest
      ['static/themes.ts', 1],                            // the theme and palette the owner chose; no session data
      ['static/backend-account-panel.ts', 3],             // the provisioning journals, not opened when memoryOnly
      ['static/backend-account-provision-journal.ts', 4], // the journals, given their storage by the panel
      ['static/hosted-browser-certificate.ts', 9],        // certificate handles and signed approvals, scoped by account and runner
    ]);
    const found = new Map<string, number>();
    for (const file of sources(STATIC).filter(file => file.endsWith('.ts'))) {
      const relative = path.relative(root, file).split(path.sep).join('/');
      const count = [...lex(fs.readFileSync(file, 'utf8')).code.matchAll(STORAGE)].length;
      if (count) found.set(relative, count);
    }
    assert.deepEqual(Object.fromEntries(found), Object.fromEntries(allowed));
  });

  test('the socket scan sees every form of a raw socket use', () => {
    const banned = ['c.ws === t', 'c?.ws', 't.readyState', 'h.socket.close()', 'h?.socket', 'p.socket.send(b)',
      '({socket: t})', 'const {socket} = b;', 'f({ws: s})', 'x["ws"]', "x['socket']", 'if (s.readyState) {}',
      'WebSocket.OPEN', 'WebSocket?.CLOSED', 'localTerminalSockets.get(h)', 'const socket = x;', 'g(socket)',
      'x[`socket`]', 'x[`ws`]', 'x["so" + "cket"]', "x['w' +\n  's']", 'x[`ready` + "State"]'];
    for (const line of banned) assert.equal(socketSites(`${line}\n`).length, 1, `not detected: ${line}`);
    for (const line of ['// the socket closes', '/* c.ws */', 'const wsUrl = 1;', 't("config.path.socket")',
      'const s = `ws ${x}`;', 'const ok = /socket\\.io/.test(s);', 'c.terminal.state === "open"', 'websocket(x)', 'h.closeConnection()'])
      assert.equal(socketSites(`${line}\n`).length, 0, `false positive: ${line}`);
    for (const line of ['c.ws', 'a?.socket', '{ws:s}', '{socket:s}', 'x.readyState', 'WebSocket.CLOSING', 'x[`ws`]', 'x["w"+"s"]'])
      assert.equal(socketSites(`${line}\n`, true).length, 1, `not detected in a bundle: ${line}`);
    for (const line of ['var ws=1;', 'f(ws,socket)']) assert.equal(socketSites(`${line}\n`, true).length, 0, `bundle: ${line}`);
  });

  test('a leading minified function does not own the following bundle sites', () => {
    const bundle = 'function Sn(e){return e}function T(e){return e.readyState}a.socket';
    assert.deepEqual(socketSites(bundle, true).map(({fn, found}) => [fn, found]),
      [[null, '.readyState'], [null, '.socket']]);
    assert.equal(socketSites('function adapter() {\n  return c.readyState;\n}\n')[0]!.fn, 'adapter');
  });

  test('no raw terminal socket use outside the local adapter', () => {
    const counts = new Map<SocketAllowed, number>();
    const unexpected: string[] = [];
    const files = sources(STATIC);
    for (const file of files) {
      const relative = path.relative(root, file).split(path.sep).join('/');
      const text = fs.readFileSync(file, 'utf8');
      for (const site of socketSites(text, builtBundle(file), relative.endsWith('.html'))) {
        const allowed = SOCKET_ALLOWED.find(entry => entry.file === relative && entry.fn === site.fn
          && (entry.found === undefined || entry.found === site.found)
          && (entry.line === undefined || entry.line === site.line));
        if (!allowed) { unexpected.push(`${relative}:${lineOf(text, site.offset)}: ${site.found}`); continue; }
        counts.set(allowed, (counts.get(allowed) ?? 0) + 1);
      }
    }
    assert.deepEqual(unexpected, [],
      'the UI holds the terminal handle, not its socket (static/app.js, openTerminalHandle)');
    for (const entry of SOCKET_ALLOWED)
      assert.equal(counts.get(entry) ?? 0, entry.count,
        `${entry.file}${entry.fn ? ` (${entry.fn})` : ''}: the allow-list count is stale (${entry.reason})`);
  });

  test('the local adapter carries requestLocal', () => {
    const app = fs.readFileSync(path.join(STATIC, 'app.js'), 'utf8');
    const funnel = app.slice(app.indexOf('function requestLocal('), app.indexOf('\n}\n', app.indexOf('function requestLocal(')));
    assert.match(funnel, /return meshContext\.transport\.request\(\.\.\.args\);$/);
    assert.match(app, /const localTransport = Object\.freeze\(\{[^]*?open: \(\) => Promise\.resolve\(\), request: localRequest,/);
    // Terminals: the local adapter's channel is its openTerminal, and the UI opens every terminal through the
    // started transport's openTerminal (openTerminalHandle), never through the local adapter directly.
    assert.match(app, /request: localRequest,\s+openTerminal: \(spec, events\) => localOpenTerminal\(spec, events\),/);
    assert.equal([...app.matchAll(/(?<![\w$.])localOpenTerminal\s*\(/g)].length, 2, 'only the local transport calls it');
    assert.match(app, /channel = meshContext\.transport\.openTerminal\(/);
    // MeshUI.start: without a transport option, the local adapter; with one, the checked adapter. No other.
    assert.match(app, /const transport = local \? localTransport : MeshPaneActions\.transport\.checkTransport\(options\.transport\);/);
    assert.match(app, /startMesh\(\{ inventory: loadLocalInventory, storagePrefix, transport, unauthenticated,/);
  });
});
