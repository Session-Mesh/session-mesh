# Notes Artifacts share links

Synthetic catalogue with two shares bearing the same title, separated by a revoked share.
The visible captions remain unchanged. The two actionable shares have these accessible names
in the browser link list.

| English | French |
| --- | --- |
| Open share 1 — Shared copy | Ouvrir le partage 1 — Shared copy |
| Open share 2 — Shared copy | Ouvrir le partage 2 — Shared copy |

Chromium screenshots from `tests/session-artifacts-browser.test.ts`:

- [English, 390 px](notes-artifacts-en-390.png)
- [English, 1440 px](notes-artifacts-en-1440.png)
- [French, 390 px](notes-artifacts-fr-390.png)
- [French, 1440 px](notes-artifacts-fr-1440.png)

The browser test checks that each share link is at least 44 px high with a coarse pointer,
fits within its row, and does not clip its text. At 1440 px it verifies the desktop inline
layout remains in use. The screenshots use synthetic Note and share data.

To regenerate them, set `MESH_CHROMIUM` to the Chromium executable and run:

```sh
npm run build:pane-actions
MESH_SHOT_DIR=docs/review-artifacts/notes-artifacts-942 \
  node --experimental-strip-types --test tests/session-artifacts-browser.test.ts
```
