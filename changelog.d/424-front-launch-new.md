---
kind: internal
---
- **The OCaml front can start sessions.** In the test server with every native group,
  `POST /api/new` runs natively on a launch owner (the launch settings, account checks, agent
  helpers, conversation claim and session token of `server.py`), compared with `server.py` on a
  real PTY host with fake agent programs. `mesh-web` still forwards it.
