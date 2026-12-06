// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// mesh-attach names the command that starts the PTY host the installer set up on this platform when
// nothing answers on the socket: systemd on Linux, launchd on macOS. The native program (MESH_ATTACH_CMD)
// runs on the platform of the test; the text for the other platform is checked by the dune tests of
// ocaml/session_cli (test_session_cli.ml, "darwin kickstart", "darwin bootstrap").
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {nativeProbe} from './native-probe.ts';

const ATTACH = nativeProbe('MESH_ATTACH_CMD');

test('without a PTY host, mesh-attach suggests the start command of this platform', () => {
  const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'ma-'));
  try {
    const run = spawnSync(ATTACH, ['-l'], {env: {...process.env, MESH_RUNTIME_DIR: runtime}, encoding: 'utf8', timeout: 30000});
    assert.equal(run.status, 1, run.stderr);
    if (process.platform === 'darwin') {
      const uid = process.getuid!();
      assert.match(run.stderr, new RegExp(`launchctl kickstart gui/${uid}/io\\.session-mesh\\.pty, or, installed without`));
      assert.match(run.stderr, /sudo launchctl kickstart system\/io\.session-mesh\.pty/);
      assert.doesNotMatch(run.stderr, /systemctl/);
    } else {
      assert.match(run.stderr, /ptyhost is not responding \(systemctl --user start session-mesh-pty\)/);
      assert.doesNotMatch(run.stderr, /launchctl/);
    }
  } finally {
    fs.rmSync(runtime, {recursive: true, force: true});
  }
});
