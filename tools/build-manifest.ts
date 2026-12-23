// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

export interface Output {
  group: string;
  input: string;
  output: string;
  scope: string | null;
  format: 'esm' | 'iife' | 'cjs';
  target: 'es2022' | 'esnext' | 'node22';
  globalName?: string;
  platform?: 'node';
  banner?: string;
  unminified?: boolean;
  preserveLegalComments?: boolean;
  special?: 'board' | 'runner' | 'optional-projects' | 'jsqr';
}

const license = '// SPDX-License-Identifier: AGPL-3.0-or-later';
const banner = license + '\n// Copyright (c) 2026 Atacama <contact@atacama.tech>';
const classic = { format: 'iife', target: 'es2022' } as const;
const moduleEntry = { format: 'esm', target: 'es2022' } as const;
const service = { format: 'cjs', target: 'node22', platform: 'node' } as const;

export const outputs: Output[] = [
  { ...classic, group: 'claude-config-notice', scope: 'claude-config-notice', globalName: 'MeshClaudeConfigNotice',
    input: 'static/claude-config-notice.ts', output: 'static/claude-config-notice.js' },
  { ...classic, group: 'demo-catalog', scope: 'demo-catalog', globalName: 'MeshDemoCatalog',
    input: 'static/demo-catalog.ts', output: 'static/demo-catalog.js' },
  { preserveLegalComments: true, ...classic, group: 'demo-view', scope: 'demo-view', globalName: 'MeshDemoView',
    input: 'static/demo-view.ts', output: 'static/demo-view.js' },
  { ...classic, group: 'diff-view', scope: 'diff-view', globalName: 'MeshDiffView',
    input: 'static/diff-view.ts', output: 'static/diff-view.js' },
  { ...classic, group: 'folder-state', scope: 'folder-state', globalName: 'MeshFolderState',
    input: 'static/folder-state.ts', output: 'static/folder-state.js' },
  { ...classic, group: 'folder-state', scope: 'folder-state', globalName: 'MeshHistoryState',
    input: 'static/history-state.ts', output: 'static/history-state.js' },
  { ...classic, group: 'folder-state', scope: 'folder-state', globalName: 'MeshSessionActivity',
    input: 'static/session-activity.ts', output: 'static/session-activity.js' },
  { ...classic, group: 'pane-actions', scope: 'pane-actions', globalName: 'MeshPaneActions',
    input: 'static/pane-actions.ts', output: 'static/pane-actions.js' },
  { ...classic, group: 'sessions-progress', scope: 'sessions-progress', globalName: 'MeshSessionsProgress',
    input: 'static/sessions-progress.ts', output: 'static/sessions-progress.js' },
  { ...classic, group: 'shortcuts', scope: 'shortcuts', globalName: 'MeshShortcuts',
    input: 'static/shortcuts.ts', output: 'static/shortcuts.js' },
  { ...classic, group: 'terminal-links', scope: 'terminal-links', globalName: 'MeshTerminalLinks',
    input: 'static/terminal-links.ts', output: 'static/terminal-links.js' },
  { ...classic, group: 'terminal-links', scope: 'terminal-links', globalName: 'MeshSessionUILinks',
    input: 'static/session-ui-links.ts', output: 'static/session-ui-links.js' },
  { ...classic, group: 'themes', scope: 'themes', globalName: 'MeshThemes',
    input: 'static/themes.ts', output: 'static/themes.js' },
  { ...classic, group: 'update-notice', scope: 'update-notice', globalName: 'MeshUpdateNotice',
    input: 'static/update-notice.ts', output: 'static/update-notice.js' },
  { ...classic, group: 'workspace-spec', scope: 'workspace-spec', globalName: 'MeshWorkspaceSpec',
    input: 'static/workspace-spec.ts', output: 'static/workspace-spec.js' },
  { ...moduleEntry, group: 'flow', scope: 'flow', input: 'static/flow-view.ts', output: 'static/flow-view.js',
    banner: '/* SPDX-License-Identifier: AGPL-3.0-or-later; Copyright (c) 2026 Atacama <contact@atacama.tech> */' },
  { ...moduleEntry, group: 'account-host', scope: 'account-host', banner,
    input: 'static/account-host-connector.ts', output: 'static/account-host-connector.js' },
  { ...moduleEntry, group: 'public-account', scope: 'public-account-auth', banner,
    input: 'static/public-account-entry.ts', output: 'static/public-account-entry.js' },
  { ...classic, group: 'public-account', scope: 'public-account-auth', banner,
    input: 'static/public-account-callback-bootstrap.ts', output: 'static/public-account-callback-bootstrap.js' },
  { ...classic, group: 'public-account', scope: 'public-account-auth', banner,
    special: 'jsqr', input: 'static/public-runner-provider.ts', output: 'static/public-runner-provider.js' },
  { ...moduleEntry, group: 'projects', scope: 'projects',
    input: 'static/project-catalog.ts', output: 'static/project-catalog.js' },
  { ...moduleEntry, group: 'projects', scope: 'projects',
    input: 'static/work-view.ts', output: 'static/work-view.js' },
  { ...moduleEntry, group: 'projects', scope: 'projects', special: 'optional-projects',
    input: 'static/projects.ts', output: 'static/projects.js' },
  { ...moduleEntry, group: 'projects', scope: 'projects', platform: 'node',
    input: 'tools/project-observation.ts', output: 'tools/project-observation.mjs' },
  { preserveLegalComments: true, ...moduleEntry, group: 'demo-view', scope: 'demo-view', unminified: true,
    input: 'static/demo-view-contract.ts', output: 'demo-runtime/view-codec-v2.mjs' },
  { preserveLegalComments: true, format: 'esm', target: 'esnext', group: 'demo-input', scope: 'demo-input', unminified: true,
    input: 'static/demo-input-contract.ts', output: 'demo-runtime/input-codec-v1.mjs' },
  { preserveLegalComments: true, format: 'esm', target: 'esnext', group: 'demo-input', scope: 'demo-input', unminified: true,
    input: 'static/demo-worker-protocol-v2.ts', output: 'demo-runtime/worker-protocol-v2.mjs' },
  { ...service, group: 'dictation', scope: 'dictation', banner, unminified: true,
    input: 'backend/dictation-main.ts', output: 'backend/dictation-service.cjs' },
  { ...service, group: 'readonly-runner', scope: null, banner: license, special: 'runner',
    input: 'backend/readonly-runner/runner.ts', output: 'static/vendor/readonly-runner.cjs' },
  { ...moduleEntry, group: 'board', scope: null, special: 'board',
    input: 'static/board-src.mjs', output: 'static/vendor/board-assets.json' },
];
