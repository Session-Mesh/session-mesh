---
kind: fixed
---
- **Copy on select works in Firefox.** The clipboard is now written inside the mouse release
  itself, with a synchronous fallback, instead of from a timer that Firefox refused. A refused
  copy shows its notice each time (at most once every few seconds), not once per page load.
