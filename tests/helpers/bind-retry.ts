// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

/** mesh-web's error for a failed TCP bind on a port another listener holds: Eio's io_uring backend wraps the error
 * in Eio.Io, its POSIX backend (macOS, or EIO_BACKEND=posix) raises it bare. */
export const isBindCollision = (output: string): boolean =>
  /Unix_error \(Address already in use, "bind",/.test(output)
  || /Unix\.Unix_error\(Unix\.EADDRINUSE, "bind",/.test(output);

// Keep startup diagnostics to fixed labels. Child output can contain private values.
function startupCause(output: string, bindCollision: boolean): string {
  if (bindCollision) return 'bind_collision';
  if (/^mesh-web: cannot create the token:/m.test(output)) return 'token_creation_failed';
  if (/^mesh-web: (?:MESH_PORT must be|refusing MESH_HOST=|agent-hooks\.json cannot be read:)/m.test(output)) return 'invalid_configuration';
  if (/^session-mesh: refusing to start: another process owns the session-request store/m.test(output)) return 'store_busy';
  return output.length === 0 ? 'no_output' : 'unrecognized_output';
}

export class SideStartupError extends Error {
  readonly bindCollision: boolean;

  constructor(probe: string, startup: string, phase: 'TCP' | 'startup banner', output: string) {
    const bindCollision = isBindCollision(output);
    super(`${probe} did not listen:\n${startup}, waiting for ${phase}, cause=${startupCause(output, bindCollision)}`);
    this.bindCollision = bindCollision;
  }
}

/** Retry a fresh, self-cleaning fixture only for a confirmed server bind collision. */
export async function retryBindCollision<T>(start: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try { return await start(); }
    catch (error) {
      if (attempt === 4 || !(error instanceof Error)
          || !/^mesh-web did not listen:\n/.test(error.message) || !isBindCollision(error.message)) throw error;
    }
  }
}
