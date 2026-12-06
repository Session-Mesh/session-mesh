# QA — reorder-pins

**Status:** NO-GO ❌

The requested behavior is implemented and its focused checks pass. The complete repository
validation is not green; this work remains a draft. Do not treat the scoped review GO as a QA GO.

## Round state

Full mode, cycle 1, round 1, qualifying NO-GO count 1 of 5. Causes: `gate-failure` and
`environment-failure`. Further human confirmation was delegated by the user's explicit autonomy
instruction; no technical failure was waived.

## Revision and rebase

The broad local run began on main `14161392` with the initial implementation. Its two direct
regressions were corrected during the run, then independently reverified. Consequently its
aggregate is historical evidence, not a clean run of the final source.

After main advanced to `9547ca81`, the branch was rebased linearly without conflicts. All fourteen
feature source/test/documentation paths compared byte-for-byte equal to reviewed source
`400d63a3` (`git diff --exit-code` returned 0). The rebased source commits are `0c4e9a00` and
`6446b097`; review evidence was carried by `ff42a7de`. The upstream changes concern native mail
pruning. Native build/tests/install, native probes, its new listing regression and all pin checks
were rerun after rebase. The full failing repository suite was not repeated a second time after
rebase; this limitation remains part of the NO-GO.

## Quality gates

Commands used TypeScript-capable Node 24.11.1, Chromium 1208, English locale, a dedicated native
opam switch and disposable test homes. The final targeted runs use a short scratch path and
umask 022. The initial broad run inherited umask 0077 and its runner added a scratch suffix.

| Gate | Exit | Actual result / raw output |
|---|---:|---|
| `scripts/test-local.sh --preflight-only` | 0 | Also passed after rebase; `/tmp/reorder-pins-rebased-preflight.log`. |
| `LANG=C.UTF-8 LANGUAGE=en scripts/test-local.sh` | 1 | Native build and frontend groups completed; Node aggregate: 9,290 tests, 9,158 pass, 57 fail, 75 skip, no cancelled; Node duration 2,279.33s. `/tmp/reorder-pins-full.log`. |
| Explicit remaining entry-refresh browser command from the runner | 0 | 4 pass, 0 skip, 35.77s; `/tmp/reorder-pins-entry-refresh.log`. |
| `.venv/bin/python -m ruff check .` | 0 | All checks passed; `/tmp/reorder-pins-ruff.log`. |
| `.venv/bin/python -m pytest -q` | 1 | 3,766 pass, 8 fail, 9 skip, 4 expected failures, 1,702.78s; `/tmp/reorder-pins-pytest.log`. |
| `scripts/test-ptyhost-t41.sh` with the installed native host | 0 | 129 executed cases pass, zero skip/xfail; 12 noncandidate cases deselected, 163.74s. `/tmp/reorder-pins-ptyhost.log`. |
| Native `tests/projects-workspace.test.ts` gate | 1 | Initial 3 pass/2 fail; after rebase 2 pass/3 fail, zero skips, 48.17s. `/tmp/reorder-pins-native-projects.log`, `/tmp/reorder-pins-rebased-projects.log`. |
| `scripts/bootstrap.sh` and `scripts/native-probes.sh dune-build ...` after rebase | 0 | Native package built, tested, installed; all probes built. `/tmp/reorder-pins-rebased-native.log`. |
| Pin unit/browser tests plus new upstream listing-mail regression after rebase | 0 | 18 pass, zero skips, 25.46s; `/tmp/reorder-pins-rebased-focused.log`. |
| `npm run check:sessions-progress`, `npm run lint:js`, i18n/reload regression tests after rebase | 0 | Strict typecheck, actual bundle comparison, 50 progress tests and 74 regression tests pass. `/tmp/reorder-pins-rebased-static.log`. |
| Changelog and whitespace checks | 0 | Valid fragment; no whitespace errors. |
| Public leak guard | 0 | Zero generic-rule findings. No private rules configured; gitleaks unavailable, so secrets were not scanned. |

Because the complete runner stops at its failing Node stage, the remaining entry-refresh,
Python and native PTY/Projects commands were executed explicitly, with separate raw logs and exit
files. They are not represented as one successful uninterrupted run.

## Acceptance and independent verification

All ten direct `CHECK-N` commands pass on the final feature code, independently rerun during
spec review and QA. The focused feature suite has 17 passing tests, zero skips; existing pin
regression has 12/12 passing; existing pin/window regression has 22/22 passing. No skipped test
was counted as successful coverage.

The implementation covers mouse, real CDP touch and keyboard ordering; persistent reload;
complete-list insertion under filtering; Escape restoring the initial order without a write;
no-op boundaries; storage-write rejection; concurrent metadata and membership changes;
autoscroll teardown; multitouch/cancel/lostcapture/resize; ordinary gestures; stable identities;
new/unpin/re-pin lifecycle; localized feedback; and deliberate focus navigation.

Review found loss of the Shift+Tab destination after a compatible rename. The new CHECK-5
assertion failed before the fix; two independent probes and subsequent direct checks passed.
The reload predicate fixture and i18n phase-event naming regressions also failed first, then all
74 related tests passed. No feature finding remains open. See
`reorder-pins-review-evidence.json` and `reorder-pins-spec-compliance.md`.

## Broader failures and attribution limits

- Exact untouched main `14161392` reproduces both configuration-token setup failures, the real
  Copilot mouse-mode assertion and the installer rollback link assertion. Installer mode behavior
  is sensitive to umask; unchanged baseline passes its controlled permission check under 022.
- The initial full runner's longer scratch paths produced 108–114-byte Unix socket paths,
  exceeding the native 107-byte limit. The refusal was reproduced on exact main. The four launch
  cases pass with the shorter scratch. Failed startup leaked four fixture servers; only those
  known test servers were stopped, allowing the Node runner to finish and retain its failures.
- Seven Python failures concern real Pi integration; output explicitly includes an unsupported
  `--no-mcp` option. The eighth is a permissions fixture using `mkdir(mode=0755)` under umask
  0077. Its test and production sources are unchanged from baseline; it passes under 022.
- The initial dictation failure is `meshContext is not defined`, before application behavior was
  exercised. Its fixture waits for i18n without waiting for the application; the original reason
  the script was absent was not recorded. Do not claim its cause was proven.
- The phone Paste timeout did not recur in three feature and three exact-main focused runs. A
  controlled delayed-key baseline run reproduces the symptom, demonstrating a race in the
  fixed-delay test setup, without establishing the original event ordering.
- Native Projects has unresolved failures in create/reconcile request counting and a README
  observation timeout. The final gate remains red. One exact-main `9547ca81` run also fails both creation scenarios (3/5 pass): the phone failure matches exactly, the desktop fails a different assertion. Both baseline observation cases pass, so the final feature desktop observation timeout remains unattributed. See `reorder-pins-projects-baseline.md`.
- Other broad failures remain in the raw log; the controlled findings above are not blanket
  attribution of all 57 failures to the baseline or environment.

Detailed controlled evidence: `reorder-pins-baseline-diagnostics.md`.

## Peer integration

The final isolated combination with proposed #573 and #563 passes the mixed shared/device
native-API test: real touch order, Escape, reload, unchanged memberships and metadata, no mutation
request from reordering, and shared-rename/Shift+Tab focus retention. Earlier #549 browser/routes
checks passed 26/26 and 1/1.

The final complete mobile suite passed 9/10; the terminal edge-scroll assertion failed. Bounded
full-suite checks on a clean peer-only tree without any #555 source reproduced both that AC-3
signature and the earlier AC-4 navigation signature (8 pass/2 fail). Isolated green reruns do not
turn the complete suite green or determine the underlying defect. See
`reorder-pins-integration-final.md` and `reorder-pins-integration-baseline-diagnosis.md`.

Keep integration ordering #573 before #555. Rebase against #563 when it lands and port local
pin/unpin ranking maintenance into its actual shared-membership operations; no complete shared
membership lifecycle implementation is claimed on today's main. Scope/membership preservation
while reordering is independently demonstrated.

## Skipped and degraded steps

No TUI scope, repository KB or code-intel invariant block: those conditional gates do not apply.
Claims validation recognizes 66 records and the task-local derived cache is fresh. No local macOS
host is available; portable unit coverage is listed for the informational CI job.

The mandatory second-runtime review probe timed out after 120 seconds and was marked degraded;
QA's availability check respected that breaker. No output from that probe was counted as a
finding or a successful review. Native collaborators independently executed their focused gates;
they did not duplicate the parent's complete repository run. Full raw output remains in the
named local logs rather than embedding fixture credentials in this report.

## Verdict

**NO-GO for complete QA.** The feature and scoped code review pass. The draft must retain the
reported repository/integration failures until those gates are qualified; no merge or deployment
was performed.
