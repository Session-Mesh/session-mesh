---
kind: fixed
---
- **Recover Claude sessions whose first interaction never happened.** After a PTY host
  restart, Mesh offers an explicit empty resume when it has recorded that no first interaction
  reached the session. Missing or incomplete history keeps the offer available for recovery,
  and a bound account is revalidated before launch.
