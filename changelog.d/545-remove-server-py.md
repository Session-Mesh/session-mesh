---
kind: changed
---
- **Session Mesh no longer needs Python.** `server.py` and its modules are deleted; `mesh-web`
  serves the interface, and installs, the release bundles and the tests run without a Python
  interpreter. Standalone mode (`--pair disable`), which ran `server.py`, is removed: every install
  runs `mesh-web`. The command that listed and deleted stored demos
  (`scripts/demo-scene-maintain.py`) is removed with them and has no replacement yet.
