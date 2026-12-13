- **Eight runner commands share one native program.** Bundles store `work-read`, `work-write`,
  `work-mcp`, `mesh-logout-all`, `mesh-read`, `mesh-rename`, `mesh-attach` and `mesh-history`
  share one image. This preserves their command names and behaviour while reducing duplicate code.
