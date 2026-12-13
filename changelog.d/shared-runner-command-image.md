- **The Runner commands share one native image.** All 16 public Runner names use one
  image, and `mesh-event` keeps a separate client image. Bundles hardlink 14 Runner paths;
  `mesh-sessions` and `mesh-claude-wake` remain unbundled, and checkout-only
  `demo-maintain` is not installed. Uncertain acknowledged input survives a halted
  reconnect until its session incarnation is confirmed obsolete, without resending input
  or releasing its lease. Newly received session events survive older listing rounds, and
  opened project targets are remembered before refreshing their independent badge count.
