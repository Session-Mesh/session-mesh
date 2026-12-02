---
kind: internal
---
- **The OCaml front answers stopping a session and discarding a restore offer.** In the test server
  with every native group, `POST /api/kill/{name}` and `POST /api/restore/discard` run natively,
  compared with `server.py` on a real PTY host; the front's listing and lifecycle code now share
  the same file and application locks. `mesh-web` still forwards both routes.
