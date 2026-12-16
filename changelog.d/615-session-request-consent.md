---
kind: fixed
---
- **An agent's session request is no longer refused when no one can see it.** Only a visible,
  focused Mesh page asks, and the owner answers in an in-page dialog instead of the browser's
  confirm box, which a background tab or minimised window silently answered "no". Closing the
  dialog without answering leaves the request pending; only "No" refuses it. An answer given after
  the claim lease ran out is no longer dropped as "decided elsewhere".
