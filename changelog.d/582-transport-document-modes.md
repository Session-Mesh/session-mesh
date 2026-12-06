---
kind: added
---
- **A transport adapter that cannot serve documents gets a clear message instead of a page load.**
  Under `documents: "unsupported"`, the document, whiteboard and demo panes and the Projects
  document panel say that documents cannot be shown over this connection. A reload, "Open in an
  external tab" and Ctrl/Cmd-click on a path are refused with the same message, and nothing is
  loaded from the page's origin. The local mesh (`same-origin`) is unchanged. The limits are listed
  in `static/transport-contract.ts`.
