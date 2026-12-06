// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

/** Python's Linux and macOS errors for a failed TCP bind, and mesh-web's (MESH_HARNESS_BACKEND=native): Eio's
 * io_uring backend wraps the error in Eio.Io, its POSIX backend (macOS, or EIO_BACKEND=posix) raises it bare. */
export const isBindCollision = (output: string): boolean =>
  /OSError: \[Errno (?:98|48)\] error while attempting to bind[^\n]*address already in use/i.test(output)
  || /Unix_error \(Address already in use, "bind",/.test(output)
  || /Unix\.Unix_error\(Unix\.EADDRINUSE, "bind",/.test(output);

/** Retry a fresh, self-cleaning fixture only for a confirmed server bind collision. */
export async function retryBindCollision<T>(start: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try { return await start(); }
    catch (error) {
      if (attempt === 4 || !(error instanceof Error)
          || !/^(?:server\.py|mesh-web) did not listen:\n/.test(error.message) || !isBindCollision(error.message)) throw error;
    }
  }
}
