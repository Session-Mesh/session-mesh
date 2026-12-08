// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {chmodSync, mkdirSync, readFileSync, statSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {selectHistoricalReleases, type Release, type ReleaseAsset, type SelectedRelease} from './historical-release-selection.ts';

const repository = 'Session-Mesh/session-mesh';
const curl = ['--disable', '--fail', '--silent', '--show-error', '--location', '--proto', '=https', '--proto-redir', '=https', '--retry', '3'];

/** The API request never follows redirects; credentials travel on stdin, not argv. */
export function releasePage(page: number, token: string | undefined, run = (args: string[], input: string, env: NodeJS.ProcessEnv) =>
  execFileSync('curl', args, {encoding: 'utf8', input, env, stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 32_000_100})): unknown {
  if (!Number.isInteger(page) || page < 1 || page > 10) throw new Error('invalid release page number');
  if (token && !/^[\x21-\x7e]+$/.test(token)) throw new Error('invalid GitHub API token');
  const {MESH_GITHUB_API_TOKEN: _secret, ...env} = process.env;
  const args = ['--disable', '--fail', '--silent', '--show-error', '--proto', '=https', '--retry', '3',
    '--max-time', '60', '--max-filesize', '32000000', '--header', 'Accept: application/vnd.github+json',
    '--header', 'User-Agent: session-mesh-migration-test', ...(token ? ['--header', '@-'] : []),
    '--write-out', '\n%{http_code}', `https://api.github.com/repos/${repository}/releases?per_page=100&page=${page}`];
  let response: string;
  try { response = run(args, token ? `Authorization: Bearer ${token}\n` : '', env); }
  catch (error) {
    // curl --fail still writes its final status, but never include the response body or stderr.
    const failure = error as {status?: unknown; stdout?: unknown};
    const match = failure.status === 22 && typeof failure.stdout === 'string'
      ? /(?:^|\n)([45]\d{2})$/.exec(failure.stdout) : null;
    throw new Error(match ? `GitHub release API returned ${match[1]}` : 'GitHub release API request failed');
  }
  const split = response.lastIndexOf('\n');
  const status = response.slice(split + 1);
  if (split < 0 || !/^\d{3}$/.test(status) || status !== '200')
    throw new Error(`GitHub release API returned ${/^\d{3}$/.test(status) ? status : 'an invalid response'}`);
  try { return JSON.parse(response.slice(0, split)); }
  catch { throw new Error('GitHub release API returned invalid JSON'); }
}
export function verifyAsset(file: string, asset: ReleaseAsset): void {
  if (statSync(file).size !== asset.size) throw new Error(`wrong size for ${asset.name}`);
  const digest = createHash('sha256').update(readFileSync(file)).digest('hex');
  if (`sha256:${digest}` !== asset.digest) throw new Error(`wrong digest for ${asset.name}`);
}

export function fetchHistoricalReleases(target: string): void {
  if (!path.isAbsolute(target)) throw new Error('artifact directory must be absolute');
  // A fresh directory prevents an old or partial download from being reused.
  mkdirSync(target, {mode: 0o700});
  const releases: Release[] = [];
  let complete = false;
  for (let page = 1; page <= 10; page++) {
    const rows = releasePage(page, process.env.MESH_GITHUB_API_TOKEN);
    if (!Array.isArray(rows) || rows.length > 100) throw new Error('invalid release page');
    releases.push(...rows as Release[]);
    if (rows.length < 100) { complete = true; break; }
  }
  if (!complete) throw new Error('release listing exceeds page limit');
  const chosen = selectHistoricalReleases(releases);
  const fetchOne = (role: 'stable' | 'nightly', release: SelectedRelease) => {
    const dir = path.join(target, role); mkdirSync(dir, {mode: 0o700});
    for (const item of [release.archive, release.host, release.platform, release.history]) {
      const file = path.join(dir, item.name);
      const {MESH_GITHUB_API_TOKEN: _secret, ...env} = process.env;
      execFileSync('curl', [...curl, '--max-time', '180', '--max-filesize', String(item.size), '--output', file,
        `https://github.com/${repository}/releases/download/${release.tag}/${item.name}`], {stdio: 'pipe', env});
      verifyAsset(file, item);
    }
    chmodSync(path.join(dir, release.host.name), 0o700);
    chmodSync(path.join(dir, release.platform.name), 0o700);
    chmodSync(path.join(dir, release.history.name), 0o700);
    return {tag: release.tag,
      archive: `${role}/${release.archive.name}`, archiveSha: release.archive.digest!.slice(7),
      host: `${role}/${release.host.name}`, hostSha: release.host.digest!.slice(7),
      platform: `${role}/${release.platform.name}`, platformSha: release.platform.digest!.slice(7),
      history: `${role}/${release.history.name}`, historySha: release.history.digest!.slice(7)};
  };
  const manifest = {version: 1, stable: fetchOne('stable', chosen.stable), nightly: fetchOne('nightly', chosen.nightly)};
  writeFileSync(path.join(target, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, {mode: 0o600, flag: 'wx'});
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  if (process.argv.length !== 3) throw new Error('usage: fetch-historical-releases.ts ABSOLUTE_NEW_DIRECTORY');
  fetchHistoricalReleases(process.argv[2]!);
}
