// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Standalone regression check: a page restore with a failed watch transfer
// must complete the original launch on retry.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {ALPHA_CREATED, Lab} from '../tests/restore-exact-lib.ts';

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const old = {id: 'alpha', created: ALPHA_CREATED, agent: 'claude'};
const binding = 'https://github.com/example/project/pull/42';
const grant = 'a'.repeat(32);
const recipientKey = digest([old.id, old.created, old.agent]);
const watch = digest([recipientKey, binding, grant]);

async function check(): Promise<void> {
  // Build the binaries belonging to this tree; the red tree may be a fresh
  // archive. Never use an installed mesh-web from another revision.
  const switchName = process.env.MESH_OPAM_SWITCH ?? execFileSync('opam', ['switch', 'show'], {encoding: 'utf8'}).trim();
  execFileSync('opam', ['exec', `--switch=${switchName}`, '--', 'dune', 'build', '--root', 'ocaml',
    'web/mesh_web_main.exe', 'bin/mesh_ptyhost_main.exe', 'bin/mesh_history_main.exe'], {stdio: 'inherit'});
  process.env.MESH_WEB_CMD = path.resolve('ocaml/_build/default/web/mesh_web_main.exe');
  process.env.MESH_PTYHOST_CMD = path.resolve('ocaml/_build/default/bin/mesh_ptyhost_main.exe');
  process.env.MESH_MESH_HISTORY_CMD = path.resolve('ocaml/_build/default/bin/mesh_history_main.exe');
  const lab = await Lab.start();
  try {
    assert.equal((await lab.sessionsJson()).status, 200);
    const db = new DatabaseSync(path.join(lab.mesh.confDir, 'forge-watch', 'watch.sqlite3'));
    try {
      db.exec('PRAGMA busy_timeout=1000; BEGIN IMMEDIATE');
      db.prepare(`INSERT INTO grants(id,recipient,recipient_key,binding,state,created,decided,request_id,activation)
        VALUES(?,?,?,?,'granted',1,2,?,1)`).run(grant, JSON.stringify(old), recipientKey, binding, grant);
      db.prepare(`INSERT INTO watches(id,active,recipient,recipient_key,binding,notice_consent,grant_id,activation,next_poll)
        VALUES(?,1,?,?,?,1,?,1,?)`).run(watch, JSON.stringify(old), recipientKey, binding, grant, Date.now() / 1000 + 3600);
      db.exec(`CREATE TRIGGER fail_transfer BEFORE UPDATE OF recipient ON grants
        BEGIN SELECT RAISE(ABORT, 'fixture transfer failure'); END; COMMIT`);
      const first = await lab.post({names: ['alpha']});
      const made = first.json.results.alpha;
      assert.equal(made.ok, true, first.text);
      const target = (await lab.listed()).find(row => row.name === made.id)!;
      assert.match(lab.snapshotLost().find(row => row.name === 'alpha')?.restoring?.nonce ?? '', /^[0-9a-f]{32}$/);
      db.exec('DROP TRIGGER fail_transfer');
      const second = await lab.post({names: ['alpha']});
      assert.equal(second.json.results.alpha.ok, true, second.text);
      assert.equal(second.json.results.alpha.id, target.name);
      assert.deepEqual(JSON.parse(db.prepare('SELECT recipient FROM watches WHERE id=?').get(watch)!.recipient as string),
        {id: target.name, created: target.created, agent: 'claude'});
      assert.equal((await lab.listed()).find(row => row.name === target.name)?.created, target.created);
      assert.ok(!lab.snapshotLost().some(row => row.name === 'alpha'));
    } finally { db.close(); }
  } finally { await lab.stop(); }
}

check().catch(error => {
  console.error(error);
  process.exitCode = error instanceof assert.AssertionError ? 1 : 2;
});
