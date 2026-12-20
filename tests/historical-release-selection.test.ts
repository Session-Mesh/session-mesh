// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {selectHistoricalReleases, type Release} from '../tools/historical-release-selection.ts';
import {latestPublishedRelease, parseReleaseChecksums, releaseChecksums, releaseTags, verifyAsset} from '../tools/fetch-historical-releases.ts';
import {candidateHistoryFor, historicalArtifacts} from './helpers/historical-artifacts.ts';

const digest = `sha256:${'a'.repeat(64)}`;
const releaseIndex = 'https://github.com/Session-Mesh/session-mesh/releases';
const releaseLink = (tag: string) => `href="/Session-Mesh/session-mesh/releases/tag/${tag}"`;

test('selects stable and numbered nightly tags without listing release metadata', () => {
  const refs = [
    `0000000000000000000000000000000000000001\trefs/tags/v0.9.9`,
    `0000000000000000000000000000000000000002\trefs/tags/v0.10.0`,
    `0000000000000000000000000000000000000003\trefs/tags/v0.11.0-nightly.20261210`,
    `0000000000000000000000000000000000000004\trefs/tags/v0.11.0-nightly.20261210.2`,
    `0000000000000000000000000000000000000005\trefs/tags/v0.11.0-nightly.20261209`,
  ].join('\n');
  assert.deepEqual(releaseTags(refs), {stable: ['v0.10.0', 'v0.9.9'], nightly: ['v0.11.0-nightly.20261210.2', 'v0.11.0-nightly.20261210', 'v0.11.0-nightly.20261209']});
  const parsed = parseReleaseChecksums('v0.10.0', `${'a'.repeat(64)}  mesh-ptyhost-linux-x86_64\n`);
  assert.equal(parsed.assets[0]?.digest, digest);
  assert.throws(() => parseReleaseChecksums('v0.10.0', `${'a'.repeat(64)}  mesh-ptyhost-linux-x86_64\ninvalid`), /invalid release checksums/);
  assert.throws(() => parseReleaseChecksums('v0.10.0', `${'a'.repeat(64)}  mesh-ptyhost-linux-x86_64\n${'b'.repeat(64)}  mesh-ptyhost-linux-x86_64`), /invalid release checksums/);
});

test('keeps retrying checksum 404s for a release confirmed in the public index', () => {
  let calls = 0, lookupCalls = 0;
  let waits = 0;
  const sums = `${'a'.repeat(64)}  mesh-ptyhost-linux-x86_64\n`;
  const result = releaseChecksums('v0.10.0', url => {
    if (url === releaseIndex) { lookupCalls++; return {status: 200, body: releaseLink('v0.10.0')}; }
    calls++;
    assert.match(url, /releases\/download\/v0\.10\.0\/SHA256SUMS$/);
    return calls < 8 ? {status: 404, body: ''} : {status: 200, body: sums};
  }, () => { waits++; });
  assert.equal(result.tag_name, 'v0.10.0');
  assert.equal(calls, 8);
  assert.equal(lookupCalls, 1);
  assert.equal(waits, 7);
});

test('fails closed after the retry window when a published release lacks checksums', () => {
  let waits = 0;
  let checksumCalls = 0;
  let lookupCalls = 0;
  assert.throws(() => releaseChecksums('v0.10.0', url => {
    if (url === releaseIndex) {
      lookupCalls++; return {status: 200, body: releaseLink('v0.10.0')};
    }
    checksumCalls++;
    return {status: 404, body: ''};
  }, () => { waits++; }), /published without SHA256SUMS/);
  assert.equal(checksumCalls, 19);
  assert.equal(lookupCalls, 1);
  assert.equal(waits, 18);

  let malformedCalls = 0, malformedWaits = 0;
  assert.throws(() => releaseChecksums('v0.10.0', () => {
    malformedCalls++;
    return {status: 200, body: 'invalid checksum file'};
  }, () => { malformedWaits++; }), /invalid release checksums/);
  assert.equal(malformedCalls, 1);
  assert.equal(malformedWaits, 0);
});

test('shares the retry budget across multiple unpublished tags before finding an older release', () => {
  let latestTagRequests = 0, olderTagRequests = 0, lookupCalls = 0, waits = 0;
  const sums = `${'a'.repeat(64)}  mesh-ptyhost-linux-x86_64\n`;
  const selected = latestPublishedRelease(['v0.10.0', 'v0.9.9', 'v0.9.8', 'v0.9.7'], url => {
    if (url === releaseIndex) { lookupCalls++; return {status: 200, body: releaseLink('v0.9.7')}; }
    if (url.includes('/v0.10.0/')) { latestTagRequests++; return {status: 404, body: ''}; }
    if (url.includes('/v0.9.7/')) return {status: 200, body: sums};
    olderTagRequests++;
    return {status: 404, body: ''};
  }, () => { waits++; });
  assert.equal(selected.tag_name, 'v0.9.7');
  assert.equal(latestTagRequests, 1);
  assert.equal(olderTagRequests, 2);
  assert.equal(lookupCalls, 3);
  assert.equal(waits, 0);
});

test('skips a tagged version absent from the published release index', () => {
  const sums = `${'a'.repeat(64)}  mesh-ptyhost-linux-x86_64\n`;
  const lookups: string[] = [];
  const selected = latestPublishedRelease(['v0.10.0', 'v0.9.9'], url => {
    if (url === releaseIndex) {
      lookups.push(url);
      return {status: 200, body: releaseLink('v0.9.9')};
    }
    if (url.includes('/releases/tag/')) throw new Error('HTML tag pages cannot distinguish releases');
    return url.includes('/v0.9.9/') ? {status: 200, body: sums} : {status: 404, body: ''};
  }, () => {});
  assert.equal(selected.tag_name, 'v0.9.9');
  assert.deepEqual(lookups, [releaseIndex]);
});

test('the release index identifies an unpublished tag without inspecting its tag page', () => {
  const urls: string[] = [];
  const result = releaseChecksums('v0.10.0', url => {
    urls.push(url);
    if (url === releaseIndex) return {status: 200, body: releaseLink('v0.9.9')};
    return {status: 404, body: ''};
  }, () => {}, 1);
  assert.equal(result, null);
  assert.equal(urls.at(-1), releaseIndex);
});

test('the release index rejects a published release without checksums', () => {
  assert.throws(() => releaseChecksums('v0.10.0', url => {
    if (url === releaseIndex) return {status: 200, body: releaseLink('v0.10.0')};
    return {status: 404, body: ''};
  }, () => {}, 1), /published without SHA256SUMS/);
});

test('the release index checks later pages before classifying a tag', () => {
  const request = (url: string) => url.endsWith('/SHA256SUMS') ? {status: 404, body: ''}
    : url === releaseIndex ? {status: 200, body: `${releaseLink('v0.9.9')} href="/Session-Mesh/session-mesh/releases?page=2"`}
      : {status: 200, body: releaseLink('v0.10.0')};
  assert.throws(() => releaseChecksums('v0.10.0', request, () => {}, 1), /published without SHA256SUMS/);
});

test('the release index fails closed on unexpected or unrecognized responses', () => {
  assert.throws(() => releaseChecksums('v0.10.0', url => url.endsWith('/SHA256SUMS')
    ? {status: 404, body: ''} : {status: 403, body: ''}, () => {}, 1), /release index returned HTTP 403/);
  assert.throws(() => releaseChecksums('v0.10.0', url => url.endsWith('/SHA256SUMS')
    ? {status: 404, body: ''} : {status: 200, body: '<html>unexpected</html>'}, () => {}, 1), /unrecognized release index/);
});

test('does not fall back when the newest published release has malformed checksums', () => {
  let olderRequests = 0;
  assert.throws(() => latestPublishedRelease(['v0.10.0', 'v0.9.9'], url => {
    if (url.includes('/v0.10.0/')) return {status: 200, body: 'invalid'};
    olderRequests++;
    return {status: 200, body: `${'a'.repeat(64)}  mesh-ptyhost-linux-x86_64\n`};
  }, () => {}), /invalid release checksums/);
  assert.equal(olderRequests, 0);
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
    manifest.nightly.host = 'nightly/mesh-ptyhost'; write();
    assert.throws(() => historicalArtifacts(dir));
    manifest.nightly.platform = 'nightly/mesh-platform';
    manifest.nightly.history = 'nightly/mesh-history'; write();
    assert.throws(() => historicalArtifacts(dir));
    manifest.nightly.platformSha = manifest.nightly.historySha = manifest.nightly.hostSha; write();
    assert.equal(historicalArtifacts(dir).nightly.history, 'nightly/mesh-history');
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

test('accepts a verified multicall runner alongside a standalone stable release', () => {
  const stable = release('v0.3.0');
  const nightly = release('v0.4.0-nightly.20261220', true);
  const runner = {name: 'mesh-runner-linux-x86_64', digest, size: 100};
  nightly.assets.splice(1, 3, runner);
  const selected = selectHistoricalReleases([stable, nightly]);
  assert.ok('host' in selected.stable);
  assert.deepEqual(selected.nightly, {tag: nightly.tag_name, archive: nightly.assets[0], runner});

  const older = release('v0.4.0-nightly.20261219', true);
  const choose = () => selectHistoricalReleases([stable, older, nightly]);
  for (const extra of stable.assets.slice(1)) {
    nightly.assets.push(extra);
    assert.throws(choose, /ambiguous/);
    nightly.assets.pop();
  }
  nightly.assets.push(runner);
  assert.throws(choose, /duplicate/);
  nightly.assets.pop();
  nightly.assets[1] = {...runner, digest: null};
  assert.throws(choose, /invalid digest/);
  nightly.assets[1] = {...runner, size: 0};
  assert.throws(choose, /invalid digest or size/);
});
