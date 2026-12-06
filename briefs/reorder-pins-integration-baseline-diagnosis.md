# Bounded peer-only mobile diagnosis

The AC-3 failure observed with #555 was reproduced without #555 on the second complete peer-only suite run. The same run also reproduced the earlier AC-4 navigation failure. No third run was attempted. This establishes that both observed signatures can occur on the proposed-peer baseline; it does not make the final combined suite green or determine the underlying defect.

## Baseline and absence of #555

Disposable peer-only worktree: `/var/tmp/pins-555-peer-baseline`.

- HEAD: `616562e4fa0c8040f6d511cfc4e01117d5572f5a` (temporary merge of the two proposed peers).
- Main input: `14161392`.
- #530 / PR #573: `21785bb57bd27f6a890881d3e9a9ff9c4ff50d98`.
- #549 / PR #563: `47cc814f0de0ef84a126dae74c282b2feaad8e94`.
- `git status --porcelain` and `git diff HEAD --stat` both produced no output.
- `static/pins-reorder.ts` does not exist in this worktree or its HEAD tree.
- No matches for `createPinReorder`, `pinReorderBusy` or `pin-drag-handle` in the baseline `static/app.js` / `static/sessions-progress.ts`.
- No source/test assertion was modified for these runs.

SHA-256 evidence:

```text
8485ea7570d518b8b27e89e0dec73bbf89f16353acd8521b59877da762541ee4  static/app.js
2fcb29245c175d62bec274c0c0406dcb718fbc045fab6e5e13df56d319bc4b09  static/sessions-progress.ts
b00cdbbec4f4dbc9a45902fba7f591411ef44e0c01fa95e937c279c3e8acb785  static/sessions-progress.js
679a3d7852a6379dde643d7a0c4823d7998691790c77daa6c2b83b7dc3e32840  tests/mobile-header-swipes.test.ts
```

## Runs

Same Node 24.11.1, Chromium 1208, English, environment setup and complete ordered test file used for the combined run:

```sh
node --experimental-strip-types --test tests/mobile-header-swipes.test.ts
```

| Peer-only run | Result | Exact relevant observations |
|---|---|---|
| 1 | 9 passed, 1 failed, 0 skipped; 56.0s | AC-3 passed. AC-2 failed `assert.ok(input)` at line 83 because `#line-text` bounding box was null; zero main-frame navigations, original document retained. |
| 2 | 8 passed, 2 failed, 0 skipped; 87.5s | AC-3 and AC-4 reproduced the combined failure signatures; all other ACs passed. |

Run 2 AC-3 exact diagnostic and assertion:

```text
{"check":"AC-3","mainFrameNavigationEvents":0,"originalDocumentRetained":true}
AssertionError [ERR_ASSERTION]: vertical edge touch scrolls terminal
at AC-3 (tests/mobile-header-swipes.test.ts:92:12)
actual: false
expected: true
```

Run 2 AC-4 exact diagnostic and failure:

```text
{"check":"AC-4","mainFrameNavigationEvents":7,"originalDocumentRetained":false}
locator.tap: Timeout 30000ms exceeded.
waiting for locator('#btn-mobile-panels')
element was detached from the DOM, retrying
at AC-4 (tests/mobile-header-swipes.test.ts:141:43)
```

Unedited complete logs:

- `/var/tmp/pins-555-baseline-diagnosis-1.log`
- `/var/tmp/pins-555-baseline-diagnosis-2.log`

## Readiness, bounds and timing inspection

The fixture's `openPage` waits for the terminal WebSocket, then `settle` waits for replay to finish and both `autoRedraw` and `initialFollow` to clear, followed by 600ms. Thus those startup states are explicitly awaited.

AC-3 then writes 150 rows and waits for xterm's write callback. It immediately reads `buffer.active.viewportY` and sends CDP touchStart at `(20,230)`, touchMove at `(20,280)`, touchMove at `(20,380)`, then touchEnd. There is no explicit dwell between those dispatches. It waits 100ms before asserting that `viewportY` decreased.

The first gesture does not measure the terminal bounds or hit-test its starting point. The `.xterm-screen` bounds are measured only afterward for the long-press assertion. The test also does not verify that native `.xterm-viewport` scroll metrics have synchronized after injecting the 150 rows. The application's scrolling code changes native `scrollTop` and explicitly documents that xterm updates `buffer.viewportY` asynchronously through the native scroll event.

These are concrete timing/readiness gaps worth investigating in the peer test; they are not a proven root cause. The logs do not include the before/after viewport values, bounds, scroll metrics or event delivery times, and this bounded diagnosis did not add instrumentation or alter waits/assertions. No claim is made that #555 cannot affect timing; the narrower established result is that the exact failures are reproducible with its source entirely absent.
