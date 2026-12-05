---
kind: fixed
---
- **The account badge shows the alias label again.** The native session listing gave the alias id
  (`work`) as `account_label`, so the row badge and the pane header ignored the declared label and
  the per-backend label of a native profile. The listing now reads the declared aliases.
