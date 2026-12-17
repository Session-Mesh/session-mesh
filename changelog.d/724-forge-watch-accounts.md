---
kind: added
---
- **Forge watches can use several accounts on one host.** Configure read-only tokens under
  separate aliases and approve each named watch in the page. See
  [Forge watch configuration](docs/configuration.md#several-accounts-on-one-forge).
  Forge Watch stays disabled after rollback to an older release that cannot read the upgraded store.
  See [Rolling back](docs/operations.md#rolling-back).
