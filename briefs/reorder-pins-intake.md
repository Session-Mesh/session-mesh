# Intake Brief — reorder-pins

**Date:** 2026-12-05
**Status: VALIDATED**
**Type:** feature
**Trust boundary:** no

## Goal

Implement [#555](https://github.com/Session-Mesh/session-mesh/issues/555): let the user arrange
conversations directly in the Sessions panel's Pinned section and preserve that order when the
panel is reopened or the page is reloaded. Reorder pins by drag-and-drop with mouse and touch,
with a visible insertion marker. The user's explicit correction is: “Pas de bouton :drag&drop”.
Do not add Move up or Move down buttons. Provide keyboard access to the same reorder interaction
and English and French accessible instructions and feedback.

Acceptance: pin three conversations, drag the bottom pin to the top, close and reopen the panel,
then reload. All three pins remain in the chosen order. Reordering does not open a session,
resume a conversation, unpin anything, or change the active pane.

## Scope Boundary

What is explicitly OUT of scope:
- The mobile header, drawer-opening gestures, Actions placement and tab strip changes of #530.
- The shared/device-only pin storage, migration, scope controls and cross-device synchronization
  of #549. This issue requires persistence in the current browser; it does not add a synchronization
  API or promise cross-device order synchronization.
- Changing the order of ordinary sessions or folders, conversation identities, pin limits,
  guessed-identity semantics, authentication, routes, or the PTY host.
- Move up / Move down buttons.

## Relevant Files

| File | Role | Key snippet |
|---|---|---|
| `static/app.js` | Existing handwritten pin storage, rendering, event delegation and focus preservation; there is no `static/app.ts` | `pinnedSessions()`, `togglePin(...)`, `pinnedHtml(query)`, `onListClick(e)`, `renderList(completedDrop)` |
| `static/style.css` | Pin row layout and touch targets | `.pin-row { display: flex; align-items: center; }` |
| `static/i18n/en.json` | English accessible labels and feedback | `"pins.unpinLabel": "Unpin {label}"` |
| `static/i18n/fr.json` | French counterparts | `"pins.unpinLabel": "Désépingler {label}"` |
| `tests/pins-agents-browser.test.ts` | Existing browser fixtures for every supported agent, reload persistence, invalid pins and localization | `board(specs, locale)`, `closeAll(page)` |
| `tests/mobile-chrome-browser.test.ts` | Mobile regression coverage and fixture convention; coordinate edits with #530 | `PHONE = {viewport: {width: 390, height: 800}, hasTouch: true, isMobile: true}` |
| `static/narrow-drawer.ts` | Existing drawer resize contract; reference only | `drawerClosesOnResize(previousWidth, width)` |
| `docs/features.md` | User-facing pin behavior to update | `**Pins.** "Pin on this device"` |
| `package.json` | Existing frontend checks | `"lint:js": "eslint ... static/app.js ..."` |
| `scripts/test-local.sh` | Required complete local validation and native builds | `test-ui`, `test-node`, `test-ptyhost`, `--preflight-only` |
| `changelog.d/README.md` | Required user-visible changelog fragment format | `kind: added`, one changelog bullet |

## Architecture Notes

- Baseline inspected: `d0792191`; working branch `feat/reorder-pins-555` was clean.
- `pinnedSessions()` reads `store.get("pinnedSessions", [])`, validates records, and limits them
  to 100. `togglePin()` currently persists the ordered array to `mesh.pinnedSessions`, adding a
  new pin at the front. Rename also writes that array. Preserve every pin's identity and metadata.
- New pins continue to go first; unpinning preserves the relative order of remaining pins.
  Dropping inserts a pin before or after the target, including the first and last positions.
  With a search filter, remove the dragged pin from the complete sequence and insert it directly
  before or after the visible target. All other pins retain their relative order; hidden pins may
  shift positions. The user explicitly chose A, X, B, Y, C → C, A, X, B, Y when dragging C before
  A. This replaces the initial fixed-hidden-slots proposal. A drop in the same position is a
  no-op; zero or one visible pin cannot move.
- Keep focus on the moved pin across explicit redraws; preserve the drawer state and avoid
  horizontal overflow on narrow screens. Polling must not replace the dragged row. Provide
  auto-scroll near the list edges, suppress activation after dragging, and cancel without
  persistence on Escape, pointer cancellation, or release outside the pinned section.
- Mouse and touch must both work; native HTML drag events alone do not establish touch support.
  Proposed touch affordance: a dedicated grip region, with pointer capture only for that drag,
  leaving ordinary scrolling and the row's long-press menu usable elsewhere. Confirm gesture
  boundaries with #530 before modifying the panel. Keyboard pickup, position changes, commit
  and cancellation must use the same ordering semantics without adding movement buttons.
- Persist on a completed drop before displaying a committed order; an insertion preview is
  transient. If storage fails, preserve the current
  order and show the existing localized storage error. Cross-tab storage events must continue to
  refresh the list. Reordering respects the existing local-action availability guard.
- `renderList()` defers updates around focused rows; `LIST_MORPH` treats `.pin-row` as a leaf.
  The existing drag block handles sessions and folders via `organize()`, not pins. Keep pin
  drags separate so they cannot move a live session into a folder or accept ordinary session
  drops. Reuse compatible visual/autoscroll conventions without changing those operations.
  The existing touch menu opens after 450 ms on `.item`; the reorder grip must not trigger it.
- At initial intake #549 had no visible open PR. On 2026-12-06, its PR #563 is open at
  `47cc814f`, and #530's PR #573 is open at `21785bb5`. #563 composes shared and device pins,
  changing the storage contract. Recheck before implementation/integration; preserve its shared/device-only
  semantics if it lands first. Any need to expand this task to server ordering requires a brief
  correction and validation rather than inventing a competing persistence contract.
- A Mesh coordination message was deposited to `mesh-mobile-530` before any panel modification.
  Proposed file split: #555 edits only pin rendering/actions/focus handling in `static/app.js`,
  `.pin-row` styles, `pins.*` translations and pin tests; #530 handles drawer/header/tab behavior.
  A second message records the user's drag-and-drop correction and proposes a dedicated grip,
  vertical drag/autoscroll, and exclusion from #530's drawer swipes. The integration order,
  touch contract and final file allocation await its reply. The earlier button proposal is void.
  After the peer restarted, coordination was resent on 2026-12-06. It confirmed #573 is ready
  for review; a follow-up asks for agreement on file regions, grip exclusion from drawer swipes,
  consuming Escape during a drag, and integration #573 before #555.
- No local KB, prior research, or claims-reconcile CLI exists in this checkout, so no managed
  claims manifest is applicable. The installed Roster intake skill was read from the fallback
  location supplied by the user. Existing code, tests, Roster installation and GitHub issues were
  inspected before proposing new code.
- The required keyword heuristic was run on the verbatim request and issue description:
  `NO_TRUST_BOUNDARY_HIT`. Proposed trust boundary is `no`, subject to explicit human confirmation.

## Quality Gates

```bash
# Build: documented native bootstrap; also performed by the full suite
bash scripts/bootstrap.sh

# Prerequisites and complete local suite (required before proposing the implementation)
scripts/test-local.sh --preflight-only
LANG=C.UTF-8 LANGUAGE=en scripts/test-local.sh

# Focused browser tests, with native/browser prerequisites supplied by the runner
LANG=C.UTF-8 LANGUAGE=en scripts/test-local.sh test-node tests/pins-agents-browser.test.ts

# Lint and frontend contracts (included in the full suite)
npm run lint:js
npm run check

# Changelog and public leak rules
node --experimental-strip-types tools/changelog/changelog.ts check
node --experimental-strip-types tools/leak-guard/cli.ts worktree
```

No separate formatter command is documented for this change. New code/tests must be TypeScript
or OCaml; small orchestration changes may extend the existing handwritten `static/app.js`.
Register a new portable test in `tests/macos-ci-tests.txt` if a new file is added.

Tests must cover the three-pin drag-and-drop acceptance scenario, moving both ways, boundaries,
filtered and folded lists, duplicate labels with distinct identities, open and closed sessions,
preserved metadata, unpin/new-pin behavior, storage failure, another browser tab, keyboard reorder
and focus, French instructions, insertion feedback, autoscroll, cancelled/outside drops, and
polling during a drag. Exercise real touch pointer sequences in a narrow viewport, without
opening a session, firing its long-press menu, or closing the drawer. Ordinary session/folder
dragging must still work. After #530 is integrated, verify its swipe behavior alongside pin drags.

Intake evidence: `scripts/test-local.sh --preflight-only` passed. No implementation suite has
been claimed or run at this stage; the application is unchanged.
The system Node reports v24 but lacks TypeScript stripping (`ERR_NO_TYPESCRIPT`); the bundled
Mesh runtime Node can run the public leak guard. Use a TypeScript-capable Node on `PATH` when
running the implementation gates; the prerequisite version check alone does not establish this.

## Open Questions

- [ ] `mesh-mobile-530`: confirm file regions, touch contract and integration order before modifying
  the Sessions panel. Proposed ordering is #530 then #555, with a linear rebase and combined
  browser checks; this is a proposal, not an agreement.
- [x] Human gate: the user approved the corrected brief, `Type: feature`, `Trust boundary: no`,
  and task creation with “Ok pour tout. continue.” on 2026-12-06. Peer coordination remains an
  execution prerequisite, not a pending user decision.

Next after validation and coordination: Roster Spec, then Roster Plan, with their required gates.
