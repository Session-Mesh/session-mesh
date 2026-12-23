// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// static/i18n/server-messages.json maps the server's error texts to catalog keys.
// The table drifts silently when a server message is reworded: the client then
// shows the raw English text instead of the translation. This test reads every
// string literal of the native server's OCaml sources (ocaml/, without _build and
// the test folders; "..." with its escapes and line continuations, {|...|}, literals
// joined by ^, each Printf conversion and each joined operand replaced by a sample
// value) and requires that every row of the table matches at least one.
// The check also runs the other way: every message the server returns (the texts of
// bad_request, conflict, unavailable, forbidden, not_found, too_large, fail_json,
// Json_api.text, ~text:, ("error", `String ...) and ("note", `String ...)) must be in
// the table or in an explicit, justified list of messages the interface never shows,
// and no row may be broader than its own message or hidden behind an earlier row.
import assert from 'node:assert/strict';
import {describe, test} from 'node:test';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const OCAML = path.join(ROOT, 'ocaml');
const TABLE = path.join(ROOT, 'static', 'i18n', 'server-messages.json');

type Row = {pattern: string; key: string};
type Literal = {text: string; formatted: boolean};

function sourceFiles(dir: string): string[] {
  const found: string[] = [];
  for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
    if (entry.name === '_build' || entry.name === 'test' || entry.name === 'tests' || entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...sourceFiles(full));
    else if (entry.name.endsWith('.ml')) found.push(full);
  }
  return found.sort();
}

// The folders of the server's routes: the messages they answer are server messages.
const MESSAGE_FOLDERS = ['clients', 'web', 'g5_routes', 'g7b', 'front_lifecycle', 'front_listing', 'front_state', 'front_history']
  .map(folder => path.join(OCAML, folder));

// One OCaml string token: "..." (escapes, "\<newline> blanks" continuation) or a quoted string {id|...|id}.
function readString(source: string, index: number): {text: string; end: number} | null {
  if (source[index] === '"') {
    let text = '';
    let i = index + 1;
    while (i < source.length && source[i] !== '"') {
      const c = source[i]!;
      if (c === '\\') {
        const n = source[i + 1]!;
        if (n === '\n') { i += 2; while (source[i] === ' ' || source[i] === '\t') i++; continue; }
        const simple: Record<string, string> = {n: '\n', t: '\t', r: '\r', b: '\b', '\\': '\\', '"': '"', "'": "'", ' ': ' '};
        if (n in simple) { text += simple[n]; i += 2; continue; }
        if (/[0-9]/.test(n)) { text += String.fromCharCode(Number(source.slice(i + 1, i + 4))); i += 4; continue; }
        if (n === 'x') { text += String.fromCharCode(parseInt(source.slice(i + 2, i + 4), 16)); i += 4; continue; }
        if (n === 'o') { text += String.fromCharCode(parseInt(source.slice(i + 2, i + 5), 8)); i += 5; continue; }
        if (n === 'u') { const close = source.indexOf('}', i); text += String.fromCodePoint(parseInt(source.slice(i + 3, close), 16)); i = close + 1; continue; }
        text += c; i++; continue;
      }
      text += Buffer.from(c, "utf8").toString("latin1"); i++;
    }
    return {text: Buffer.from(text, "latin1").toString("utf8"), end: i + 1};
  }
  const quoted = /\{([a-z_]*)\|/y;
  quoted.lastIndex = index;
  const m = quoted.exec(source);
  if (m) {
    const close = source.indexOf(`|${m[1]}}`, quoted.lastIndex);
    if (close < 0) return null;
    return {text: source.slice(quoted.lastIndex, close), end: close + m[1]!.length + 2};
  }
  return null;
}

// String literals in source order, comments (nested) and character literals skipped. Literals joined by ^ with
// other operands between them become one literal whose non-literal operands are fields ({}): "a " ^ x ^ " b".
export function literals(source: string): Literal[] {
  const out: Literal[] = [];
  let i = 0;
  let joinable: Literal | null = null;   // the last literal, while only `^ operand ^` follows it
  let pending = '';                       // text since the last literal
  while (i < source.length) {
    const c = source[i]!;
    if (c === '(' && source[i + 1] === '*') {
      let depth = 1; i += 2;
      while (i < source.length && depth > 0) {
        if (source[i] === '(' && source[i + 1] === '*') { depth++; i += 2; }
        else if (source[i] === '*' && source[i + 1] === ')') { depth--; i += 2; }
        else if (source[i] === '"') { const s = readString(source, i); i = s ? s.end : i + 1; }
        else i++;
      }
      continue;
    }
    if (c === "'") {
      const ch = /'(?:[^\\']|\\(?:[\\'"ntbr ]|[0-9]{3}|x[0-9a-fA-F]{2}|o[0-7]{3}))'/y;
      ch.lastIndex = i;
      if (ch.exec(source)) { pending += 'x'; i = ch.lastIndex; continue; }
    }
    const s = (c === '"' || c === '{') && !(c === '{' && /[A-Za-z0-9_]/.test(source[i - 1] ?? '')) ? readString(source, i) : null;
    if (s) {
      const gap = pending.trim();
      // "a" ^ "b", or "a" ^ one simple operand ^ "b"
      const join = /^\^$/.test(gap) ? '' : /^\^\s*[^"^;|]+?\s*\^$/.test(gap) ? '{}' : null;
      const formatted = /%[-0-9.]*[sdgfixSLu]/.test(s.text);
      if (joinable && join !== null) {
        joinable.text += join + s.text;
        joinable.formatted ||= formatted || join !== '';
      } else {
        // an operand joined before it: field ^ " must be a string"
        const before = /\^\s*$/.test(pending) ? '{}' : '';
        joinable = {text: before + s.text, formatted: formatted || before !== ''};
        out.push(joinable);
      }
      // an operand joined after it: "Folder not found: " ^ cwd
      if (/^\s*\^\s*[^\s"{]/.test(source.slice(s.end, s.end + 40)) && !/^\s*\^\s*[^"^;|)]*?\s*\^\s*["{]/.test(source.slice(s.end, s.end + 200))) {
        joinable.text += '{}'; joinable.formatted = true; joinable = null;
      }
      pending = '';
      i = s.end;
      continue;
    }
    pending += c;
    if (pending.length > 200) { joinable = null; pending = pending.slice(-50); }
    i++;
  }
  return out;
}

// The texts a literal can produce: each Printf conversion and each joined operand becomes "1".
export function samples(literal: Literal): string[] {
  if (!literal.formatted) return [literal.text];
  return [literal.text.replace(/%[-0-9.]*[sdgfixSLu]|\{\}/g, '1').replace(/%%/g, '%')];
}


// Messages the server returns that the interface never shows as such: they answer
// agents, hooks, the pty host or the wake stream, whose callers read the English
// text. No catalog key exists for them; add a row and a key if a screen starts
// displaying one. Each entry states why it has no row.
const NOT_SHOWN: Record<string, string> = {
  'Workspace profiles unavailable': 'the page handles failed profile reads and writes with its own localized workspace feedback',
  'Pins unavailable': 'pins API failure: the page maps non-OK responses to its own unavailable feedback',
  'Pin limit reached': 'pins API conflict: the page maps HTTP 409 to its localized limit feedback',
  'Invalid pin': 'pins API validation failure: the page maps non-OK responses to its own unavailable feedback',
  'Invalid acknowledged input binding': 'terminal WebSocket upgrade; the browser does not read the response body',
  'Invalid acknowledged input incarnation': 'terminal WebSocket upgrade; the browser does not read the response body',
  'Invalid acknowledged input negotiation': 'terminal WebSocket upgrade; the browser does not read the response body',
  'Invalid acknowledged input v2 binding': 'terminal WebSocket upgrade; the browser does not read the response body',
  'Invalid acknowledged input v2 actor': 'terminal WebSocket upgrade; the browser does not read the response body',
  'Invalid project issue request': 'issue reader route: the client treats any non-OK reply as "unavailable" and shows its own text',
  'Pi wake stream already connected': 'answer to the Pi extension opening a second wake stream, never a screen',
  'Invalid detail': 'agent event ingestion (hooks post events): validation answer read by the hook',
  'Unknown event field': 'agent event ingestion: validation answer read by the hook',
  'Invalid event version': 'agent event ingestion: validation answer read by the hook',
  'Invalid event type': 'agent event ingestion: validation answer read by the hook',
  'Invalid event date': 'agent event ingestion: validation answer read by the hook',
  'Invalid event ID': 'agent event ingestion: validation answer read by the hook',
  'Only agent sessions can use messaging': 'agent mail API, called by the agent MCP bridge only',
  'Invalid agent recipient': 'agent mail API, called by the agent MCP bridge only',
  'Recipient agent session unavailable': 'agent mail API, called by the agent MCP bridge only',
  'Request ID required': 'session action request poll by an agent session, not by a screen',
  'This route takes no parameter': 'session.accounts read by an agent session through the MCP bridge, not by a screen',
  "The session's account changed since the request": 'outcome of an approved account switch, read by the agent with session.action_status, not by a screen',
  "The exact conversation id is unknown; it cannot be resumed elsewhere": 'outcome of an approved account switch whose conversation is only guessed by then, read by the agent with session.action_status, not by a screen',
  "The conversation is not in the current account's folder": 'outcome of an approved account switch whose transcript is gone by then, read by the agent with session.action_status, not by a screen',
  'Document not opened: its access scope could not be recorded': 'answer to mesh-open run with a session token, read in the terminal',
  'Agent session unavailable': 'agent mail API (read and acknowledge), called by the agent MCP bridge only',
  'Content-Type must be application/json': 'protocol error of the JSON routes: the page always sends JSON, a client that does not is not a screen',
  'Invalid fields': 'request-shape validation of the elevation and configuration routes: the page sends fixed fields, a mismatch is a client bug',
  unwritable: 'machine code of the launch options route, whose message carries the readable reason',
  'stale-options': 'machine code of the session-request decision, handled by static/app.js (the request stays claimed and is asked again with the current options)',
  'too-many-attempts': 'machine code of the elevation route, mapped to its own label by static/config-launch-editor.ts (config.launch.err.tooMany)',
  'wrong-token': 'machine code of the elevation route, mapped to its own label by static/config-launch-editor.ts',
  'elevation-required': 'machine code of the configuration routes, mapped to the elevation prompt by static/config-launch-editor.ts',
  'no release notes': 'GET /api/update/notes: static/update-notes.ts treats any non-OK reply as "unavailable" and shows its own text (update.notesFailed)',
  'a guarded restore is exactly {names: [name], expected: {...}}': 'protocol error of the guarded restore: only a tool sends `expected`, the page never does',
  'names: exactly [expected.name]': 'protocol error of the guarded restore: only a tool sends `expected`, the page never does',
  'invalid': 'machine code of the configuration route, sent with the validation detail in its own field; not a text for a screen',
  'settings-unreadable': 'machine code of POST /api/dirs/recent, a background request of the page that keeps its copy for a later try (static/app.js moveRecentFoldersToRunner); never shown',
  'Invalid whiteboard identity': 'board store transfer/remove refusal: only the restore and stop paths send those, with identities the server read itself; restore_one lets the error end in a 500 without this text, _forget_board only logs it',
  'registry_unreadable': 'private mesh-history subprocess response code, consumed by the conversation-name store and never returned to an interface',
  'Server is stopping': 'answer to a session-request decision while mesh-web shuts down; the page reconnects and asks again',
  'ValueError(\'invalid JSON answer\')': 'internal failure of a session-action effect, kept in the request record for diagnosis, not a screen text',
  'ptyhost+proc': 'identity source code in a listing, not a message',
  'cancelled': 'machine code of a session action outcome (G7b_error), read by the agent with session.action_status',
  'crash': 'machine code of a session action outcome (G7b_error), read by the agent with session.action_status',
  'whole_session_only': 'machine code of a session action outcome (G7b_error), read by the agent with session.action_status',
  'accounts_unavailable': 'machine code of a session action outcome (G7b_error), read by the agent with session.action_status',
  'switch_undone': 'machine code of a session action outcome (G7b_error), read by the agent with session.action_status',
  'recovery_failed': 'machine code of a session action outcome (G7b_error), read by the agent with session.action_status',
  'target_start_unconfirmed': 'machine code of a session action outcome (G7b_error), read by the agent with session.action_status',
  'fence_recovery_required': 'machine code of a session action outcome (G7b_error), read by the agent with session.action_status',
  'account_context_changed': 'machine code of a session action outcome (G7b_error), read by the agent with session.action_status',
  '302: Found': 'body of a bare HTTP status (the sign-in redirect); the browser follows the Location header',
  '403: Forbidden': 'body of a bare HTTP status; the page reads the status, not the text',
  '404: Not Found': 'body of a bare HTTP status; the page reads the status, not the text',
  '500 Internal Server Error\n\nServer got itself in trouble': 'body of a bare HTTP status; the page reads the status, not the text',
};

// Rows whose message the native server builds from two formats (Printf "%s" filled
// with another formatted text, or a constant joined to a sentence): no single literal
// carries it. Each entry names the literals that build it, which must still be in
// the sources, and one text it produces, which the row must match.
const COMPOSED: Record<string, {parts: string[]; example: string}> = {
  'server.geminiInHomeAgentKept': {
    parts: ['Gemini CLI is not started in the home directory: it would take the real ~/.gemini for a project folder (settings loaded twice, hooks run twice, ~/.agents/skills not found). Choose a subfolder.', ' The agent was not stopped.'],
    example: 'Gemini CLI is not started in the home directory: it would take the real ~/.gemini for a project folder (settings loaded twice, hooks run twice, ~/.agents/skills not found). Choose a subfolder. The agent was not stopped.'},
  'server.resumeRefusedUnreadOption': {
    parts: ['the saved command has an option Mesh cannot read (%s) and names %s: %s', 'resume refused rather than restarted without %s'],
    example: 'the saved command has an option Mesh cannot read (-x) and names --policy: resume refused rather than restarted without --policy'},
  'server.resumeRefusedSubcommand': {
    parts: ['the saved command has a codex subcommand and names %s: %s', 'resume refused rather than restarted without %s'],
    example: 'the saved command has a codex subcommand and names --model: resume refused rather than restarted without --model'},
  'server.resumeRefusedLauncher': {
    parts: ['the saved command has a launcher Mesh cannot read and names %s: %s', 'resume refused rather than restarted without %s'],
    example: 'the saved command has a launcher Mesh cannot read and names --model: resume refused rather than restarted without --model'},
  'server.resumeRefusedVibeSubcommand': {
    parts: ['the saved command has a vibe subcommand and names %s: %s', 'resume refused rather than restarted without %s'],
    example: 'the saved command has a vibe subcommand and names --agent: resume refused rather than restarted without --agent'},
  'server.agentStillRunningInMesh': {
    parts: ['%s is still running in %s: stop it first', 'the mesh'],
    example: 'claude is still running in the mesh: stop it first'},
};

// Rows of messages only the retired Python server returned: the native server has no
// such message. They stay for clients that still show an older server's text; the
// test fails once a native literal matches one, so that the entry is removed.
const NO_NATIVE_SOURCE: Record<string, string> = {
  'server.leaseInvalid': 'the Python terminal input lease; mesh-web answers an invalid lease frame without a text',
  'server.switchRequestIdentity': 'the Python native-switch guard; mesh-web always gives a switch a durable request id',
};

const MAX_DISTINCT_MESSAGES_PER_ROW = 4;

// The server messages themselves: a literal in a message position, or a module constant
// (let name = "...") named in one.
const MESSAGE_POSITION = /(?:\b(?:bad_request|conflict|unavailable|forbidden|not_found|too_large|fail_json)\s+\(?|\bJson_api\.text\s+\d{3}\s+\(?|~text:\(?|\("(?:error|note)",\s*`String\s+\(?)/g;

// Keys: "Module.name" (the file's module) for a constant named from another module, "name" for one of
// the same file.
export function stringConstants(source: string, module = ''): Map<string, Literal> {
  const found = new Map<string, Literal>();
  for (const match of source.matchAll(/^let ([a-z][a-z0-9_']*) =\s*/gm)) {
    const rest = source.slice(match.index! + match[0].length);
    if (/^["{]/.test(rest)) found.set(module ? `${module}.${match[1]}` : match[1]!, literals(rest)[0]!);
  }
  return found;
}

const moduleName = (file: string) => path.basename(file, '.ml').replace(/^./, c => c.toUpperCase());

export function serverMessages(source: string, constants: Map<string, Literal> = new Map()): Literal[] {
  const found: Literal[] = [];
  for (const match of source.matchAll(MESSAGE_POSITION)) {
    const rest = source.slice(match.index! + match[0].length);
    if (/^["{]/.test(rest)) { found.push(literals(rest)[0]!); continue; }
    const named = /^(?:[A-Z][A-Za-z0-9_]*\.)?[a-z][a-z0-9_']*\b/.exec(rest);
    const constant = named && constants.get(named[0]);
    if (constant) found.push(constant);
  }
  return found;
}

const trimmedMatch = (row: Row, text: string) => new RegExp(row.pattern, 's').test(text.trim());

export function tableProblems(rows: Row[], texts: string[], messages: Literal[]): string[] {
  const problems: string[] = [];
  const firstRow = (text: string) => rows.findIndex(row => trimmedMatch(row, text));
  rows.forEach((row, index) => {
    if (row.key in COMPOSED || row.key in NO_NATIVE_SOURCE) return;
    const matched = [...new Set(texts.filter(text => trimmedMatch(row, text)))];
    if (matched.length > MAX_DISTINCT_MESSAGES_PER_ROW) {
      problems.push(`${row.key} is too broad: it matches ${matched.length} distinct literals (limit ${MAX_DISTINCT_MESSAGES_PER_ROW})`);
    }
    if (!matched.some(text => firstRow(text) === index)) {
      problems.push(`${row.key} recognizes no literal first: an earlier row takes them all, or none matches`);
    }
  });
  for (const message of messages) {
    if (message.text in NOT_SHOWN) continue;
    const unmatched = samples(message).filter(text => firstRow(text) < 0);
    if (unmatched.length) problems.push(`server message without a row or an exclusion: ${JSON.stringify(message.text)}`);
  }
  return problems;
}

// The server relays the native PTY host's error replies, the only texts the host sends to clients
// (its log lines and other string literals reach no client): the replies it builds as
// {"error": "..."} are both the literals a row may match and server messages that need a row.
const HOST_SOURCE = path.join(OCAML, 'lib', 'mesh_ptyhost.ml');
const OCAML_STRING = '"((?:[^"\\\\\\n]|\\\\.)*)"';
const ocamlText = (raw: string): string => raw.replace(/\\(["\\])/g, '$1');

export function hostMessages(source: string): Literal[] {
  const reply = new RegExp('\\("error",\\s*`String\\s+' + OCAML_STRING + '\\)', 'g');
  return [...source.matchAll(reply)].map(m => ({text: ocamlText(m[1]!), formatted: false}));
}

// The whiteboard store answers its "value" and "storage" error messages, and the routes relay
// them to the page: its message table (kind_and_message) holds server messages too.
const BOARD_SOURCE = path.join(OCAML, 'board_store', 'board_protocol.ml');

export function boardMessages(source: string): Literal[] {
  const reply = new RegExp('\\("(?:value|storage)",\\s*' + OCAML_STRING + '\\)', 'g');
  return [...source.matchAll(reply)].map(m => ({text: ocamlText(m[1]!), formatted: false}));
}

describe('server message table', () => {
  const rows = JSON.parse(fs.readFileSync(TABLE, 'utf8')) as Row[];
  const files = sourceFiles(OCAML);
  const sources = files.map(file => fs.readFileSync(file, 'utf8'));
  const messageFiles = files.filter(file => MESSAGE_FOLDERS.some(folder => file.startsWith(folder + path.sep)));
  const qualified = new Map(files.flatMap(file => [...stringConstants(fs.readFileSync(file, 'utf8'), moduleName(file))]));
  const hostReplies = hostMessages(fs.readFileSync(HOST_SOURCE, 'utf8'));
  const boardReplies = boardMessages(fs.readFileSync(BOARD_SOURCE, 'utf8'));
  const allLiterals = sources.flatMap(source => literals(source));
  const texts = [...allLiterals.flatMap(samples), ...hostReplies.flatMap(samples), ...boardReplies.flatMap(samples)];
  const messages = [...messageFiles.flatMap(file => {
    const source = fs.readFileSync(file, 'utf8');
    return serverMessages(source, new Map([...qualified, ...stringConstants(source)]));
  }), ...hostReplies, ...boardReplies];

  test('the board store messages were read', () => {
    assert.ok(boardReplies.length >= 10, `only ${boardReplies.length} board store messages read`);
    assert.deepEqual(boardMessages('| X -> ("value", "A \\"b\\"")\n| Y -> ("not_live", "")\n| Z -> ("storage",\n "C")'),
      [{text: 'A "b"', formatted: false}, {text: 'C', formatted: false}]);
  });

  test('the literal reader skips comments and characters, joins literals and fills fields', () => {
    const found = literals('(* "no" (* "nested" *) *) let c = \'"\' in\n'
      + 'let a = "x \\\n   y" ^ "z" and b = {|q "r"|} and d = Printf.sprintf "%s left" n\n'
      + 'let e = "Folder: " ^ cwd and f = "a " ^ name ^ " b" and g = field ^ " must be" and h = "\\xe2\\x80\\x9cq\\xe2\\x80\\x9d"');
    assert.deepEqual(found.map(l => samples(l)[0]),
      ['x yz', 'q "r"', '1 left', 'Folder: 1', 'a 1 b', '1 must be', '\u201cq\u201d']);
  });

  test('the server sources were read', () => {
    assert.ok(texts.length > 5000, `only ${texts.length} literals read from the OCaml sources`);
  });

  test('the table is not broader than its messages and no row hides another', () => {
    assert.deepEqual(tableProblems(rows, texts, messages), []);
  });

  test('every message position was read and every exclusion is still a server text', () => {
    assert.ok(messages.length > 150, `only ${messages.length} server messages read`);
    // an exclusion may be answered outside the route folders (the terminal WebSocket, the event ingestion)
    const present = new Set([...messages, ...allLiterals].map(message => message.text));
    for (const text of Object.keys(NOT_SHOWN)) {
      assert.ok(present.has(text), `exclusion for a message the server no longer returns: ${text}`);
      assert.ok(!rows.some(row => trimmedMatch(row, text)), `excluded message also has a row: ${text}`);
    }
  });

  test('a composed message is still built from its parts, and its row matches it', () => {
    const present = new Set(allLiterals.map(literal => literal.text.replace(/^\{\}|\{\}$/g, '')));
    for (const [key, {parts, example}] of Object.entries(COMPOSED)) {
      const row = rows.find(candidate => candidate.key === key);
      assert.ok(row, `no row ${key}`);
      for (const part of parts) assert.ok(present.has(part), `${key}: no literal ${JSON.stringify(part)}`);
      assert.ok(trimmedMatch(row, example), `${key} does not match ${JSON.stringify(example)}`);
    }
  });

  test('a row kept for the retired server still has no native message', () => {
    for (const key of Object.keys(NO_NATIVE_SOURCE)) {
      const row = rows.find(candidate => candidate.key === key);
      assert.ok(row, `no row ${key}`);
      assert.ok(!texts.some(text => trimmedMatch(row, text)), `${key} now matches a native message: remove it from NO_NATIVE_SOURCE`);
    }
  });

  // A refused resume reaches the page as an HTTP 409 whose text is the launch grammar's
  // message, not a literal in a message position: require a row for each refusal by hand.
  test('every refused-resume message of the launch grammar has a row', () => {
    const source = fs.readFileSync(path.join(OCAML, 'launch', 'launch_grammar.ml'), 'utf8');
    const refusals = literals(source).filter(literal => literal.text.includes('resume refused')
      && !literal.text.startsWith('resume refused rather'));
    assert.ok(refusals.length >= 5, `only ${refusals.length} refusal messages read`);
    for (const refusal of refusals) {
      const sample = refusal.text.replace(/%s: %s$/, '--x: resume refused rather than restarted without --x').replace(/%s/g, '--x');
      assert.ok(rows.some(row => trimmedMatch(row, sample)), `refused resume without a row: ${refusal.text}`);
    }
  });

  // The note of a session restored as a shell comes from a table (G7b_restore's not-relaunched
  // notes), not from a literal in a message position: require a row for each note by hand.
  test('every note of a session restored as a shell has a row', () => {
    const source = fs.readFileSync(path.join(OCAML, 'g7b', 'restore', 'g7b_restore.ml'), 'utf8');
    const notes = literals(source).filter(literal => literal.text.endsWith(': restarted as a plain shell'));
    assert.equal(notes.length, 3, JSON.stringify(notes));
    for (const note of notes) {
      assert.ok(rows.some(row => trimmedMatch(row, note.text)), `restore note without a row: ${note.text}`);
    }
  });

  test('a catch-all row, a row taking another message pattern and an unlisted message are all caught', () => {
    const pair = [{pattern: '^Alpha failed$', key: 'a'}, {pattern: '^Beta failed$', key: 'b'}];
    const corpus = ['Alpha failed', 'Beta failed', 'x', 'y', 'z', 'w', 'v'];
    const alpha = [{text: 'Alpha failed', formatted: false}, {text: 'Beta failed', formatted: false}];
    assert.deepEqual(tableProblems(pair, corpus, alpha), []);
    assert.match(tableProblems([{pattern: '^.*$', key: 'a'}, pair[1]!], corpus, alpha).join('\n'), /a is too broad/);
    assert.match(tableProblems([{pattern: '^Beta failed$', key: 'a'}, pair[1]!], corpus, alpha).join('\n'), /b recognizes no literal first/);
    assert.match(tableProblems([pair[0]!], corpus, alpha).join('\n'), /without a row or an exclusion: "Beta failed"/);
  });

  for (const row of rows) {
    if (row.key in COMPOSED || row.key in NO_NATIVE_SOURCE) continue;
    test(`${row.key} still matches a server message`, () => {
      const pattern = new RegExp(row.pattern, 's');
      assert.ok(texts.some(text => pattern.test(text)),
        `no string literal of the OCaml sources matches ${row.pattern}: reword the row or remove it with the message`);
    });
  }
});
