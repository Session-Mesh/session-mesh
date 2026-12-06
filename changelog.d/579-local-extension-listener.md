---
kind: added
---
- **A local session extension for other programs of your user, off by default.** With
  `MESH_LOCAL_EXTENSION=1`, `mesh-web` serves a `0600` Unix socket where a program pairs once
  you approve it, then lists the session incarnations you granted it and reads their output,
  their history only with a right of its own; a revocation ends its streams before it is
  acknowledged, and a logout of every device forgets paired clients. The page's panel comes
  later. See
  [The local session extension](docs/operations.md#the-local-session-extension).
