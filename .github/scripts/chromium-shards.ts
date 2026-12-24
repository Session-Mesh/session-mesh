// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import fs from 'node:fs';
import path from 'node:path';
import {createInterface} from 'node:readline';

const history = new URL('./chromium-durations.json', import.meta.url);

function median(values: number[]): number {
  values.sort((a, b) => a - b);
  const mid = Math.floor(values.length / 2);
  return values.length % 2 ? values[mid]! : (values[mid - 1]! + values[mid]!) / 2;
}

// Every runner must compute the same plan, even when it has no local timing history.
export function partition(files: string[], count: number) {
  const timings: Record<string, number> = JSON.parse(fs.readFileSync(history, 'utf8'));
  const items = files.map(file => {
    const bytes = fs.statSync(path.resolve(import.meta.dirname, '../..', file)).size;
    const ms = timings[file] ?? 0;
    return {file, bytes, ms: Number.isSafeInteger(ms) && ms > 0 ? ms : 0};
  });
  const rates = items.flatMap(({bytes, ms}) => ms && bytes ? [ms / bytes] : []);
  const msPerByte = rates.length ? median(rates) : 1;
  const ordered = items.map(({file, bytes, ms}) => ({
    file, weight: ms || Math.max(1, Math.round(bytes * msPerByte)),
  })).sort((a, b) => b.weight - a.weight || Buffer.compare(Buffer.from(a.file), Buffer.from(b.file)));
  const shards = Array.from({length: count}, () => ({files: [] as string[], weight: 0}));
  for (const {file, weight} of ordered) {
    const lightest = shards.reduce((a, b) => a.weight <= b.weight ? a : b);
    lightest.files.push(file);
    lightest.weight += weight;
  }
  return shards;
}

// Refresh from successful file completions in downloaded job logs. Review the diff
// before committing it. A missing measurement must not remove a test from discovery.
if (process.argv[1] === import.meta.filename) {
  const samples = new Map<string, number[]>();
  for await (const line of createInterface({input: process.stdin})) {
    const record = line.match(/chromium-file (\{.*\})$/);
    if (!record) continue;
    const {file, status, ms} = JSON.parse(record[1]!);
    if (status !== 'pass' || typeof file !== 'string' || !/^tests\/[^/]+\.test\.ts$/.test(file)
        || !Number.isSafeInteger(ms) || ms < 1) continue;
    if (!samples.has(file)) samples.set(file, []);
    samples.get(file)!.push(ms);
  }
  const weights: Record<string, number> = JSON.parse(fs.readFileSync(history, 'utf8'));
  let updated = 0;
  for (const [file, values] of samples) {
    if (values.length < 3) continue;
    weights[file] = Math.round(median(values));
    updated++;
  }
  if (!updated) throw new Error('Need at least three successful measurements per file');
  console.log(JSON.stringify(weights, Object.keys(weights).sort(), 2));
}
