---
kind: changed
---
- **The whiteboard store is native.** Whiteboard documents, their history and restore are served by
  the `mesh-history` helper, which source installs must already provide for conversation names.
  While it is missing or failing, restoring a lost session from the page is refused and the offer
  keeps its whiteboard for a retry. See [Operations](docs/operations.md).
