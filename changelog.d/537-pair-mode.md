---
kind: added
---
- **mesh-web can run in front of server.py as installed services (pair mode).** It is off by
  default: `install.sh --pair enable` turns it on, `--pair disable` goes back to `server.py` alone,
  and upgrades keep the mode they find. A start refused on the session-request store's lock now
  exits with status 75, which the units do not restart. See
  [Pair mode](docs/operations.md#pair-mode-mesh-web-in-front-of-serverpy).
