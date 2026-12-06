Architect review, cycle 2 round 1: dirty production delta against 13e18fb3.

No unresolved architecture finding. Risk low within the reviewed feature scope; this is not global QA or merge approval. The previous CI-only review is superseded for the newly changed production paths by this review.

Evidence:
- static/pins-reorder.ts:157-171 compares rendered pin identities with the current visible snapshot before creating gesture state or acquiring the hold. A mismatch forces synchronization, restores focus by stable identity and returns without committing. Metadata remains outside the ordering state.
- static/pins-reorder.ts:262-275 handles assistive detail-zero click activation through the keyboard gesture path, while rejecting pointer clicks and duplicate activation associated with the same physical key.
- static/pins-reorder.ts:287-317 records the keyboard activation guard by stable pin identity, clears it after keyup's default-action task, on another focus destination and on window blur. Existing pointer capture cleanup, cancellation, Tab navigation and pre-commit snapshot revalidation remain intact.
- static/app.js:5010 reports storage failure after synchronous redraw, so a held session-order message cannot replace that failure. No new storage format, metadata write, API mutation or synchronization behavior was introduced.
- static/style.css:623-626 uses the existing foreground token for the grip outline, active grip and both insertion markers.
- specs/reorder-pins.md:130 makes the already explicit FR-008 unchanged-visible-order rule take precedence over filtered insertion. Browser checks now verify that hidden fixtures are actually filtered and that their positions remain unchanged on a visible no-op.
- Browser assertions are strengthened: computed focus/marker visibility; stale displayed order before pickup; real pointer/touch click tails; assistive click pickup/commit; keyboard double-activation guard; storage-error preservation through a pending redraw; filtered no-op preservation.

Executed independently on the reviewed dirty tree:
- npm run check:sessions-progress: exit 0. Strict TypeScript compilation, in-memory esbuild generation and checked-in bundle comparison; 50 tests passed, zero skipped.
- node --experimental-strip-types --test tests/pins-reorder.test.ts tests/pins-reorder-browser.test.ts: exit 0; 17 passed, zero skipped, including all ten browser checks; 29.7 seconds.
- npm run lint:js: exit 0.
- git diff --check: exit 0.

Environment: bundled Node on PATH, dedicated session-mesh native tools, explicitly configured Chromium, repository test Python, TMPDIR=/var/tmp/mesh-pins-555, English locale. npm emitted its existing Node-version support warning; commands completed successfully.

No full suite, npm ci, dependency mutation or repository edit performed. Pending shared-pin/mobile integration and final CI remain global completion gates.
