# Reorder pins baseline diagnostics

Read-only investigation; no repository source or assertions changed. Exact base is detached `14161392` at `/var/tmp/pins-555-base-14161392`, with only an untracked `node_modules` symlink. Peer baseline `616562e4` at `/var/tmp/pins-555-peer-baseline` includes #573 and #563 and is not equivalent to exact main.

## Runtime

Commands run in the stated worktree with:

```sh
export PATH=~/.local/share/session-mesh/releases/v0.3.0-nightly.20261205/runtime/node/bin:~/.opam/session-mesh/bin:$PATH
export TMPDIR=/var/tmp/mesh-pins-555
export MESH_CHROMIUM=~/.cache/ms-playwright/chromium-1208/chrome-linux64/chrome
export MESH_PYTHON=<checkout>/.venv/bin/python
export MESH_PTYHOST_CMD=~/.opam/session-mesh/bin/mesh-ptyhost
export MESH_MESH_HISTORY_CMD=~/.opam/session-mesh/bin/mesh-history
export LANG=C.UTF-8 LANGUAGE=en
```

No opam mutation performed. Node is v24.11.1; local `copilot --version` reports 1.0.86.

## Confirmed existing failure: real Copilot mouse mode

Exact original test command, on feature, exact base, and peer base:

```sh
node --experimental-strip-types --test --test-reporter=tap \
  --test-name-pattern='the real Copilot CLI in the page desktop' \
  tests/copilot-terminal-browser.test.ts
```

All three exit 1, 0 passes / 1 failure, at the same mode assertion (`:212` in feature/exact base; `:213` peer): expected `['alternate', 'any', true]`, actual `['alternate', 'drag', true]`. The assertion is before the wheel-scroll check. This mismatch predates #555. No interpretation of the mode change as harmless, and no assertion weakened.

Evidence:
- `/tmp/pins-copilot-history-env.log` (feature; test 9.82 seconds)
- `/tmp/pins-copilot-exact-base-history-env.log` (exact base; test 10.00 seconds)
- `/tmp/pins-copilot-peer-base-history-env.log` (peer base; test 9.99 seconds)

Earlier combined runs omitted `MESH_MESH_HISTORY_CMD`, causing foreground-agent discovery timeouts in the Copilot replay and real-agent cases. Those timeouts are an invocation setup difference, not evidence for the original mode assertion. The corrected commands above supersede them.

## Confirmed existing configuration fixture failures

Feature and exact base both failed `tests/config-edit-hardening.test.ts:224` and `tests/config-edit-route.test.ts:41` with ENOENT reading the disposable fixture's `home/work/token`. This is before the disabled-agent/auth assertions. Correct-runtime reruns including `MESH_MESH_HISTORY_CMD` reproduce the same ENOENT on both feature and exact base; see `/tmp/pins-more-failures-feature.log` and `/tmp/pins-more-failures-base.log`.

The peer baseline passes both configuration cases. Its #573 commit `cf28a820` changes `tests/helpers/config-edit-mesh.ts` from assigning `where.env.PATH` to calling `setFixturePath`; `tests/mesh-server-lib.ts` restores fake-agent PATH after the system login profile. This fixture difference explains why the peer baseline is not a suitable unmodified-main comparison for these cases.

Initial evidence: `/tmp/pins-failures-focused.log`, `/tmp/pins-failures-exact-base.log`, `/tmp/pins-failures-baseline.log`. Feature and exact-base combined results were each 31 passes / 5 failures, including the three invocation-related Copilot timeouts described above; peer was 33 / 3.

## Unresolved original failure: pending/disposed dictation preference access

`tests/browser/dictation.test.ts:549` failed in the broad Node run, but passed earlier during the same script's frontend checks. Full spec reporter has not yet emitted the original assertion details.

Focused command:

```sh
node --experimental-strip-types --test --test-reporter=tap \
  --test-name-pattern='pending/disposed Mesh controllers' tests/browser/dictation.test.ts
```

Feature: initial pass plus five independent repeat passes. Exact base: five independent repeat passes. No failures or skips in these focused runs. This does not establish a cause or baseline attribution for the original failure.

Evidence: `/tmp/pins-dictation-isolated.log`, `/tmp/pins-dictation-feature-repeats.log`, `/tmp/pins-dictation-base-repeats.log`.

## Additional cases under investigation

Correct-runtime focused TAP reruns of installer, launch-option, and configuration cases completed on feature and exact base. Both exit 1 with 5 passes / 4 failures across 9 selected tests:

```sh
node --experimental-strip-types --test --test-reporter=tap --test-concurrency=1 \
  --test-name-pattern='back to a 0.1.x release of native programs|installs the bundle of its tag|per-agent launch options|a pending agent request|only the owner cookie' \
  tests/install-logout-all-link.test.ts tests/install-release.test.ts \
  tests/launch-options-checks.test.ts tests/config-edit-hardening.test.ts tests/config-edit-route.test.ts
```

Logs: `/tmp/pins-more-failures-feature.log`, `/tmp/pins-more-failures-base.log`.

## Confirmed existing installer failures

- `tests/install-logout-all-link.test.ts:62`: Linux rollback expects the `mesh-open` link to target `current/app/bin/mesh-open`; it still targets `current/bin/mesh-open`. Reproduces on feature and exact base with the same assertion, and on exact base under both umask 0077 and 0022. The companion macOS test passes. This is separate from the permission failure below.
- `tests/install-release.test.ts:34`: first-release install expects executable mode 0755 (493); actual is 0700 (448). Feature and exact base both reproduce under inherited shell umask 0077. Controlled exact-base rerun with only `umask 0022` changed passes this test. Log `/tmp/pins-install-base-umask022.log` has 2 passes / 1 failure, where the remaining failure is the separate rollback-link assertion.

The umask comparison command is the common runtime plus `umask 0022`, followed by:

```sh
node --experimental-strip-types --test --test-reporter=tap --test-concurrency=1 \
  --test-name-pattern='back to a 0.1.x release of native programs|installs the bundle of its tag' \
  tests/install-logout-all-link.test.ts tests/install-release.test.ts
```

## Launch-option setup failure explained and baseline reproduced

All four `tests/launch-options-checks.test.ts` cases pass on feature and exact base with TMPDIR=/var/tmp/mesh-pins-555 (about 14 seconds per file).

Read-only inspection of the full runner's actual environment shows `TMPDIR=/var/tmp/mesh-pins-555/sm.pMd4gE`: the suite's scratch preparation adds a suffix. The resulting fixture socket paths are 108, 109, 111, and 114 bytes, respectively; the native host limit is 107. A disposable direct native-host probe at 108 bytes exits 1 and prints `mesh-ptyhost: not starting: unusable runtime directory ... socket path ... is 108 bytes, over the 107 byte limit`.

Exact untouched base with the full runner's longer TMPDIR reproduces pi-extension's setup failure after 15.5 seconds at `tools/check-launch-options.ts:89`: `PTY host did not start`. Log: `/tmp/pins-launch-longtmp-base.log`. Command uses the common runtime with TMPDIR overridden to the above long path, then:

```sh
node --experimental-strip-types --test --test-reporter=tap \
  --test-name-pattern='per-agent launch options pi-extension' tests/launch-options-checks.test.ts
```

This setup problem predates #555 and is not an assertion about launch-option behavior. No test assertion or source was changed.

### Cleanup defect after the long-path launch-option failure

The exact-base diagnostic did not exit after its failed test: its `server.py` child remained alive. `startHarness` assigns `mesh = started` only after PTY readiness; its catch stops `mesh?.stop()`, so the started server is not cleaned up when PTY startup fails. After identifying only the diagnostic's server child (PID 1833113), I sent that child SIGTERM. The diagnostic runner then exited 1, 0 passes / 1 failure, and emitted its final TAP summary. Full-suite processes were not changed.

This explains why the full Node runner may continue waiting after the launch-option tests report failure. The reported 153-second overall diagnostic duration includes waiting for this cleanup investigation; the failing test itself took 15.5 seconds.

## Final app-adjacent failure classification (source 400d63a3)

Full Node run: exit 1; 9,290 tests, 9,158 passed, 57 failed, 75 skipped. The original failure details are in `/tmp/reorder-pins-full-failures.log`. The earlier fixture/CLI/baseline evidence above does not turn the complete QA result into GO.

### Pending/disposed dictation

The original failure is `page.evaluate: ReferenceError: meshContext is not defined` at `tests/browser/dictation.test.ts:555`, before the preference-side-effect assertions. `meshContext` is declared and initialized at the beginning of `static/app.js` (line 18). A failure later in pin-controller initialization would not remove that existing binding. This observation places the failure before application-script initialization/parsing in this page, not in the tested disposed-controller storage behavior.

The pending harness waits for page navigation and `MeshI18n.ready`, but deliberately skips its normal active-terminal/dictation readiness condition. It does not positively check that the application script initialized. Although the fixture collects page errors, it asserts them only after the test callback; the callback's ReferenceError prevents that diagnostic assertion from running. The original report therefore cannot distinguish a failed/missing script resource, a parse failure, or another cause of absent application initialization. The classic script is parser-blocking, so this is not evidence that an ordinarily successful app-script fetch simply needed an arbitrary longer sleep.

Focused evidence remains: six feature passes and five exact-baseline passes. Neither a feature regression nor a pre-existing identical failure was reproduced. Classification: **initialization/readiness failure before the tested behavior, original cause unresolved**. No arbitrary baseline or environment attribution is claimed.

### Phone direct-line clipboard race

Original failure: `waitForFlash` times out after 30 seconds looking for `paste not sent`, at `tests/phone-direct-line-race-browser.test.ts:55` via `tests/phone-direct-line-lib.ts:88`. It never reaches the subsequent sent-frame assertion, so the original log does not say whether paste bytes were sent, held, or rejected by another path.

Bounded unchanged-test reruns, three independent feature runs and three independent exact-14161392 runs, all pass (each case about 2.4 seconds; no skips). Logs `/tmp/pins-phone-paste-feature.log` and `/tmp/pins-phone-paste-base.log`. Common runtime above with `TMPDIR=/var/tmp/p555`:

```sh
for attempt in 1 2 3; do
  node --experimental-strip-types --test --test-reporter=tap \
    --test-name-pattern='Paste reads the clipboard' tests/phone-direct-line-race-browser.test.ts
done
```

Source inspection identifies a timing dependency: the fake clipboard resolves after a fixed 400 ms, then the test performs separate Playwright focus and key calls. It does not gate resolution on the key arriving. `pasteClipboardDirect` emits the expected late-paste warning only if `directInputCount` changed before clipboard resolution. A key arriving after resolution is a different ordering and need not produce that warning. This is a plausible explanation to test, not proof of the original timeout's cause.

Classification: **original timeout not reproduced; timing-sensitive test setup identified; regression attribution unresolved**. Tests, assertions, and repository source remain unchanged. No further source change is proposed from these diagnostics alone.

A temporary diagnostic already running when further trials were stopped completed afterward: it copied the exact-baseline phone test outside the repository and inserted a deliberate 550 ms delay before the key, leaving the original warning and sent-frame assertions intact. It recorded bracketed `PASTED` bytes followed by `x`, then failed at the same 30-second warning wait. This establishes that exceeding the fixed clipboard delay can produce that timeout on unchanged baseline code. It does **not** establish that the broad run had this event ordering; its input timestamps and frames were not captured. Evidence: `/tmp/pins-phone-late-key-diagnostic.log`. The diagnostic exited 1 and cleaned up its fixture normally; no further trial was started.
