// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Generates the versioned cross-language vectors of the session token and of the PTY host wire
// frames, from the two definitions below, written down here because no other program holds them in
// a form a test can call:
//
//   session token   ms1.<name>.<nonce>.<mac>
//                   mac = HMAC-SHA256(KEY, "ms1\0<name>\0<nonce>"), as 64 hexadecimal characters
//                   KEY = HMAC-SHA256(master token, "session-mesh/session-token/v1")
//                   (a token minted under the retired "ds1" domain has the same shape and must fail)
//   wire frame      one kind byte, a big-endian 32-bit payload length, the payload
//                   (at most 8 MiB for kind D, 256 KiB for every other kind)
//
// The OCaml codec (ocaml/mesh_wire) verifies the committed files: tests/wire-vectors.test.ts checks
// that they are exactly what this program prints, so neither side can drift alone.
//
//   node --experimental-strip-types tools/generate-wire-vectors.ts          print the vectors
//   node --experimental-strip-types tools/generate-wire-vectors.ts --check  exit 1 if a committed file is stale
import {createHmac} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
export const FIXTURES = [
  path.join(ROOT, 'tests/fixtures/wire-vectors-v1.json'),
  path.join(ROOT, 'ocaml/mesh_wire/test/wire-vectors-v1.json'),
];

const MASTER_TOKEN = 'mesh-wire-reference-v1';
const NAME = 'alpha';
const NONCE = '0123456789abcdef0123456789abcdef';
const MAX_SMALL_FRAME = 256 * 1024;
const MAX_DATA_FRAME = 8 * 1024 * 1024;

type Json = null | boolean | number | string | Json[] | {[key: string]: Json};

const hmac = (key: Buffer | string, message: Buffer | string) => createHmac('sha256', key).update(message);

function header(kind: string, length: number): string {
  const bytes = Buffer.alloc(5);
  bytes.write(kind, 0, 'latin1');
  bytes.writeUInt32BE(length, 1);
  return bytes.toString('hex');
}

function frame(kind: string, payload: Buffer): {kind: string; payload_hex: string; wire_hex: string} {
  return {kind, payload_hex: payload.toString('hex'), wire_hex: header(kind, payload.length) + payload.toString('hex')};
}

function tokenVectors(): {[key: string]: Json} {
  const key = hmac(MASTER_TOKEN, 'session-mesh/session-token/v1').digest();
  const mac = (domain: string) => hmac(key, [domain, NAME, NONCE].join('\0')).digest('hex');
  const valid = `ms1.${NAME}.${NONCE}.${mac('ms1')}`;
  const last = valid.slice(-1);
  return {
    master_token: MASTER_TOKEN,
    valid,
    bad_mac: valid.slice(0, -1) + (last !== '0' ? '0' : '1'),
    other_name: valid.replace('.alpha.', '.beta.'),
    malformed_nonce: valid.replace(`.${NONCE}.`, '.not-a-nonce.'),
    different_case: valid.replace('.alpha.', '.Alpha.'),
    legacy_prefix: `ds1.${NAME}.${NONCE}.${mac('ds1')}`, // well formed, signed under the retired ds1 domain
  };
}

/** The stable JSON object committed for cross-language verification. */
export function vectors(): Json {
  return {
    format: 1,
    session_token: tokenVectors(),
    frames: [
      frame('C', Buffer.from('{"op":"list"}')),
      frame('D', Buffer.from([...Buffer.from('terminal bytes'), 0x00, 0xff])),
      frame('R', Buffer.from('{"rows":24,"cols":80}')),
      frame('X', Buffer.from('{"code":0}')),
      // The read-only observe request of a PTY host client (one live incarnation, with its replay).
      frame('C', Buffer.from('{"op":"observe","name":"alpha","created":1764950400.25,"replay":"snapshot"}')),
    ],
    length_limits: [
      {kind: 'C', length: MAX_SMALL_FRAME, accepted: true, header_hex: header('C', MAX_SMALL_FRAME)},
      {kind: 'C', length: MAX_SMALL_FRAME + 1, accepted: false, header_hex: header('C', MAX_SMALL_FRAME + 1)},
      {kind: 'D', length: MAX_DATA_FRAME, accepted: true, header_hex: header('D', MAX_DATA_FRAME)},
      {kind: 'D', length: MAX_DATA_FRAME + 1, accepted: false, header_hex: header('D', MAX_DATA_FRAME + 1)},
    ],
    truncated_frames: [
      {kind: 'C', wire_hex: '43000000027b', result: 'incomplete_payload'},
      {kind: 'D', wire_hex: '4400000001', result: 'incomplete_payload'},
    ],
  };
}

function sorted(value: Json): Json {
  if (Array.isArray(value)) return value.map(sorted);
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, sorted(value[key]!)]));
  return value;
}

/** The text of the committed files: keys sorted, two-space indent, a final newline. */
export function rendered(): string {
  return JSON.stringify(sorted(vectors()), null, 2) + '\n';
}

if (process.argv[1] === import.meta.filename) {
  const output = rendered();
  if (process.argv.includes('--check')) process.exit(FIXTURES.every(file => fs.readFileSync(file, 'utf8') === output) ? 0 : 1);
  process.stdout.write(output);
}
