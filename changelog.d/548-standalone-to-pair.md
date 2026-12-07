---
kind: changed
---
- **Standalone installs move to pair mode on their next rerun or upgrade, and mesh-web creates the
  token.** The pair takes the same port, configuration directory and data, so signed-in browsers
  stay signed in; `install.sh --upgrade --pair disable` keeps `server.py` alone for that run
  (from a release older than this one, upgrade first, then run `install.sh --pair disable`).
  `mesh-web` now creates the master token and the cookie generation when no server has. See
  [Pair mode](docs/operations.md#pair-mode-mesh-web-in-front-of-serverpy).
