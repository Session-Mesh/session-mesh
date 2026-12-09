---
kind: changed
---
- **Boot-time daemons on macOS run pair mode.** `install.sh --at-boot` installs
  `io.session-mesh.backend` and `io.session-mesh.front` as daemons, and moves standalone daemons
  to them on its next run, after the usual sudo confirmation, which now says so; `--at-boot
  --pair disable` keeps standalone mode. See
  [Running at boot on a headless Mac](docs/operations.md#running-at-boot-on-a-headless-mac).
