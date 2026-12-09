---
kind: changed
---
- **A drop-in of `session-mesh.service` moves to pair mode after you confirm it.** A rerun, an
  upgrade or `--pair enable` lists each line of the drop-ins and where it goes (`Environment=` to
  `~/.config/session-mesh/web.env`, `MESH_PORT` to the units, `UMask=0077` and the unset variables
  of a mesh session to what the units already do; another `UnsetEnvironment=` name is shown as not
  carried, and refused while the user manager sets it), asks on a terminal, then keeps the files in
  `session-mesh.service.d.pre-pair`, removes them and switches; if the pair does not answer, they
  come back with standalone mode. Without a terminal, pass `--migrate-dropins`. Settings the pair
  cannot carry (`ExecStart=`, `EnvironmentFile=`, other directives) are refused before any change.
  The web units of either mode now read `web.env` (`--pair disable` keeps its settings) and unset
  the variables of a mesh session (`session-mesh.service` only while it runs, in standalone mode); the pair's units set `UMask=0077`. See
  [Drop-ins of session-mesh.service](docs/operations.md#drop-ins-of-session-meshservice).
