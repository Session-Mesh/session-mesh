---
kind: added
---
- **A local session extension for other programs of your user, off by default.** With
  `MESH_LOCAL_EXTENSION=1`, `mesh-web` serves a `0600` Unix socket where a program pairs once
  you approve it, then lists only the session incarnations you granted it; a logout of every
  device forgets paired clients. Output streams and the page's panel come later. See
  [The local session extension](docs/operations.md#the-local-session-extension).
