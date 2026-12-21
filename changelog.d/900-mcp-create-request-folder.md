---
kind: added
---
- **Place a session created through MCP in a session-list folder.** `session.create_request`
  accepts an optional `folder`, the exact name of an existing Mesh session-list folder. The
  approval dialog shows it, and after approval the new session is placed in it. If the folder is
  gone before the launch, the request fails and no session starts; Mesh never places the session
  in another folder.
