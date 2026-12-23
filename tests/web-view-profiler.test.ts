// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {scratchHome, runServer, stopServer, removeScratch} from './mesh-server-lib.ts';

// Only the explicit profiling build installs these signal handlers. The
// default test suite must never send them to an ordinary web executable.
test('the instrumented web server can enable and disable document spans at runtime',
  {skip: process.env.MESH_REQUIRE_VIEW_PROFILE !== '1', timeout: 30_000}, async () => {
    const where = await scratchHome('view-profile-');
    let server: Awaited<ReturnType<typeof runServer>> | undefined;
    try {
      server = await runServer(where);
      assert.ok(server.result.listened);
      const token = fs.readFileSync(path.join(where.confDir, 'token'), 'utf8').trim();
      const doc = path.join(where.home, 'synthetic.html');
      fs.writeFileSync(doc, '<!doctype html><h1>Profile</h1>');
      const base = `http://127.0.0.1:${where.port}`;
      const describe = async () => {
        const response = await fetch(`${base}/api/view`, {method: 'POST',
          headers: {Authorization: `Bearer ${token}`, 'Content-Type': 'application/json'},
          body: JSON.stringify({target: doc})});
        assert.equal(response.status, 200);
        return await response.json() as {url: string};
      };
      const spans = () => server!.output().split('\n').filter(line => line.includes('mesh-profile '));
      await describe();
      assert.equal(spans().length, 0, 'instrumented build starts disabled');
      assert.ok(server.child.kill('SIGUSR1'));
      let description: {url: string} | undefined;
      for (let attempt = 0; attempt < 20; attempt++) {
        description = await describe();
        if (spans().some(line => line.includes('span=api_view.total '))) break;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      assert.ok(description);
      const response = await fetch(new URL(description.url, base));
      assert.equal(response.status, 200);
      await response.text();
      await Promise.all(Array.from({length: 32}, async () => {
        const concurrent = await describe();
        const opened = await fetch(new URL(concurrent.url, base));
        assert.equal(opened.status, 200);
        await opened.text();
      }));
      await new Promise(resolve => setTimeout(resolve, 50));
      const enabled = spans();
      for (const label of ['api_view.total', 'policy.worker', 'policy.execute',
        'view.total', 'view.respond', 'view.deny_identities', 'accounts.lock_total']) {
        assert.ok(enabled.some(line => line.includes(`span=${label} `)), label);
      }
      assert.ok(enabled.every(line => /^mesh-profile trace=\d+ span=[\w.-]+ start_ns=\d+ duration_ms=[\d.]+ cpu_ms=-?[\d.]+$/.test(line)));
      assert.ok(!enabled.some(line => line.includes(doc) || line.includes(token)), 'no secret or document path in spans');
      assert.ok(server.child.kill('SIGUSR2'));
      await new Promise(resolve => setTimeout(resolve, 100));
      await describe();
      await new Promise(resolve => setTimeout(resolve, 50));
      assert.equal(spans().length, enabled.length, 'profiling can be disabled again');
    } finally {
      if (server) await stopServer(server.child);
      removeScratch(where.scratch);
    }
  });
