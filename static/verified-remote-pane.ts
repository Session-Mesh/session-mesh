// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import type {PairingVerified} from './browser-pairing-selection-v1.ts';
import type {RemoteRegistration} from './remote-runner-discovery.ts';
import {HISTORY_END_FRAME} from './transport-contract.ts';

type TerminalView = {
  open(host: HTMLElement): void;
  write(data: string | Uint8Array): void;
  resize(cols: number, rows: number): void;
  dispose(): void;
};
type TerminalConstructor = new (options: Record<string, unknown>) => TerminalView;
type Translate = (key: string) => string;

/** A deliberately small output-only view; the existing Account discovery owns runner selection. */
export function mountVerifiedRemotePane(host: HTMLElement, t: Translate) {
  const doc = host.ownerDocument;
  const heading = doc.createElement('h2');
  const identity = doc.createElement('p'); identity.className = 'remote-pane-identity';
  const status = doc.createElement('p'); status.className = 'remote-pane-status';
  status.setAttribute('role', 'status');
  const unsupported = doc.createElement('p'); unsupported.className = 'remote-pane-unsupported';
  const output = doc.createElement('div'); output.className = 'remote-pane-output';
  output.setAttribute('aria-label', t('account.remoteOutput'));
  const disconnect = doc.createElement('button'); disconnect.type = 'button'; disconnect.className = 'btn';
  host.classList.add('remote-runner-pane');
  host.replaceChildren(heading, identity, status, output, unsupported, disconnect);
  host.hidden = true;
  let active: {paired: PairingVerified; terminal: TerminalView; observer: ResizeObserver} | null = null;
  const clear = () => {
    const previous = active; active = null;
    previous?.observer.disconnect();
    previous?.paired.connection.close();
    previous?.terminal.dispose();
    output.replaceChildren();
    host.hidden = true;
  };
  disconnect.addEventListener('click', clear);
  const attach = (paired: PairingVerified, runner: RemoteRegistration) => {
    if (paired.state !== 'pairing_verified' || paired.selection.registrationId !== runner.registrationId ||
        paired.selection.runnerId !== runner.runnerId || !paired.connection.session)
      throw new TypeError('remote_pane_pairing_scope_invalid');
    const ctor = (doc.defaultView as (Window & {Terminal?: TerminalConstructor}) | null)?.Terminal;
    if (!ctor) { paired.connection.close(); throw new Error('remote_pane_terminal_unavailable'); }
    clear();
    let terminal: TerminalView;
    try { terminal = new ctor({cols: 80, rows: 24, scrollback: 1000, disableStdin: true,
      convertEol: false, cursorBlink: false, fontSize: 12}); }
    catch (error) { paired.connection.close(); throw error; }
    let observer: ResizeObserver;
    try { observer = new ResizeObserver(() => {
      if (active?.terminal !== terminal) return;
      const cols = Math.max(32, Math.min(120, Math.floor(output.clientWidth / 8.5)));
      terminal.resize(cols, 24);
    }); }
    catch (error) { terminal.dispose(); paired.connection.close(); throw error; }
    active = {paired, terminal, observer};
    heading.textContent = t('account.remoteOutput');
    identity.textContent = `${runner.runnerId} · ${paired.connection.session.name}`;
    status.textContent = t('account.remoteReplaying');
    unsupported.textContent = t('account.remoteReadOnly');
    disconnect.textContent = t('account.remoteDisconnect');
    host.hidden = false;
    try {
      terminal.open(output);
      observer.observe(output);
      const session = paired.connection.session;
      paired.connection.transport.openTerminal({name: session.name, created: session.created,
        mode: 'output-only', inputAck: null, rows: 24, cols: 80}, {
        opened() { /* The first replay frame follows. */ },
        frame(data) {
          if (active?.terminal !== terminal) return;
          if (data === HISTORY_END_FRAME) { status.textContent = t('account.remoteLive'); return; }
          terminal.write(typeof data === 'string' ? data : new Uint8Array(data));
        },
        closed() { if (active?.terminal === terminal) status.textContent = t('account.remoteDisconnected'); },
      });
    } catch (error) { clear(); throw error; }
  };
  return {attach, clear};
}
