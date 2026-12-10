---
kind: added
---
- **Transport adapters can declare scoped session listings.** The UI now distinguishes sessions that
  leave a scope from sessions that end and hides explicitly revoked incarnations. Adapters can also
  declare output-only terminals. These keep output and history visible while disabling input and
  resize frames. A silent host report preserves attached panes, and a same-name replacement binds
  the pane to its new incarnation.
