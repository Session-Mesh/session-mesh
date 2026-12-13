// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Stage an unlinked, static copy of the browser client for review. Keep this list narrow and
// explicit: these are the HTML runtime entry points, the built modules they load, and the public
// runtime dependency trees. No account-host connector or server code is published by this step.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const [rootArg, targetArg, sourceCommit] = process.argv.slice(2);
if (!rootArg || !targetArg || !sourceCommit || !/^[0-9a-f]{40,64}$/.test(sourceCommit)) {
  console.error('usage: site-app-stage.mjs <checkout> <site-stage> <source-commit>');
  process.exit(2);
}
const root = path.resolve(rootArg);
const target = path.resolve(targetArg);

const FILES = [
  'static/app.js', 'static/board.html', 'static/board-local.css', 'static/claude-config-notice.js',
  'static/backend-account-panel.css',
  'static/config-fallback.js', 'static/demo-catalog.js', 'static/demo-view.css',
  'static/demo-view.js', 'static/diff-view.js', 'static/flow-view.js',
  'static/flow.css', 'static/folder-state.js', 'static/history-state.js', 'static/i18n.js',
  'static/local-entry.js', 'static/mesh-frame-history.js',
  'static/pane-actions.js', 'static/project-catalog.js', 'static/projects.js',
  'static/session-activity.js', 'static/sessions-progress.js', 'static/shortcuts.js',
  'static/style.css', 'static/sw.js', 'static/terminal-links.js', 'static/themes.css',
  'static/themes.js', 'static/update-notice.js', 'static/work-view.js', 'static/workspace-spec.js',
];
const TREES = ['static/icons', 'static/i18n', 'static/vendor'];
const RUNTIME_EXTENSIONS = new Set(['.css', '.js', '.json', '.png', '.svg', '.ttf', '.txt', '.woff2']);
// Matches Static_policy.index_csp; the static host supplies no response headers.
const APP_INDEX_CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob:; media-src 'self' blob:; connect-src 'self'; frame-src 'self'; worker-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";
const publishRoot = path.join(target, 'app', 'preview');
const copied = new Set();

function addFile(relative, outputRelative = relative) {
  const source = path.join(root, relative);
  const info = fs.lstatSync(source);
  if (!info.isFile()) throw new Error(`site-app-stage: ${relative} is not a regular file`);
  const destination = path.join(target, outputRelative);
  fs.mkdirSync(path.dirname(destination), {recursive: true});
  fs.copyFileSync(source, destination);
  copied.add(outputRelative);
}

function addTree(relative) {
  const base = path.join(root, relative);
  for (const entry of fs.readdirSync(base, {withFileTypes: true}).sort((a, b) => a.name.localeCompare(b.name))) {
    const child = path.join(relative, entry.name);
    const full = path.join(root, child);
    const info = fs.lstatSync(full);
    if (info.isSymbolicLink()) throw new Error(`site-app-stage: ${child} is a symbolic link`);
    if (info.isDirectory()) addTree(child);
    else if (info.isFile() && RUNTIME_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) addFile(child);
  }
}

// The app page has no policy because the local server normally supplies it as an HTTP header. On
// the static host add the reviewed index policy used by the local server, before any other content.
const sourceIndexPath = path.join(root, 'static/index.html');
const sourceIndex = fs.readFileSync(sourceIndexPath);
const sourceText = sourceIndex.toString('utf8');
const charset = /<meta charset="utf-8">\s*/i.exec(sourceText);
if (!charset) throw new Error('site-app-stage: static/index.html has no UTF-8 charset meta');
const policyTag = Buffer.from(`<meta http-equiv="Content-Security-Policy" content="${APP_INDEX_CSP}">`, 'utf8');
const renderedIndex = Buffer.concat([
  Buffer.from(sourceText.slice(0, charset.index + charset[0].length), 'utf8'),
  policyTag,
  Buffer.from('\n', 'utf8'),
  Buffer.from(sourceText.slice(charset.index + charset[0].length), 'utf8'),
]);
const appIndex = path.join(publishRoot, 'index.html');
fs.mkdirSync(publishRoot, {recursive: true});
fs.writeFileSync(appIndex, renderedIndex);
copied.add(path.relative(target, appIndex));

for (const relative of FILES) addFile(relative);
addFile('static/manifest.webmanifest', 'manifest.webmanifest');
for (const relative of TREES) addTree(relative);
// The app's root icon is the existing site icon. Reuse it byte-for-byte so the SVG publication gate
// continues to accept only artwork already reviewed with the site.
const faviconSource = path.join(root, 'site/assets/favicon.svg');
const faviconDestination = path.join(target, 'favicon.svg');
fs.copyFileSync(faviconSource, faviconDestination);
copied.add('favicon.svg');

const notice = [
  'Static client artifact for review.',
  'This page is not linked from the showcase. Its account and server connection is not enabled on the static site.',
  'The manifest lists the source checkout commit and SHA-256 hashes of every staged client file except the manifest itself.',
  '',
].join('\n');
const noticePath = path.join(publishRoot, 'README.txt');
fs.writeFileSync(noticePath, notice);
copied.add(path.relative(target, noticePath));

const files = [...copied].sort().map((relative) => ({
  path: relative,
  sha256: crypto.createHash('sha256').update(fs.readFileSync(path.join(target, relative))).digest('hex'),
}));
fs.writeFileSync(path.join(publishRoot, 'manifest.json'), `${JSON.stringify({
  schema_version: 1,
  source_commit: sourceCommit,
  files,
}, null, 2)}\n`);
