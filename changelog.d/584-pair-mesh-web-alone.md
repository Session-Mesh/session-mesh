---
kind: changed
---
- **Pair mode runs mesh-web alone, with no Python server behind it.** The installer no longer
  writes `session-mesh-backend.service` (`io.session-mesh.backend` on macOS) and removes the one an
  earlier installer wrote. `install.sh --pair disable` switches to the Python server. If rolling
  back to a legacy release that requires the backend, disable pair mode before running
  `install.sh --rollback`; rollback preserves the current mode.
  See [Pair mode](docs/operations.md#pair-mode-mesh-web-alone).
