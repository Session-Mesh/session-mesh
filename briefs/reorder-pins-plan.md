# Plan — reorder-pins

**Date:** 2026-12-06
**Status: VALIDATED**

The user's explicit autonomy mandate replaces further human quizzes. Technical validation and
independent review remain mandatory. Base: origin/main `14161392`.

## Sequential steps

1. Deliver persistent mouse reorder: tested identity ordering and controller in TypeScript,
   export through the existing sessions-progress bundle, grip/markers and app orchestration.
   Keep authoritative membership records untouched; persist a browser-local identity order.
2. Complete full-list filtered insertion, mutation lifecycle, cancellation on observed sequence
   changes, live metadata retention, storage errors, keyboard focus and translations.
3. Complete real touch, autoscroll, multitouch/capture/resize cancellation and gesture coexistence.
   Expand acceptance checks to cover all supplemental cases and portable pure tests.
4. Verify against the peer mobile/pin changes in an isolated integration worktree, preserving
   main-targeted linear history. Update documentation/changelog, run the full English suite,
   leak checks, independent review and QA, then prepare the implementation for review.

## Dependencies

Each slice ends in browser acceptance checks before broadening. #573 mobile integration precedes
#555; because #573/#563 remain open, use an isolated combined tree to verify compatibility and
document pending integration. Do not copy their server/header changes into this PR. Mesh letters
state files, grip gesture isolation, Escape precedence, and ordering. The peer confirmed its
mobile change is finished; a detailed acknowledgment is not claimed.

## Consensus Table

| Point | Voice 1 | Voice 2 | Status |
|---|---|---|---|
| Identity-only local order | preserves metadata/scope | lifecycle must be explicit | AGREE |
| Revalidate before commit | cancel stale membership | avoid observing own preview as authority | AGREE |
| Focus/morph | preserve moved grip | blur/navigation must not be stolen | AGREE |
| Touch isolation | explicit grip exclusions | document capture must be tested | AGREE |
| Coverage | extend seven initial checks | supplemental cases are not done | AGREE |

Two sequential fresh agents supplied these independent analyses; same configured model, not a
claimed second model. No user-direction change or unresolved design disagreement remains.

## Duration forecast

| Mission | Optimistic / likely / pessimistic minutes | Basis and assumptions |
|---|---|---|
| Core + integration | 25 / 50 / 100 | pointer/focus state machine, existing render constraints |
| Browser checks + peer integration | 20 / 45 / 100 | real touch and two open peer PRs |
| Full verification + independent review | 30 / 75 / 180 | native build and large existing suite; environment failures possible |

Estimates are ranges, not promises. No accepted roadmap exists, so roadmap estimate sidecars do
not apply. Forecast policy read from the installed Roster source.

## Model routing

All missions use the inherited configured model through native collaboration controls; actual
identity/tier/cost comparison is unknown. Deterministic commands run directly. Separate fresh
agents provide required analysis and review; no model override or escalation is planned. Ordinary
test failures trigger diagnosis and bounded corrections, not model changes. Existing five-round
review/QA caps and recovery checks remain in force.

## Identified risks

| Risk | Probability | Impact | Mitigation |
|---|---|---|---|
| Stale identity ordering after unpin/re-pin | medium | wrong order | forget explicit removed/added identities and test lifecycle |
| Pending shared scope projection | medium | data loss | never write membership; only identity preference |
| Leaf replacement/focus hold | high | lost keyboard position | grip-aware holds and explicit focus recovery |
| Document capture competes with grip | high | drawer closes | explicit exclusion and combined real-touch tests |
| Test prerequisites | high | inconclusive gates | dedicated pinned opam switch, bundled Node, explicit browser paths |

## Decisions made

- Filtered moves insert before/after the target in the complete list, as the user specified.
- No reorder buttons, no server reorder API, no scope changes.
- Preview is only a marker; authoritative order changes after persistence succeeds.
- Cancel on changed query or ordered identities, not compatible metadata-only updates.
- Preserve existing outside-grip scrolling and long press; capture Escape during an active drag.
- Integrate frontend code through existing sessions-progress build/typecheck rather than adding
  a separate build pipeline. Add a portable pure-order test to the macOS list.

## Assumptions

The pending #549 identity projection is stable once its authoritative refresh completes. Its
commit adapter may need a small integration adjustment; no server/member mutation belongs here.
The complete baseline native build was initially blocked by an unrelated default opam switch;
the dedicated switch is being used. Existing pin browser baseline: 12 passing, 0 skips.
