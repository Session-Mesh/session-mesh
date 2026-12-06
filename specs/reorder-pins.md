---
name: roster-spec
type: spec
status: live
feature: Drag-and-drop ordering of pinned conversations
brief: briefs/reorder-pins-intake.md
date: 2026-12-06
version: 1.0.0
---

# Spec — Drag-and-drop ordering of pinned conversations

**Validation: VALIDATED — user decisions and explicit autonomy mandate.**

This specification implements issue #555 under the validated intake. The current browser keeps
the chosen order. Shared/device pin membership and synchronization from #549 remain separate.
No Move up/Move down buttons are introduced. A grip starts mouse, touch and keyboard ordering.

## Clarifications

| Question | Answer |
|---|---|
| Which list and persistence scope? | Pinned conversations only, with order retained in this browser through panel reopening and page reload. |
| Keyboard access without movement buttons? | Focus the grip, Space/Enter to pick up or commit, Up/Down to move, Escape to cancel. Instructions and feedback are translated. |
| What does filtered reordering mean? | Remove the dragged pin from the complete list and insert directly before/after the visible target. All other pins keep their relative order; hidden positions may shift. |
| What identifies a pin? | The existing agent/conversation-id pair; never a label or transient live-session id. |
| When does a preview become permanent? | Only after a valid release or keyboard commit successfully persists. Failed writes leave the old order and report an error. |
| What happens during concurrent changes? | Cancel if the query, visible ordered identities or complete ordered identities changes. Retain metadata-only edits when those sequences stay unchanged. |
| How are mobile gestures separated? | Reorder starts at the grip. Scrolling and long press elsewhere keep their behavior. A grip gesture cannot become drawer navigation. |
| How does #549 interact? | Reordering never changes membership/scope or adds a synchronization operation; reconcile the persistence implementation with the actual integration base. |

Independent research and clarification are recorded in `briefs/reorder-pins-research.md` and
`briefs/reorder-pins-stories.md`. No local KB, prior spec, or external prior-art table existed.
The researched peer PRs are proposed changes, not merged behavior or proof of coordination.

## User Stories

### US-1: Arrange pins with a pointer (Priority: P1)

As a person using Mesh on a desktop, I want to drag a pinned conversation to a chosen position
so that I can find it there when I reopen the panel or reload the page.

**Why this priority:** this is the issue's acceptance scenario.
**Scope:** excludes cross-device order synchronization and ordinary session/folder order.
**Independent Test:** drag the last of three pins first, reopen the panel, then reload.

**Acceptance Scenarios:**
1. **Given** Alpha, Beta, Gamma in a desktop browser, **When** its user drags Gamma before
   Alpha and reloads, **Then** the order is Gamma, Alpha, Beta, with metadata intact.
2. **Given** Alpha, Hidden-1, Beta, Hidden-2, Gamma and a filter showing Alpha, Beta, Gamma,
   **When** Gamma is dragged first and the filter cleared, **Then** the order is Gamma,
   Alpha, Hidden-1, Beta, Hidden-2.
3. **Given** a drag of Gamma, **When** its user releases outside Pinned or presses Escape,
   **Then** no order is written, the preview disappears, and no session opens.
4. **Given** a valid Gamma-before-Alpha drop, **When** browser storage rejects the write,
   **Then** the original order remains and a localized error appears.
5. **Given** a drag started from Alpha, Beta, Gamma, **When** another tab removes Beta before
   release, **Then** the drag cancels and cannot resurrect Beta.

### US-2: Arrange pins in the touch drawer (Priority: P1)

As a person using Mesh on a phone, I want to drag pins within Sessions without disturbing
navigation so that I can arrange them while keeping my active session available.

**Why this priority:** drag-and-drop must coexist with #530 on touch screens.
**Scope:** does not redesign the mobile header, drawer gestures or Actions menu.
**Independent Test:** use real touch input at 390px width to move Gamma first and reload.

**Acceptance Scenarios:**
1. **Given** Sessions is open at 390px width with Alpha, Beta, Gamma, **When** the user drags
   Gamma's grip before Alpha with one finger, **Then** Gamma remains first after reload; the
   gesture opens no session or scope menu and keeps the drawer open.
2. **Given** enough pins to scroll and a drag from the first pin, **When** the finger stays
   near the lower list edge, **Then** the list scrolls to later targets; dropping last saves
   that position and autoscrolling stops when the gesture ends.
3. **Given** a touch drag preview, **When** a second contact arrives, the pointer is cancelled
   or the viewport width changes, **Then** the drag cancels without writing or gesture-triggered
   navigation. Existing width-change drawer dismissal still applies.
4. **Given** Sessions is open, **When** the user scrolls or long-presses a row outside its grip,
   **Then** existing scrolling/context-menu behavior still works. A grip drag near the edge
   cannot become a drawer swipe.

### US-3: Arrange pins using the keyboard (Priority: P1)

As a person navigating Mesh with a keyboard, I want to pick up and move a focused pin so that
I can arrange the same list and retain my place in keyboard navigation.

**Why this priority:** the accepted brief includes equivalent keyboard access and focus retention.
**Scope:** does not add a global shortcut or change ordinary session navigation.
**Independent Test:** focus Gamma's grip, Space, Up, Up, Enter, then reload.

**Acceptance Scenarios:**
1. **Given** Alpha, Beta, Gamma, **When** the keyboard user focuses Gamma's grip, presses Space,
   Up twice and Enter, **Then** Gamma is first, feedback reports its position, no session opens,
   and focus remains on Gamma's grip after redraw. Enter pickup/Space commit also works.
2. **Given** a keyboard preview of Gamma first, **When** the user presses Escape, **Then** the
   original order returns, focus remains on Gamma and the open drawer stays open.
3. **Given** the first pin is picked up, **When** Up is pressed, **Then** it remains first;
   committing an unchanged position writes nothing. One visible pin has no position move.
4. **Given** French is selected, **When** the user picks up, moves and drops a pin, **Then**
   accessible instructions and position feedback are in French.

## Challenges

| ID | Story | Challenge | Resolution |
|---|---|---|---|
| C-1 | US-1 | Search/rename can change visible membership while complete identities stay unchanged. | Cancel on a query or either ordered-identity-sequence change. Preserve metadata-only edits otherwise. |
| C-2 | US-2 | Width-change cancellation conflicts with existing drawer dismissal on resize. | Cancel without writing; preserve normal resize dismissal. Reorder/Escape themselves keep the drawer open. |
| C-3 | US-3 | Tab/focus departure during keyboard pickup is unspecified. | Cancel and let focus move normally; never pull it back after deliberate navigation. |
| C-4 | US-3 | A removed picked-up pin cannot retain focus. | If its focused grip disappears while Sessions is visible, focus the next surviving pin at that position, else previous, else the Pinned header if present, else search. Preserve deliberate navigation focus or a closed drawer's focus. |

All four independent challenges are resolved by the accepted cancellation, focus and existing
navigation constraints. No change to the requested drag-and-drop direction is proposed.

## Functional Requirements

### Ordering and persistence

- **FR-001** [US-1, US-2, US-3]: A reorder MUST leave ordinary session/folder order unchanged.
- **FR-002** [US-1, US-2, US-3]: Committed order MUST survive panel reopening and page reload in this browser.
- **FR-003** [US-1, US-2, US-3]: Reordering MUST identify pins by agent and conversation id.
- **FR-004** [US-1, US-2, US-3]: Reordering MUST preserve current pin metadata, including compatible concurrent edits.
- **FR-005** [US-1, US-2, US-3]: Reordering MUST preserve shared/device membership and scope.
- **FR-006** [US-1, US-2, US-3]: Reordering MUST NOT send a server reorder request or extend synchronization APIs.
- **FR-007** [US-1, US-2, US-3]: A preview MUST remain transient until a valid commit successfully persists.
- **FR-008** [US-1, US-2, US-3]: Empty, singleton and unchanged visible orders MUST NOT write an order.
- **FR-009** [US-1, US-2, US-3]: Cancellation MUST discard the preview without writing an order.
- **FR-010** [US-1, US-2, US-3]: A rejected storage write MUST leave the original order visible.
- **FR-011** [US-1, US-2, US-3]: A rejected storage write MUST show the localized storage error.
- **FR-012** [US-1, US-2, US-3]: When a filtered move changes the visible order, reordering MUST insert the dragged pin directly before/after its visible target in the complete list, preserving every other pin's relative order. FR-008 takes precedence when the visible order is unchanged: preserve the entire original order and do not write, including hidden neighbours.
- **FR-013** [US-1, US-2, US-3]: An active reorder MUST cancel when the query changes.
- **FR-014** [US-1, US-2, US-3]: An active reorder MUST cancel when visible ordered identities change.
- **FR-015** [US-1, US-2, US-3]: An active reorder MUST cancel and show current data when complete ordered identities change.
- **FR-016** [US-1, US-2, US-3]: Reordering MUST NOT activate or resume a conversation or change the active pane.

### Pointer and touch interaction

- **FR-017** [US-1]: The user MUST be able to drag a pin's grip before or after a visible target.
- **FR-018** [US-1]: Release outside Pinned or Escape during pointer reorder MUST cancel it.
- **FR-019** [US-2]: A one-finger grip drag MUST reorder pins in the Sessions drawer at 390px width.
- **FR-020** [US-2]: A grip drag MUST NOT open a context/scope menu.
- **FR-021** [US-2, US-3]: A completed reorder or Escape cancellation MUST keep an open drawer open.
- **FR-022** [US-2]: A drag held near a list edge MUST scroll to further drop targets.
- **FR-023** [US-2]: Reorder autoscrolling MUST stop when the gesture ends.
- **FR-024** [US-2]: A second contact, pointer cancellation or viewport-width change MUST cancel touch reorder.
- **FR-025** [US-2]: After cancellation the next ordinary gesture MUST work normally.
- **FR-026** [US-2]: A grip gesture MUST NOT trigger drawer navigation, including at the screen edge.
- **FR-027** [US-2]: Width-change cancellation MUST preserve existing resize dismissal behavior.
- **FR-028** [US-2]: Scrolling and long press outside the grip MUST retain existing behavior.
- **FR-029** [US-2]: Reordering MUST preserve mobile header, drawer navigation and Actions behavior.

### Keyboard interaction and focus

- **FR-030** [US-3]: Each reorder grip MUST be keyboard-focusable.
- **FR-031** [US-3]: Space and Enter MUST each support pickup and commit of the focused pin.
- **FR-032** [US-3]: Up/Down MUST adjust the picked-up position within visible-list boundaries.
- **FR-033** [US-3]: Keyboard reordering MUST work without movement buttons or new global shortcuts.
- **FR-034** [US-3]: Accessible reorder instructions and position feedback MUST use the selected language.
- **FR-035** [US-3]: After keyboard commit, focus MUST remain on the moved pin's grip.
- **FR-036** [US-3]: Escape MUST cancel keyboard reorder and retain focus on its pin's grip.
- **FR-037** [US-3]: Focus leaving the picked-up grip MUST cancel reorder and allow normal Tab movement.
- **FR-038** [US-3]: Cancellation MUST NOT steal focus back after deliberate focus movement.
- **FR-039** [US-3]: Removal of the focused grip in visible Sessions MUST use the ordered focus fallback in C-4.
- **FR-040** [US-3]: Removal after deliberate navigation or drawer closure MUST preserve the current navigation focus.
- **FR-041** [US-3]: Ordinary keyboard session navigation MUST remain unchanged.

## Acceptance Criteria

- **AC-1** [US-1 happy path]: Mouse-drag Gamma first → saved order Gamma, Alpha, Beta, metadata intact, no activation, panel reopen/reload preserved.
- **AC-2** [US-2 happy path]: Real touch at 390px → Gamma first after reload, drawer remains open, no session/menu activation.
- **AC-3** [US-3 happy path]: Space/Enter pickup, arrows, Enter/Space commit → saved position, accessible feedback and retained grip focus.
- **AC-4** [US-1, C-1]: Query, visible-membership or complete-order change during drag → cancellation and latest data; compatible metadata-only edits survive commit.
- **AC-5** [US-2, C-2]: Resize during touch reorder → no commit, normal resize behavior, next gesture works.
- **AC-6** [US-3, C-3]: Tab or deliberate focus departure → cancellation without pulling focus back.
- **AC-7** [US-3, C-4]: External removal → no resurrection, prescribed visible-focus fallback, existing navigation focus preserved otherwise.
- **AC-8** [US-1, US-3]: Rejected pointer/keyboard persistence → original order and localized error.
- **AC-9** [US-1]: Outside release or Escape → transient preview removed without storage changes or activation.
- **AC-10** [US-1]: Filtered Gamma-before-Alpha move → Gamma, Alpha, Hidden-1, Beta, Hidden-2 after clearing search.
- **AC-11** [US-2]: Edge drag → scrolling/reachable last position; ending, second contact or cancellation stops scrolling; interruption never commits.
- **AC-12** [US-1, US-3]: First/last boundary, empty/singleton or unchanged visible position → no unintended movement or order write. With complete order A,X,B,Y,C and visible order A,B,C, dropping B after A keeps A,X,B,Y,C exactly, with no write.
- **AC-13** [US-3]: French keyboard pickup/move/Escape → French feedback, original order, retained grip focus and open drawer.
- **AC-14** [US-2]: Ordinary row scroll/long press and drawer swipe remain functional; grip gestures never become drawer navigation.
- **AC-15** [US-1, US-2, US-3]: Duplicate labels, changing live-session ids and mixed scopes → correct stable identity, preserved metadata/scope and unchanged session/folder/API behavior.

## Edge Cases

- EC-1 [US-1]: The server refreshes during a drag with unchanged identities → hold the dragged row; preserve latest metadata at commit.
- EC-2 [US-1]: Another tab removes/reorders/adds a pin → cancel rather than write stale membership/order. Before pickup, displayed identities must match the current snapshot; a deferred redraw must be synchronized before the user can begin a move from it.
- EC-3 [US-1]: Rename changes filter membership → cancel even if complete identities do not change.
- EC-4 [US-2]: Pointer capture is lost, second contact begins, or width changes → cancel; no stale autoscroll.
- EC-5 [US-3]: Focus moves intentionally → cancel and respect its destination.
- EC-6 [US-3]: The focused pin disappears → use C-4's fallback; never focus an inert/closed drawer.
- EC-7 [US-1]: New pin/unpin after a reorder → new pin goes first; removal preserves survivors' relative order.
- EC-8 [US-1]: Same labels, different agents or conversation ids → distinct pins remain distinct.
- EC-9 [US-1, US-2]: Scope transition from #549 → no duplicate or locally promoted shared pin; preserve its authoritative membership protocol.

## Runnable Checks

Use the repository's documented test environment: TypeScript-capable Node, Playwright Chromium,
`MESH_CHROMIUM`, `MESH_PYTHON` and `MESH_PTYHOST_CMD` identifying test dependencies. The fixtures
use disposable server/PTY homes, never the running user's sessions. Direct checks return
0 for pass, 1 for an assertion, and 2 for setup/runtime errors; they do not depend on the Node
test runner's ambiguous exit-1 convention.

- **CHECK-1** [AC-1]: `node --experimental-strip-types tests/pins-reorder-browser.test.ts CHECK-1` → mouse ordering, metadata, fold/reopen and reload.
- **CHECK-2** [AC-2]: `node --experimental-strip-types tests/pins-reorder-browser.test.ts CHECK-2` → real touch, drawer, reload, cancellation and another successful gesture.
- **CHECK-3** [AC-3, AC-13]: `node --experimental-strip-types tests/pins-reorder-browser.test.ts CHECK-3` → French keyboard commit/cancel and focus.
- **CHECK-4** [AC-4]: `node --experimental-strip-types tests/pins-reorder-browser.test.ts CHECK-4` → filter and cross-tab order/removal cancellation; compatible rename preservation and filter-membership rename cancellation.
- **CHECK-5** [AC-6, AC-7]: `node --experimental-strip-types tests/pins-reorder-browser.test.ts CHECK-5` → exact Tab destination, forward/backward/search focus fallbacks and deliberate search navigation.
- **CHECK-6** [AC-8, AC-9]: `node --experimental-strip-types tests/pins-reorder-browser.test.ts CHECK-6` → pointer preview, cancellation and pointer/keyboard storage-write rejection.
- **CHECK-7** [AC-10, AC-12]: `node --experimental-strip-types tests/pins-reorder-browser.test.ts CHECK-7` → insertion in the complete list, with the other pins' relative order retained after clearing search and reloading; B-after-A preserves complete A,X,B,Y,C without writing when visible A,B,C is unchanged.
- **CHECK-8** [AC-5, AC-11, AC-12, AC-14]: `node --experimental-strip-types tests/pins-reorder-browser.test.ts CHECK-8` → real-touch long-list autoscroll, teardown, multitouch, pointer cancellation/lost capture, resize and ordinary scroll/long press/swipe.
- **CHECK-9** [AC-5, AC-12, AC-15]: `node --experimental-strip-types tests/pins-reorder-browser.test.ts CHECK-9` → no-op/boundary/singleton/empty no-write, duplicate labels across agents and new/unpin/re-pin lifecycle.
- **CHECK-10** [AC-1, AC-4, AC-15]: `node --experimental-strip-types tests/pins-reorder-browser.test.ts CHECK-10` → live/closed pins, stable conversation identity across live incarnation changes and unchanged ordinary session order.
- Mixed shared/device membership and #530 integration are checked against the peer branches in the isolated integration report, because main does not yet include shared pins.

CHECK-1 through CHECK-7 were run before implementation and failed on the absent grip.
The full English local suite and public leak check from the intake remain required, plus
combined mobile and mixed-scope regression checks on the peer integration base.

## Entities

- `PinnedConversation`: a shortcut keyed by agent and resumable conversation id, with its current metadata and storage scope.
- `PinOrder`: the current browser's complete ordered sequence of pinned identities.
- `VisiblePinOrder`: the ordered subsequence selected by the current Sessions search query.
- `PinReorder`: a transient interaction over a captured query and ordered identity sequences, committed only on successful persistence.
- `PinGrip`: the focusable region initiating pointer/touch or keyboard reordering, distinct from session activation and scope/unpin controls.

## Validation and integration evidence

- Intake validation: user approved the corrected drag-and-drop brief on 2026-12-06.
- During Spec validation the user selected “C, A, X, B, Y — toute la liste se décale”. This
  binding choice replaces the initial fixed-hidden-slots proposal in the intake, stories,
  FR-012, AC-10 and CHECK-7. Spec validation continues on this corrected contract.
- The user confirmed “L'ordre initial” for Escape during a reorder preview: cancellation
  discards the preview without persisting it (FR-009, FR-018, FR-036; AC-9, AC-13).
- The user answered “Non” to sharing an otherwise device-only pin through reordering, then
  instructed “A partir de maintenant tu mènes la suite en autonomie.” This confirms scope
  preservation and delegates subsequent plan/review/QA decisions without additional human
  quizzes. Independent review, quality gates and honest failure reporting remain required.
- Four independent passes completed: research, clarification, adversarial challenge and formalization.
- Cross-spec consistency: no existing `specs/` or `## Entities` contract was present to compare.
- The installed Roster source provides the claims reconciler. Its validation recognizes 66
  claims. Task-local derived files live in `_build/roster/reorder-pins-claims`; freshness is checked
  with `check --root . --output-dir _build/roster/reorder-pins-claims`. Metadata lifecycle remains
  draft; the validated normative contract is this source specification. No repository-wide
  KB authority or invariant declaration is introduced.
- At specification validation, #530 coordination was ongoing and no panel code had changed.
  PR #573 was ready at `21785bb5`; #549's PR #563 was open at `47cc814f`. Subsequent
  implementation and combined checks are recorded in the implementation/integration briefs.
- Baseline: all 12 existing pin browser tests pass, without skips. New direct acceptance checks
  are intentionally red on the missing feature; this is specification evidence, not completed QA.

## Claims Metadata

```claims
{"record":"claims-header","schema_version":1,"namespace":"reorder-pins","spec_lifecycle":"draft"}
{"record":"requirement","id":"FR-001","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-002","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-003","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-004","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-005","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-006","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-007","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-008","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-009","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-010","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-011","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-012","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-013","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-014","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-015","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-016","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-017","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-018","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-019","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-020","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-021","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-022","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-023","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-024","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-025","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-026","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-027","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-028","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-029","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-030","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-031","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-032","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-033","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-034","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-035","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-036","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-037","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-038","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-039","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-040","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-041","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"acceptance-criterion","id":"AC-1","for":["FR-002","FR-004","FR-016","FR-017"]}
{"record":"acceptance-criterion","id":"AC-2","for":["FR-002","FR-016","FR-019","FR-020","FR-021","FR-026"]}
{"record":"acceptance-criterion","id":"AC-3","for":["FR-002","FR-016","FR-030","FR-031","FR-032","FR-033","FR-034","FR-035"]}
{"record":"acceptance-criterion","id":"AC-4","for":["FR-004","FR-009","FR-013","FR-014","FR-015"]}
{"record":"acceptance-criterion","id":"AC-5","for":["FR-009","FR-024","FR-025","FR-026","FR-027"]}
{"record":"acceptance-criterion","id":"AC-6","for":["FR-009","FR-037","FR-038"]}
{"record":"acceptance-criterion","id":"AC-7","for":["FR-009","FR-015","FR-038","FR-039","FR-040"]}
{"record":"acceptance-criterion","id":"AC-8","for":["FR-007","FR-010","FR-011"]}
{"record":"acceptance-criterion","id":"AC-9","for":["FR-007","FR-009","FR-016","FR-018"]}
{"record":"acceptance-criterion","id":"AC-10","for":["FR-012","FR-017"]}
{"record":"acceptance-criterion","id":"AC-11","for":["FR-009","FR-022","FR-023","FR-024","FR-025","FR-026"]}
{"record":"acceptance-criterion","id":"AC-12","for":["FR-008","FR-032"]}
{"record":"acceptance-criterion","id":"AC-13","for":["FR-009","FR-021","FR-034","FR-036"]}
{"record":"acceptance-criterion","id":"AC-14","for":["FR-026","FR-028","FR-029"]}
{"record":"acceptance-criterion","id":"AC-15","for":["FR-001","FR-003","FR-005","FR-006","FR-029","FR-033","FR-041"]}
{"record":"check","id":"CHECK-1","for":["AC-1"]}
{"record":"check","id":"CHECK-2","for":["AC-2"]}
{"record":"check","id":"CHECK-3","for":["AC-3","AC-13"]}
{"record":"check","id":"CHECK-4","for":["AC-4"]}
{"record":"check","id":"CHECK-5","for":["AC-6","AC-7"]}
{"record":"check","id":"CHECK-6","for":["AC-8","AC-9"]}
{"record":"check","id":"CHECK-7","for":["AC-10","AC-12"]}
{"record":"check","id":"CHECK-8","for":["AC-5","AC-11","AC-12","AC-14"]}
{"record":"check","id":"CHECK-9","for":["AC-5","AC-12","AC-15"]}
{"record":"check","id":"CHECK-10","for":["AC-1","AC-4","AC-15"]}
```
