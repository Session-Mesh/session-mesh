---
kind: fixed
---
- **Behind mesh-web, the Vibe hooks sweeper no longer runs twice.** When mesh-web owns the state,
  its native sweeper removes the unclaimed hooks directories; the Python server now leaves them
  to it instead of sweeping the same directories at the same time.
