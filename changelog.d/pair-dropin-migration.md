---
kind: changed
---
- **A drop-in of `session-mesh.service` moves to pair mode after you confirm it.** A rerun, an
  upgrade or `--pair enable` lists each line of the drop-ins and where it goes (`Environment=` to
  `~/.config/session-mesh/web.env`, `MESH_PORT` to the units, `UMask=0077` and an
  `UnsetEnvironment=` without effect to nothing), asks on a terminal, then keeps the files in
  `session-mesh.service.d.pre-pair`, removes them and switches; if the pair does not answer, they
  come back with standalone mode. Without a terminal, pass `--migrate-dropins`. Settings the pair
  cannot carry (`ExecStart=`, `EnvironmentFile=`, other directives) are refused before any change.
  The pair's units now set `UMask=0077`, and `session-mesh-backend.service` reads `web.env` too. See
  [Drop-ins of session-mesh.service](docs/operations.md#drop-ins-of-session-meshservice).
