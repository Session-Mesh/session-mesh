---
kind: added
---
- **An output-only transport adapter can deliver terminal history in blocks.** With
  `terminalHistory: "blocks"`, it sends the history as several frames followed by an end-of-history
  marker, also when the history is empty; the pane shows that it is loading the history until the
  marker, then an idle terminal, and ends the wait after 15 seconds with a plain notice. The local
  mesh is unchanged. See
  [Transport adapter](docs/transport-adapter.md#output-only-terminals-and-history-in-blocks).
