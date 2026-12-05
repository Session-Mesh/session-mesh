---
kind: changed
---
- **Deleting stored demos no longer needs Python.** The maintenance command is now a native
  program, `mesh_demo_maintain_main` (run from a checkout with `dune exec`), with the same `list`
  and `delete` commands and the same refusals, with one addition: `--created` and
  `--expected-current` take plain decimal numbers only, so a value with underscore separators
  (`1_700`), which the Python script accepted, is now refused. See
  [Deleting stored demos](docs/demo-scene-v0.md#deleting-stored-demos).
