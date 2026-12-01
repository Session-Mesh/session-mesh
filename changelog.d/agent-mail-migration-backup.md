---
kind: fixed
---
- **The agent mailbox is backed up before a migration and a newer file is left untouched.** The
  previous file is kept as `agent-mail.json.v<N>.bak`; a file written by a newer version is refused
  with an error instead of being moved aside as corrupt.
