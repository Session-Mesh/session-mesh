---
kind: changed
---
- **Pair mode runs mesh-web alone, with no Python server behind it.** The installer no longer
  writes `session-mesh-backend.service` (`io.session-mesh.backend` on macOS) and removes the one an
  earlier installer wrote; `install.sh --pair disable` or `--rollback` goes back to a Python server.
  See [Pair mode](docs/operations.md#pair-mode-mesh-web-alone).
