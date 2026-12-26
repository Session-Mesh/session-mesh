// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Linux public CI only. Each file has its own process group and TAP output, so a
// stuck child cannot hide progress from other workers or hold its pipe open.
import {execFileSync, spawn, type ChildProcess} from 'node:child_process';
import {once} from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {partition} from './chromium-shards.ts';

type Suite = 'node' | 'chromium';
const running = new Map<number, string>();
let cancelled = false;

function kill(pid: number): void {
  try { process.kill(pid, 'SIGKILL'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') console.error(error);
  }
}

function stop(pid: number): void {
  // Playwright may start Chromium in a new session. Capture those descendants
  // before the Node parent disappears and they are reparented to init.
  const descendants = new Set([pid]);
  try {
    const rows = execFileSync('ps', ['-e', '-o', 'pid=,ppid='], {encoding: 'utf8', timeout: 2000})
      .trim().split('\n').map(line => line.trim().split(/\s+/).map(Number));
    for (const parent of descendants) {
      for (const [child, ppid] of rows) if (ppid === parent && child && child > 1) descendants.add(child);
    }
  } catch (error) { console.error(error); }
  kill(-pid);
  for (const child of descendants) if (child !== pid) kill(child);
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    cancelled = true;
    process.exitCode = 1;
    for (const pid of running.keys()) stop(pid);
  });
}

async function run(file: string, tap: string, suite: Suite): Promise<void> {
  // Some native Node scenarios already allow fifteen minutes inside a single test.
  const limitMs = (suite === 'node' ? 20 : 10) * 60_000;
  const started = performance.now();
  const deadline = started + limitMs;
  const fd = fs.openSync(tap, 'wx', 0o600);
  let child: ChildProcess;
  try {
    child = spawn(process.execPath, ['--experimental-strip-types', '--test', '--test-reporter=tap', file],
      {detached: true, stdio: ['ignore', fd, 'inherit']});
  } finally { fs.closeSync(fd); }
  const pid = child.pid;
  if (!pid) {
    child.once('error', error => console.error(file, error));
    throw new Error('Could not launch ' + file);
  }
  running.set(pid, file);
  console.error(suite + '-file ' + JSON.stringify({file, pid, status: 'start'}));
  let expired = false;
  const timer = setTimeout(() => {
    if (cancelled) return;
    expired = true;
    console.error(suite + ' file timeout', JSON.stringify({file, pid, limitMs, active: [...running.values()]}));
    stop(pid);
  }, Math.max(0, Math.ceil(deadline - performance.now())));
  let code: number | null;
  try {
    [code] = await once(child, 'exit');
  } finally {
    clearTimeout(timer);
    running.delete(pid);
  }
  // The exit event can run before an overdue timer on a busy event loop.
  const finished = performance.now();
  if (!cancelled && finished >= deadline) expired = true;
  const ms = Math.round(finished - started);
  const report = fs.readFileSync(tap, 'utf8');
  fs.unlinkSync(tap);
  process.stdout.write(report.endsWith('\n') ? report : report + '\n');
  const passed = !expired && !cancelled && code === 0 &&
    (suite === 'node' || (/^# skipped 0$/m.test(report) && /^# pass [1-9]\d*$/m.test(report)));
  const status = expired ? 'timeout' : cancelled ? 'cancelled' : passed ? 'pass' : 'fail';
  console.error(suite + '-file ' + JSON.stringify({file, pid, status, ms}));
  if (!passed) process.exitCode = 1;
}

async function batch(files: string[], concurrency: number, suite: Suite): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tap-'));
  const queue = files.entries();
  async function worker() {
    for (const [i, file] of queue) {
      if (cancelled) return;
      try { await run(file, path.join(dir, String(i)), suite); }
      catch (error) {
        console.error(file, error);
        process.exitCode = 1;
      }
    }
  }
  try {
    await Promise.all(Array.from({length: concurrency}, worker));
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
}

const [suite, ...candidates] = process.argv.slice(2);
if (!candidates.length) throw new Error('Empty test shard');
if (suite === 'node') {
  // The live OpenCode recovery case needs the runner to itself, even after failures.
  const isolated = 'tests/web-front-session-opencode.test.ts';
  await batch(candidates.filter(file => file !== isolated), 4, suite);
  if (!cancelled && candidates.includes(isolated)) await batch([isolated], 1, suite);
} else if (suite === 'chromium') {
  const count = Number(process.env.SHARDS);
  const index = Number(process.env.SHARD);
  if (!Number.isInteger(count) || count !== 4 || !Number.isInteger(index) || index < 0 || index >= count) {
    throw new Error('Expected SHARD 0..3 and SHARDS=4');
  }
  const {files, weight} = partition(candidates, count)[index]!;
  if (!files.length) throw new Error('Empty Chromium shard');
  console.error(`shard ${index} of ${count} runs: ${files.join(' ')}`);
  console.error(`Estimated serial workload: ${weight} ms`);
  await batch(files, 2, suite);
} else {
  throw new Error('Expected node or chromium');
}
