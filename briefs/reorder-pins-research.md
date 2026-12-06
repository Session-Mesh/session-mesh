# Research — reorder-pins

Read-only research by a fresh Roster Spec research agent, 2026-12-06. Baseline `d0792191`.

## Existing implementation

- `static/app.js:4513`: validated ordered browser-local array, maximum 100; `togglePin` at 4519
  prepends/removes, writes before redraw, and reports storage failure. Identity is agent plus
  resumable conversation id, never a live session name. Rename at 5051 preserves array order.
- `static/app.js:4539`: pin search uses stored label/agent/id, display can use the live label;
  folding hides rows. Activation at 5175 can open a terminal/history card and close the drawer.
- `static/app.js:4847`: listBusy/pointer/focus holds; 4879 marks `.pin-row` as a morph leaf;
  focus restoration at 4911/4949 depends on `dataset.id`. Pin wrappers lack stable identity.
- `static/keyed-render.ts:41`: keys belong to the element itself; repeated class keys use
  occurrence suffixes. Changed leaves are replaced. Focused nodes are anchored while morphing.
- `static/list-window.ts:149`: held rows must retain focus, an editor, or a dragged matching id.
- `static/app.js:5208`: native session/folder drag calls `organize`; it cannot serve pin reorder
  directly. Autoscroll at 5237 uses the list edges. A pin drag must not reach folder operations.
- `static/app.js:5467`: touch long press on `.item` opens its context menu at 450 ms; movement
  over 10 px cancels. Compatibility clicks are swallowed after opening the menu.
- `static/app.js:23`: local effects require a live, unsuspended local context. Generic store.set
  swallows failures; pin writes use explicit storage error handling.

## Adjacent tests

- `tests/pins-agents-browser.test.ts:58`: real browser/server fixture with intercepted inventory;
  tests all supported agents, closed conversations, guessed metadata, reload and translation.
- `tests/sidebar-sections-browser.test.ts:82`: pin persistence, live/closed cards, rename,
  escaping, mobile fit, storage failure, and deferred active-order changes.
- `tests/sidebar-menu-browser.test.ts:103`: autoscroll, drop cleanup, Escape focus, phone long
  press and quick tap behavior.
- `tests/sessions-window-browser.test.ts:80`: held/focused morphs, Tab deferral, dragged rows
  surviving autoscroll. `tests/narrow-drawer.test.ts:10`: width-only drawer dismissal.

## Peer changes (proposed, unmerged)

- #563 / #549 at `47cc814f`: shared/device/pending pin projection replaces the single ordered
  array, with serialized pin actions, scope switching and staged unshare metadata. The proposed
  native API supports pin/rename/unpin, not reorder. Preserve membership/scope; this task has no
  authorization to extend the server ordering contract. Source: PR diff, pin functions and API.
- #573 / #530 at `21785bb5`: touch navigation runs in document capture phase and excludes
  interactive targets; a horizontal gesture in the drawer can close it on release. A global
  Escape handler closes the drawer. Grip-origin touch and drag cancellation need explicit
  isolation from those handlers. Source: PR diff, mobile navigation block.
- The mobile peer confirmed its PR is ready for review. File/gesture/integration agreement
  remains pending; its code alone is not evidence of an agreement.

## Specs and KB

No local `specs/` or `kb/` exists. `docs/features.md:534` describes current local pins;
the preceding shared-order paragraph concerns ordinary sessions/folders, not pin order.
No managed claims reconciler or prior external-research table exists in this checkout.
