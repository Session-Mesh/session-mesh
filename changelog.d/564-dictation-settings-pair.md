---
kind: changed
---
- **Pair operators: dictation is now configured for `mesh-web`.** In pair mode `mesh-web` runs the
  dictation worker, so `MESH_WHISPER_*` and `MESH_NODE` go in `~/.config/session-mesh/web.env`,
  which `session-mesh-web.service` reads, not in a drop-in (the installer refuses drop-ins on the
  pair's units). Rebuild `mesh-web` with `server.py` on a source install. See
  [Whisper dictation](docs/operations.md#whisper-dictation).
