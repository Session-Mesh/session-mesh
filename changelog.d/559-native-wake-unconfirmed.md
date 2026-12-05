---
kind: fixed
---
- **The native web server lists a wake nobody followed as unconfirmed.** `mesh-web` now reports
  `wake_unconfirmed` on a session of `GET /api/sessions` whose Claude or Codex wake line was not
  followed by a look at the inbox, as `server.py` does; the field was always absent, so the page
  never showed the unconfirmed state.
