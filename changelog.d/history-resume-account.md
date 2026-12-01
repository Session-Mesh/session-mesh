---
kind: added
---
- **A History conversation can be resumed under a named account.** History now also indexes the
  Claude and Codex conversations kept in the account profiles' folders. When a conversation is also
  kept in an account's folder, its card offers a choice of account (default: no account, as before),
  and `POST /api/history/resume` accepts an optional `account`: the session starts in the folder the
  transcript names, bound to that account's profile; a conversation not in the account's folder is
  refused with 409.
