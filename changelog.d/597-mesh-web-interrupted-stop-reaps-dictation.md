---
kind: fixed
---
- **A signal during `mesh-web`'s stop no longer leaves the dictation worker running.** SIGINT now
  stops `mesh-web` as SIGTERM does, and a further SIGTERM or SIGINT while it stops no longer ends
  it early: the worker is stopped, killed after 3 s if it has not exited, and its private socket
  directory removed. See
  [Pair mode](docs/operations.md#pair-mode-mesh-web-in-front-of-serverpy).
