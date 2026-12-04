---
kind: internal
---
- **mesh-web sweeps the Vibe hooks directories itself.** Every minute it deletes the
  `mesh-vibe-hooks` entries that no session of the PTY host claims and that are older than five
  minutes, as `server.py` does, never through a link and never outside that directory. The
  cleanup no longer depends on `server.py` once it is removed.
