---
kind: fixed
---
- **Keep default configuration consistent at creation and restore.** Claude retains its implicit
  or explicit global configuration layout; Codex retains the selected `CODEX_HOME`. New sessions
  record this choice, and ambiguous older Claude bindings are refused before launching. At startup,
  Mesh detects the conventional legacy and redirected files and offers local migration guidance
  without reading or modifying their contents. See
  [Claude configuration migration](docs/operations.md#claude-global-configuration-migration).
