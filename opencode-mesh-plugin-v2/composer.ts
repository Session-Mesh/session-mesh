// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

interface TuiContext {
  ui: {
    router: { current(): { type: string; sessionID?: string } };
    slot(input: {
      append: 'session.composer.top';
      render(input: { sessionID?: string }): null;
    }): void;
  };
}

/** Observe one rendering of the expected conversation's composer. */
export function observeSessionComposer(
  context: TuiContext,
  expectedSession: string,
  ready: (sessionID: string) => void,
): void {
  let observed = false;
  context.ui.slot({
    append: 'session.composer.top',
    render(input) {
      const route = context.ui.router.current();
      if (!observed && route.type === 'session' && route.sessionID === expectedSession
          && input.sessionID === expectedSession) {
        observed = true;
        ready(expectedSession);
      }
      return null;
    },
  });
}
