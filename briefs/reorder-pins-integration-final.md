# Final isolated integration recheck

Source: root `400d63a3c02e764bf5ca87732364f918200c2a3c`, integrated with proposed #530 `21785bb57bd27f6a890881d3e9a9ff9c4ff50d98` and #549 `47cc814f0de0ef84a126dae74c282b2feaad8e94` in the existing isolated combined tree.

Copied the final `static/pins-reorder.ts` and `static/sessions-progress.ts`, changed only the two requested app callbacks to `render: force => { listPointerHeld = false; renderList(force); }` and `onPhase`, and rebuilt the browser bundle. `node --check static/app.js` passed. No implementation-tree file or artifact was edited.

## Results

- Custom native mixed-scope touch/Escape/reload integration: **PASS**, including after adding the final focus regression below.
- Final mobile suite: **9/10 PASS**; AC-1, AC-2 and AC-4 through AC-10 passed. AC-3 failed its `vertical edge touch scrolls terminal` assertion with zero main-frame navigations and the original document retained.
- Direct rerun of AC-3 on the final combined tree: **PASS**.
- Direct AC-3 on the peer-only baseline: **PASS**.
- No test was skipped. The suite's AC-3 failure remains recorded; a passing isolated rerun does not establish its cause or constitute a wholly green final suite.

## Added final regression

The mixed-scope fixture retains shared Alpha/Gamma and device Beta, ordered Gamma–Alpha–Beta after a real 390px touch gesture. After the established scope/storage/API/reload assertions, it picks up Beta with the keyboard and changes shared Alpha's label through the real native `/api/pins` rename operation from an independent API client. The page fetches the authoritative update while its keyboard pickup remains active. Shift+Tab cancels the pickup and leaves focus on Alpha's existing unpin button. The renamed label appears after deliberate focus departure; the drawer remains open, device storage bytes and shared/device memberships remain unchanged, and the original page sends no pin/session/organize mutation. Ordinary Escape still dismisses the drawer. No application error occurs.

This directly exercises the `render(force)` fix with compatible shared metadata and #549's additional scope button. It passed in `pins-peer-integration.test.ts` against the combined native server.

## Evidence locations

All modified sources/tests remain in `/var/tmp/pins-555-integration`.

- `/var/tmp/pins-555-postreview.log`: complete mobile suite plus original combined integration (10 passed, one AC-3 failure).
- `/var/tmp/pins-555-postreview-focus.log`: extended mixed-scope + shared-rename/Shift+Tab regression, one pass.
- `/var/tmp/pins-555-postreview-ac3.log`: combined direct AC-3 pass.
- `/var/tmp/pins-555-baseline-ac3-final.log`: peer-only direct AC-3 pass.

The earlier integration caveat remains: when #549 is actually rebased/merged, port the root `togglePin` membership-change order maintenance into its add/remove protocol, including re-pinning a previously ranked identity. This recheck does not claim complete shared-membership lifecycle ordering.
