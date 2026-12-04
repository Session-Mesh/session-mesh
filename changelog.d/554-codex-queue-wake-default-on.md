---
kind: changed
---
- **The Codex `codex queue` wake is on by default.** A Codex session whose conversation the mesh
  knows exactly is woken with a fixed line when agent mail arrives, without typing into its
  terminal. Set `MESH_CODEX_QUEUE_WAKE=0` in the web server's environment to turn it off; only the
  exact value `0` does. See
  [Waking Codex with codex queue](docs/operations.md#waking-codex-with-codex-queue).
