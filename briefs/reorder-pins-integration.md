# Proposed-peer integration evidence — #555

2026-12-06. These checks used isolated disposable worktrees. Neither proposed peer was merged into the implementation branch.

## Inputs and resolution

- Main: `14161392`.
- #530 / PR #573: `21785bb57bd27f6a890881d3e9a9ff9c4ff50d98`.
- #549 / PR #563: `47cc814f0de0ef84a126dae74c282b2feaad8e94`.
- Both peer branches merged cleanly onto the main snapshot. The #555 patch then conflicted in `static/app.js`, `static/i18n/en.json` and `static/i18n/fr.json`.
- The final `pins-reorder.ts` and `sessions-progress.ts` were recopied from the implementation tree and their browser bundle rebuilt before the final combined check.

The six app conflict blocks concern: (1) `storedDevicePins` versus the old `pinnedSessions` storage reader; (2) #549's scope union, `writeDevicePin` and `pinFeedback` versus the old `togglePin`; (3) the asynchronous scope/membership operations and storage listener; (4) pin row markup; (5) `LIST_MORPH` identity attributes; (6) mobile swipe exclusions. Both translation files have adjacent additions in their pin strings.

The isolated resolution applies `Progress.orderPins` to the completed shared/device/pending union, keeps `savePinOrder` identity-only and browser-local, retains every #549 scope control and pending-unshare protocol, combines morph keys, and retains #530's iframe and selected-text exclusions while adding the grip exclusion. The reorder Escape listener runs in capture and consumes only active reorders before #530's ordinary drawer Escape listener.

A diagnostic patch retained outside the source tree records the five conflict-resolution hunks against the merged peer baseline. `git apply --check` passes there. It is a resolution reference, not a standalone feature patch or a patch to apply to the current implementation branch; the nonconflicting #555 implementation and both translations are also required.

## Executed browser evidence

Node 24.11.1, Chromium 1208, English interface; disposable server, browser profiles and PTY homes. The combined native `mesh-web` executable was built with dune. No tests were skipped.

| Check | Result |
|---|---|
| Custom combined native-API test | 1/1 pass after final bundle rebuild |
| #549 `pins-agents-browser.test.ts` | 26/26 pass |
| #549 `pins-routes.test.ts` | 1/1 pass |
| #530 `mobile-header-swipes.test.ts`, final combined run | 10/10 pass |
| Same #530 suite on peers without #555 | 10/10 pass |

The custom combined test uses shared Alpha/Gamma and device Beta. A real touch gesture at 390px moves Gamma first. Shared API data, device storage bytes, labels, stable identities and scope membership remain unchanged; scope buttons remain present; no pin/session/organize mutation request occurs. Keyboard pickup, ArrowDown and Escape restore the original committed order, retain grip focus and keep Sessions open. Reload preserves order after the asynchronous shared-pin fetch. Ordinary Escape still closes Sessions. No application error occurs.

The #549 suite also exercises staged scope changes, refused and lost replies, collisions with legacy device pins, renaming and synchronization between two browser profiles. The #530 suite covers both drawer swipes, gesture cancellation, selection, vertical terminal scrolling, iframe navigation, focus and responsive transitions.

## Limits and initial failures

The initial combined mobile run failed AC-3's terminal-scroll assertion and AC-4's pane-button tap after seven main-frame navigations. AC-3 passed on subsequent combined and peer-only runs. AC-4 failed once more in the combined AC-3/AC-4 sequence, then passed directly and in the final complete combined suite. Both direct and complete peer-only checks passed; the initial AC-4 failure was not reproduced on that baseline, and its cause remains undetermined. The final green run does not erase those observations.

An initial scope-suite invocation lacked `MESH_FRONT_FORWARD_WEB` (an import-time probe dependency); it was rerun with the existing probe and all 26 tests passed. The custom test initially counted unrelated background work-read POSTs and asserted before shared-pin loading completed after reload; its assertions now target pin/session/organize mutations and await the authoritative shared projection.

This is scoped integration evidence, not the complete local suite. The current branch's pin/unpin order maintenance lives in `togglePin`; a future #549 rebase must port that membership-change handling to its actual add/remove protocol, including re-pinning a previously ranked identity. This check proves scope preservation while reordering, not complete ordering behavior across every shared-membership lifecycle. No peer changes were copied into production source on the implementation branch.
