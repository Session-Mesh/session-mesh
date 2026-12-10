---
kind: changed
---
- **Pair mode runs mesh-web alone, with no Python server behind it.** The installer no longer
  writes `session-mesh-backend.service` (`io.session-mesh.backend` on macOS) and removes the one an
  earlier installer wrote. `install.sh --pair disable` selects the Python server; run it before
  rolling back to a legacy release that requires the backend. An allowed rollback preserves the
  current mode.
  See [Pair mode](docs/operations.md#pair-mode-mesh-web-alone).
