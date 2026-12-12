// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import type {Page} from 'playwright-core';
import {logicalLines} from './terminal-browser-lib.ts';

type Status = {offset: number; pasted: string; submitted: number};

/** A focus report can be echoed by the shell during the witness's raw-mode transition. */
export function parseWitnessStatusLine(line: string): Status | null {
  const match = /^offset=(\d+) p=\[(.*)\] s=(\d+)(?:(?:\^\[\[|\x1b\[)[IO])*$/.exec(line);
  return match ? {offset: Number(match[1]), pasted: match[2], submitted: Number(match[3])} : null;
}

/** Read a complete frame even when its status spans terminal rows. */
export async function witnessStatus(page: Page, timeout = 10000,
  accepts: (status: Status) => boolean = () => true): Promise<Status> {
  const deadline = Date.now() + timeout;
  let last = '';
  do {
    const lines = await logicalLines(page);
    last = lines.find(line => line.startsWith('offset=')) ?? '';
    const status = parseWitnessStatusLine(last);
    if (status && accepts(status)) return status;
    await page.waitForTimeout(50);
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for witness status. Last status: ${JSON.stringify(last)}`);
}

export async function offsetOf(page: Page): Promise<number> {
  return (await witnessStatus(page)).offset;
}

export async function waitForStatusCommand(page: Page): Promise<void> {
  await witnessStatus(page, 10000, status => status.pasted === '/status' && status.submitted === 1);
}
