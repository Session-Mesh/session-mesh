# Plan — pin-order-review-followup

**Status: VALIDATED**
**Mode:** fast

The owner delegated all remaining routine choices and delivery. This bounded follow-up
addresses new comments on merged PR #588; earlier feature qualification history remains intact.
No change to the original drag-and-drop requirements or filtered full-list insertion semantics.

## Independent planning

Two fresh inherited-model voices ran sequentially. First: followup_plan_first;
second: followup_plan_second. Both support the three bounded corrections.
The first inspected relevant source; the second received the intake and first proposal only.
This exceeds the usual Fast planning requirement; the first voice's source inspection differs
from the Plan skill's intake-only rule and is recorded rather than claimed compliant.
Neither found a blocking question or proposed changing the owner's direction.

## Sequential slices

1. Reproduce custom-transport rank reads with the real adapter fixture. Reorder using the actual
   grip, trigger a rerender, check the stored identities and reload the page. Unpin/re-pin and
   reload again, then reject a rank write and assert the unchanged order plus explicit feedback.
   Include pinOrder.v1 in PREFERENCE_KEYS alongside pinnedSessions. Preserve direct writes,
   their explicit failure reporting and best-effort membership cleanup.
2. Reproduce accepted shared re-pin with a retained old rank. Assert DOM immediately after the
   accepted operation, without refresh; assert rejection retains membership and stored rank.
   Redraw after rank cleanup inside the accepted-membership guard only.
3. Correct the two historical helper descriptions: retained deferred promise plus a 30-second
   rejection timer, awaited with the click and cleared in finally. Separate the primitive probe
   from the reported full-file verification. Add one user-visible fix fragment.
4. Run all final gates, close implementation and commit. Independent Roster review and QA,
   then follow-up PR, green CI, replies/resolutions on the original threads and normal merge.

## Published review correction

The review of follow-up PR #722 identified a custom-transport cleanup failure: membership
writes can succeed while the old rank remains stored. EC-7 still requires re-pinned identities
to appear first. Keep a custom-only page-local cleaned order on that failure; read it for
subsequent cleanup and rendering. Clear it after a successful explicit rank write, successful
cleanup, or an external rank storage notification. Persistent reload behavior is unchanged
when storage succeeds; failed cleanup is not represented as a successful durable write.
The local/shared membership protocol and its existing best-effort cleanup behavior stay intact.

Tests cover removal plus addition, addition with an existing stale rank, successive failures,
failed explicit reorder, recovery through cleanup or reorder, external rank notifications and
reload after recovery, on desktop and phone layouts. External redraw checks release grip focus
because the established list renderer intentionally defers changes under a focused pin.
Mesh mail sequence 148 notified mesh-mobile-530 before these app changes; no delivery or reply
is inferred from deposit. No touch/CSS changes. Run implementation gates, fresh independent
review and QA before updating the PR.

## Original risks and assumptions

Order is an explicit persistent preference, like the pin identities themselves. store.set
swallows failures, so preserve direct writes and their existing error feedback. Existing stored
ranks become readable under custom transports; no rank migration or deletion is introduced.
A model-only assertion would miss the accepted re-pin redraw bug. Historical results stay
historical; fresh verification uses current source and the pinned browser.
Mesh sequence 145 notified mesh-mobile-530 before panel edits; inbox currently has no reply.
No touch gesture, CSS, transport capability or server change is planned.

## Routing and estimates

Inherited runtime model for parent and required independent roles; actual model/cost/tier
unknown. No model override or promotion. Deterministic tooling for build and checks.
Estimated bounded implementation: 15/30/60 minutes (optimistic/likely/pessimistic), based on
three narrow edits and existing browser fixtures. Independent review/QA: 15/35/75 minutes,
assuming native dependencies ready. Complete-suite and remote-CI duration unknown on current
main; freshly bootstrapped native switch and broad test inventory dominate uncertainty.
No roadmap board/accepted contract exists, so no fabricated estimates sidecar or execution
revision is written. Forecast captured at planning; not an ETA.

## Quality Gates

```sh
scripts/test-local.sh --preflight-only
LANG=C.UTF-8 LANGUAGE=en scripts/test-local.sh
npm run check:sessions-progress
npm run lint:js
node --experimental-strip-types --test tests/pins-reorder.test.ts tests/pins-reorder-browser.test.ts tests/transport-requests-browser.test.ts
node --experimental-strip-types tools/changelog/changelog.ts check
node --experimental-strip-types tools/leak-guard/cli.ts worktree
```

Use the pinned Node-compatible type-stripping runtime, the browser paired with
Playwright, and a dedicated native build switch. Record original failures,
explicit skips and independent review/QA; do not infer success from stale logs.


## Baseline amendment

Before slice 1, use the existing setFixturePath helper in tests/lifecycle-replay-lib.ts.
The unmodified baseline and isolated replay failed; the diagnostic with this helper passed
all 22 steps. This prerequisite is a single fixture change, not a lifecycle behavior change.
Re-run the baseline after it; include the file in independent review and QA.

## Historical regression preparation — superseded retention assumption

Before product edits, new browser checks were run from scratch copies against the unchanged
application. Custom transport: desktop and phone failed the rendered drop order assertion.
Shared re-pin: failed the immediate post-acceptance DOM order assertion (Gamma, Alpha, Beta
instead of Alpha, Gamma, Beta). Rejected membership and retained-rank assertions passed first.
The shared fixture explicitly renders its remote-removal setup; no refresh occurs between the
accepted re-pin and its assertion. A preliminary check without that setup render failed earlier
on throttled remote-removal display and was corrected to isolate the intended defect.
Logs: custom-red.log (3.601 s), shared-red.log (2.163 s), both assertion failures with exit 1.

The baseline's real-Copilot test also needs its reporting-mode assertion to accept both
`drag` and `any`; the exact `any` witness remains unchanged. Original isolated assertion
failed; the diagnostic with the wider supported-mode set passed the real wheel/swipe/input
checks (3/3, 28.737 s). Include this bounded fixture correction in review and QA.

A scratch app overlay containing the proposed pin fixes passed custom transport desktop/phone
(2/2, 1.626 s), shared re-pin CHECK-12 (1.940 s) and cleanup failure CHECK-13 (2.377 s).
These are diagnostics while the unchanged-app baseline is running, not final worktree gates.

The complete baseline initially omitted gitleaks from PATH and inherited umask 077.
The PR-body leak test passes with the installed pinned scanner on PATH. The release-install
check reproduced 0700 instead of its expected 0755, and passes 9/9 under umask 022 (10.589 s).
These are validation-environment corrections; neither test nor installer code is changed.

The baseline also picked ambient Pi 0.75.1, below the documented 1.3.0 minimum.
An isolated official Pi 1.10.0 installation passes the exact-profile and four terminal
scroll checks that failed with the ambient runtime. Qualification uses the supported
version without changing the user installation or Pi test assertions.

Release-library fixtures also require umask 022: their executable discovery checks all three
execute bits. They pass under that mask without source edits. The release semver probe requires
en_US.UTF-8; the existing isolated locale directory supplies it through LOCPATH. No system
locale or release code is changed. The supported Pi qualification passed both complete files,
7/7 checks, zero skips, in 58.793 s.

The cancellation fixture's deliberately late reply can race its close event and produce
an unhandled mock-server EPIPE. A focused original run reproduced it. The prepared correction
handles only EPIPE/ECONNRESET in that case, preserving client rejection and server-close checks;
30 focused scratch runs passed. Include this third narrow fixture prerequisite in review.
The Copilot wire diagnostic independently observed CSI ?1002h (drag) from the native stream,
confirming that accepting drag does not conceal an application mode-conversion defect.

The file-route golden comparisons also pass under umask 022 (all four checks); their fixture
records file modes. The G3 accounts-program golden included inherited WL_HOME from this session.
Removing that variable only from test subprocess environments restores the expected isolated
fixture environment (2/2 pass). Tracker commands keep their normal environment. No goldens,
file-route implementation or account-helper implementation are changed.

## Startup fixture amendment

The full baseline stranded a FIFO writer after its startup probe exited with address-in-use. The isolated diagnostic reproduced this exit; a graceful fixture stop plus bounded nonblocking FIFO feed passed both scenarios (38.5 s). Use graceful stops only in startup setup; preserve the explicit SIGTERM-during-execution and SIGTERM-during-start assertions. Bound and cancel FIFO reader waits so an early child exit fails instead of blocking a Node worker indefinitely. No production lifecycle or authentication code changes. File: tests/web-front-production-ordering.test.ts.

## Isolated full-suite environment

The full baseline finished with 9,374 tests: 9,277 passed, 23 failed, 74 skipped (2,469.1 s). Its ordering fixture was interrupted after a proven orphan FIFO wait; it was not a passing baseline. Each failure was diagnosed before the final run. In addition to the documented environment prerequisites, the OpenCode switch fixture saw an ambient same-user process with OPENCODE_DB set. The production guard intentionally refuses any such process. An isolated PID namespace with fresh, correctly owned parent directories passed the original unmodified test (1/1; final wrapper 9.78 s). The final complete suite runs through that isolated launcher, with the same inventory and assertions. No peer process was stopped, no security check relaxed, and no OpenCode source or fixture edited.

The launcher preserves uid, environment and checkout, binds the required runtime directories, and provides a private process list and temporary root. Plain user-namespace attempts failed startup because root-owned host directories appeared unmapped; these attempts were setup failures, not product successes. Final gates use concurrency 8, umask 022, English locale, supported Pi and pinned Node/Chromium/gitleaks.

## Retention correction — supersedes the earlier memory-only proposal

Before closing implementation, source/spec reconciliation disproved the assumption that custom
pin ordering should be memory-only. Original specs/reorder-pins.md FR-002 requires reload
persistence; PREFERENCE_KEYS already explicitly permits pinnedSessions identities, and the
original rank writer already persists those identities. Treating the missing read allow-list
entry as an intentional retention policy was incorrect. The earlier planning voices and overlay
tests used that incorrect assumption; their results remain historical, not final acceptance.

The corrected implementation adds pinOrder.v1 to the existing preference allow-list and preserves
the original direct writes, explicit write-failure handling and storage prefix. No listing labels
or paths are persisted. Desktop/phone regression checks now require reload persistence, cleanup
persistence and unchanged initial order with visible feedback after a rejected write. These checks
failed against the memory-only candidate before the correction. The original source also failed
the real drop/rerender assertions in the earlier proven-red tests.

The ongoing complete run was explicitly stopped in its own PID namespace to correct this contract
error before review. No test had failed by that point; the interrupted run is incomplete and is
not a passing final gate. Re-run the complete final suite on the corrected source. This restores
the original user contract rather than changing the requested behavior.

## QA fixture correction — successor listener

The first QA pass failed only the two store-lock takeover tests. Both replacement fronts exited
with Address already in use after SIGKILL, before the intended takeover assertion. An unchanged
isolated repetition reproduced the failure on attempt 4. A scratch correction passed 30 invocations
(60 cases). Add tests/session-request-store-owner.test.ts to the bounded fixture scope: after killing
the holder, choose a fresh listener port for the successor while retaining the same configuration,
SQLite store, SIGKILL, refused-start exit 75, untouched executing row and restart-barrier checks.
The competing server still attempts the same store and port while the first holder is alive.
No production locking, authentication or lifecycle code changes. Re-run the focused fixture, all
declared implementation gates, independent review and QA. This is a gate failure, not an ignored flake.
