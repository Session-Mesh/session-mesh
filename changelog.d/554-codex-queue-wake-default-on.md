---
kind: changed
---
- **The Codex `codex queue` wake is on by default.** A Codex session whose conversation the mesh
  knows exactly is woken with a fixed line when agent mail arrives, without typing into its
  terminal. Set `MESH_CODEX_QUEUE_WAKE=0` in the web server's environment to turn it off; only the
  exact value `0` does. A conversation is woken at most once every 5 seconds; a wake inside that
  window is retried shortly after. See
  [Waking Codex with codex queue](docs/operations.md#waking-codex-with-codex-queue).
