---
kind: fixed
---
- **A default-account Claude or Codex session whose conversation is gone restores as a shell.**
  Since the default account's context became part of the offer, such a restore was refused and the
  session could only be discarded. It comes back as a plain shell again when the transcript is
  missing from a default account folder that can be read; otherwise the offer is kept. See
  [Restoring sessions](docs/operations.md#restoring-sessions-after-a-pty-host-restart).
