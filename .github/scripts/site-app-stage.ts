// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Stage a static copy of the browser client for review. Keep this list narrow and explicit: these
// are the HTML runtime entry points, the built modules they load, and public runtime dependencies.
// The optional public Account setting contains only the approved issuer and callback URL.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const [rootArg, targetArg, sourceCommit]: string[] = process.argv.slice(2);
if (!rootArg || !targetArg || !sourceCommit || !/^[0-9a-f]{40,64}$/.test(sourceCommit)) {
  console.error('usage: site-app-stage.ts <checkout> <site-stage> <source-commit>');
  process.exit(2);
}
const root = path.resolve(rootArg);
const target = path.resolve(targetArg);

const FILES: string[] = [
  'static/app.js', 'static/claude-config-notice.js',
  'static/backend-account-panel.css',
  'static/config-fallback.js', 'static/demo-catalog.js', 'static/demo-view.css',
  'static/demo-view.js', 'static/diff-view.js', 'static/flow-view.js',
  'static/flow.css', 'static/folder-state.js', 'static/history-state.js', 'static/i18n.js',
  'static/local-entry.js', 'static/mesh-frame-history.js',
  'static/pane-actions.js', 'static/project-catalog.js', 'static/projects.js',
  'static/session-activity.js', 'static/session-ui-links.js', 'static/sessions-progress.js', 'static/shortcuts.js',
  'static/style.css', 'static/terminal-links.js', 'static/themes.css',
  'static/themes.js', 'static/update-notice.js', 'static/work-view.js', 'static/workspace-spec.js',
  'static/vendor/addon-fit.min.js', 'static/vendor/xterm.css', 'static/vendor/xterm.min.js',
  'static/vendor/fonts/Excalifont-Regular.woff2',
];
const TREES: string[] = ['static/icons', 'static/i18n'];
// Matches Static_policy.index_csp except worker-src is closed and frame-ancestors omitted for a meta tag. The app bundle
// also has its root-scoped service worker registration removed below.
const APP_INDEX_CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob:; media-src 'self' blob:; connect-src 'self'; frame-src 'self'; worker-src 'none'; object-src 'none'; base-uri 'none'; form-action 'self'";
const accountIssuer = process.env.MESH_SITE_ACCOUNT_ISSUER ?? '';
const runnerV1 = process.env.MESH_SITE_RUNNER_V1 === '1';
const runnerProfile = process.env.MESH_SITE_RUNNER_PROFILE ?? '';
if (runnerProfile && (!runnerV1 || runnerProfile !== 'managed-v1')) {
  throw new Error('site-app-stage: unknown or disabled runner profile');
}
const siteUrl = process.env.SITE_URL ?? '';
// A URL origin can contain quotes or semicolons, which are not CSP host-source characters.
const CSP_HTTPS_ORIGIN = /^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)*(?::[0-9]+)?$/;
function canonicalHttpsOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    return CSP_HTTPS_ORIGIN.test(value) && url.protocol === 'https:' && url.origin === value
      && !url.username && !url.password;
  } catch { return false; }
}
function canonicalHttpsBase(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.href === value && url.pathname.endsWith('/')
      && !url.username && !url.password && !url.search && !url.hash;
  } catch { return false; }
}
if (accountIssuer && (!canonicalHttpsOrigin(accountIssuer) || !canonicalHttpsBase(siteUrl))) {
  throw new Error('site-app-stage: Account publication requires a canonical HTTPS issuer and site URL');
}
if (runnerV1 && !accountIssuer) throw new Error('site-app-stage: runner v1 requires the approved Account issuer');
const publishRoot = path.join(target, 'app', 'preview');
const copied = new Set<string>();

function addFile(relative: string, outputRelative = relative, transform?: (bytes: Buffer) => Buffer): void {
  const source = path.join(root, relative);
  const info = fs.lstatSync(source);
  if (!info.isFile()) throw new Error(`site-app-stage: ${relative} is not a regular file`);
  const destination = path.join(target, outputRelative);
  fs.mkdirSync(path.dirname(destination), {recursive: true});
  const bytes = fs.readFileSync(source);
  fs.writeFileSync(destination, transform ? transform(bytes) : bytes);
  copied.add(outputRelative);
}

function addTree(relative: string): void {
  const base = path.join(root, relative);
  for (const entry of fs.readdirSync(base, {withFileTypes: true}).sort((a, b) => a.name.localeCompare(b.name))) {
    const child = path.join(relative, entry.name);
    const full = path.join(root, child);
    const info = fs.lstatSync(full);
    if (info.isSymbolicLink()) throw new Error(`site-app-stage: ${child} is a symbolic link`);
    if (info.isDirectory()) addTree(child);
    else if (info.isFile() && ['.js', '.json', '.png'].includes(path.extname(entry.name).toLowerCase())) addFile(child);
  }
}

// The app page has no policy because the local server normally supplies it as an HTTP header. On
// the static host add the reviewed index policy used by the local server, before any other content.
const sourceIndexPath = path.join(root, 'static/index.html');
const sourceIndex = fs.readFileSync(sourceIndexPath);
const accountEntry = '<script type="module" src="/static/public-account-entry.js"></script>';
const accountEntryCount = sourceIndex.toString('utf8').split(accountEntry).length - 1;
if (accountEntryCount > 1) throw new Error('site-app-stage: duplicate public Account entry');
if (accountIssuer && accountEntryCount !== 1) throw new Error('site-app-stage: Account entry is missing');
if (accountEntryCount === 1) {
  FILES.push('static/public-account-entry.js', 'static/public-account-callback-bootstrap.js');
}
if (runnerV1) FILES.push('static/public-runner-provider.js');
const manifestLink = '<link rel="manifest" href="/manifest.webmanifest">';
const faviconLink = '<link rel="icon" href="/favicon.svg">';
const sourceText = sourceIndex.toString('utf8');
if (sourceText.split(manifestLink).length !== 2) throw new Error('site-app-stage: expected one app manifest link');
if (sourceText.split(faviconLink).length !== 2) throw new Error('site-app-stage: expected one root icon link');
const rootStaticReference = '"/static/';
if (sourceText.split(rootStaticReference).length < 2) throw new Error('site-app-stage: expected root-relative app asset references');
const charset = /<meta charset="utf-8">\s*/i.exec(sourceText);
if (!charset) throw new Error('site-app-stage: static/index.html has no UTF-8 charset meta');
for (const [page, parent] of [
  ['app/preview/index.html', '../../'],
  ['app/index.html', '../'],
  ['app/callback.html', '../'],
] as const) {
  const connected = Boolean(accountIssuer) && page !== 'app/preview/index.html';
  const csp = connected
    ? APP_INDEX_CSP.replace("connect-src 'self';", `connect-src 'self' ${accountIssuer};`)
    : APP_INDEX_CSP;
  const policyTag = Buffer.from(`<meta http-equiv="Content-Security-Policy" content="${csp}">`, 'utf8');
  const rewritten = sourceText
    .replaceAll('__CLIENT_VERSION__', sourceCommit.slice(0, 12))
    .replace(manifestLink, runnerProfile === 'managed-v1' && page === 'app/index.html'
      ? '<link rel="manifest" href="../static/managed.webmanifest">'
      : '<!-- PWA manifest omitted on the static site. -->')
    .replace(faviconLink, `<link rel="icon" href="${parent}assets/favicon.svg">`)
    .replaceAll(rootStaticReference, `"${parent}static/`);
  const rendered = Buffer.concat([
    Buffer.from(rewritten.slice(0, charset.index + charset[0].length), 'utf8'),
    policyTag,
    Buffer.from(page === 'app/callback.html' && accountEntryCount === 1
      ? `\n<script src="${parent}static/public-account-callback-bootstrap.js"></script>` : '', 'utf8'),
    Buffer.from(connected ? `\n<script src="${parent}static/public-account-config.js"></script>` : '', 'utf8'),
    Buffer.from(runnerProfile === 'managed-v1' ? `\n<meta name="mesh-document-assets" content="${parent}static/vendor/">` : '', 'utf8'),
    Buffer.from(connected && runnerV1
      ? `\n<meta name="mesh-public-runner-app" content="v1">\n<script src="${parent}static/public-runner-config.js"></script>\n<script src="${parent}static/public-runner-provider.js"></script>`
      : '', 'utf8'),
    Buffer.from(`\n<script src="${parent}static/preview-paths.js"></script>\n`, 'utf8'),
    Buffer.from(rewritten.slice(charset.index + charset[0].length), 'utf8'),
  ]);
  const destination = path.join(target, page);
  fs.mkdirSync(path.dirname(destination), {recursive: true});
  fs.writeFileSync(destination, rendered);
  copied.add(page);
}

if (accountIssuer) {
  const redirectUri = new URL('app/callback.html', siteUrl).href;
  const config = {enabled: true, issuer: accountIssuer, clientId: 'mesh-web', redirectUri};
  const configPath = path.join(target, 'static', 'public-account-config.js');
  fs.mkdirSync(path.dirname(configPath), {recursive: true});
  fs.writeFileSync(configPath, `window.MESH_PUBLIC_ACCOUNT_AUTH_CONFIG = Object.freeze(${JSON.stringify(config)});\n`);
  copied.add('static/public-account-config.js');
}
if (runnerV1) {
  const configPath = path.join(target, 'static', 'public-runner-config.js');
  const settings = runnerProfile === 'managed-v1' ? JSON.stringify({
    enabled: true, browserRenewalV1: true, stun: 'stun:' + new URL(accountIssuer).hostname + ':3478',
    runnerAttachmentV1: true,
  }) : '{enabled:true}';
  fs.writeFileSync(configPath, 'window.MESH_PUBLIC_RUNNER_V1_CONFIG = Object.freeze(' + settings + ');\n');
  copied.add('static/public-runner-config.js');
}

for (const relative of FILES) {
  if (relative === 'static/app.js') {
    addFile(relative, relative, (bytes) => {
      const source = bytes.toString('utf8');
      const registration = 'if (capabilities.push && "serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});';
      if (source.split(registration).length !== 2) throw new Error('site-app-stage: app service worker registration changed');
      const staticImportPrefix = '`/static/';
      const staticImportCount = source.split(staticImportPrefix).length - 1;
      if (staticImportCount !== 6) throw new Error('site-app-stage: app static import paths changed');
      return Buffer.from(source.replace(registration, '// Service worker registration is disabled in this static preview.')
        .replaceAll(staticImportPrefix, '`${window.MESH_STATIC_ROOT}'), 'utf8');
    });
  } else if (relative === 'static/i18n.js') {
    addFile(relative, relative, (bytes) => {
      const source = bytes.toString('utf8');
      const base = 'const BASE = "/static/i18n/";';
      if (source.split(base).length !== 2) throw new Error('site-app-stage: i18n asset base changed');
      return Buffer.from(source.replace(base, 'const BASE = window.MESH_STATIC_ROOT + "i18n/";'), 'utf8');
    });
  } else if (relative === 'static/style.css') {
    addFile(relative, relative, (bytes) => {
      const source = bytes.toString('utf8');
      const fontRule = '@font-face {\n  font-family: "Mesh Symbols";\n  src: url("/static/vendor/fonts/NotoSansSymbols2-Regular.ttf") format("truetype");\n  unicode-range: U+2190-21FF, U+2300-23FF, U+2700-27BF;\n  font-display: swap;\n}\n';
      if (source.split(fontRule).length !== 2) throw new Error('site-app-stage: app font rule changed');
      const transformed = source.replace(fontRule, '');
      if (/url\(["']?\/static\//.test(transformed)) throw new Error('site-app-stage: unrewritten root-relative CSS asset');
      return Buffer.from(transformed, 'utf8');
    });
  } else {
    addFile(relative);
  }
}
for (const relative of TREES) addTree(relative);
if (runnerProfile === 'managed-v1') {
  addFile('static/vendor/marked.min.js');
  addFile('static/vendor/purify.min.js');
  // Resolve from the manifest, including when a host serves the site under a prefix.
  // Omitting the local app's root id makes the launch URL the installed identity.
  addFile('static/manifest.webmanifest', 'static/managed.webmanifest', bytes => {
    const {name, short_name, display, background_color, theme_color, icons} = JSON.parse(bytes.toString('utf8'));
    return Buffer.from(JSON.stringify({
      name, short_name, display, background_color, theme_color,
      start_url: '../app/', scope: '../app/',
      icons: icons.map((icon: {src: string}) => ({...icon, src: icon.src.replace(/^\/static\//, './')})),
    }) + '\n');
  });
}
// Reuse the site's existing, separately published icon and include it in the app provenance hashes.
addFile('site/assets/favicon.svg', 'assets/favicon.svg');
const previewPaths = path.join(target, 'static', 'preview-paths.js');
fs.writeFileSync(previewPaths, 'window.MESH_STATIC_ROOT = new URL(".", document.currentScript.src).pathname;\n');
copied.add('static/preview-paths.js');

const notice = [
  'Static client artifact for review.',
  accountIssuer
    ? 'The site links to the app with an optional Account sign-in. Runner pairing and session access require separate validation.'
    : 'The site links to an interface preview. Account and server connection are not enabled on the static site.',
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
