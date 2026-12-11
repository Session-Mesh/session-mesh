---
kind: added
---
- **A local extension client can see that its output stream was admitted.** A client that names the
  `output.admitted` feature in its `hello` receives an `output.admitted` event, with the incarnation
  and whether the history was granted, before any output of the stream; a refused or cancelled
  request never gets it. Clients that do not ask for it see the same frames as before. See
  [Output streams](docs/local-extension.md#output-streams).
