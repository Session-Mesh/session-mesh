---
kind: internal
---
- **The front can answer the whiteboard writes and the document opens on its state hub.** `PUT
  /api/board/@self`, `PUT /api/board/{name}`, the two whiteboard `revision/restore` routes, `POST
  /api/demo-scene/@self/open-named`, `POST /api/open` and `POST /api/stat` are bound when the hub
  runs the session listing, which then also serves the open queue. `POST /api/stat` no longer
  fails for a session that has a board or demo command queued.
