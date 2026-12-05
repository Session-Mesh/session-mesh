---
kind: changed
---
- **Pair mode: `mesh-web` serves dictation itself.** The six `/api/transcribe*` routes and the
  Whisper worker now run in `mesh-web`, so dictation keeps answering while `server.py` is down.
  `MESH_WHISPER_*` and `MESH_NODE` go in `~/.config/session-mesh/web.env`, which
  `session-mesh-web.service` reads, not in a drop-in (the installer refuses drop-ins on the
  pair's units). Rebuild `mesh-web` with `server.py` on a source install. See
  [Whisper dictation](docs/operations.md#whisper-dictation).
