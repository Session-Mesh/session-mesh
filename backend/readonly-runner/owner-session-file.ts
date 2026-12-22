// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {constants} from 'node:fs';
import {lstat, open} from 'node:fs/promises';
import {dirname, isAbsolute, resolve} from 'node:path';
import {parseJsonStrict} from '../../static/demo-view-contract.ts';
import {verifyDirectoryChain} from './local-pairing-provider.ts';
import {MAX_INVENTORY_BYTES, parseAllowedSessions, type SessionIdentity} from './managed-inventory.ts';

const invalid = (): never => { throw new Error('owner_sessions_invalid'); };

/** Read one complete owner-published snapshot. Never fall back to an old list. */
export async function readOwnerSessions(path: string, approval: string): Promise<SessionIdentity[]> {
  if (!isAbsolute(path) || path !== resolve(path) || !approval) return invalid();
  for (let attempt = 0; attempt < 3; attempt++) {
    const rows = await readSnapshot(path, approval);
    if (rows) return rows;
  }
  return invalid();
}

// A rename can unlink an open file. Retry only when the publication changed.
async function readSnapshot(path: string, approval: string): Promise<SessionIdentity[] | null> {
  await verifyDirectoryChain(dirname(path));
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (stat.nlink === 0) return null;
    if (!stat.isFile() || stat.uid !== process.geteuid?.() || (stat.mode & 0o077) !== 0 ||
        stat.nlink !== 1 || stat.size > MAX_INVENTORY_BYTES) return invalid();
    const bytes = Buffer.alloc(stat.size + 1);
    if ((await file.read(bytes)).bytesRead !== stat.size) return invalid();
    const source = new TextDecoder('utf-8', {fatal: true}).decode(bytes.subarray(0, stat.size));
    const value = parseJsonStrict(source, 'project') as Record<string, unknown>;
    if (!value || Object.keys(value).length !== 2 || value.approval !== approval ||
        !Array.isArray(value.sessions) || value.sessions.some(s =>
          !s || typeof s !== 'object' || Object.keys(s).length !== 2)) return invalid();
    const rows = parseAllowedSessions(value.sessions);
    const current = await lstat(path);
    if (current.dev !== stat.dev || current.ino !== stat.ino) return null;
    if (current.nlink !== 1 || current.mode !== stat.mode || current.uid !== stat.uid) return invalid();
    return rows;
  } finally { await file.close(); }
}

export async function ownerSessionCurrent(file: string, approval: string, session: SessionIdentity) {
  try {
    return (await readOwnerSessions(file, approval)).some(s =>
      s.name === session.name && s.created === session.created);
  } catch { return false; }
}
