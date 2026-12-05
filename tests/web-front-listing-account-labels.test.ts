// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The account label of a listed row (`account_label`, shown on the row and the pane header) built by the native
// listing (ocaml/web/front_listing_wiring.ml, from the declared aliases) against server.py's account_label():
// the label the alias declares for the session's backend (a native profile registry, `opencode` read as
// `opencode-v2`), else the alias's own label (the legacy accounts.json), else the alias id (an alias that is not
// declared). Each side has its own home, configuration folder, native PTY host and the same seeded sessions.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {removeScratch, REPO, scratchHome} from './mesh-server-lib.ts';
import {request as hostRequest, waitFor} from './ptyhost-wire-lib.ts';
import {HISTORY, HOST, Side} from './web-front-sides-lib.ts';

const PLATFORM = process.env.MESH_MESH_PLATFORM_CMD
  || path.join(REPO, 'ocaml', '_build', 'default', 'platform', 'cli', 'mesh_platform_main.exe');
const NONCE = (c: string): string => c.repeat(32);
const DIGEST = 'a'.repeat(64);
// name, the agent the session runs, its alias
const SESSIONS: [string, string, string][] = [
  ['cl1', 'claude', 'work'], ['cx1', 'codex', 'work'], ['oc1', 'opencode', 'work'], ['cl2', 'claude', 'gone'],
];

function listing(side: Side): Promise<Record<string, any>> {
  const request = `GET /api/sessions HTTP/1.1\r\nHost: ${HOST}\r\nAuthorization: Bearer ${side.token}\r\n`
    + 'Content-Length: 0\r\nConnection: close\r\n\r\n';
  return side.send(Buffer.from(request, 'latin1')).then(answer => {
    assert.equal(answer.status, 200, answer.body);
    return JSON.parse(answer.body) as Record<string, any>;
  });
}

/** name to `account_label` of the listed rows. */
async function labels(side: Side): Promise<Record<string, string>> {
  const rows = (await listing(side)).mesh as {name: string; account_label?: string}[];
  return Object.fromEntries(rows.map(row => [row.name, row.account_label ?? '<none>']));
}

function writeRegistry(side: Side): void {
  const root = path.join(side.where.home, '.agent-accounts');
  const roles: Record<string, string[]> = {claude: ['config', 'history'], codex: ['config', 'state'],
    'opencode-v2': ['config', 'data', 'state', 'cache']};
  const names: Record<string, string> = {claude: 'Work (Claude)', codex: 'Work (Codex)', 'opencode-v2': 'Work (OpenCode)'};
  const profiles = Object.keys(roles).map(backend => ({backend, id: 'work', label: names[backend], enabled: true,
    roots: Object.fromEntries(roles[backend]!.map(role => {
      const folder = path.join(root, backend, role);
      fs.mkdirSync(folder, {recursive: true, mode: 0o700});
      return [role, folder];
    }))}));
  fs.writeFileSync(path.join(side.where.confDir, 'backend-profiles.json'), JSON.stringify({version: 1, profiles}), {mode: 0o600});
}

test('the native listing labels the accounts as server.py does', {timeout: 300_000}, async () => {
  assert.ok(fs.existsSync(PLATFORM), `mesh-platform is required: ${PLATFORM}`);
  const sides: Side[] = [];
  try {
    for (const label of ['python', 'front']) {
      const where = await scratchHome(`front-labels-${label}-`, {MESH_MESH_PLATFORM_CMD: PLATFORM, MESH_MESH_HISTORY_CMD: HISTORY,
        CODEX_HOME: undefined, CLAUDE_CONFIG_DIR: undefined});
      sides.push(new Side(label, where));
    }
    const [python, front] = sides as [Side, Side];
    for (const side of sides) {
      fs.chmodSync(side.where.home, 0o700);
      fs.mkdirSync(side.where.confDir, {recursive: true, mode: 0o700});
      fs.chmodSync(side.where.confDir, 0o700);
      const root = path.join(side.where.home, '.agent-accounts');
      fs.mkdirSync(path.join(root, 'work/.claude'), {recursive: true, mode: 0o700});
      fs.mkdirSync(path.join(root, 'work/.codex'), {recursive: true, mode: 0o700});
      fs.chmodSync(root, 0o700);
      // the legacy file: one label for every backend
      fs.writeFileSync(path.join(side.where.confDir, 'accounts.json'), JSON.stringify({v: 1, accounts: [
        {id: 'work', label: 'Travail', codex_home: path.join(root, 'work/.codex'),
          claude_config_dir: path.join(root, 'work/.claude')},
      ]}), {mode: 0o600});
      await side.startHost();
      for (const [name, agent, account] of SESSIONS) {
        const reply = await hostRequest(side.socket, {op: 'new', name, cwd: side.where.home, command: null,
          env: {MESH_SESSION: name}, meta: {agent, known_agent: agent, nonce: NONCE(name.charAt(1)), account,
            account_context_revision: DIGEST}}) as Record<string, unknown>;
        assert.equal(reply.ok, true, JSON.stringify(reply));
      }
    }
    await python.startServer();
    fs.writeFileSync(path.join(front.where.confDir, 'token'), python.token + '\n', {mode: 0o600});
    fs.writeFileSync(path.join(front.where.confDir, 'cookie-generation'), '0\n', {mode: 0o600});
    await front.startServer();
    front.token = python.token;

    const settled = async (expected: Record<string, string>): Promise<Record<string, string>[]> => {
      const seen: Record<string, string>[] = [];
      for (const side of sides) {
        await waitFor(`${side.label}: the labels ${JSON.stringify(expected)}`, 60_000, async () => {
          const got = await labels(side);
          if (Object.entries(expected).some(([name, label]) => got[name] !== label)) return false;
          seen[sides.indexOf(side)] = got;
          return true;
        });
      }
      return seen;
    };
    // the legacy file: the alias's own label for every backend, the id of an alias no file declares
    const legacy = {cl1: 'Travail', cx1: 'Travail', oc1: 'Travail', cl2: 'gone'};
    const [pyLegacy, frLegacy] = await settled(legacy);
    assert.deepEqual(frLegacy, pyLegacy);

    // a native registry: the label the alias declares for each backend (opencode is opencode-v2)
    for (const side of sides) writeRegistry(side);
    const native = {cl1: 'Work (Claude)', cx1: 'Work (Codex)', oc1: 'Work (OpenCode)', cl2: 'gone'};
    const [pyNative, frNative] = await settled(native);
    assert.deepEqual(frNative, pyNative);
  } finally {
    for (const side of sides) {
      await side.server?.stop();
      await side.stopHost();
      removeScratch(side.where.scratch);
    }
  }
});
