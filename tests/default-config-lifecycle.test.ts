// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Real HTTP and PTY launches on the native front (mesh-web). The fake agents read a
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
  for (const mode of backend === 'claude' ? ['implicit', 'conventional', 'custom', 'symlink'] : ['implicit', 'custom', 'symlink']) {
    test(`${backend} ${mode} reads the same config at creation, restore and restart`, {timeout: 120_000}, async () => {
      const SID = crypto.randomUUID();
      const side = new Side('front', await scratchHome('default-config-', {MESH_MESH_HISTORY_CMD: HISTORY}));
      const {home, confDir, env} = side.where;
      const root = path.join(home, mode === 'symlink' ? 'linked' : mode === 'custom' ? 'selected' : `.${backend}`);
      const revision = backend === 'claude'
        ? hash(`mesh-default-v2\0claude\0${root}\0${mode === 'implicit' ? 'implicit' : 'explicit'}`)
        : hash(`mesh-default-v1\0codex\0${root}`);
      const variable = backend === 'claude' ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME';
      const provider = backend === 'claude' ? 'ANTHROPIC_API_KEY' : 'OPENAI_API_KEY';
      const write = (file: string, text: string) => {
        fs.mkdirSync(path.dirname(file), {recursive: true, mode: 0o700});
        fs.writeFileSync(file, text, {mode: 0o600});
      };
      const post = (route: string, body: unknown) => side.send(http('POST', route, side.token, JSON.stringify(body)));
      try {
        // A login-shell selector must not override the context selected by Mesh.
        write(path.join(home, '.profile'), `export ${variable}=${quote(path.join(home, 'shell-other'))}\n`
          + `export ${provider}=fixture-provider\n`
          + `export PATH=${quote(path.join(home, '.local', 'bin') + ':/usr/bin:/bin')}\n`);
        env[variable] = mode === 'implicit' ? undefined : root;
        for (const key of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN',
          'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY',
          'ANTHROPIC_BASE_URL', 'OPENAI_API_KEY', 'CODEX_API_KEY', 'OPENAI_BASE_URL']) delete env[key];
        write(path.join(home, '.claude.json'), 'legacy-canary');
        write(path.join(home, '.claude', '.claude.json'), 'redirected-canary');
        write(path.join(home, '.codex', 'config.toml'), '# conventional-canary');
        write(path.join(home, 'selected', backend === 'claude' ? '.claude.json' : 'config.toml'), '# custom-canary');
        if (mode === 'symlink') fs.symlinkSync(path.join(home, 'selected'), root);
        const expected = ['custom', 'symlink'].includes(mode) ? '# custom-canary' : backend === 'codex' ? '# conventional-canary'
          : mode === 'implicit' ? 'legacy-canary' : 'redirected-canary';
        const bin = path.join(home, '.local', 'bin');
        const fake = path.join(bin, `fake-${backend}.js`);
        write(fake, `const fs = require('fs'), path = require('path'), crypto = require('crypto');
const env = process.env, args = process.argv.slice(2), backend = ${JSON.stringify(backend)};
if (args[0] === '--version') { console.log(backend === 'claude' ? '2.1.100 (Claude Code)' : 'codex-cli 0.140.0'); process.exit(0); }
const root = env[backend === 'claude' ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME'] || path.join(env.HOME, '.' + backend);
const file = backend === 'claude' ? (env.CLAUDE_CONFIG_DIR ? path.join(root, '.claude.json') : path.join(env.HOME, '.claude.json')) : path.join(root, 'config.toml');
fs.writeFileSync(path.join(env.HOME, 'provider-' + env.MESH_SESSION), env[${JSON.stringify(provider)}] === 'fixture-provider' ? 'present' : 'missing');
fs.writeFileSync(path.join(env.HOME, 'token-' + env.MESH_SESSION), env.MESH_SESSION_TOKEN);
// Publish the configuration marker only after the other observations are complete.
fs.writeFileSync(path.join(env.HOME, 'seen-' + env.MESH_SESSION), fs.readFileSync(file));
if (backend === 'claude') {
const at = args.indexOf('--resume') >= 0 ? args.indexOf('--resume') : args.indexOf('--session-id');
const sid = at >= 0 ? args[at + 1] : crypto.randomUUID();
for (const dir of new Set([root, path.join(env.HOME, '.claude')])) {
  fs.mkdirSync(path.join(dir, 'sessions'), {recursive: true});
  fs.writeFileSync(path.join(dir, 'sessions', process.pid + '.json'), JSON.stringify({sessionId: sid, status: 'idle'}));
}
} else if (args.includes('resume')) {
const rollout = path.join(root, 'sessions', '2026', '01', '01', ${JSON.stringify(`rollout-2026-01-01T00-00-00-${SID}.jsonl`)});
fs.openSync(rollout, 'r');
}
setInterval(() => {}, 1 << 30);
`);
        write(path.join(bin, backend), `#!/bin/bash\nexec -a ${backend} ${quote(process.execPath)} ${quote(fake)} "$@"\n`);
        fs.chmodSync(path.join(bin, backend), 0o700);
        const transcript = backend === 'claude' ? path.join(root, 'projects', 'fixture', `${SID}.jsonl`)
          : path.join(root, 'sessions', '2026', '01', '01', `rollout-2026-01-01T00-00-00-${SID}.jsonl`);
        write(transcript, JSON.stringify(backend === 'codex'
          ? {type: 'session_meta', payload: {id: SID, cwd: home, source: 'cli'}} : {}) + '\n');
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
          assert.equal(fs.readFileSync(path.join(home, `provider-${name}`), 'utf8'), 'present');
        }
        const raw = await request(side.socket, {op: 'list'}) as any[];
        assert.deepEqual(raw.map(s => s.meta.account_context_revision), [revision, revision]);
        await waitFor('the restored foreground conversation is discovered', 15000, async () => {
          const listing = await side.send(http('GET', '/api/sessions', side.token));
          return JSON.parse(listing.body).mesh.some((s: any) => s.id === 'saved' && s.agent?.session_id === SID);
        });
        const agentToken = fs.readFileSync(path.join(home, 'token-saved'), 'utf8');
        const made = await side.send(Buffer.from(http('POST', '/api/session-actions/@self/request', agentToken,
          JSON.stringify({action: 'restart'})).toString().replace('Authorization: Bearer ', 'Authorization: MeshSession ')));
        assert.equal(made.status, 202, made.body + side.output());
        const id = JSON.parse(made.body).request.id;
        const claimed = await post(`/api/session-actions/${id}/claim`, {tab_nonce: 'd'.repeat(32)});
        assert.equal(claimed.status, 200, claimed.body);
        fs.unlinkSync(path.join(home, 'seen-saved'));
        fs.unlinkSync(path.join(home, 'provider-saved'));
        const decided = await post(`/api/session-actions/${id}/decision`,
          {approve: true, claim_nonce: JSON.parse(claimed.body).claim_nonce});
        assert.equal(decided.status, 200, decided.body);
        assert.equal(JSON.parse(decided.body).request.state, 'completed', decided.body + side.output());
        await waitFor('restart reads the same configuration', 15000,
          () => fs.existsSync(path.join(home, 'seen-saved')) && fs.readFileSync(path.join(home, 'seen-saved'), 'utf8') === expected);
        assert.equal(fs.readFileSync(path.join(home, 'provider-saved'), 'utf8'), 'present');
        assert.equal(fs.readFileSync(path.join(home, '.claude.json'), 'utf8'), 'legacy-canary');
        assert.equal(fs.readFileSync(path.join(home, '.claude/.claude.json'), 'utf8'), 'redirected-canary');
      } finally {
        await side.stopServer();
        await side.stopHost();
        // The shells of the sessions the stopped host hung up on may still be writing their history (ENOTEMPTY,
        // also on macOS): retry only this private fixture, for up to five seconds.
        for (let attempt = 0; ; attempt += 1) {
          try { fs.rmSync(side.where.scratch, {recursive: true, force: true}); break; } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOTEMPTY' || attempt >= 50) throw error;
            await new Promise(resolve => setTimeout(resolve, 100));
          }
        }
      }
    });
  }
}
