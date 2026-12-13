- **Four runner commands share one native program.** Bundles store `work-read`, `work-write`,
  `work-mcp` and `mesh-logout-all` as hardlinks to the same image, preserving their command names
  and behaviour while reducing duplicate native code.
