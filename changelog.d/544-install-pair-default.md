---
kind: changed
---
- **A first install runs mesh-web in front of server.py, and the helper commands are native.** A
  new install starts pair mode (`install.sh --pair disable` keeps `server.py` alone); it falls back
  to standalone mode, with a warning, where the pair cannot run. Existing installs keep their mode.
  Bundles and releases ship the OCaml `mesh-attach`, `mesh-event` and `mesh-rename` in place of the
  Python commands, and the installer links them like `mesh-open`. See
  [Pair mode](docs/operations.md#pair-mode-mesh-web-in-front-of-serverpy).
