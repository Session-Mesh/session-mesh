// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

declare var MeshClaudeConfigNotice: typeof import('./claude-config-notice.ts');
declare var MeshDemoCatalog: typeof import('./demo-catalog.ts');
declare var MeshFolderState: typeof import('./folder-state.ts');
declare var MeshHistoryState: typeof import('./history-state.ts');
declare var MeshSessionActivity: typeof import('./session-activity.ts');
declare var MeshPaneActions: typeof import('./pane-actions.ts');
declare var MeshSessionsProgress: typeof import('./sessions-progress.ts');
declare var MeshShortcuts: typeof import('./shortcuts.ts');
declare var MeshTerminalLinks: typeof import('./terminal-links.ts');
declare var MeshThemes: typeof import('./themes.ts');
declare var MeshUpdateNotice: typeof import('./update-notice.ts');
declare var MeshWorkspaceSpec: typeof import('./workspace-spec.ts');

declare var MeshI18n: {
  readonly ready: Promise<unknown>;
  readonly loaded: boolean;
  readonly languages: Record<string, string>;
  preference(): string | null;
  locale(): string;
  t(key: string, params?: Record<string, unknown>): string;
  serverMessage(text: string): string;
  use(code: string | null): Promise<unknown>;
};
declare var MeshConfigFallback: Readonly<Record<string, string>>;
declare var MeshUI: Readonly<{
  start: typeof start;
  startLocalMesh: typeof startLocalMesh;
  forgetKnownSessions: typeof forgetKnownSessions;
  selectRunnerSession: typeof remoteRunnerDiscovery.selectRunnerSession;
}>;

// The pinned preview exports the same constructor surface Mesh uses from the stable scripts.
interface TerminalPreview {
  Terminal: typeof Terminal;
  FitAddon: typeof FitAddon.FitAddon;
}
declare module "*/static/vendor/xterm-beta.js?v=6.1.0-beta.340" {
  export const Terminal: TerminalPreview["Terminal"];
}
declare module "*/static/vendor/addon-fit-beta.js?v=0.12.0-beta.336" {
  export const FitAddon: TerminalPreview["FitAddon"];
}

// Vendored browser scripts expose constructors without npm type packages.
declare var FitAddon: {
  FitAddon: new () => {
    fit(): void;
    proposeDimensions(): { cols: number; rows: number } | undefined;
  };
};
interface TerminalSubscription { dispose(): void }
declare var Terminal: new (options: Record<string, unknown>) => {
  readonly cols: number;
  readonly rows: number;
  readonly textarea?: HTMLTextAreaElement;
  readonly element?: HTMLElement;
  readonly modes: { sendFocusMode: boolean; mouseTrackingMode: string; bracketedPasteMode: boolean };
  readonly buffer: { active: {
    type: 'normal' | 'alternate';
    viewportY: number;
    baseY: number;
    cursorY: number;
    length: number;
    getLine(row: number): {
      length: number;
      isWrapped: boolean;
      getCell(col: number): { getChars(): string; getWidth(): number } | undefined;
      translateToString(trim?: boolean, start?: number, end?: number): string;
    } | undefined;
  }; onBufferChange(handler: () => void): TerminalSubscription };
  readonly parser: {
    registerOscHandler(id: number, handler: (data: string) => boolean): TerminalSubscription;
  };
  readonly _core?: {
    coreService?: unknown;
    _inputHandler?: unknown;
    viewport?: { syncScrollArea(): void };
    _viewport?: { handleTouchScroll?: unknown; scrollLines?(lines: number): void };
  };
  registerMarker(offset?: number): (TerminalSubscription & { line: number; isDisposed: boolean }) | undefined;
  registerLinkProvider(provider: {
    provideLinks(y: number, callback: (links: unknown[]) => void): void;
  }): TerminalSubscription;
  attachCustomKeyEventHandler(handler: (key: KeyboardEvent) => boolean): void;
  onData(handler: (data: string) => void): TerminalSubscription;
  onBinary(handler: (data: string) => void): TerminalSubscription;
  onResize(handler: (size: {cols: number; rows: number}) => void): TerminalSubscription;
  onScroll(handler: (position: number) => void): TerminalSubscription;
  onWriteParsed(handler: () => void): TerminalSubscription;
  hasSelection(): boolean;
  paste(text: string): void;
  select(col: number, row: number, length: number): void;
  loadAddon(addon: InstanceType<typeof FitAddon.FitAddon>): void;
  open(parent: HTMLElement): void;
  clearSelection(): void;
  getSelection(): string;
  getSelectionPosition(): { start: { x: number; y: number }; end: { x: number; y: number } } | undefined;
  focus(): void;
  dispose(): void;
  reset(): void;
  resize(cols: number, rows: number): void;
  scrollLines(lines: number): void;
  scrollToBottom(): void;
  scrollToLine(line: number): void;
  write(data: string | Uint8Array, callback?: () => void): void;
};
