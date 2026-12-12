---
kind: fixed
---
- **The server exits cleanly when a session snapshot finishes during shutdown.** A final update
  arriving after an explicit stop no longer escapes as an uncaught error.
