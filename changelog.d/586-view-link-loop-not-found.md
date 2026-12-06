---
kind: fixed
---
- **A document behind a symbolic link loop is "not found".** The native web server answered
  `/api/view` and the document page for such a path with an internal error (500); it now answers
  404, as for a missing file, naming only the path that was asked for.
