// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// docs/transport-adapter.md names, for each limit of the transport contract, the conformance tests that
// check it. Every one of these names must be a test of the file it names: a renamed or removed test fails
// here, so the page never points at a check that no longer runs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';

const ROOT = path.resolve(import.meta.dirname, '..');
const PAGE = fs.readFileSync(path.join(ROOT, 'docs/transport-adapter.md'), 'utf8');
const LIMITS_HEADING = '## What an adapter cannot do in version 1';

/** The rows of the limits table: the limit's text and the `file` › name references of its last cell. */
function limitRows(): {limit: string; refs: {file: string; name: string}[]}[] {
  const start = PAGE.indexOf(LIMITS_HEADING);
  assert.ok(start >= 0, `the page has the section "${LIMITS_HEADING}"`);
  const next = PAGE.indexOf('\n## ', start + LIMITS_HEADING.length);
  const section = PAGE.slice(start, next < 0 ? undefined : next);
  const rows = section.split('\n').filter(line => line.startsWith('| ') && !line.startsWith('| Limit |'));
  return rows.map(row => {
    const cells = row.split(' | ');
    const limit = cells[0].slice(2);
    const refs = cells[cells.length - 1].replace(/ \|$/, '').split('<br>').map(ref => {
      const match = /^`(tests\/[\w.-]+\.test\.ts)` › (.+)$/.exec(ref.trim());
      assert.ok(match, `${limit}: a reference is \`tests/<file>.test.ts\` › <test name>, not ${JSON.stringify(ref)}`);
      return {file: match[1], name: match[2]};
    });
    return {limit, refs};
  });
}

/** The source without its comment lines: a line starting with `//`, and a block from a line starting with `/*`
 * to the line that closes it. A commented-out test is not a test. */
function withoutComments(source: string): string {
  let inBlock = false;
  return source.split('\n').filter(line => {
    const text = line.trim();
    if (inBlock) {
      inBlock = !text.includes('*/');
      return false;
    }
    if (text.startsWith('/*')) {
      inBlock = !text.includes('*/', 2);
      return false;
    }
    return !text.startsWith('//');
  }).join('\n');
}

/** The names of a test file's tests as they read in a report, with any placeholder but the layout as "…". */
function testNames(file: string): Set<string> {
  const source = withoutComments(fs.readFileSync(path.join(ROOT, file), 'utf8'));
  const names = new Set<string>();
  for (const match of source.matchAll(/\btest\(\s*(?:'((?:[^'\\]|\\.)*)'|`((?:[^`\\]|\\.)*)`)/g)) {
    const raw = (match[1] ?? match[2]).replace(/\\(.)/g, '$1');
    names.add(raw.replace(/^\$\{layout\.name\}: /, '').replace(/\$\{[^}]*\}/g, '…'));
  }
  return names;
}

test('the name reader sees the tests of a browser file, layout prefix and placeholders included', () => {
  const names = testNames('tests/transport-requests-browser.test.ts');
  assert.ok(names.has('the origin allow-list names application code only'));
  assert.ok(names.has('an adapter that cannot open leaves the page unavailable and sends nothing'));
  assert.ok(names.has('another adapter with the storage prefix … is refused and leaves the local pins unchanged'));
  assert.ok(testNames('tests/transport-documents-browser.test.ts')
    .has("mutation XSS: the frame has no live URL, and a Ctrl, Shift or middle click on a link's text opens nothing"));
});

test('the name reader ignores a commented-out test', () => {
  const source = withoutComments([
    "test('kept', () => {});",
    "  // test('line comment', () => {});",
    "/* test('one-line block', () => {}); */",
    '/*',
    " * test('block', () => {});",
    ' */',
    "test('after', () => {});",
  ].join('\n'));
  assert.deepEqual(source.split('\n'), ["test('kept', () => {});", "test('after', () => {});"]);
});

test('every limit the page names maps to a conformance test that exists', () => {
  const rows = limitRows();
  assert.ok(rows.length >= 10, `the limits table has its rows (${rows.length} read)`);
  const missing: string[] = [];
  for (const {limit, refs} of rows) {
    assert.ok(refs.length > 0, `${limit}: no test named`);
    for (const {file, name} of refs) {
      assert.ok(fs.existsSync(path.join(ROOT, file)), `${limit}: ${file} exists`);
      if (!testNames(file).has(name)) missing.push(`${file} › ${name}`);
    }
  }
  assert.deepEqual(missing, [], 'tests named by docs/transport-adapter.md that do not exist');
});

test('every conformance file the page lists exists, and the development page links to it', () => {
  const listed = [...PAGE.matchAll(/^\| `(tests\/transport-[\w-]+\.test\.ts)` \|/gm)].map(match => match[1]);
  const present = fs.readdirSync(path.join(ROOT, 'tests')).filter(name => /^transport-.*\.test\.ts$/.test(name))
    .map(name => `tests/${name}`);
  assert.deepEqual([...listed].sort(), present.sort());
  assert.match(fs.readFileSync(path.join(ROOT, 'docs/development.md'), 'utf8'), /\(transport-adapter\.md\)/);
  assert.match(fs.readFileSync(path.join(ROOT, 'docs/README.md'), 'utf8'), /\(transport-adapter\.md\)/);
});
