---
kind: fixed
---
- **Runner reconnection waits for connectivity during a network change.**
  If a second outage lasts longer than the reconnect delay, Mesh waits until
  the browser is online before selecting the runner. If sign-in expires in
  the meantime, Mesh remembers which terminal to request after sign-in.
