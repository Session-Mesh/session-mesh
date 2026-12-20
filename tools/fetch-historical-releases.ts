// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {chmodSync, linkSync, mkdirSync, readFileSync, statSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {selectHistoricalReleases, type Release, type ReleaseAsset, type SelectedRelease} from './historical-release-selection.ts';

const repository = 'Session-Mesh/session-mesh';
const curl = ['--disable', '--fail', '--silent', '--show-error', '--location', '--proto', '=https', '--proto-redir', '=https', '--retry', '3'];
const maxAssetSize = 200_000_000;
const releaseChecksumAttempts = 19;
const releaseChecksumDelaySeconds = 20;
const maxOlderReleaseProbes = 10;
const maxReleaseIndexPages = 20;

/** Git's public tag listing avoids the shared unauthenticated REST API quota. */
export function releaseTags(raw: string): {stable: string[]; nightly: string[]} {
  const tags = new Set<string>();
  for (const line of raw.split(/\r?\n/)) {
    const match = /^[0-9a-f]{40,64}\s+refs\/tags\/(v\S+)$/.exec(line);
    if (match) tags.add(match[1]!);
  }
  const stable = [...tags].filter(tag => /^v\d+\.\d+\.\d+$/.test(tag) && tag.slice(1).split('.').every(part => Number.isSafeInteger(Number(part)))).sort((a, b) => {
    const av = a.slice(1).split('.').map(Number), bv = b.slice(1).split('.').map(Number);
    return (bv[0]! - av[0]!) || (bv[1]! - av[1]!) || (bv[2]! - av[2]!);
  });
  const nightly = [...tags].filter(tag => /^v\d+\.\d+\.\d+-nightly\.\d{8}(?:\.[2-9]|\.[1-9]\d)?$/.test(tag) &&
    tag.match(/^v(\d+)\.(\d+)\.(\d+)-nightly\.(\d{8})(?:\.(\d+))?$/)!.slice(1).filter(Boolean).every(part => Number.isSafeInteger(Number(part)))).sort((a, b) => {
    const av = a.match(/^v(\d+)\.(\d+)\.(\d+)-nightly\.(\d{8})(?:\.(\d+))?$/)!;
    const bv = b.match(/^v(\d+)\.(\d+)\.(\d+)-nightly\.(\d{8})(?:\.(\d+))?$/)!;
    return (bv[4]! > av[4]! ? 1 : bv[4]! < av[4]! ? -1 : 0) || (Number(bv[5] ?? 1) - Number(av[5] ?? 1)) ||
      (Number(bv[1]) - Number(av[1])) || (Number(bv[2]) - Number(av[2])) || (Number(bv[3]) - Number(av[3]));
  });
  if (!stable[0] || !nightly[0]) throw new Error('both a stable release and a nightly are required');
  return {stable, nightly};
}

export function parseReleaseChecksums(tag: string, raw: string): Release {
  if (!/^v\d+\.\d+\.\d+(?:-nightly\.\d{8}(?:\.[2-9]|\.[1-9]\d)?)?$/.test(tag)) throw new Error('invalid release tag');
  const assets: ReleaseAsset[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line) continue;
    const match = /^([0-9a-f]{64})  ([A-Za-z0-9._-]+)$/.exec(line);
    if (!match || assets.some(item => item.name === match[2])) throw new Error('invalid release checksums');
    assets.push({name: match[2]!, digest: `sha256:${match[1]}`});
  }
  return {tag_name: tag, draft: false, prerelease: tag.includes('-nightly.'), assets};
}

type TextResponse = {status: number; body: string};
type TextRequest = (url: string, timeoutSeconds?: number) => TextResponse;
const releaseText: TextRequest = (url, timeoutSeconds = 10) => {
  const raw = execFileSync('curl', [...curl.filter(flag => flag !== '--fail'), '--max-time', String(timeoutSeconds), '--max-filesize', '32000000',
    '--write-out', '\n%{http_code}', url], {encoding: 'utf8', maxBuffer: 32_000_100});
  const split = raw.lastIndexOf('\n');
  const status = Number(raw.slice(split + 1));
  if (split < 0 || !Number.isInteger(status) || status < 100 || status > 599) throw new Error('invalid GitHub response');
  return {status, body: raw.slice(0, split)};
};

/** Wait for assets to finish uploading; a still-unpublished tag can safely fall back to an older release. */
export function releaseChecksums(tag: string, request = releaseText, wait: () => void = () => {
  execFileSync('sleep', [String(releaseChecksumDelaySeconds)]);
}, attempts = releaseChecksumAttempts): Release | null {
  const checksumsUrl = `https://github.com/${repository}/releases/download/${tag}/SHA256SUMS`;
  // The tag page exists before a Release does. GitHub's public Releases index
  // lists published releases only and avoids the shared unauthenticated API quota.
  const releaseIndex = `https://github.com/${repository}/releases`;
  const first = request(checksumsUrl, 5);
  if (first.status === 200) return parseReleaseChecksums(tag, first.body);
  if (first.status !== 404) throw new Error(`release ${tag}: checksum request returned HTTP ${first.status}`);
  const linkPrefix = `href="/${repository}/releases/tag/`;
  let published = false;
  for (let pageNumber = 1; pageNumber <= maxReleaseIndexPages; pageNumber++) {
    const page = request(pageNumber === 1 ? releaseIndex : `${releaseIndex}?page=${pageNumber}`, 5);
    if (page.status !== 200) throw new Error(`release ${tag}: release index returned HTTP ${page.status}`);
    if (!page.body.includes(linkPrefix)) throw new Error(`release ${tag}: unrecognized release index`);
    if (page.body.includes(`${linkPrefix}${tag}"`)) { published = true; break; }
    const next = `href="/${repository}/releases?page=${pageNumber + 1}"`;
    if (!page.body.includes(next)) return null;
  }
  if (!published) throw new Error(`release ${tag}: release index pagination limit exceeded`);
  for (let attempt = 2; attempt <= attempts; attempt++) {
    wait();
    const checksums = request(checksumsUrl, 5);
    if (checksums.status === 200) return parseReleaseChecksums(tag, checksums.body);
    if (checksums.status !== 404) throw new Error(`release ${tag}: checksum request returned HTTP ${checksums.status}`);
  }
  throw new Error(`release ${tag} is published without SHA256SUMS`);
}

export function latestPublishedRelease(tags: readonly string[], request = releaseText, wait?: () => void): Release {
  for (const [index, tag] of tags.slice(0, maxOlderReleaseProbes + 1).entries()) {
    // Spend the class's retry budget only on its newest tag. Older tags are checked once each,
    // without another wait loop, so orphan tags cannot multiply the ten-minute delay.
    const release = releaseChecksums(tag, request, wait, index === 0 ? releaseChecksumAttempts : 1);
    if (release) return release;
  }
  throw new Error('no published release with checksums was found');
}
export function verifyAsset(file: string, asset: ReleaseAsset): void {
  const size = statSync(file).size;
  if (size <= 0 || size > maxAssetSize || (asset.size !== undefined && size !== asset.size)) throw new Error(`wrong size for ${asset.name}`);
  const digest = createHash('sha256').update(readFileSync(file)).digest('hex');
  if (`sha256:${digest}` !== asset.digest) throw new Error(`wrong digest for ${asset.name}`);
}

export function fetchHistoricalReleases(target: string): void {
  if (!path.isAbsolute(target)) throw new Error('artifact directory must be absolute');
  // A fresh directory prevents an old or partial download from being reused.
  mkdirSync(target, {mode: 0o700});
  const refs = execFileSync('git', ['ls-remote', '--tags', '--refs', `https://github.com/${repository}.git`],
    {encoding: 'utf8', maxBuffer: 32_000_000, env: {...process.env, GIT_TERMINAL_PROMPT: '0'}});
  const tags = releaseTags(refs);
  const releases = [latestPublishedRelease(tags.stable), latestPublishedRelease(tags.nightly)];
  const chosen = selectHistoricalReleases(releases);
  const fetchOne = (role: 'stable' | 'nightly', release: SelectedRelease) => {
    const dir = path.join(target, role); mkdirSync(dir, {mode: 0o700});
    const binaries = 'runner' in release ? [release.runner] : [release.host, release.platform, release.history];
    for (const item of [release.archive, ...binaries]) {
      const file = path.join(dir, item.name);
      execFileSync('curl', [...curl, '--max-time', '180', '--max-filesize', String(item.size ?? maxAssetSize), '--output', file,
        `https://github.com/${repository}/releases/download/${release.tag}/${item.name}`], {stdio: 'pipe'});
      verifyAsset(file, item);
    }
    for (const binary of binaries) chmodSync(path.join(dir, binary.name), 0o700);
    // The multicall runner dispatches on argv[0]. Link only after verification.
    const executable = (key: 'host' | 'platform' | 'history', alias: string) => {
      if ('runner' in release) {
        linkSync(path.join(dir, release.runner.name), path.join(dir, alias));
        return {file: `${role}/${alias}`, sha: release.runner.digest!.slice(7)};
      }
      return {file: `${role}/${release[key].name}`, sha: release[key].digest!.slice(7)};
    };
    const host = executable('host', 'mesh-ptyhost');
    const platform = executable('platform', 'mesh-platform');
    const history = executable('history', 'mesh-history');
    return {tag: release.tag,
      archive: `${role}/${release.archive.name}`, archiveSha: release.archive.digest!.slice(7),
      host: host.file, hostSha: host.sha, platform: platform.file, platformSha: platform.sha,
      history: history.file, historySha: history.sha};
  };
  const manifest = {version: 1, stable: fetchOne('stable', chosen.stable), nightly: fetchOne('nightly', chosen.nightly)};
  writeFileSync(path.join(target, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, {mode: 0o600, flag: 'wx'});
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  if (process.argv.length !== 3) throw new Error('usage: fetch-historical-releases.ts ABSOLUTE_NEW_DIRECTORY');
  fetchHistoricalReleases(process.argv[2]!);
}
