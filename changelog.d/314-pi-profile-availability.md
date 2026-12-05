---
kind: docs
---
- **The account-profile contract no longer says Pi profiles are never offered.** The sentence that
  called the Pi availability flag always false is removed: for an account ID it is true when an
  enabled, non-managed Pi profile has that ID, the rule the other backends follow once such an
  OpenCode or Pi profile exists. See
  [Native account-profile contract](docs/backend-account-profiles.md).
