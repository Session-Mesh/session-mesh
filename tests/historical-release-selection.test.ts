// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {selectHistoricalReleases, type Release} from '../tools/historical-release-selection.ts';
import {releasePage, verifyAsset} from '../tools/fetch-historical-releases.ts';
import {candidateHistoryFor, historicalArtifacts} from './helpers/historical-artifacts.ts';

const digest = `sha256:${'a'.repeat(64)}`;

test('release API sends credentials only on stdin to the fixed API without redirects', () => {
  const secret = 'fixture_token_123';
  const previous = process.env.MESH_GITHUB_API_TOKEN;
  process.env.MESH_GITHUB_API_TOKEN = secret;
  try {
    const invoke = (reply: string) => (args: string[], input: string, env: NodeJS.ProcessEnv) => {
      assert.equal(args[0], '--disable');
      assert.ok(args.includes('--fail'), 'HTTP error bodies do not contaminate retry output');
      assert.ok(args.includes('--proto') && args.includes('=https'));
      assert.ok(!args.includes('--location') && !args.includes('--location-trusted'));
      assert.equal(args.at(-1), 'https://api.github.com/repos/Session-Mesh/session-mesh/releases?per_page=100&page=1');
      assert.ok(!args.join(' ').includes(secret));
      assert.equal(input, `Authorization: Bearer ${secret}\n`);
      assert.equal(env.MESH_GITHUB_API_TOKEN, undefined);
      return reply;
    };
    assert.deepEqual(releasePage(1, secret, invoke('[]\n200')), []);
    assert.deepEqual(releasePage(1, '', (args, input, env) => {
      assert.equal(input, '');
      assert.ok(!args.includes('@-'));
      assert.equal(env.MESH_GITHUB_API_TOKEN, undefined);
      return '[]\n200';
    }), []);
    assert.throws(() => releasePage(1, secret, invoke('[]\n302')), /returned 302/);
    assert.throws(() => releasePage(1, secret, invoke(`${secret}\n200`)), error =>
      error instanceof Error && !error.message.includes(secret));
    assert.throws(() => releasePage(1, secret, () => { throw new Error(secret); }), error =>
      error instanceof Error && !error.message.includes(secret));
    assert.throws(() => releasePage(1, secret, () => { throw {status:22, stdout:`${secret}\n403`, stderr:secret}; }), error =>
      error instanceof Error && error.message === 'GitHub release API returned 403');
    assert.throws(() => releasePage(1, secret, () => { throw {status:1, stdout:`${secret}\n403`, stderr:secret}; }), error =>
      error instanceof Error && error.message === 'GitHub release API request failed');
    assert.throws(() => releasePage(1, `${secret}\r\ninjected`, () => ''), /invalid GitHub API token/);
  } finally {
    if (previous === undefined) delete process.env.MESH_GITHUB_API_TOKEN;
    else process.env.MESH_GITHUB_API_TOKEN = previous;
  }
});

test('release API subprocess keeps the token out of argv and diagnostics on redirects', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mesh-api-credential-'));
  const secret = 'fixture_token_123';
  try {
    const curl = path.join(dir, 'curl');
    writeFileSync(curl, '#!/bin/sh\nprintf "%s\\n" "$@" > "$CAPTURE_ARGS"\ncat > "$CAPTURE_STDIN"\nif [ "$MODE" = fail ]; then cat "$CAPTURE_STDIN" >&2; exit 22; fi\nprintf "[]\\n302"\n');
    chmodSync(curl, 0o700);
    const argsFile = path.join(dir, 'args'), stdinFile = path.join(dir, 'stdin');
    const script = `import {releasePage} from './tools/fetch-historical-releases.ts';\n` +
      `try { releasePage(1, process.env.MESH_GITHUB_API_TOKEN); } catch (e) { console.log(e.message); }`;
    const result = spawnSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', script], {
      encoding: 'utf8', env: {...process.env, PATH: `${dir}:${process.env.PATH}`, CAPTURE_ARGS: argsFile,
        CAPTURE_STDIN: stdinFile, MESH_GITHUB_API_TOKEN: secret, MODE: 'ok'},
    });
    assert.equal(result.status, 0);
    assert.match(result.stdout, /returned 302/);
    assert.ok(!`${result.stdout}${result.stderr}${readFileSync(argsFile, 'utf8')}`.includes(secret));
    assert.equal(readFileSync(stdinFile, 'utf8'), `Authorization: Bearer ${secret}\n`);
    assert.doesNotMatch(readFileSync(argsFile, 'utf8'), /--location/);
    const failed = spawnSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', script], {
      encoding: 'utf8', env: {...process.env, PATH: `${dir}:${process.env.PATH}`, CAPTURE_ARGS: argsFile,
        CAPTURE_STDIN: stdinFile, MESH_GITHUB_API_TOKEN: secret, MODE: 'fail'},
    });
    assert.equal(failed.status, 0);
    assert.match(failed.stdout, /request failed/);
    assert.ok(!`${failed.stdout}${failed.stderr}`.includes(secret));
  } finally { rmSync(dir, {recursive: true, force: true}); }
});
function release(tag_name: string, prerelease = false): Release {
  return {tag_name, prerelease, draft: false, assets: [
    {name: `session-mesh-${tag_name}.tar.gz`, digest, size: 100},
    {name: 'mesh-ptyhost-linux-x86_64', digest, size: 100},
    {name: 'mesh-platform-linux-x86_64', digest, size: 100},
    {name: 'mesh-history-linux-x86_64', digest, size: 100},
  ]};
}

test('selects latest stable and latest nightly independent of API order', () => {
  const releases = [release('v0.1.9'), release('v0.2.0-nightly.20261124', true), release('v0.1.10'),
    release('v0.2.0-nightly.20261125', true), {...release('v1.0.0'), draft: true}];
  const selected = selectHistoricalReleases(releases);
  assert.equal(selected.stable.tag, 'v0.1.10');
  assert.equal(selected.nightly.tag, 'v0.2.0-nightly.20261125');
});

test('selects the newest numbered nightly of the newest date, numbers compared as numbers', () => {
  const nightlies = ['v0.2.0-nightly.20261125.10', 'v0.2.0-nightly.20261126', 'v0.2.0-nightly.20261126.2', 'v0.2.0-nightly.20261126.10',
    'v0.2.0-nightly.20261126.9', 'v0.2.0-nightly.20261126.02', 'v0.2.0-nightly.20261126.100'];
  const selected = selectHistoricalReleases([release('v0.1.9'), ...nightlies.map((tag) => release(tag, true))]);
  assert.equal(selected.nightly.tag, 'v0.2.0-nightly.20261126.10');
  assert.equal(selectHistoricalReleases([release('v0.1.9'), ...nightlies.slice(0, 3).map((tag) => release(tag, true))]).nightly.tag, 'v0.2.0-nightly.20261126.2');
});

test('does not silently fall back when the latest release has incomplete or unsafe artifacts', () => {
  const nightly = release('v0.2.0-nightly.20261125', true);
  const bad = release('v0.1.10'); bad.assets[1]!.digest = null;
  assert.throws(() => selectHistoricalReleases([release('v0.1.9'), bad, nightly]), /invalid digest/);
  bad.assets[1]!.digest = digest; bad.assets.push({...bad.assets[1]!});
  assert.throws(() => selectHistoricalReleases([bad, nightly]), /duplicate/);
  bad.assets.pop();
  const withoutHistory = release('v0.1.10'); withoutHistory.assets.pop();
  assert.throws(() => selectHistoricalReleases([withoutHistory, nightly]), /missing or duplicate mesh-history/);
  bad.assets[0]!.size = 200_000_001;
  assert.throws(() => selectHistoricalReleases([bad, nightly]), /invalid digest or size/);
});

test('requires published stable and nightly releases', () => {
  assert.throws(() => selectHistoricalReleases([release('v0.1.1')]), /both a stable release and a nightly/);
  assert.throws(() => selectHistoricalReleases([release('v0.2.0-nightly.20261125', true)]), /both a stable release and a nightly/);
});

test('download verification rejects changed or truncated artifacts', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mesh-historical-digest-'));
  try {
    const file = path.join(dir, 'artifact'); writeFileSync(file, 'release');
    const item = {name: 'artifact', size: 7, digest: `sha256:${createHash('sha256').update('release').digest('hex')}`};
    assert.doesNotThrow(() => verifyAsset(file, item));
    writeFileSync(file, 'changed');
    assert.throws(() => verifyAsset(file, item), /wrong digest/);
    writeFileSync(file, 'short');
    assert.throws(() => verifyAsset(file, item), /wrong size/);
  } finally { rmSync(dir, {recursive: true, force: true}); }
});

test('dynamic manifest confines paths and rejects invalid digests', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mesh-historical-manifest-'));
  const previous = process.env.MESH_HISTORICAL_DYNAMIC;
  const entry = (role:string, tag:string) => ({tag, archive:`${role}/session-mesh-${tag}.tar.gz`,
    host:`${role}/mesh-ptyhost-linux-x86_64`, platform:`${role}/mesh-platform-linux-x86_64`,
    archiveSha:'a'.repeat(64), hostSha:'b'.repeat(64), platformSha:'c'.repeat(64), history:`${role}/mesh-history-linux-x86_64`, historySha:'d'.repeat(64)});
  const manifest = {version:1, stable:entry('stable', 'v0.1.1'), nightly:entry('nightly', 'v0.2.0-nightly.20261125')};
  const write = () => writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
  try {
    process.env.MESH_HISTORICAL_DYNAMIC = '1'; write();
    assert.equal(historicalArtifacts(dir).stable.tag, 'v0.1.1');
    manifest.stable.host = '../outside'; write();
    assert.throws(() => historicalArtifacts(dir));
    manifest.stable.host = 'stable/mesh-ptyhost-linux-x86_64'; manifest.nightly.hostSha = 'bad'; write();
    assert.throws(() => historicalArtifacts(dir));
  } finally {
    if (previous === undefined) delete process.env.MESH_HISTORICAL_DYNAMIC;
    else process.env.MESH_HISTORICAL_DYNAMIC = previous;
    rmSync(dir, {recursive:true, force:true});
  }
});

test('migration preflight requires the installed history helper next to the host', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mesh-historical-candidate-'));
  const host = path.join(dir, 'mesh-ptyhost');
  const history = path.join(dir, 'mesh-history');
  try {
    assert.throws(() => candidateHistoryFor(host), /Build @install/);
    writeFileSync(history, '#!/bin/sh\n', {mode: 0o600});
    assert.throws(() => candidateHistoryFor(host), /Build @install/);
    rmSync(history);
    writeFileSync(history, '#!/bin/sh\n', {mode: 0o700});
    assert.equal(candidateHistoryFor(host), history);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});
