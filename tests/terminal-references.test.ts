// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The tracker references of the terminal (T-, P- and N- ids) on plain text and on a synthetic buffer, without a
// browser: word boundaries, punctuation, case, ids inside paths and URLs, very long lines, hostile Unicode, wrapped
// rows, and the known-id check that keeps ordinary text such as "T-12" plain. The click and the cache are in
// tests/terminal-references-browser.test.ts and tests/work-references.test.ts.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { referenceMatches } from '../static/terminal-references.ts';
import { referencesOnRow, sessionLinksOnRow, type TerminalBuffer } from '../static/terminal-links.ts';

const ids = (text: string): string[] => referenceMatches(text).map(m => m.id);
const spans = (text: string): string[] => referenceMatches(text).map(m => text.slice(m.index, m.index + m.length));

describe('referenceMatches', () => {
  test('a whole word T-, P- or N- with two to thirty-two hex digits', () => {
    assert.deepEqual(ids('see T-1a2b and P-5e6f, then N-0000abcd'), ['T-1a2b', 'P-5e6f', 'N-0000abcd']);
    assert.deepEqual(ids('T-ab'), ['T-ab']);
    assert.deepEqual(ids(`T-${'a'.repeat(32)}`), [`T-${'a'.repeat(32)}`]);
    assert.deepEqual(ids(`T-${'a'.repeat(33)}`), [], 'more than 32 digits');
    assert.deepEqual(ids('T-1 T-a T- T-xyz12 T-12g'), [], 'one digit, no digit, not hex');
    assert.deepEqual(ids('B-1234 Q-1234 X-1234 t-1234 p-abcd n-0000abcd'), [], 'other letters and a lowercase prefix');
  });

  test('sentence punctuation and brackets around it are not part of it', () => {
    assert.deepEqual(spans('(T-1a2b), [P-5e6f]. "N-0000abcd"; `T-3c4d`: **T-4f5a**! T-6b7c? <T-7a8b>'),
      ['T-1a2b', 'P-5e6f', 'N-0000abcd', 'T-3c4d', 'T-4f5a', 'T-6b7c', 'T-7a8b']);
  });

  test('uppercase hex digits name the same lowercase id; the index and length are those of the text shown', () => {
    const [match] = referenceMatches('task T-1A2B done');
    assert.deepEqual(match, { id: 'T-1a2b', index: 5, length: 6, wordIndex: 5, wordLength: 6 });
    const [quoted] = referenceMatches('see (T-1a2b).');
    assert.deepEqual(quoted, { id: 'T-1a2b', index: 5, length: 6, wordIndex: 4, wordLength: 9 }, 'the word keeps its punctuation');
  });

  test('glued to other text, inside a path, a URL, a file name or an assignment: nothing', () => {
    for (const text of ['xT-1a2b', 'T-1a2bx', 'T-1a2b-slug', 'tasks/gateway/T-1a2b-ship.md', '/srv/T-1a2b',
      'T-1a2b/', 'https://example.invalid/T-1a2b', 'https://example.invalid/?id=T-1a2b', 'T-1a2b.md', 'T-1a2b.bak',
      'id=T-1a2b', 'T-1a2b:42', '#T-1a2b', '@T-1a2b', 'T-1a2b_x', 'T-1a2b’s']) {
      assert.deepEqual(ids(text), [], text);
    }
  });

  test('hostile Unicode never makes an id: look-alike letters and dashes, invisible and bidirectional characters', () => {
    for (const text of ['Т-1a2b', 'T‐1a2b', 'T–1a2b', 'T－1a2b', 'Ｔ-1a2b', 'T-１a2b', 'T-1a2b\u200b', '\u200bT-1a2b',
      'T-1a\u200d2b', '\u202eT-1a2b', 'T-1a2b\u0301', 'T-1a2b\u202c']) {
      assert.deepEqual(ids(text), [], JSON.stringify(text));
    }
    assert.deepEqual(ids(' T-1a2b\u3000P-5e6f'), ['T-1a2b', 'P-5e6f'], 'Unicode spaces still separate words');
  });

  test('a very long line is scanned in linear time', () => {
    const started = performance.now();
    assert.deepEqual(ids(`${'.'.repeat(200_000)}x`), []);
    assert.deepEqual(ids(`T-1a2b${')'.repeat(200_000)}`), ['T-1a2b']);
    assert.equal(ids(`${'T-1a2b '.repeat(50_000)}`).length, 50_000);
    assert.deepEqual(ids(`(${'('.repeat(200_000)}`), []);
    assert.ok(performance.now() - started < 2_000, `took ${performance.now() - started} ms`);
  });
});

/** A buffer of one-cell characters (a CJK character takes two cells, the second of width 0). */
function buffer(rows: string[], cols: number, wrapped: number[] = []): TerminalBuffer {
  const wide = (ch: string): boolean => /[\u3000-鿿]/u.test(ch);
  const cells = rows.map(text => {
    const out: { width: number; chars: string }[] = [];
    for (const ch of text) { out.push({ width: wide(ch) ? 2 : 1, chars: ch }); if (wide(ch)) out.push({ width: 0, chars: '' }); }
    while (out.length < cols) out.push({ width: 1, chars: '' });
    return out;
  });
  return {
    getLine: y => {
      const row = cells[y];
      return row && { length: cols, isWrapped: wrapped.includes(y),
        getCell: x => { const cell = row[x]; return cell && { getWidth: () => cell.width, getChars: () => cell.chars }; } };
    },
  };
}

describe('referencesOnRow', () => {
  const known = (id: string): boolean => ['T-1a2b', 'P-5e6f', 'N-0000abcd', 'T-1a2b3c4d'].includes(id);

  test('only a known id is a link, with its cells; an unknown one stays text', () => {
    const links = referencesOnRow(buffer(['T-1a2b T-9999 P-5e6f T-12'], 40), 0, known);
    assert.deepEqual(links, [
      { text: 'T-1a2b', start: [0, 0], end: [0, 5], kind: 'ref' },
      { text: 'P-5e6f', start: [0, 14], end: [0, 19], kind: 'ref' },
    ]);
  });

  test('after a wide character the cells are the terminal columns, not string indices', () => {
    const [link] = referencesOnRow(buffer(['完了 T-1a2b'], 40), 0, known);
    assert.deepEqual(link, { text: 'T-1a2b', start: [0, 5], end: [0, 10], kind: 'ref' });
  });

  test('an id cut by a soft wrap is not offered as the shorter id it starts with', () => {
    const rows = ['xxxxxxxx T-1a2b', '3c4d done'];
    assert.deepEqual(referencesOnRow(buffer(rows, 15, [1]), 0, known), [], 'the end of the row continues on the next');
    assert.deepEqual(referencesOnRow(buffer(['3c4d', 'T-1a2b done'], 15, [1]), 1, known), [], 'the row continues the one above');
    assert.equal(referencesOnRow(buffer(rows, 15), 0, known).length, 1, 'without a wrap it is a link');
  });

  test('the wrap guard looks at the whole word, the punctuation taken off included', () => {
    assert.deepEqual(referencesOnRow(buffer(['see (T-1a2b)', '/notes'], 12, [1]), 0, known), [],
      '"(T-1a2b)/notes" is one word, not an id');
    assert.deepEqual(referencesOnRow(buffer(['read T-1a2b.', 'md now'], 12, [1]), 0, known), [],
      'the file name "T-1a2b.md" cut after its dot');
    assert.deepEqual(referencesOnRow(buffer(['xxxxxxxxxxx', '(T-1a2b) ok'], 11, [1]), 1, known), [],
      '"xxxxxxxxxxx(T-1a2b)" is one word');
    assert.equal(referencesOnRow(buffer(['see (T-1a2b)', '/notes'], 12), 0, known).length, 1, 'without a wrap it is a link');
  });

  test('no row, no link; the check is asked once per candidate', () => {
    assert.deepEqual(referencesOnRow(buffer([], 10), 3, known), []);
    const asked: string[] = [];
    referencesOnRow(buffer(['a T-1a2b b T-12 c'], 40), 0, id => { asked.push(id); return false; });
    assert.deepEqual(asked, ['T-1a2b', 'T-12']);
  });
});

describe('sessionLinksOnRow', () => {
  const active = [{ name: 'mesh-pr-watch-572', created: 123.5 }];
  test('links explicit URIs and bare exact active names with incarnation identity', () => {
    const links = sessionLinksOnRow(buffer(['open mesh://mesh-pr-watch-572 or mesh-pr-watch-572'], 60), 0, active);
    assert.deepEqual(links.map(({ text, kind, session }) => ({ text, kind, session })), [
      { text: 'mesh://mesh-pr-watch-572', kind: 'session', session: active[0] },
      { text: 'mesh-pr-watch-572', kind: 'session', session: active[0] },
    ]);
  });

  test('bare tracker IDs are reserved independently of known tracker IDs', () => {
    const names = ['T-7b7b', 'P-AB', 'N-0000d001', 't-7b7b', 'T-1'];
    const sessions = names.map((name, created) => ({ name, created: created + 1 }));
    const output = `(T-7b7b), P-AB N-0000d001 t-7b7b T-1 mesh://T-7b7b mesh://P-AB mesh://N-0000d001`;
    assert.deepEqual(sessionLinksOnRow(buffer([output], 100), 0, sessions).map(link => link.text), [
      't-7b7b', 'T-1', 'mesh://T-7b7b', 'mesh://P-AB', 'mesh://N-0000d001',
    ]);
    const wrapped = buffer(['T-7b', '7b'], 4, [1]);
    assert.deepEqual(sessionLinksOnRow(wrapped, 0, sessions), []);
    assert.deepEqual(sessionLinksOnRow(wrapped, 1, sessions), []);
  });

  test('unknown explicit URI stays actionable while inactive, unknown and ambiguous bare names stay plain', () => {
    const links = sessionLinksOnRow(buffer(['mesh://gone unknown gone duplicate'], 60), 0,
      [...active, { name: 'duplicate', created: 1 }, { name: 'duplicate', created: 2 }]);
    assert.deepEqual(links.map(({ text, session }) => ({ text, session })), [{ text: 'mesh://gone', session: undefined }]);
    assert.deepEqual(sessionLinksOnRow(buffer(['duplicate'], 40), 0,
      [{ name: 'duplicate', created: 1 }, { name: 'duplicate', created: null }]), []);
  });

  test('requires an exact token and does not link fragments inside URIs or longer words', () => {
    const links = sessionLinksOnRow(buffer(['xmesh-pr-watch-572 mesh-pr-watch-572x mesh://mesh-pr-watch-572x'], 80), 0, active);
    assert.deepEqual(links.map(({ text, session }) => ({ text, session })), [
      { text: 'mesh://mesh-pr-watch-572x', session: undefined },
    ]);
    const glued = ['x/mesh-pr-watch-572', 'mesh-pr-watch-572/file', 'mesh-pr-watch-572.txt',
      'id=mesh-pr-watch-572', '@mesh-pr-watch-572', 'https://example.test/mesh-pr-watch-572',
      'xmesh://mesh-pr-watch-572', 'mesh://mesh-pr-watch-572/file', 'mesh-pr-watch-572\u200b'];
    for (const word of glued) assert.deepEqual(sessionLinksOnRow(buffer([word], 80), 0, active), [], word);
  });

  test('strips surrounding punctuation without linking it and preserves the exact case of the session name', () => {
    const links = sessionLinksOnRow(buffer(['(mesh-pr-watch-572), "mesh://mesh-pr-watch-572" MESH-pr-watch-572'], 80), 0, active);
    assert.deepEqual(links, [
      { text: 'mesh-pr-watch-572', start: [0, 1], end: [0, 17], kind: 'session', session: active[0] },
      { text: 'mesh://mesh-pr-watch-572', start: [0, 22], end: [0, 45], kind: 'session', session: active[0] },
    ]);
  });

  test('does not link a shorter active name when a soft wrap splits a longer token', () => {
    const name = active[0]!.name;
    for (const token of [name, `mesh://${name}`]) {
      const cols = token.length;
      const links = sessionLinksOnRow(buffer([token, 'x done'], cols, [1]), 0, active);
      assert.deepEqual(links.map(link => [link.text, link.session]), token.startsWith('mesh://') ? [[token + 'x', undefined]] : []);
      assert.deepEqual(sessionLinksOnRow(buffer(['x'.repeat(cols), token], cols, [1]), 1, active), []);
      assert.equal(sessionLinksOnRow(buffer([token], cols), 0, active).length, 1);
    }
  });

  test('a complete token split by a soft wrap links on every occupied row', () => {
    const sessions = [{ name: 'abcdef', created: 1 }, { name: 'abc', created: 2 }, { name: 'def', created: 3 }];
    const rows = buffer(['mesh://abc', 'def'], 10, [1]);
    const expected = [{ text: 'mesh://abcdef', start: [0, 0], end: [1, 2], kind: 'session', session: sessions[0] }];
    assert.deepEqual(sessionLinksOnRow(rows, 0, sessions), expected);
    assert.deepEqual(sessionLinksOnRow(rows, 1, sessions), expected);
    assert.deepEqual(sessionLinksOnRow(buffer(['(abc', 'def)'], 4, [1]), 1, sessions),
      [{ text: 'abcdef', start: [0, 1], end: [1, 2], kind: 'session', session: sessions[0] }]);
    assert.deepEqual(sessionLinksOnRow(buffer(['mesh://abc', 'def'], 10), 0, sessions),
      [{ text: 'mesh://abc', start: [0, 0], end: [0, 9], kind: 'session', session: sessions[1] }], 'a hard line break is a boundary');
    assert.deepEqual(sessionLinksOnRow(buffer(['mesh://abc', 'def/file'], 10, [1]), 1, sessions), []);
  });

  test('a bounded wrapped lookup never links clipped token fragments', () => {
    const rows = buffer(['ab', 'cd', 'ef', 'gh', 'ij', 'kl', 'mn'], 2, [1, 2, 3, 4, 5, 6]);
    const sessions = [{name: 'abcdefghijkl', created: 1}, {name: 'cdefghijklmn', created: 2}];
    assert.deepEqual(sessionLinksOnRow(rows, 0, sessions), []);
    assert.deepEqual(sessionLinksOnRow(rows, 6, sessions), []);
  });

  test('links complete words at either side of a soft wrap separated by printed whitespace', () => {
    const sessions = [{ name: 'bar', created: 1 }, { name: 'baz', created: 2 }];
    const texts = (rows: string[], cols: number, y: number) =>
      sessionLinksOnRow(buffer(rows, cols, [1]), y, sessions).map(link => link.text);
    const trailing = ['foo bar ', 'baz more'];
    assert.deepEqual(texts(trailing, 8, 0), ['bar']);
    assert.deepEqual(texts(trailing, 8, 1), ['baz']);
    const leading = ['foo bar', ' baz ok'];
    assert.deepEqual(texts(leading, 7, 0), ['bar']);
    assert.deepEqual(texts(leading, 7, 1), ['baz']);
    // A wide character can leave one empty cell at the right edge. That is
    // padding, not a printed space separating two words.
    assert.deepEqual(texts(['foo bar', '完了'], 8, 0), []);
  });
});
