// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Real HTTP and PTY launches on both implementations. The fake agents read a
// different canary from each possible configuration file; no provider is contacted.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {scratchHome} from './mesh-server-lib.ts';
import {request, waitFor} from './ptyhost-wire-lib.ts';
import {HISTORY, Side, http} from './web-front-sides-lib.ts';

const hash = (text: string) => crypto.createHash('sha256').update(text).digest('hex');
const quote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;

for (const backend of ['claude', 'codex']) {
  for (const mode of backend === 'claude' ? ['implicit', 'conventional', 'custom'] : ['implicit', 'custom']) {
    for (const implementation of ['python', 'front']) {
      test(`${implementation}: ${backend} ${mode} reads the same config at creation and restore`, {timeout: 120_000}, async () => {
        const SID = crypto.randomUUID();
        const side = new Side(implementation, await scratchHome('default-config-', {MESH_MESH_HISTORY_CMD: HISTORY}));
        const {home, confDir, env} = side.where;
        const root = path.join(home, mode === 'custom' ? 'selected' : `.${backend}`);
        const revision = backend === 'claude'
          ? hash(`mesh-default-v2\0claude\0${root}\0${mode === 'implicit' ? 'implicit' : 'explicit'}`)
          : hash(`mesh-default-v1\0codex\0${root}`);
        const variable = backend === 'claude' ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME';
        const write = (file: string, text: string) => {
          fs.mkdirSync(path.dirname(file), {recursive: true, mode: 0o700});
          fs.writeFileSync(file, text, {mode: 0o600});
        };
        const post = (route: string, body: unknown) => side.send(http('POST', route, side.token, JSON.stringify(body)));
        try {
          // A login-shell selector must not override the context selected by Mesh.
          write(path.join(home, '.profile'), `export ${variable}=${quote(path.join(home, 'shell-other'))}\n`
            + `export PATH=${quote(path.join(home, '.local', 'bin') + ':/usr/bin:/bin')}\n`);
          env[variable] = mode === 'implicit' ? undefined : root;
          for (const key of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN',
            'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY',
            'ANTHROPIC_BASE_URL', 'OPENAI_API_KEY', 'CODEX_API_KEY', 'OPENAI_BASE_URL']) delete env[key];
          write(path.join(home, '.claude.json'), 'legacy-canary');
          write(path.join(home, '.claude', '.claude.json'), 'redirected-canary');
          write(path.join(home, '.codex', 'config.toml'), '# conventional-canary');
          write(path.join(home, 'selected', backend === 'claude' ? '.claude.json' : 'config.toml'), '# custom-canary');
          const expected = mode === 'custom' ? '# custom-canary' : backend === 'codex' ? '# conventional-canary'
            : mode === 'implicit' ? 'legacy-canary' : 'redirected-canary';
          const configFile = backend === 'claude'
            ? 'if [ -n "$CLAUDE_CONFIG_DIR" ]; then file="$CLAUDE_CONFIG_DIR/.claude.json"; else file="$HOME/.claude.json"; fi'
            : 'file="${CODEX_HOME:-$HOME/.codex}/config.toml"';
          const bin = path.join(home, '.local', 'bin');
          write(path.join(bin, backend), `#!/bin/bash
case "$1" in --version) echo '${backend === 'claude' ? '2.1.100 (Claude Code)' : 'codex-cli 0.140.0'}'; exit 0;; esac
${configFile}
cat "$file" > "$HOME/seen-$MESH_SESSION"
exec -a "$0" bash -c 'sleep 600; :' "$0" "$@"
`);
          fs.chmodSync(path.join(bin, backend), 0o700);
          const transcript = backend === 'claude' ? path.join(root, 'projects', 'fixture', `${SID}.jsonl`)
            : path.join(root, 'sessions', '2026', '01', '01', `rollout-2026-01-01T00-00-00-${SID}.jsonl`);
          write(transcript, '{}\n');
          const offer = (name: string, rev: string) => ({name, created: 1700000000, cwd: home, cmd: null,
            agent: {type: backend, session_id: SID, argv: [backend]}, default_context_revision: rev,
            lost_at: Date.now() / 1000, org: {label: null, folder: null, rank: null}});
          const wrong = backend === 'claude'
            ? hash(`mesh-default-v2\0claude\0${root}\0${mode === 'implicit' ? 'explicit' : 'implicit'}`)
            : hash(`mesh-default-v1\0codex\0${root}-other`);
          const lost = [offer('saved', revision), offer('changed', wrong)];
          if (backend === 'claude') lost.push(offer('ambiguous', hash(`mesh-default-v1\0claude\0${root}`)));
          write(path.join(confDir, 'sessions-snapshot.json'), JSON.stringify({v: 1, live: [], lost}));
          side.token = crypto.randomBytes(32).toString('hex');
          write(path.join(confDir, 'token'), side.token + '\n');
          write(path.join(confDir, 'cookie-generation'), '0\n');
          await side.startHost();
          await side.startServer();

          for (const name of backend === 'claude' ? ['changed', 'ambiguous'] : ['changed']) {
            const refused = await post('/api/restore', {names: [name]});
            assert.equal(refused.status, 200, refused.body + side.output());
            assert.equal(JSON.parse(refused.body).results[name].ok, false, refused.body);
            assert.match(JSON.parse(refused.body).results[name].error, /Default account context changed/);
            assert.equal((await side.listed()).size, 0, 'refusal starts no process');
          }
          const fresh = await post('/api/new', {name: 'fresh', preset: backend, cwd: home});
          assert.equal(fresh.status, 200, fresh.body);
          const restored = await post('/api/restore', {names: ['saved']});
          assert.equal(restored.status, 200, restored.body);
          assert.equal(JSON.parse(restored.body).results.saved.resumed, true, restored.body);
          for (const name of ['fresh', 'saved']) {
            const record = path.join(home, `seen-${name}`);
            await waitFor(`${name} reads its configuration`, 15000,
              () => fs.existsSync(record) && fs.readFileSync(record, 'utf8') === expected);
          }
          const raw = await request(side.socket, {op: 'list'}) as any[];
          assert.deepEqual(raw.map(s => s.meta.account_context_revision), [revision, revision]);
          assert.equal(fs.readFileSync(path.join(home, '.claude.json'), 'utf8'), 'legacy-canary');
          assert.equal(fs.readFileSync(path.join(home, '.claude/.claude.json'), 'utf8'), 'redirected-canary');
        } finally {
          await side.stopServer();
          await side.stopHost();
          // Teardown can briefly report ENOTEMPTY on macOS; retry only this private fixture.
          fs.rmSync(side.where.scratch, {recursive: true, force: true, maxRetries: 5, retryDelay: 100});
        }
      });
    }
  }
}
