// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The decoder behind OSC 52 clipboard writes (static/terminal-links.ts): it accepts a bounded write to the
// clipboard target and nothing else, and never answers a query.
import assert from 'node:assert/strict';
import {describe, test} from 'node:test';
import {OSC52_MAX_BYTES, decodeOsc52} from '../static/terminal-links.ts';

const b64 = (text: string) => Buffer.from(text, 'utf8').toString('base64');
const ignored = (data: string) => {
  const result = decodeOsc52(data);
  assert.equal(result.kind, 'ignore', data.slice(0, 40));
  return result.kind === 'ignore' ? result.reason : '';
};

describe('OSC 52 decoder', () => {
  test('a write to the clipboard target is decoded', () => {
    assert.deepEqual(decodeOsc52(`c;${b64('alpha beta')}`), {kind: 'write', text: 'alpha beta'});
  });

  test('an empty selection target means the clipboard too', () => {
    assert.deepEqual(decodeOsc52(`;${b64('x')}`), {kind: 'write', text: 'x'});
  });

  test('multi-byte UTF-8 survives, and unpadded base64 is accepted', () => {
    const text = 'été 日本語 🙂\nligne';
    assert.deepEqual(decodeOsc52(`c;${b64(text)}`), {kind: 'write', text});
    assert.deepEqual(decodeOsc52(`c;${b64('ab').replace(/=+$/, '')}`), {kind: 'write', text: 'ab'});
  });

  test('a payload starting with U+FEFF keeps it', () => {
    const text = '\uFEFFbom first';
    assert.deepEqual(decodeOsc52(`c;${b64(text)}`), {kind: 'write', text});
  });

  test('empty data (a clear) is ignored: the clipboard is never emptied', () => assert.equal(ignored('c;'), 'empty'));

  test('a query is ignored, never answered', () => {
    assert.equal(ignored('c;?'), 'query');
    assert.equal(ignored(';?'), 'query');
  });

  test('any target but the clipboard is ignored: primary, secondary, cut buffers, mixes', () => {
    for (const target of ['p', 's', '0', '7', 'cp', 'sc', 'cs', 'q']) assert.equal(ignored(`${target};${b64('x')}`), 'target', target);
  });

  test('a sequence without a separator is ignored', () => assert.equal(ignored(b64('x')), 'malformed'));

  test('invalid base64 is ignored', () => {
    for (const bad of ['!!!!', 'YW xw', 'YQ=a', 'YQ===', 'Y', 'YWJjZ', '=YQ=', 'YQ=\n']) assert.equal(ignored(`c;${bad}`), 'invalid-base64', bad);
  });

  test('bytes that are not UTF-8 are ignored', () => {
    assert.equal(ignored(`c;${Buffer.from([0xff, 0xfe, 0x41]).toString('base64')}`), 'invalid-utf8');
    assert.equal(ignored(`c;${Buffer.from([0xc0, 0xaf]).toString('base64')}`), 'invalid-utf8');
  });

  test('the size cap applies to the decoded bytes: the limit passes, one byte more is ignored', () => {
    const atLimit = 'a'.repeat(OSC52_MAX_BYTES);
    const result = decodeOsc52(`c;${b64(atLimit)}`);
    assert.equal(result.kind === 'write' && result.text.length, OSC52_MAX_BYTES);
    assert.equal(ignored(`c;${b64(atLimit + 'a')}`), 'oversize');
  });
});
