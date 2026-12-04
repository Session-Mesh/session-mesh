---
kind: internal
---
- **mesh-web sweeps the Vibe hooks directories itself.** Every minute it deletes the
  `mesh-vibe-hooks` entries that no session of the PTY host claims and that are older than five
  minutes, as `server.py` does, and unlinks a link inside them without entering it. Unlike
  `server.py`, it also refuses a hooks root that is a link or belongs to another user; that refusal
  takes effect once the `server.py` sweeper, which still runs behind mesh-web, is removed. The
  cleanup no longer depends on `server.py` once it is removed.
