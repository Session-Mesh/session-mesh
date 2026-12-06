---
kind: changed
---
- **Bundles no longer ship a Python runtime.** A release bundle holds mesh-web, the native programs
  and Node only; its installs run pair mode (mesh-web alone) and refuse `--pair disable`. To run
  `server.py` again, roll back to a release whose bundle still has one (`install.sh --rollback`).
