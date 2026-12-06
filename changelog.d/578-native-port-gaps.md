---
kind: fixed
---
- **In pair mode, `mesh-web` honours `MESH_MESH_HISTORY_CMD` and `MESH_HISTORY_CMD`.** The
  conversation-name registry, the whiteboard store and the History database go to the helper these
  variables name, as with `server.py`. A failing registry or whiteboard helper fails the request; a
  History database helper that fails or answers late leaves History on its fallback results. A Pi
  session can switch account, and events keep being answered while another process holds the
  agent-mail lock.
