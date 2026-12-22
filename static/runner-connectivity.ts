// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// A frozen tab can miss the online event. Check again on foreground or
// restoration and release all listeners before handing control to the caller.
export function whenOnline(view: Window, stop: AbortSignal, resume: () => void): void {
  if (stop.aborted) return;
  const handled = new AbortController();
  const signal = AbortSignal.any([stop, handled.signal]);
  const check = () => {
    if (signal.aborted || view.navigator.onLine === false) return;
    handled.abort();
    resume();
  };
  view.addEventListener('online', check, {signal});
  view.addEventListener('pageshow', check, {signal});
  view.document.addEventListener('visibilitychange', () => {
    if (!view.document.hidden) check();
  }, {signal});
  check();
}

export function waitForNetwork(view: Window, stop: AbortSignal): Promise<void> {
  if (stop.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const done = () => {
      stop.removeEventListener('abort', done);
      resolve();
    };
    stop.addEventListener('abort', done, {once: true});
    whenOnline(view, stop, done);
  });
}
