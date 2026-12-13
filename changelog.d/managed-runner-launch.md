---
kind: added
---
- **An operator can launch a managed output-only runner once.** The launcher takes a bearer from an
  external fd-3 provider and passes it only on runner stdin; its user unit does not restart after an
  uncertain signaling mutation. See [the launch guide](docs/managed-runner-launch.md).
