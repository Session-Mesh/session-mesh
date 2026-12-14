// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Loaded first on the hosted callback document. Keep the response in this document's memory
// while clearing the address bar before any other application script runs.
declare global {
  interface Window { MESH_TAKE_PUBLIC_CALLBACK?: () => string | null }
}

let callback: string | null = window.location.href;
window.history.replaceState(null, '', window.location.pathname);
Object.defineProperty(window, 'MESH_TAKE_PUBLIC_CALLBACK', {
  configurable: false,
  writable: false,
  value: () => {
    const value = callback;
    callback = null;
    return value;
  },
});

export {};
