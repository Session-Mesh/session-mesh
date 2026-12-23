# Terminal session links on mobile

Chromium capture at 390 × 844 from `tests/terminal-references-browser.test.ts`.
It shows the unavailable-session message after tapping `mesh://qa-missing-link`
in the synthetic `qa-mobile-link` session.

- [Unavailable session, 390 px](session-unavailable-390.png)

Build the native test dependencies, set `MESH_CHROMIUM` to the Chromium executable
and `MESH_PTYHOST_CMD` to the native PTY host, then regenerate the capture with:

```sh
MESH_SHOT_DIR=docs/review-artifacts/terminal-session-links-954 \
  node --experimental-strip-types --test --test-name-pattern='a tap on an unavailable mesh URI' tests/terminal-references-browser.test.ts
```
