# Spec working input — reorder-pins

## Clarifications

Independent clarification agent, based on the validated intake and research:

| Question | Answer |
|---|---|
| Scope and persistence? | Only pin order, saved in the current browser. No session/folder reordering or synchronization API changes. |
| Accessibility without movement buttons? | Focusable drag grip; Space/Enter picks up/commits, arrows adjust position, Escape cancels. Localized instructions/feedback. |
| Search behavior? | Remove the dragged pin from the complete list and insert directly before/after its visible target. Other pins retain relative order; hidden positions may shift. The user explicitly chose C, A, X, B, Y for moving C before A in A, X, B, Y, C. Empty/singleton/no-op does not write. |
| Pin identity? | Agent plus conversation id, never label or transient live-session id. Preserve all metadata. |
| Commit/failure? | Preview is transient; persist on valid drop/keyboard commit before publishing. Cancellation/failure preserves stored order. |
| Concurrent changes? | Cancel a drag if the underlying ordered identity sequence changes; show current data. Metadata-only changes are retained on commit. This conservative policy prevents stale overwrites. |
| Mobile gestures? | Grip-only reorder isolates touch from ordinary scrolling, long press, folder moves and drawer navigation. Final peer coordination remains an execution prerequisite. |
| Interaction with #549? | Preserve shared/device membership and scope; local order never changes scope or sends a server reorder request. Recheck the integrated contract before coding. |

No unresolved user clarification. Peer file/gesture/integration agreement is pending.

## User Stories

### US-1: Arrange pins with a pointer (Priority: P1)

As a person using Mesh on a desktop, I want to drag a pinned conversation to a chosen position
so that I can find it in that position when I reopen the panel or reload the page.

**Why this priority:** this is the issue's acceptance scenario.
**Scope:** excludes cross-device order synchronization and ordinary session/folder order.
**Independent Test:** with three pins, use the mouse to move the last pin first and reload.

**Acceptance Scenarios:**
1. **Given** a desktop browser showing pins Alpha, Beta, Gamma, **When** its user drags Gamma
   before Alpha and reloads, **Then** the order is Gamma, Alpha, Beta and all metadata is intact.
2. **Given** stored order Alpha, Hidden-1, Beta, Hidden-2, Gamma and a filter showing Alpha,
   Beta, Gamma, **When** Gamma is dragged first and the filter cleared, **Then** the order is
   Gamma, Alpha, Hidden-1, Beta, Hidden-2.
3. **Given** a person has started dragging Gamma, **When** they release outside Pinned or
   press Escape, **Then** no order is written, the preview disappears, and no session opens.
4. **Given** a valid Gamma-before-Alpha drop, **When** browser storage rejects the write,
   **Then** the original order stays visible and the localized storage error is shown.
5. **Given** a drag from Alpha, Beta, Gamma, **When** another tab removes Beta before drop,
   **Then** the drag is cancelled and Beta is not resurrected by committing stale data.

### US-2: Arrange pins in the touch drawer (Priority: P1)

As a person using Mesh on a phone, I want to drag pins within Sessions without disturbing
navigation so that I can arrange them while keeping my active session available.

**Why this priority:** the requested interaction must coexist with #530 on touch screens.
**Scope:** does not redesign the mobile header, drawer gestures or Actions menu.
**Independent Test:** in a touch viewport, move Gamma first using real touch input and reload.

**Acceptance Scenarios:**
1. **Given** a 390px-wide phone viewport with Sessions open and Alpha, Beta, Gamma pinned,
   **When** its user drags Gamma's grip before Alpha with one finger and reloads,
   **Then** Gamma remains first, the gesture never opens a session or scope menu, and the
   drawer stays open through the completed gesture.
2. **Given** enough pins to scroll and a drag from the first pin, **When** its user holds the
   touch near the lower list edge, **Then** the list scrolls to later targets; dropping last
   persists that position and all autoscrolling stops when the gesture ends.
3. **Given** a touch drag preview, **When** a second contact arrives, the pointer is cancelled,
   or the viewport width changes, **Then** the preview is discarded without persistence or
   gesture-triggered drawer navigation, and the next ordinary gesture works normally. A width
   change may still close the drawer under its existing resize behavior.
4. **Given** Sessions is open, **When** its user scrolls or long-presses an ordinary pin row
   outside its grip, **Then** existing scrolling/context-menu behavior still works; a grip drag
   never becomes a drawer swipe, even when it begins near the edge.

### US-3: Arrange pins using the keyboard (Priority: P1)

As a person navigating Mesh with a keyboard, I want to pick up and move a focused pin without
movement buttons so that I can arrange the same list and retain my place in keyboard navigation.

**Why this priority:** the accepted brief includes equivalent keyboard access and focus retention.
**Scope:** does not add a new global shortcut or change ordinary session navigation.
**Independent Test:** focus Gamma's grip, Space, Up, Up, Enter, then reload.

**Acceptance Scenarios:**
1. **Given** Alpha, Beta, Gamma in a keyboard user's Sessions list, **When** they focus Gamma's
   grip, press Space, Up twice and Enter, **Then** Gamma is first, position feedback is available,
   no session opens, and focus remains on Gamma's grip after redraw.
2. **Given** a keyboard reorder with Gamma previewed first, **When** the user presses Escape,
   **Then** the original order is restored, focus remains on Gamma and an open drawer stays open.
3. **Given** the first pin is picked up, **When** the user presses Up, **Then** it remains first;
   committing an unchanged position writes nothing. With one visible pin there is no position move.
4. **Given** French is selected, **When** the user focuses, picks up, moves and drops a pin,
   **Then** accessible instructions and position feedback are in French.

## Independent challenge resolutions

| ID | Story | Challenge | Resolution |
|---|---|---|---|
| C-1 | US-1 | Filter/rename can change visible membership during drag without changing all identities. | Cancel when the search query, visible ordered identities, or complete ordered identities changes. A metadata-only edit with unchanged membership/order survives commit. |
| C-2 | US-2 | Width-change cancellation conflicts with the existing resize drawer dismissal. | Cancel the drag without persisting. Preserve existing width-change dismissal; the drag itself must not cause navigation. Drawer preservation applies to reorder and Escape, not unrelated resize/navigation. |
| C-3 | US-3 | Tab or focus change during pickup is unspecified. | Cancel without writing on focus leaving the grip; let Tab move normally. Do not steal focus back after the user deliberately moves it. |
| C-4 | US-3 | A removed dragged pin cannot retain focus. | If removal destroys the focused grip while Sessions remains visible, focus the next surviving pin at that position, else the previous, else the Pinned group header if present, else the search field. If focus was deliberately moved or the drawer closed, leave the current navigation focus alone. |

These are conservative resolutions of accepted cancellation/focus and existing-navigation
requirements, not changes to the user's requested interaction. No user scope clarification is
needed. The independent challenge pass found no reason to replace drag-and-drop.
