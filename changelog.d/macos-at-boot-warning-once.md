---
kind: fixed
---
- **macOS: the `--at-boot` pair-mode warning is given once.** The note that boot-time daemons use
  the web job, and that pair mode is for launchd agents only, is printed when the daemons are
  first installed, no longer on every rerun or upgrade.
