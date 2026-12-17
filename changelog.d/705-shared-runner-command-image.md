- **The native bundle shares two images.** Nineteen public command names resolve to canonical
  Runner and Client executables; legacy names are hardlinks, preserving arguments and process
  lifetimes. The bundle records seventeen native paths backed by those two images. `mesh-sessions`
  and `mesh-claude-wake` remain source-only, and checkout-only `demo-maintain` is not installed.
  Uncertain acknowledged input survives a halted reconnect until its session incarnation is
  confirmed obsolete, without resending input or releasing its lease. Newly received session events
  survive older listing rounds, and opened project targets are remembered before refreshing their
  independent badge count.
  A terminal that finishes connecting keeps focus on a control the user selected meanwhile.
