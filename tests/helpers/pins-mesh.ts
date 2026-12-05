// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {randomBytes} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {removeScratch, scratchHome} from '../mesh-server-lib.ts';
import {Side} from '../web-front-sides-lib.ts';

export async function startPinsMesh() {
  const where = await scratchHome('pins-');
  const side = new Side('front', where, 'MESH_WEB_CMD');
  const stop = async () => {
    try { await side.stopServer(); } finally {
      await side.stopHost();
      removeScratch(where.scratch);
    }
  };
  try {
    const token = randomBytes(32).toString("hex");
    fs.mkdirSync(where.confDir, {recursive: true, mode: 0o700});
    fs.writeFileSync(path.join(where.confDir, "token"), token, {mode: 0o600});
    await side.startHost();
    await side.startServer();
    return {base: `http://127.0.0.1:${where.port}`, token, side, stop};
  } catch (error) {
    await stop();
    throw error;
  }
}
