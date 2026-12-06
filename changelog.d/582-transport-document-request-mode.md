---
kind: added
---
- **A transport adapter can show documents in their pane without the page loading them from its
  origin.** Under `documents: "request"` (off unless an adapter declares it), a file, a rendered
  Markdown file, an HTML page without its scripts, or a static demo scene is read through the
  adapter (at most 4 MiB) and shown in a frame with an empty sandbox and its own
  Content-Security-Policy. Its links and images are not followed, and the frame says so; an SVG
  file is shown as its source. Images, PDFs, the whiteboard and interactive demos are refused with
  a message, as are new tabs. The local mesh (`same-origin`) is unchanged. See
  `static/transport-contract.ts`.
