---
kind: changed
---
- **`scripts/agy-setup.sh install` no longer needs Python.** The Antigravity plugin is written by
  `mesh-platform agy-plugin`, found beside the board bridge, on `PATH`, in the release or in the
  development switch (`MESH_MESH_PLATFORM_CMD` names it explicitly).
