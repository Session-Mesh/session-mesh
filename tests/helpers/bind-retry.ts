// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

/** mesh-web's error for a failed TCP bind on a port another listener holds: Eio's io_uring backend wraps the error
 * in Eio.Io, its POSIX backend (macOS, or EIO_BACKEND=posix) raises it bare. */
export const isBindCollision = (output: string): boolean =>
  /Unix_error \(Address already in use, "bind",/.test(output)
  || /Unix\.Unix_error\(Unix\.EADDRINUSE, "bind",/.test(output);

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
