---
kind: changed
---
- **Linux pair migrations can carry simple legacy web drop-ins.** With `--migrate-dropins`, simple
  `Environment=NAME=VALUE` assignments and `UMask=0077` move to pair mode; unsupported settings
  still stop before changes, and a failed health check restores the standalone unit and settings.
