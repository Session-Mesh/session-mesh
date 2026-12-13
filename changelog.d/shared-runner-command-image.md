- **Six runner commands share one native program.** Bundles store `work-read`, `work-write`,
  `work-mcp`, `mesh-logout-all`, `mesh-read` and `mesh-rename` as hardlinks to one image.
  This preserves their command names and behaviour while reducing duplicate native code.
