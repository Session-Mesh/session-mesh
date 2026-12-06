# Spec-compliance review — cycle 2, round 1, final correction pass

Status: scoped GO; zero unresolved findings. This is not global QA GO or permission to claim green CI. Parent controls the pending full-quality/CI and merge gates.

Reviewed: dirty-tree delta against 13e18fb3ed17e13e190af24ae0bb73263aaea634. Source fingerprint below identifies this review independently of the uncommitted checkpoint. No repository source, test or brief was edited by this specialist; outputs are only /tmp evidence. No sub-agent, dependency install or broad-suite run was started.

## Independent execution

Exact command:

`node --experimental-strip-types --test --test-reporter=tap tests/pins-reorder.test.ts tests/pins-reorder-browser.test.ts`

Environment: PATH prepends the installed Node runtime and session-mesh opam binaries; TMPDIR=/tmp/p555; MESH_CHROMIUM=~/.cache/ms-playwright/chromium-1208/chrome-linux64/chrome; MESH_PYTHON=/var/tmp/p555/py312/bin/python; MESH_PTYHOST_CMD=~/.opam/session-mesh/bin/mesh-ptyhost; MESH_MESH_HISTORY_CMD=~/.opam/session-mesh/bin/mesh-history; MESH_REQUIRE_BROWSER=1, LANG=C.UTF-8, LANGUAGE=en.

Actual result: **17 passed, 0 failed, 0 skipped, exit 0**, duration **35487.071806 ms**. Seven pure tests and all ten CHECK scenarios executed through the Node runner. The ten direct command forms were not separately rerun in this pass; they are the same scenario functions but no additional executions are claimed.

Raw log: [/tmp/reorder-pins-cycle2-spec-final-tests.log](/tmp/reorder-pins-cycle2-spec-final-tests.log). Exit file: /tmp/reorder-pins-cycle2-spec-final-tests.exit.

Claims freshness command: `node ~/.local/share/session-mesh/current/optional/roster/scripts/claims-reconcile.js check --root . --output-dir _build/roster/reorder-pins-claims`, exit 0. 66 non-header claims; fresh digest 84c87a3c2b10d73c0987af7688cd85a3c0dcfc607fab463670ec6bd50da7eec9. All three projections fresh. Raw log: /tmp/reorder-pins-cycle2-spec-final-claims.log. Metadata lifecycle remains draft; the validated source spec is normative. `git diff --check` exit 0.

## Resolved findings and changed contract

1. FR-011 / AC-8: the earlier independent CHECK-6 failure is preserved at /tmp/reorder-pins-cycle2-spec-tests.log (16 pass, 1 fail, 0 skip). The current onPhase(error) reports the localized storage error after finish releases its hold and flushes redraw. New CHECK-6 deliberately changes active-session status while the pointer or keyboard reorder holds rendering, forces refresh/render, rejects persistence, and checks both original order and visible storage error. Current CHECK-6 passes. The earlier red result is not erased.
2. FR-008 / FR-012: FR-012 explicitly applies complete-list insertion only when visible order changes. AC-12 names complete A,X,B,Y,C / visible A,B,C / B-after-A as an exact no-op, preserving hidden neighbors and writing nothing. CHECK-7 now uses hidden-conversation IDs rather than IDs matching the filter, asserts the actual visible A,B,C list, checks pointer B-after-A and keyboard away/back no-write, then independently verifies changed-order C-before-A full-list insertion and reload. Claims CHECK-7 now links AC-12 as well as AC-10. This resolves the ambiguity without changing the user-approved filtered insertion semantics.
3. EC-2 pre-pickup consistency: begin compares displayed ordered identities to snapshot.visible before creating a gesture. A mismatch forces fresh rendering, uses stable-identity focus recovery, and returns without beginning or committing. CHECK-4 establishes the stale DOM through a real cross-tab storage change while the grip has focus, verifies zero writes from the refused attempt, then completes a new explicit pickup against the fresh order. This supplements the existing in-gesture change cancellation.
4. Assistive activation: detail-zero click without pointer provenance can pick up/commit through the same keyboard path. The identity guard suppresses duplicate key-produced clicks until keyup, and pointer-kind/detail/provenance checks suppress drag/tap tails. CHECK-9 tests assistive pickup and commit and key/click duplication; CHECK-1 and CHECK-2 check mouse and actual Chromium touch tails. This completes the grip behavior without adding a global shortcut or movement buttons.
5. Theme feedback: grip focus/drag and before/after markers use the defined --fg variable. CHECK-1 verifies computed outline and insertion shadows use the foreground color. Unrelated existing --text usages outside this feature's changed rules were not expanded into scope.

## Coverage matrix

C1..C10 are the ten browser CHECK scenarios executed in the current 17-test run. U denotes the current seven pure tests. R and I retain the prior report's historical existing-regression and isolated peer-integration evidence; neither was independently rerun during this final pass. Current source inspection supplements tests where noted. PASS is scoped claim evidence, not exhaustive path coverage.

| Requirement | Status | Evidence | Qualification |
|---|---|---|---|
| FR-001 Ordinary session/folder order unchanged | PASS | C10, R | Only pin identity preference is written; ordinary session list verified. |
| FR-002 Browser persistence/reopening | PASS | C1, C2, C3, C7 | Fold/reopen and reload, mouse/touch/keyboard. |
| FR-003 Stable agent/conversation identity | PASS | U stable identity, C9, C10 | Duplicate labels, agents and changed live incarnation covered. |
| FR-004 Current metadata preserved | PASS | U object identity, C1, C4, C10 | Compatible concurrent rename retained; pin records not rewritten on reorder. |
| FR-005 Membership and scope preserved | PASS (integration qualified) | U mixed-scope object preservation, C1/C9, I | Device-pin behavior and mixed-scope object preservation checked now; proposed peer integration remains separately qualified. |
| FR-006 No server reorder/API extension | PASS | C1-C10 mutation guard; I | Diff introduces no server route or sync API. |
| FR-007 Transient preview until successful persistence | PASS | C6, C8 | Preview only changes markers; committed reader remains storage-based. |
| FR-008 Empty/singleton/unchanged no-write | PASS | U, C7, C9 | Filtered B-after-A and keyboard away/back preserve complete A,X,B,Y,C and write nothing. |
| FR-009 Cancellation never writes | PASS | C4-C6, C8, C9 | Commit branch guarded by valid successful gesture. |
| FR-010 Storage rejection restores old order | PASS | C6 | Both pointer and keyboard rejection. |
| FR-011 Localized storage error | PASS | C6 | Both pointer and keyboard storage failures remain visible after deterministic held active-session redraw. |
| FR-012 Full-list filtered insertion | PASS | U, C7 | FR-008 precedence explicit; fixture proves visible A,B,C before asserting full-list insertion and no-op. |
| FR-013 Query change cancels | PASS | C4, C5 | Includes EC-2 stale displayed order before pickup: refuse, redraw, preserve focus, require a new explicit pickup. |
| FR-014 Visible identity changes cancel | PASS | C4, C5 | Includes EC-2 stale displayed order before pickup: refuse, redraw, preserve focus, require a new explicit pickup. |
| FR-015 Complete identity changes cancel/show current | PASS | C4, C5 | Includes EC-2 stale displayed order before pickup: refuse, redraw, preserve focus, require a new explicit pickup. |
| FR-016 No activation/resume/pane change | PASS | C1-C10 unchanged-context checks | No active-pane operations in controller. |
| FR-017 Grip before/after pointer targets | PASS | C1, C7 | Both before and after insertion tested. |
| FR-018 Outside release/Escape cancels pointer | PASS | C6 | Preview discarded without activation. |
| FR-019 Real one-finger drawer drag at 390px | PASS | C2, C8 | Chromium CDP real touch, not synthetic DOM pointer dispatch. |
| FR-020 Grip opens no context/scope menu | PASS | C2, C8, I | Capture consumption plus separate grip from row item. |
| FR-021 Commit/Escape keeps drawer open | PASS | C2, C3, C8 | No drawer close operation in reorder. |
| FR-022 Edge autoscroll reaches further targets | PASS | C8 | Long list; last initially offscreen target reached by touch edge hold. |
| FR-023 Autoscroll stops at gesture end | PASS | C8 | Settled scroll checked after drop and every interruption. |
| FR-024 Second contact/cancel/width change cancel | PASS | C2, C8 | Native pointer cancel/lost capture and viewport width change. |
| FR-025 Next ordinary gesture works | PASS | C2, C8 | Subsequent touch reorder, ordinary row scroll and drawer gesture. |
| FR-026 Grip never becomes drawer navigation | PASS | C2, C8, I | Capture handling and explicit grip swipe exclusion. |
| FR-027 Width cancellation preserves resize dismissal | PASS | C8 | Width resize dismisses drawer; reopen and next gesture tested. |
| FR-028 Ordinary row scroll/long press retained | PASS | C8 | Real touch row scroll and existing live-session context menu. |
| FR-029 Header/drawer/Actions preserved | PASS (integration qualified) | C2/C8, I | Combined proposed mobile suite documented; no redesign in diff. |
| FR-030 Every grip keyboard-focusable | PASS | C3, C5, C9 | Focusable grip plus computed foreground-colored focus ring in C1. |
| FR-031 Both Space/Enter pickup and commit | PASS | C3, C9 | Space/Enter and detail-zero assistive activation; duplicate key click and pointer/touch tails suppressed. |
| FR-032 Arrow movement respects boundaries | PASS | C3, C9 | Up/down and first/last/singleton covered. |
| FR-033 No movement buttons/new global shortcuts | PASS | C3, C9 plus diff inspection | Handling limited to active gesture or grip target. |
| FR-034 Selected-language accessible feedback | PASS | C3 | French instructions, label, committed position and cancel feedback. |
| FR-035 Keyboard commit preserves moved grip focus | PASS | C3, C6 | Stable pin key used after redraw. |
| FR-036 Escape restores order/focus | PASS | C3 | French cancel, focused original grip, open drawer. |
| FR-037 Focus departure cancels/normal Tab | PASS | C5, independent CHECK-PROBE, R | Original checkpoint DIVERGE; compatible rename+Shift+Tab now preserved. |
| FR-038 Cancellation respects deliberate focus | PASS | C5, independent CHECK-PROBE | No forced redraw of newly focused control after navigation. |
| FR-039 Removed focused grip uses ordered fallback | PASS | C5 | Forward, backward and search fallbacks tested; header branch inspected. |
| FR-040 Removal after navigation/closure preserves focus | PASS | C3, C5 | Closed drawer menu button and deliberate search focus retained. |
| FR-041 Ordinary keyboard navigation unchanged | PASS | C5, independent CHECK-PROBE, R | Existing windowed-list Tab and focused-node regression tests pass. |

| Acceptance criterion | Status | Evidence | Qualification |
|---|---|---|---|
| AC-1 Desktop happy path/persistence/metadata | PASS | C1, C10 | Stable live/closed identities and ordinary list order. |
| AC-2 Real 390px touch happy path | PASS | C2 | Reload, drawer, no menu/activation. |
| AC-3 Keyboard happy path | PASS | C3 | Both pickup/commit keys, arrows, focus, localized feedback. |
| AC-4 Concurrent changes and compatible metadata | PASS | C4, C10 | Includes EC-2 snapshot/DOM mismatch before pickup; current data shown before another explicit pickup. |
| AC-5 Resize/no commit/next gesture | PASS | C8 | Width dismissal and recovery exercised. |
| AC-6 Tab/deliberate focus departure | PASS | Updated C5, independent CHECK-PROBE | Original checkpoint failed backward Tab after compatible rename. |
| AC-7 External removal/fallback/no resurrection | PASS | C4, C5; C3 drawer closure | Latest storage authoritative. |
| AC-8 Pointer/keyboard storage rejection | PASS | C6 | Correct localized failure remains visible after deterministic deferred active-session redraw, pointer and keyboard. |
| AC-9 Outside/Escape/transient preview | PASS | C6 | No activation, old storage/visible order. |
| AC-10 Filtered full-list insertion | PASS | C7, U | Actual filtered DOM is A,B,C; C before A becomes C,A,X,B,Y after filter removal/reload. |
| AC-11 Long-list edge drag/teardown/interruption | PASS | C8 | Autoscroll reaches last and stops for all interruption modes. |
| AC-12 Boundaries/empty/singleton/no-op | PASS | C7, C9, U | B after A and away/back keyboard move preserve entire A,X,B,Y,C with no order write. |
| AC-13 French keyboard Escape | PASS | C3 | Feedback, focus, original order, drawer. |
| AC-14 Ordinary gestures/grip exclusion | PASS | C8; I | Real row scroll/long press and ordinary drawer swipe. |
| AC-15 Identity/scopes/session-folder-API isolation | PASS (integration qualified) | C9, C10, U, R; I | Current-main stable identity and metadata independently tested; pending peers' mixed scopes documented in isolated report. |

## Limits and decision

All 41 FR and 15 AC rows were reconciled against the prior matrix and the current delta. No unresolved spec finding remains for this corrected snapshot. The previous backward-Tab focus regression remains covered by CHECK-5, which passes. Header fallback remains source-inspected rather than separately exercised; actual assistive hardware was not used, only its detail-zero activation contract. Main lacks the proposed shared-pin implementation, so mixed-scope integration and future shared membership maintenance remain qualified by the existing isolated integration reports. This pass does not supersede their failure/baseline history.

The preceding OCaml long-path and Projects fixture changes were already reviewed in the earlier cycle-2 pass; they did not change production pin behavior. No further broad investigation or test expansion was performed. Full QA/CI and the requested merge remain the parent's responsibility; this specialist does not declare them complete.

## Reviewed fingerprints

```text
8bf0811a3acd1be5aaddddec47de3d67b0cecd1eaa276d2a60297cf034925ef3  static/pins-reorder.ts
1ef63a386fac3adf582ce7a3914efbfe019455f9c9fd7f709e18f9ab5da22a90  static/app.js
8a2025a72c66fca6a4d05eabf426c6364e77be6f07e4378b4cc4edffeb625409  static/sessions-progress.js
0ea0a8b805682d502261274750d63e7e8270599b5aa1b4f86d27e6caf3332047  static/style.css
ee2afef845f729f4b4ca8a2b53e097adbc656bcf783ea575ee6cedcc87e816b1  tests/pins-reorder-browser.test.ts
23ff5e3cea9884f563191c3931f5a813eb4edb1f234db52381aad5e453beacc5  specs/reorder-pins.md
```
