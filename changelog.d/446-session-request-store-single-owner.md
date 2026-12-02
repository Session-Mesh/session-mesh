---
kind: fixed
---
- **A second server on the same configuration directory no longer cancels a running session
  action.** `server.py` and mesh-web take an exclusive lock on `session-requests.sqlite3.lock`
  before opening the session-request store; a second one exits with "refusing to start: another
  process owns the session-request store" instead of marking the first one's action as unknown.
