# Implementation Brief — reorder-pins

**Date:** 2026-12-06
**Mode:** full
**Status:** COMPLETED — feature implemented and independently reviewed; complete QA is NO-GO.

## Review follow-up implementation checkpoint

The CodeRabbit review of `3102efb6` identified four additional issues. They are implemented
and ready for independent re-review: defined theme colors for focus/drop markers; refusal and
redraw before pickup from a stale displayed order; accessible click pickup/commit without
double-handling keyboard/pointer events; explicit precedence of the unchanged-visible-order
rule. A fifth regression found by independent spec verification now preserves the storage
error after a deferred active-session redraw.

New browser assertions failed before the corresponding fixes in CHECK-1, CHECK-4, CHECK-6
and CHECK-9. The final ten browser checks pass with zero skips, alongside seven pure tests,
strict type/bundle checks and JavaScript lint. The filtered fixture now asserts that hidden
records really are absent from the DOM before checking no-op and full-list insertion.
See `/tmp/reorder-pins-review-red.log` and `/tmp/reorder-pins-review-green.log`.
This checkpoint does not advance the global QA verdict; final independent review and CI remain.

## Modified files

| Files | Change and reason |
|---|---|
| `static/pins-reorder.ts` | Stable identity ordering and pointer/keyboard gesture controller; preview and cancellation do not write membership. |
| `static/sessions-progress.ts`, `static/sessions-progress.js` | Export controller through the existing typed bundle; regenerate output. |
| `static/app.js` | Local identity-order preference, grip rendering, render holds, stable focus and explicit swipe exclusion. |
| `static/style.css`, `static/index.html`, `static/i18n/{en,fr}.json` | Accessible grip, insertion feedback, instructions and localized live announcements. |
| `tests/pins-reorder.test.ts`, `tests/pins-reorder-browser.test.ts`, `tests/dictation-state.test.ts`, `tests/macos-ci-tests.txt` | Pure ordering properties and ten browser scenarios, portable unit tests in the macOS list. |
| `docs/features.md`, `changelog.d/588-reorder-pinned-sessions.md` | Document drag-and-drop, keyboard controls, filtered insertion and local persistence. |
| `specs/reorder-pins.md`, `briefs/reorder-pins-*` | Validated contract, decisions and reproducible validation evidence. |

## Decisions made

The saved preference is an ordered list of conversation identities, separate from authoritative
pin records. Reordering cannot write metadata or promote a device pin to shared scope. New
identities precede remembered identities. Membership changes retain displayed order and discard
obsolete ranking, so unpin/re-pin starts at the beginning.

Dragging previews an insertion marker while holding the current list DOM. Only a successful,
changed drop writes storage. The complete list is the insertion domain under filtering:
`A,X,B,Y,C`, filtered to `A,B,C`, becomes `C,A,X,B,Y` when C moves before A. Escape restores the
initial order, with no write. Returning to the original visible slot is a no-op.

The grip handles mouse, real touch and keyboard. It is separate from row activation. Pointer
capture and capture-phase cancellation isolate it from mobile swipes and session/folder actions.
Focus follows the conversation identity after redraw; deliberate navigation is respected.

The user explicitly delegated all subsequent work and validation decisions. Further interactive
quiz/approval gates are delegated; technical checks and independent reviews remain required.

Before panel changes, Mesh mail notified the mobile peer of file boundaries, grip exclusion,
Escape precedence and integration ordering (#573 before #555). The peer confirmed #573 ready;
the detailed contract was communicated, without claiming an acknowledgement not received.
The isolated integration report records actual combined #530/#549 verification and conflicts.
Peer branches are not merged into this feature branch.

## Model routing

Core and browser implementation used fresh native collaboration agents with the inherited
configuration. A separate agent performed isolated peer integration. Actual model identity,
tier and cost are unknown; no override or escalation was requested. Fixture failures were
diagnosed with DOM geometry/native pointer events before corrections, without weakening
product assertions. Independent review follows the Roster Full specialist conditions.

## Quality Gates

- Build: `npm run build:sessions-progress` and strict TypeScript check passed.
- Pure ordering: seven tests passed, including exhaustive insertion pairs and metadata preservation.
- Browser checks: all ten CHECK commands pass via the Node test runner; zero skipped (22.3s).
- Existing all-agent pin browser regression: twelve tests passed, zero skipped.
- `npm run check:sessions-progress`, `npm run lint:js`, changelog checker and `git diff --check` passed.
- Native bootstrap build/tests/install passed with the dedicated switch and short private scratch directory.
- Required full English `scripts/test-local.sh`: exit 1, with 9,158 Node tests passing, 57 failing
  and 75 skipped. The remaining runner commands were executed explicitly: Python 3,766 pass,
  8 fail; native PTY 129 pass; native Projects remains failing. Detailed attribution and
  current-source retests are in `reorder-pins-qa.md`; no complete QA GO is claimed.
- Public leak rules: zero findings. No private rules configured; gitleaks unavailable, so this run did not scan secrets.

Initial CHECK-1 through CHECK-7 each failed with exit 1 on the absent grip before implementation.
The pre-module unit import error was setup failure, not claimed as an assertion red. An initial
touch fixture sampled coordinates before the drawer animation completed; native event tracing
showed a target outside the viewport. Waiting for the animation fixed readiness. An earlier
native build used a temporary filesystem with exhausted inodes; the private disk-backed scratch
resolved that setup failure, and native build/tests then passed.

## Points of attention for review

Check render-hold reentrancy, click tails after pointer capture, cancellation/focus recovery,
autoscroll teardown, external order or filter changes, stale preference membership, and scope
separation after integrating pending peer changes. The expanded browser cases cover resize,
multitouch, pointercancel/lostcapture, ordinary gestures, no-op writes, storage rejection,
identity collisions across agents and changing live-session incarnations.

## Identified out-of-scope

Shared ordering across devices is not requested. Pin membership synchronization remains #549;
mobile header/drawer design remains #530. No authentication, route table, token, sandbox or PTY
trust-boundary behavior changes. No macOS host is available locally; portable unit coverage is
listed for the informational CI job.

## Same-round review corrections

Independent reviewers reproduced loss of the Shift+Tab destination when a compatible rename
was held during keyboard pickup. CHECK-5 was extended and failed with assertion exit 1 before
the fix. Deliberate navigation now releases the gesture through the ordinary list render hold;
forced redraw is used only while restoring the grip focus. Both independent probes and the
expanded check pass after the change.

The typed phase callback is named `onPhase`, because it carries event identifiers rather than
displayed text; the app localizes its feedback. This fixes the i18n guard's false-positive display
sink classification. The production reload-predicate fixture now supplies the new busy state
and verifies that a pin gesture blocks automatic reload until it ends. Both gate regressions
were reproduced, then all 54 tests passed. All 17 focused ordering/browser tests pass after
these changes, with zero skipped.

## Final rebase

The subsequent CI completion fixes are described in `reorder-pins-ci-followup.md`: portable
native long-path test setup and deterministic native Projects browser fixtures. Both received
independent review, including a corrected bounded-wait teardown finding. No product behavior
changed in this follow-up. Complete QA still awaits the final CI and remaining diagnostics.

Rebased linearly onto main `9547ca81` without source conflicts. All fourteen feature paths are
byte-identical to reviewed `400d63a3`. The final source commits are `0c4e9a00` and `6446b097`.
Native build/tests/install and native probes pass on the new base, as do the 18-test feature plus
new upstream listing regression suite, strict bundle/type checks and 74 regression tests.
The full failing suite was not repeated after rebase; QA remains NO-GO. The draft must preserve
that limit rather than claim release readiness.
