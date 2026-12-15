---
kind: changed
---
- **Forge watches slow down when a request is quiet.** Checks start a minute apart and
  gradually reach one hour. Closed and merged requests are checked hourly. Mesh reuses
  unchanged pages and pauses checks when the forge reports little quota left. The main
  Mesh page shows a startup notice when forge watch cannot start, with guidance
  for fixing the credential directory or checking the server logs.
