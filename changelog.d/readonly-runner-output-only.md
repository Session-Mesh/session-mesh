---
kind: added
---
- **A manual output-only runner can stream an observed session over WebRTC.** It checks
  operator-provided SHA-256 DTLS pins before applying remote descriptions and sends PTY output
  only over its data channel. See [the runner instructions](docs/transport-adapter.md#experimental-output-only-runner).
