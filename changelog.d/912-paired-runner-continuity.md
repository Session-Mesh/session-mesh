---
kind: changed
---
- **A paired browser can return to the same terminal after a network change.**
  Mesh waits for connectivity before reconnecting and keeps a verified renewal
  even if the session list has not arrived yet. Owners can also
  [update the authorized sessions](docs/managed-runner-launch.md#refreshing-a-personal-runners-session-list)
  for the next connection without restarting the runner.
