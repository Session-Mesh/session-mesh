- **Five runner commands share one native program.** Bundles store `work-read`, `work-write`,
  `work-mcp`, `mesh-logout-all` and `mesh-read` as hardlinks to the same image. This preserves
  their command names and behaviour while reducing duplicate native code.
