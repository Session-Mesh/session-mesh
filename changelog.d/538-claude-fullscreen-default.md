---
kind: changed
---
- **New Claude Code sessions start in its fullscreen renderer.** Sessions already started keep
  their renderer when restored, whatever `MESH_CLAUDE_TUI` says later; the variable governs new
  launches (`default` restores the classic renderer). A `tui` in the command's own `--settings`
  is kept. See [Configuration](docs/configuration.md).
