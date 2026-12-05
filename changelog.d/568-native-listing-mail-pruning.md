---
kind: fixed
---
- **Agent mail for sessions that are gone is pruned again.** The native session listing never
  released the mail pruning and its mailbox knew no restore offers, so messages, wakes and
  approval requests for ended sessions stayed in `agent-mail.json` for ever. Pruning is held at
  start, released by the first durable listing round, and keeps the mail of sessions a restore
  can still bring back.
