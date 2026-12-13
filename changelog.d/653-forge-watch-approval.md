---
kind: changed
---
- **Agents ask for a forge watch and the owner approves it in the page.** An agent calls
  `watch.register` with a pull or merge request URL, a dialog asks the owner, and the watch
  starts at once with no restart. Credentials are one private file per forge host in
  `forge-watch/tokens/<host>`. The optional `MESH_FORGE_WATCH_AUTO_APPROVE` (`*` or a list of
  hosts) approves requests without a dialog. **Stop watching** in Session Info ends a watch.
  `MESH_FORGE_WATCH_CONFIG` is removed and ignored: Mesh no longer opens its file and imports
  none of its grants. Move each token to `tokens/<host>`, then unset the variable and delete
  the file.
  Watches that existed before the upgrade are stopped and agents must request them again. See
  [Forge watch](docs/configuration.md#forge-watch-pilot).
