# Native Projects gate: one bounded baseline comparison

## Scope and baseline

Exactly one run of `tests/projects-workspace.test.ts`; no retries or other tests. No root/source edits or opam mutation.

The disposable worktree `/var/tmp/pins-555-base-14161392` was clean before switching from detached `14161392` to detached `9547ca8140cd25e4ce4d7ff833689705d0afda2a`, the fetched `origin/main`. Its existing `node_modules` symlink resolves to the feature worktree's current dependencies. Temporary `.venv` and `ocaml/_build` symlinks were created, resolved and verified against the root worktree's current environment/build; they were removed after the run. `git status --short` is empty again.

Before running, `cmp` verified that installed `mesh-ptyhost` and `mesh-history` binaries are byte-identical to the root worktree's rebuilt `ocaml/_build/default/bin/mesh_ptyhost_main.exe` and `mesh_history_main.exe`. No missing native helper/probe error occurred.

## Exact command

Run in `/var/tmp/pins-555-base-14161392`:

```sh
umask 0022
PATH=~/.local/share/session-mesh/releases/v0.3.0-nightly.20261205/runtime/node/bin:~/.opam/session-mesh/bin:$PATH \
TMPDIR=/var/tmp/p555 \
MESH_CHROMIUM=~/.cache/ms-playwright/chromium-1208/chrome-linux64/chrome \
MESH_PYTHON=~/tools/session-mesh/reorder-pins-555/.venv/bin/python \
MESH_PTYHOST_CMD=~/.opam/session-mesh/bin/mesh-ptyhost \
MESH_NATIVE_PTYHOST=~/.opam/session-mesh/bin/mesh-ptyhost \
MESH_REQUIRE_NATIVE_PROJECTS=1 \
MESH_MESH_HISTORY_CMD=~/.opam/session-mesh/bin/mesh-history \
LANG=C.UTF-8 LANGUAGE=en \
node --experimental-strip-types --test tests/projects-workspace.test.ts
```

Raw log: `/tmp/reorder-pins-projects-baseline.log`. Feature comparison log: `/tmp/reorder-pins-rebased-projects.log`. Raw Playwright logs include disposable fixture authentication headers and should not be published verbatim.

## Results

Baseline exit **1**: **5 tests, 3 passed, 2 failed, 0 skipped**, 22.4 seconds. Rebased feature: **5 tests, 2 passed, 3 failed, 0 skipped**, 48.2 seconds.

| Case | Exact main 9547ca81 | Rebased feature | Attribution supported by this run |
|---|---|---|---|
| Owner API pipeline source/settings validation | Pass | Pass | No observed difference |
| Projects create/settings/conflict/reconcile, 1280px | Failure at line 253: saved project count **1**, expected **2** | `route.fetch: Request context disposed` at line 244 | Same scenario fails on baseline, but the reported errors differ; do not call the assertions identical |
| Projects create/settings/conflict/reconcile, 390px | `route.fetch: Request context disposed` at line 244 | Same error and line | Exact reported failure reproduced on baseline |
| Git-only observation/README, 1280px | Pass | `page.waitForRequest` timeout after 30 seconds at line 514 | Feature failure not reproduced on baseline; attribution unresolved |
| Git-only observation/README, 390px | Pass | Pass | No observed difference |

The 1280px baseline count assertion belongs to the lost-acknowledgement creation section. Its route handler fetches the real `project_create` request then aborts the browser response (line 244); after the uncertain-state button appears, line 253 expects two projects on disk. This locates the baseline failure in the same section as the feature's disposed-context error, but does not prove a shared causal sequence.

The observation timeout at line 514 waits for a new `project_observation_start` after advancing the test clock. It passed on this baseline run. One successful baseline run does not establish that the feature failure is timing-related, nor does it exclude a feature regression. No further run was performed under the bounded request.

**Conclusion:** the native Projects gate remains failing. One feature error is reproduced exactly on current main; a second scenario fails on main with a different reported error; the desktop observation timeout remains unattributed. This comparison does not justify QA GO.
