---
auditor: spec-compliance-auditor
date: 2026-12-06
spec: specs/reorder-pins.md
status: 0 unresolved critical, 0 warnings, 1 resolved critical
coverage: 56/56 FR and AC claims matched; all 10 direct CHECK commands passed independently
---

# Scope and conclusion

The normative source was read in full: `specs/reorder-pins.md`, not its deliberately draft claims metadata. The reviewer, implementation, integration and implementer briefs and repository instructions were read. Initial checkpoint: HEAD `9deb3d04ecf2cbca53c1607c8cedd87757486ce4`, origin/main `141613925dba6d13f1de1b0bfe256a71d4068a13`. Initial tree was clean. The parent subsequently authorized same-round verification of the focus fix in the working tree, now committed as `400d63a3c02e764bf5ca87732364f918200c2a3c`; this report distinguishes that correction from the original checkpoint. The final source fingerprints below match that commit. This specialist changed no source or repository artifacts.

All 41 FRs and 15 ACs have matching implementation and test evidence after the correction below. All ten direct CHECK commands were independently executed twice, once on the committed checkpoint and once after the correction; every command exited 0 in both sets. The original checks missed a real backward-Tab focus loss: an independent supplemental reproduction failed before the correction and passes afterward. CHECK-5 now includes that case.

This is scoped spec compliance, not a full-suite QA GO. The parent is running the required complete English suite at `/tmp/reorder-pins-full.log`; it was deliberately not duplicated. Peer integration results are explicitly documentary evidence, not newly executed by this specialist. They demonstrate mixed-scope preservation and the proposed mobile integration; the pending shared-pin membership implementation is not present on main.

## Evidence conventions

- `P` = `static/pins-reorder.ts`; `A` = `static/app.js`; `B` = `tests/pins-reorder-browser.test.ts`.
- `U` = `tests/pins-reorder.test.ts` (7/7 passed independently).
- `C1` ... `C10` = direct `B CHECK-1` ... `B CHECK-10`, each exit 0 before and after the correction.
- `R` = existing `tests/pins-agents-browser.test.ts` and `tests/sessions-window-browser.test.ts`, corrected-environment run 22/22 pass, zero skips.
- `I` = read `briefs/reorder-pins-integration.md`: combined peers native API 1/1, shared pins 26/26, routes 1/1, mobile 10/10; not rerun by this specialist. Report retains initial mobile flakes and its membership-lifecycle limit.

## Functional requirements matrix

| Claim | Status | Implementation | Test evidence | Notes |
|---|---|---|---|---|
| FR-001 Ordinary session/folder order unchanged | PASS | A:4530, A:5008 | C10, R | Only pin identity preference is written; ordinary session list verified. |
| FR-002 Browser persistence/reopening | PASS | A:4530-4541 | C1, C2, C3, C7 | Fold/reopen and reload, mouse/touch/keyboard. |
| FR-003 Stable agent/conversation identity | PASS | P:5, A:4584 | U stable identity, C9, C10 | Duplicate labels, agents and changed live incarnation covered. |
| FR-004 Current metadata preserved | PASS | P:9, A:4533 | U object identity, C1, C4, C10 | Compatible concurrent rename retained; pin records not rewritten on reorder. |
| FR-005 Membership and scope preserved | PASS | P:9, A:4537 | U mixed-scope object preservation, C1/C9, I | Main currently has device pins; combined-peer behavior documented separately. |
| FR-006 No server reorder/API extension | PASS | A:4537, A:5008 | C1-C10 mutation guard; I | Diff introduces no server route or sync API. |
| FR-007 Transient preview until successful persistence | PASS | P:117-151, P:175 | C6, C8 | Preview only changes markers; committed reader remains storage-based. |
| FR-008 Empty/singleton/unchanged no-write | PASS | P:73-77, P:133-137 | U invalid/unchanged, C9 | Boundary and filtered singleton no-write instrumented. |
| FR-009 Cancellation never writes | PASS | P:117-151 | C4-C6, C8, C9 | Commit branch guarded by valid successful gesture. |
| FR-010 Storage rejection restores old order | PASS | A:4537-4541, P:140 | C6 | Both pointer and keyboard rejection. |
| FR-011 Localized storage error | PASS | A:4540, en/fr pins.storageUnavailable | C6; bilingual catalog inspection | Existing localized key reused. |
| FR-012 Full-list filtered insertion | PASS | P:18-22, P:73-77 | U filtered insertion and exhaustive pairs, C7 | C,A,X,B,Y semantics; other relative ordering retained. |
| FR-013 Query change cancels | PASS | P:92-95, P:286 | C4 | Snapshot uses the same normalized filter query as rendering. |
| FR-014 Visible identity changes cancel | PASS | P:92-95, A:4997-5002 | C4 | Rename that changes query membership covered. |
| FR-015 Complete identity changes cancel/show current | PASS | P:92-95, P:153-154, A:4566 | C4, C5 | Cross-tab order/removal, no resurrection. |
| FR-016 No activation/resume/pane change | PASS | P:208-282, A:5008 | C1-C10 unchanged-context checks | No active-pane operations in controller. |
| FR-017 Grip before/after pointer targets | PASS | P:175-188, P:212-245 | C1, C7 | Both before and after insertion tested. |
| FR-018 Outside release/Escape cancels pointer | PASS | P:175-180, P:238-245, P:256 | C6 | Preview discarded without activation. |
| FR-019 Real one-finger drawer drag at 390px | PASS | P:212-245, style.css grip touch-action | C2, C8 | Chromium CDP real touch, not synthetic DOM pointer dispatch. |
| FR-020 Grip opens no context/scope menu | PASS | P:212, P:251-253 | C2, C8, I | Capture consumption plus separate grip from row item. |
| FR-021 Commit/Escape keeps drawer open | PASS | P:117-151, P:256 | C2, C3, C8 | No drawer close operation in reorder. |
| FR-022 Edge autoscroll reaches further targets | PASS | P:190-207 | C8 | Long list; last initially offscreen target reached by touch edge hold. |
| FR-023 Autoscroll stops at gesture end | PASS | P:123-126 | C8 | Settled scroll checked after drop and every interruption. |
| FR-024 Second contact/cancel/width change cancel | PASS | P:95, P:214-218, P:246-249, P:287 | C2, C8 | Native pointer cancel/lost capture and viewport width change. |
| FR-025 Next ordinary gesture works | PASS | P:123-126, P:214-218 | C2, C8 | Subsequent touch reorder, ordinary row scroll and drawer gesture. |
| FR-026 Grip never becomes drawer navigation | PASS | P:212-245, A:6800 | C2, C8, I | Capture handling and explicit grip swipe exclusion. |
| FR-027 Width cancellation preserves resize dismissal | PASS | P:95, P:287; existing app resize | C8 | Width resize dismisses drawer; reopen and next gesture tested. |
| FR-028 Ordinary row scroll/long press retained | PASS | Grip-only selectors; existing A:5533 | C8 | Real touch row scroll and existing live-session context menu. |
| FR-029 Header/drawer/Actions preserved | PASS | A swipe exclusion only; no header/action edits | C2/C8, I | Combined proposed mobile suite documented; no redesign in diff. |
| FR-030 Every grip keyboard-focusable | PASS | A:4585 | C3, C5, C9 | tabindex=0, role=button and accessible label. |
| FR-031 Both Space/Enter pickup and commit | PASS | P:264-271 | C3 | Both inverse key combinations exercised. |
| FR-032 Arrow movement respects boundaries | PASS | P:273-281 | C3, C9 | Up/down and first/last/singleton covered. |
| FR-033 No movement buttons/new global shortcuts | PASS | A:4585, P:255-282 | C3, C9 plus diff inspection | Handling limited to active gesture or grip target. |
| FR-034 Selected-language accessible feedback | PASS | A:5009-5017, index.html status/help, en/fr keys | C3 | French instructions, label, committed position and cancel feedback. |
| FR-035 Keyboard commit preserves moved grip focus | PASS | P:121, P:142-147, P:97-115 | C3, C6 | Stable pin key used after redraw. |
| FR-036 Escape restores order/focus | PASS | P:256, P:140-147 | C3 | French cancel, focused original grip, open drawer. |
| FR-037 Focus departure cancels/normal Tab | PASS after fix | P:142-149, P:257-261, P:283-285; A:5007 | C5, independent CHECK-PROBE, R | Original checkpoint DIVERGE; compatible rename+Shift+Tab now preserved. |
| FR-038 Cancellation respects deliberate focus | PASS after fix | P:121, P:146-147, P:283-285 | C5, independent CHECK-PROBE | No forced redraw of newly focused control after navigation. |
| FR-039 Removed focused grip uses ordered fallback | PASS | P:97-115 | C5 | Forward, backward and search fallbacks tested; header branch inspected. |
| FR-040 Removal after navigation/closure preserves focus | PASS | P:99, P:121, P:146-147 | C3, C5 | Closed drawer menu button and deliberate search focus retained. |
| FR-041 Ordinary keyboard navigation unchanged | PASS after fix | P:255-285; A:5007 | C5, independent CHECK-PROBE, R | Existing windowed-list Tab and focused-node regression tests pass. |

## Acceptance matrix

| Claim | Status | Independent executable evidence | Notes |
|---|---|---|---|
| AC-1 Desktop happy path/persistence/metadata | PASS | C1, C10 | Stable live/closed identities and ordinary list order. |
| AC-2 Real 390px touch happy path | PASS | C2 | Reload, drawer, no menu/activation. |
| AC-3 Keyboard happy path | PASS | C3 | Both pickup/commit keys, arrows, focus, localized feedback. |
| AC-4 Concurrent changes and compatible metadata | PASS | C4, C10 | Query, rename membership, order/removal and incarnation changes. |
| AC-5 Resize/no commit/next gesture | PASS | C8 | Width dismissal and recovery exercised. |
| AC-6 Tab/deliberate focus departure | PASS after fix | Updated C5, independent CHECK-PROBE | Original checkpoint failed backward Tab after compatible rename. |
| AC-7 External removal/fallback/no resurrection | PASS | C4, C5; C3 drawer closure | Latest storage authoritative. |
| AC-8 Pointer/keyboard storage rejection | PASS | C6 | Old order plus localized error. |
| AC-9 Outside/Escape/transient preview | PASS | C6 | No activation, old storage/visible order. |
| AC-10 Filtered full-list insertion | PASS | C7, U | Other pin relative order retained after clearing and reloading. |
| AC-11 Long-list edge drag/teardown/interruption | PASS | C8 | Autoscroll reaches last and stops for all interruption modes. |
| AC-12 Boundaries/empty/singleton/no-op | PASS | C9, U | No order writes instrumented. |
| AC-13 French keyboard Escape | PASS | C3 | Feedback, focus, original order, drawer. |
| AC-14 Ordinary gestures/grip exclusion | PASS | C8; I | Real row scroll/long press and ordinary drawer swipe. |
| AC-15 Identity/scopes/session-folder-API isolation | PASS, integration qualified | C9, C10, U, R; I | Current-main stable identity and metadata independently tested; pending peers' mixed scopes documented in isolated report. |

## Direct-check matrix

| Check | Initial checkpoint exit | Corrected tree exit | Coverage qualification |
|---|---:|---:|---|
| CHECK-1 | 0 | 0 | Mouse before/after, metadata, fold/reopen, reload |
| CHECK-2 | 0 | 0 | Real touch, drawer and next drag after cancel |
| CHECK-3 | 0 | 0 | French keyboard, alternate keys, closed-drawer focus |
| CHECK-4 | 0 | 0 | Query, storage order/removal and rename concurrency |
| CHECK-5 | 0 | 0 | Initially missed backward-Tab+metadata interaction; updated test now covers it |
| CHECK-6 | 0 | 0 | Preview, outside/Escape and both storage-rejection modes |
| CHECK-7 | 0 | 0 | Full-list filtered insertion and reload |
| CHECK-8 | 0 | 0 | Long-list real touch, interruption, ordinary gestures |
| CHECK-9 | 0 | 0 | Boundaries/no writes, duplicate labels, pin lifecycle |
| CHECK-10 | 0 | 0 | Live incarnation changes and ordinary session ordering |

## Resolved finding (same review round)

**Backward Tab after compatible metadata refresh discarded the deliberate focus destination.** Original location `static/pins-reorder.ts:144` calling unconditional `options.render()`, wired at `static/app.js:5007` to `renderList(true)`. While Beta's grip was picked up, another tab renamed Alpha without changing ordered identities. Shift+Tab initially focused Alpha's unpin control, then the deferred forced redraw replaced that leaf and left `document.activeElement` as BODY. This contradicted normal Tab/focus-preservation requirements (FR-037, FR-038, FR-041, AC-6). Original ten checks still passed, demonstrating a coverage gap.

Independently reproduced using a temporary copy of the exact fixture with one added scenario: `node --experimental-strip-types /tmp/reorder-pins-spec-probe.ts CHECK-PROBE` exited **1**, logging `{"focus":{"tag":"BODY"}}` and the expected Alpha id. Raw log `/tmp/reorder-pins-spec-probe.log`.

The parent corrected the render callback to accept a force flag, forcing redraw only when the controller is restoring its own grip focus. Deliberate navigation uses the app's normal focus hold. The same independent probe then exited **0**, logging the expected BUTTON/unpin id (`/tmp/reorder-pins-spec-probe-fixed.log`). Updated CHECK-5 independently exited 0. No unresolved finding is emitted for the corrected tree. The original checkpoint alone was not fully compliant.

## Commands and outcomes

Environment used for direct checks:

```sh
export PATH=~/.local/share/session-mesh/current/runtime/node/bin:~/.opam/session-mesh/bin:$PATH
export TMPDIR=/var/tmp/mesh-pins-555
export MESH_CHROMIUM=~/.cache/ms-playwright/chromium-1208/chrome-linux64/chrome
export MESH_PYTHON=$PWD/.venv/bin/python
export MESH_PTYHOST_CMD=~/.opam/session-mesh/bin/mesh-ptyhost
export MESH_MESH_HISTORY_CMD=~/.opam/session-mesh/bin/mesh-history
export MESH_REQUIRE_BROWSER=1 LANG=C.UTF-8 LANGUAGE=en
```

The initial direct-check batch omitted MESH_MESH_HISTORY_CMD and all ten still passed. Supplemental existing suites require it; corrected runs and post-fix checks included it.

| Exact command | Exit/result |
|---|---|
| `npm run check:sessions-progress` | 0, before and after fix; strict TypeScript, actual in-memory esbuild build/byte comparison, 50 tests, zero skipped. Logs `/tmp/reorder-pins-spec-build.log` and `...-fixed-build.log`. This fulfills building without rewriting repository generated artifacts. |
| `node --experimental-strip-types --test tests/pins-reorder.test.ts` | 0, before and after fix; 7 tests, zero skipped. |
| `node --experimental-strip-types tests/pins-reorder-browser.test.ts CHECK-N` for each N=1..10 | Every invocation 0 before and after fix; no Node test-runner ambiguity or skipped checks. Logs `/tmp/reorder-pins-spec-check-N.log`, `...-fixed-check-N.log`. |
| `node --experimental-strip-types /tmp/reorder-pins-spec-probe.ts CHECK-PROBE` | 1 before correction; 0 after. |
| `node --experimental-strip-types --test tests/pins-agents-browser.test.ts tests/sessions-window-browser.test.ts` | Corrected environment: 0, 22 tests, zero skipped (`/tmp/reorder-pins-spec-regression-corrected.log`). Initial omitted-history run exited 1 (9 pass, 13 fail, zero skips); retained at `/tmp/reorder-pins-spec-regression.log`. Failures included ten pin menu timeouts and session-window rename/autoscroll/sign-out failures. All passed in the corrected environment; the precise cause of each initial supplemental failure was not independently isolated. |
| `node --experimental-strip-types --test --test-name-pattern='a claude session' --test-reporter=tap tests/pins-agents-browser.test.ts` | 1 in initial omitted-history environment: Pin menuitem timeout at test line 100. Corrected complete regression passed; setup-dependent failure, not attributed to this feature. Log `/tmp/reorder-pins-spec-pin-diagnostic.log`. |
| `MESH_OPAM_SWITCH=session-mesh scripts/test-local.sh --preflight-only` | 0, preflight OK. |
| `LANG=C.UTF-8 LANGUAGE=en scripts/test-local.sh` | SKIPPED here, explicitly parent-run at `/tmp/reorder-pins-full.log`. No suite result inferred by this specialist. |
| `npm run lint:js` | 0 before and after correction. |
| `node --experimental-strip-types tools/changelog/changelog.ts check` | 0, 40 valid fragments. |
| `node --experimental-strip-types tools/leak-guard/cli.ts worktree` | 0 both before and after the correction, zero findings; final log `/tmp/reorder-pins-spec-fixed-leak.log`. Public rules only, no private list; gitleaks unavailable so secrets were not checked. |
| `git diff --check` | 0, after corrections. |

No dependency/opam mutations or full-suite duplication were performed. macOS execution was unavailable; the portable pure test is in `tests/macos-ci-tests.txt`. The parent's claims freshness check (66 claims) and scope gate were supplied context, not re-executed or substituted for behavioral evidence.

## Unspecified implementation scan and limits

The new exported identity sorter, insertion helper and controller implement the named entities and ordering/interaction requirements. New-pin-first and stale-ranking cleanup implement EC-7. The reload hold extends the existing busy interaction mechanism so a preview survives normal reload policy; it does not introduce an unrelated feature. No new public server route, synchronization operation, movement buttons, global shortcut or unrelated user-facing feature was found.

Test evidence is claim coverage, not exhaustive branch coverage. The header focus fallback branch is source-inspected; forward/backward/search fallback paths are executed. Selected-language storage messaging reuses the established bilingual key; the rejection scenario runs English and the reorder accessibility scenario runs French. Mixed-scope and proposed-mobile integration is reported honestly as already-recorded integration evidence; this specialist did not rebuild peers or claim every shared-membership lifecycle was proven. Full-suite status remains the parent's responsibility.

Corrected source fingerprints observed after rebuild:

```text
df5f2751adedb7836eab3b64675ba82558298fd675ff5a313e74d7736fbdddb6  static/pins-reorder.ts
9011d08e72aa3d994fe64ee563eda1e5b13c462b3b9c801dd297d982a1371057  static/app.js
9f7b73195669bdbaab174955cf10109decf51a53acd731eba350fbfc071bee37  static/sessions-progress.js
20b45fbe134a385d453567441bb8e6b23307ea74c7724f9ea912099f730cf0dc  tests/pins-reorder-browser.test.ts
```
