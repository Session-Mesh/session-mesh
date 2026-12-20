// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import en from '../../static/i18n/en.json' with {type: 'json'};
import fr from '../../static/i18n/fr.json' with {type: 'json'};
import {spawnSync} from 'node:child_process';
import {isAbsolute} from 'node:path';
import {parseLocalRunnerPairing} from '../../static/browser-local-pairing.ts';

export function invitationLink(app: string, registration: string, runner: string, invitation: string): string {
  const url = new URL(app);
  if (app !== url.origin + '/app/' || url.protocol !== 'https:' ||
      ![registration, runner].every(id => /^[A-Za-z0-9_-]{1,128}$/.test(id))) throw Error('invalid_runner_app');
  const parsed = parseLocalRunnerPairing(invitation);
  return app + '#mesh-pair-v1=' + [registration, runner, parsed.runnerPublicKey, parsed.pairingChallenge].join('.');
}

export type Phase = 'connecting' | 'waiting' | 'negotiating' | 'paired' | 'viewing' | 'control';
export type Dashboard = {notice?: string; phase: Phase; account: string; peer: string; session: string; recent: Phase[]};
export type ConsoleFrame = Dashboard | {invitation: string} |
  {title: string; details: [string, string][]; command: string; choice?: 'deny' | 'allow'};

/** Only an operator-installed renderer. Nothing from the coordinator selects an executable. */
export function displayFrame(text: string, registration: string, runner: string,
  cols: number, rows: number, data?: ConsoleFrame, onButtons?: () => void): string {
  const helper = process.env.MESH_RUNNER_CONSOLE;
  if (!helper || !isAbsolute(helper)) return text;
  let url: string | undefined;
  try {
    if (data && 'invitation' in data && process.env.MESH_RUNNER_APP_URL)
      url = invitationLink(process.env.MESH_RUNNER_APP_URL, registration, runner, data.invitation);
  } catch { /* Manual pairing remains available. */ }
  const strings = (process.env.LANGUAGE || process.env.LANG || '').startsWith('fr') ? fr : en;
  const labels = {scan: strings['runnerPairing.scan'], private: strings['runnerPairing.private'],
    manual: strings['runnerPairing.manual'], stop: strings['runnerPairing.stop'], home: strings['runnerPairing.home']};
  const phases: Record<Phase, string> = {
    connecting: strings['runnerPairing.connecting'], waiting: strings['runnerPairing.waiting'],
    negotiating: strings['runnerPairing.negotiating'], paired: strings['runnerPairing.paired'],
    viewing: strings['runnerPairing.viewing'], control: strings['runnerPairing.control'],
  };
  const dashboard = data && 'phase' in data ? {
    ...data, status: data.notice ?? phases[data.phase],
    history: data.recent.map(p => phases[p]),
    activity: strings['runnerPairing.recent'], accountLabel: strings['runnerPairing.account'],
    pair: strings['runnerPairing.pair'], sessionLabel: strings['runnerPairing.session'],
    browserLabel: strings['runnerPairing.fingerprint'],
  } : null;
  const prompt = data && 'details' in data ? {
    ...data,
    actionTitle: data.command.startsWith('control ') ? strings['runnerPairing.controlPrompt'] : strings['runnerPairing.pairPrompt'],
    allowButton: data.command.startsWith('control ') ? strings['runnerPairing.controlButton'] : strings['runnerPairing.approveButton'],
    denyButton: strings['runnerPairing.denyButton'], enterHint: strings['runnerPairing.enterHint'],
    fingerprintLabel: strings['runnerPairing.fingerprint'],
    details: data.details.map(([label, value]) => {
      if (label !== strings['runnerPairing.fingerprint'] || !/^[a-f0-9]{64}$/.test(value)) return [label, value];
      return [label, value.toUpperCase().match(/../g)!.join(':')];
    }),
  } : null;
  const frame = spawnSync(helper, [], {input: JSON.stringify({text, runner, cols, rows, url, labels, prompt, dashboard}) + '\n',
    env: {LANG: 'C.UTF-8'}, timeout: 1000, maxBuffer: 65536, encoding: 'utf8'});
  if (frame.status !== 0 || !frame.stdout) return text;
  // Only the helper reports capabilities. Display text may include arbitrary labels.
  if (prompt && cols >= 44 && frame.stderr === 'mesh-consent-buttons-v1\n') onButtons?.();
  return frame.stdout;
}
