---
kind: added
---
- **A History conversation can be resumed under a named account.** `POST /api/history/resume` accepts an
  optional `account` (an alias id): the conversation must be in that account's native profile folder,
  and the session starts with that account's context; otherwise the request is refused with 409.
