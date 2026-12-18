// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The Content Security Policy gate of .github/scripts/site-stage.sh and of the publish job of
// .github/workflows/site-preview.yml:
//   node site-csp-check.mjs <reference index.html> <staged-directory> <reference site/ directory>
// A strict positional whitelist; no HTML or SVG is parsed or scanned, so no parser quirk, encoding or
// naming trick can be used against it.
//   - The reference (the home page and the site/ directory it belongs to) is always the one of the
//     checkout of main in a preview, never the pull request's own copy, so a pull request cannot
//     weaken the policy that it is checked against. (site.yml, which runs after a merge, passes its
//     own site/.)
//   - Every .html page of the staged site must START, byte for byte, with the prefix of the reference
//     home page up to and including its Content-Security-Policy meta tag (doctype, <html>, <head>,
//     charset meta, policy meta). The policy is therefore the first thing a browser parses, and
//     governs everything after the prefix, which may be anything. The prefix itself must be plain
//     ASCII with no control character other than tab, CR and LF.
//   - The app is a separate, revision-labelled artifact: its entries start with the exact app
//     CSP derived from the reviewed static index, and its manifest checks the staged files against
//     declared SHA-256 hashes. Unlisted app files and paths outside its narrow scope are refused.
//   - An SVG, XML or XHTML file can be opened by a browser as a document with no policy, and its
//     content cannot be vetted reliably, so it is accepted only if it is byte-identical to the file at
//     the same path of the reference site/. A new or changed one is refused.
//   - No symbolic link (file or directory), no other file type than ALLOWED, no NUL byte in a page.
//   - Size caps, all decided from lstat before any file is read: at most MAX_FILES entries, no file above
//     MAX_FILE_BYTES, no more than MAX_TOTAL_BYTES in all. GitHub Pages allows 1 GB per site and 100 MB per
//     file; the caps are far below, so an oversized tree is refused here, never read into memory.
// It is conservative on purpose: a false refusal is acceptable, a bypass is not.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const ALLOWED = new Set(['html', 'css', 'js', 'json', 'txt', 'png', 'jpg', 'jpeg', 'webp', 'gif', 'ico', 'woff2', 'webmanifest']);
// File types a browser can run as a document with no policy: accepted only unchanged from the reference.
const UNCHANGED_ONLY = new Set(['svg', 'xml', 'xhtml']);
// GitHub Pages limits: 1 GB per site, 100 MB per file. These are deliberately conservative.
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_BYTES = 100 * 1024 * 1024;
const MAX_FILES = 5000;
const POLICY_TAG = '<meta http-equiv="Content-Security-Policy"';
const APP_INDEX_CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob:; media-src 'self' blob:; connect-src 'self'; frame-src 'self'; worker-src 'none'; object-src 'none'; base-uri 'none'; form-action 'self'";
// The static site may add these two entries without changing the policy used by the preview.
const APP_PAGES = new Set(['app/preview/index.html', 'app/index.html', 'app/callback.html']);
const CONNECTED_PAGES = new Set(['app/index.html', 'app/callback.html']);
const approvedIssuer = process.env.MESH_SITE_APPROVED_ACCOUNT_ISSUER ?? '';
const approvedRunnerV1 = process.env.MESH_SITE_APPROVED_RUNNER_V1 === '1';
const approvedProfile = process.env.MESH_SITE_APPROVED_RUNNER_PROFILE ?? '';
if (approvedProfile && (!approvedRunnerV1 || approvedProfile !== 'managed-v1')) {
  throw new Error('site-csp-check: unknown or disabled runner profile approval');
}
const siteUrl = process.env.SITE_URL ?? '';
// Keep this host-source check aligned with site-app-stage.ts.
const CSP_HTTPS_ORIGIN = /^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)*(?::[0-9]+)?$/;
function canonicalHttpsOrigin(value) {
  try {
    const url = new URL(value);
    return CSP_HTTPS_ORIGIN.test(value) && url.protocol === 'https:' && url.origin === value
      && !url.username && !url.password;
  } catch { return false; }
}
function canonicalHttpsBase(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.href === value && url.pathname.endsWith('/')
      && !url.username && !url.password && !url.search && !url.hash;
  } catch { return false; }
}
if (approvedIssuer && (!canonicalHttpsOrigin(approvedIssuer) || !canonicalHttpsBase(siteUrl))) {
  console.error('site-stage: Account verification requires a canonical HTTPS issuer and site URL');
  process.exit(1);
}

// The bytes of the home page up to the end of its policy meta tag.
function policyPrefix(home) {
  const text = home.toString('latin1');
  const start = text.indexOf(POLICY_TAG);
  if (start < 0 || text.indexOf(POLICY_TAG, start + 1) >= 0) return null;
  const end = text.indexOf('>', start);
  if (end < 0) return null;
  const prefix = text.slice(0, end + 1);
  if (/<script/i.test(prefix) || /[^\t\r\n\x20-\x7e]/.test(prefix)) return null;
  return Buffer.from(prefix, 'latin1');
}

// Every entry under dir, as [absolute path, lstat], not following links. Stops with a refusal as soon
// as there are more than MAX_FILES entries, so a huge tree is not even listed in full.
function* entries(dir, counter = {n: 0}) {
  for (const entry of fs.readdirSync(dir).sort()) {
    const full = path.join(dir, entry);
    const info = fs.lstatSync(full);
    if (++counter.n > MAX_FILES) {
      console.error(`site-stage: more than ${MAX_FILES} files and directories: a site that large cannot be previewed`);
      process.exit(1);
    }
    yield [full, info];
    if (info.isDirectory()) yield* entries(full, counter);
  }
}

function pageProblem(content, prefix) {
  if (content.includes(0)) return 'holds a NUL byte';
  if (content.length < prefix.length || !content.subarray(0, prefix.length).equals(prefix)) {
    return 'does not start with the head of site/index.html up to its Content-Security-Policy meta tag';
  }
  return null;
}

function appPolicyPrefix(referenceSite, relative) {
  try {
    const source = fs.readFileSync(path.join(path.dirname(referenceSite), 'static', 'index.html')).toString('latin1');
    if (/<meta http-equiv="Content-Security-Policy"/i.test(source)) return policyPrefix(Buffer.from(source, 'latin1'));
    const charset = /<meta charset="utf-8">\s*/i.exec(source);
    if (!charset) return null;
    const csp = approvedIssuer && CONNECTED_PAGES.has(relative)
      ? APP_INDEX_CSP.replace("connect-src 'self';", `connect-src 'self' ${approvedIssuer};`)
      : APP_INDEX_CSP;
    const prefix = source.slice(0, charset.index + charset[0].length)
      + `<meta http-equiv="Content-Security-Policy" content="${csp}">`;
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\xff]/.test(prefix)) return null;
    return Buffer.from(prefix, 'latin1');
  } catch {
    return null;
  }
}

function appManifestProblem(target, listing) {
  const manifestPath = path.join(target, 'app', 'preview', 'manifest.json');
  let manifest;
  try {
    const info = fs.lstatSync(manifestPath);
    if (!info.isFile() || info.isSymbolicLink()) return 'manifest is not a regular file';
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch {
    return 'manifest is missing or invalid JSON';
  }
  if (!manifest || manifest.schema_version !== 1 || !/^[0-9a-f]{40,64}$/.test(manifest.source_commit) || !Array.isArray(manifest.files)) {
    return 'manifest has an invalid schema or source commit';
  }
  if (/^[0-9a-f]{40,64}$/.test(process.env.GITHUB_SHA ?? '') && manifest.source_commit !== process.env.GITHUB_SHA) {
    return 'manifest source commit does not match the workflow revision';
  }
  const declared = new Set();
  for (const entry of manifest.files) {
    if (!entry || typeof entry.path !== 'string' || typeof entry.sha256 !== 'string'
      || !/^[0-9a-f]{64}$/.test(entry.sha256) || entry.path.includes('\\')
      || path.posix.normalize(entry.path) !== entry.path || entry.path.startsWith('/')
      || entry.path.split('/').some((part) => part === '.' || part === '..')
      || !(entry.path.startsWith('app/preview/') || APP_PAGES.has(entry.path)
        || entry.path.startsWith('static/') || entry.path === 'assets/favicon.svg')) {
      return 'manifest contains an invalid path or hash';
    }
    if (declared.has(entry.path)) return `manifest contains duplicate path ${entry.path}`;
    declared.add(entry.path);
    const full = path.join(target, ...entry.path.split('/'));
    let info;
    try { info = fs.lstatSync(full); } catch { return `manifest path is missing: ${entry.path}`; }
    if (!info.isFile() || info.isSymbolicLink()) return `manifest path is not a regular file: ${entry.path}`;
    const hash = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
    if (hash !== entry.sha256) return `manifest hash does not match: ${entry.path}`;
  }
  for (const page of APP_PAGES) if (!declared.has(page)) return `manifest does not include ${page}`;
  const configRelative = 'static/public-account-config.js';
  if (approvedIssuer) {
    if (!declared.has(configRelative)) return 'manifest does not include the approved Account configuration';
    const expected = `window.MESH_PUBLIC_ACCOUNT_AUTH_CONFIG = Object.freeze(${JSON.stringify({
      enabled: true, issuer: approvedIssuer, clientId: 'mesh-web',
      redirectUri: new URL('app/callback.html', siteUrl).href,
    })});\n`;
    if (fs.readFileSync(path.join(target, configRelative), 'utf8') !== expected) {
      return 'Account configuration differs from the independently approved issuer or callback';
    }
  } else if (declared.has(configRelative)) return 'Account configuration has no independently approved issuer';
  const runnerConfig = 'static/public-runner-config.js';
  const runnerProvider = 'static/public-runner-provider.js';
  if (approvedRunnerV1) {
    if (!approvedIssuer) return 'runner v1 requires an approved Account issuer';
    // Derive the entire expected file from approval inputs alone.
    const expectedSettings = approvedProfile === 'managed-v1' ? JSON.stringify({
      enabled: true, browserRenewalV1: true, stun: 'stun:' + new URL(approvedIssuer).hostname + ':3478',
      runnerAttachmentV1: true,
    }) : '{enabled:true}';
    if (!declared.has(runnerConfig) || !declared.has(runnerProvider) ||
        fs.readFileSync(path.join(target, runnerConfig), 'utf8') !==
          'window.MESH_PUBLIC_RUNNER_V1_CONFIG = Object.freeze(' + expectedSettings + ');\n')
      return 'runner v1 has no independently approved configuration';
  } else if (declared.has(runnerConfig) || declared.has(runnerProvider)) {
    return 'unapproved runner v1 configuration is staged';
  }
  for (const page of APP_PAGES) {
    const source = fs.readFileSync(path.join(target, page), 'utf8');
    const tag = '<script src="../static/public-account-config.js"></script>';
    const count = source.split(tag).length - 1;
    if (approvedIssuer && CONNECTED_PAGES.has(page)) {
      const bootstrap = source.indexOf('public-account-callback-bootstrap.js');
      if (count !== 1 || source.indexOf('preview-paths.js') < 0
        || source.indexOf(tag) > source.indexOf('preview-paths.js')
        || (page === 'app/callback.html' && (bootstrap < 0 || source.indexOf(tag) < bootstrap))) {
        return `Account configuration is not loaded in the approved order: ${page}`;
      }
    } else if (source.includes('public-account-config.js')) {
      return `unapproved Account configuration is loaded: ${page}`;
    }
    const marker = '<meta name="mesh-public-runner-app" content="v1">';
    const runnerTag = '<script src="../static/public-runner-provider.js"></script>';
    const runnerConfigTag = '<script src="../static/public-runner-config.js"></script>';
    if (approvedRunnerV1 && CONNECTED_PAGES.has(page)) {
      if (source.split(marker).length !== 2 || source.split(runnerTag).length !== 2 ||
          source.split(runnerConfigTag).length !== 2 ||
          source.indexOf(runnerConfigTag) > source.indexOf(runnerTag) ||
          source.indexOf(runnerTag) > source.indexOf('preview-paths.js'))
        return `runner v1 entry is not loaded in the approved order: ${page}`;
    } else if (source.includes(marker) || source.includes(runnerTag) || source.includes(runnerConfigTag)) {
      return `unapproved runner v1 entry is loaded: ${page}`;
    }
  }
  for (const [full, info] of listing) {
    const relative = path.relative(target, full).split(path.sep).join('/');
    if (info.isFile() && ((relative.startsWith('app/') && relative !== 'app/preview/manifest.json') || relative.startsWith('static/')) && !declared.has(relative)) {
      return `manifest omits app artifact file: ${relative}`;
    }
  }
  return null;
}

function unchangedProblem(full, size, referenceFile) {
  let info;
  try {
    info = fs.lstatSync(referenceFile);
  } catch {
    return 'is not in main: a new SVG, XML or XHTML file cannot be previewed';
  }
  if (!info.isFile() || info.size !== size || !fs.readFileSync(full).equals(fs.readFileSync(referenceFile))) {
    return 'differs from the file of main: a changed SVG, XML or XHTML file cannot be previewed';
  }
  return null;
}

function fileProblem(full, info, target, prefix, referenceSite) {
  if (info.isSymbolicLink()) return 'is a symbolic link';
  if (info.isDirectory()) return null;
  if (!info.isFile()) return 'is not a regular file';
  const ext = path.extname(full).slice(1).toLowerCase();
  if (info.size > MAX_FILE_BYTES) return `is ${info.size} bytes, above the limit of ${MAX_FILE_BYTES} bytes per file`;
  if (UNCHANGED_ONLY.has(ext)) return unchangedProblem(full, info.size, path.join(referenceSite, path.relative(target, full)));
  if (!ALLOWED.has(ext)) return `has a file type that is not allowed (${ext ? `.${ext}` : 'no extension'})`;
  if (ext !== 'html') return null;
  const relative = path.relative(target, full).split(path.sep).join('/');
  const expectedPrefix = APP_PAGES.has(relative) ? appPolicyPrefix(referenceSite, relative) : prefix;
  return expectedPrefix ? pageProblem(fs.readFileSync(full), expectedPrefix) : 'has no safe reference Content-Security-Policy prefix';
}

const [homePage, target, referenceSite] = process.argv.slice(2);
if (!homePage || !target || !referenceSite) {
  console.error('usage: site-csp-check.mjs <reference index.html> <staged-directory> <reference site/ directory>');
  process.exit(2);
}
const prefix = policyPrefix(fs.readFileSync(homePage));
if (prefix === null) {
  console.error('site-stage: site/index.html has no single Content-Security-Policy meta tag of the expected form');
  process.exit(1);
}
// First pass, lstat only: the count and total caps are decided before any content is read.
const listing = [...entries(target)];
const totalBytes = listing.reduce((sum, [, info]) => sum + (info.isFile() ? info.size : 0), 0);
if (totalBytes > MAX_TOTAL_BYTES) {
  console.error(`site-stage: the site is ${totalBytes} bytes, above the limit of ${MAX_TOTAL_BYTES} bytes in all`);
  process.exit(1);
}
let failed = false;
if (listing.some(([full]) => path.relative(target, full).split(path.sep).join('/').startsWith('app/'))) {
  const problem = appManifestProblem(target, listing);
  if (problem) {
    console.error(`site-stage: app/preview ${problem}`);
    failed = true;
  }
}
for (const [full, info] of listing) {
  const problem = fileProblem(full, info, target, prefix, referenceSite);
  if (problem) {
    console.error(`site-stage: ${path.relative(target, full)} ${problem}`);
    failed = true;
  }
}
process.exit(failed ? 1 : 0);
