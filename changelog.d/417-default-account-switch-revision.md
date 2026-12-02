---
kind: fixed
---
- **The account badge offers a switch on default-account Claude and Codex sessions.** A fresh launch
  on the default account stored no context revision, so the badge never found one to switch from.
  The listing now derives it from the server environment; the switch route still compares it with
  the agent process's own default context and refuses when they differ.
