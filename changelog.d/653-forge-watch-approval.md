---
kind: changed
---
- **Agents ask for a forge watch and the owner approves it in the page.** An agent calls
  `watch.register` with a pull or merge request URL, a dialog asks the owner, and the watch
  starts at once with no restart. Credentials are one private file per forge host in
  `forge-watch/tokens/<host>`. The optional `MESH_FORGE_WATCH_AUTO_APPROVE` (`*` or a list of
  hosts) approves requests without a dialog. **Stop watching** in Session Info stops a watch;
  the stopped watch stays listed there with **Resume watching**, and a new request of the agent
  for it waits for the owner, even with auto-approve. A watch whose event history reaches its
  limit stops: Session Info marks it "stopped: event limit reached" and the agent receives one
  notice saying so.
  `MESH_FORGE_WATCH_CONFIG` is removed and ignored: Mesh no longer opens its file and imports
  none of its grants. Move each token to `tokens/<host>`, then unset the variable and delete
  the file.
  Watches that existed before the upgrade end (they cannot be resumed) and agents must request
  them again. See
  [Forge watch](docs/configuration.md#forge-watch-pilot).
