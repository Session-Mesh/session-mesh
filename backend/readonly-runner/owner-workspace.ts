// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {constants} from 'node:fs';
import {open} from 'node:fs/promises';
import {basename, join} from 'node:path';
import type {SessionIdentity} from './managed-inventory.ts';

async function read(dir: string, name: string) {
  try {
    const file = await open(join(dir, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.size > 4194304) return null;
      return JSON.parse(await file.readFile('utf8'));
    } finally { await file.close(); }
  } catch { return null; }
}

const text = (s: unknown) => typeof s === 'string' && !/[\x00-\x1f\x7f]/.test(s) &&
  Buffer.byteLength(s) <= 256 ? s : '';
const array = (value: unknown) => Array.isArray(value) ? value : [];

function containsDirectory(root: unknown, cwd: string) {
  if (typeof root !== 'string' || !root.startsWith('/')) return false;
  const base = root.replace(/\/+$/, '') || '/';
  return cwd === base || cwd.startsWith(base === '/' ? base : base + '/');
}

// Project display values only. Never copy a snapshot, agent, pin or project record.
export async function ownerWorkspace(dir: string, sessions: readonly SessionIdentity[]) {
  const [snapshot, pins, catalog, organization] = await Promise.all(
    ['sessions-snapshot.json','pinned-sessions.json','projects.json','mesh.json'].map(name => read(dir,name)));
  const live = array(snapshot?.live);
  return sessions.map(({name,created}) => {
    const item = live.find(row => row?.name === name && row.created === created);
    if (!item) return null;
    const saved = organization?.sessions?.[name];
    const current = saved?.created === created;
    const org = current ? saved : item.org;
    const position = current ? array(organization?.order).lastIndexOf(name) : -1;
    const rank = position >= 0 ? position : item.org?.rank;
    const pin = array(pins).find(p => typeof item.agent?.session_id === 'string' &&
      p?.agent === item.agent.type && p?.id === item.agent.session_id);
    const cwd = typeof item.cwd === 'string' ? item.cwd : '';
    const match = array(catalog?.projects).find(p => [p?.repository?.local_path,...array(p?.folders)]
      .some(root => containsDirectory(root, cwd)));
    return {label: text(org?.label) || text(pin?.label), folder: text(org?.folder),
      pinned: !!pin, project: text(item.workProject) || text(match?.title), directory: text(basename(cwd)),
      agent: text(item.agent?.type), rank: Number.isSafeInteger(rank) && rank >= 0 ? rank : -1};
  });
}
