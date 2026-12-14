# Intake Brief — pin-order-review-followup

**Date:** 2026-12-14
**Status: VALIDATED**
**Type:** fix
**Trust boundary:** no
**Mode:** fast

## Goal

Address the three remaining review threads on merged PR #588. Keep pin-order
reads and writes on the persistent preference store used by pins, update the
visible order immediately after a successful shared re-pin clears its old rank,
and correct the historical description of the bounded Projects test helper.
The original PR has green CI and is merged; the owner explicitly delegated
remaining work and requires all review comments to be handled.

## Scope Boundary

Preserve browser-reload ordering, transport capabilities, shared/device pin
membership, local storage-error feedback, gestures and integration already merged
from #530/#549. No new Python, broad fixture repair, transport API, authentication,
route, sandbox or server behavior change. Preserve the earlier checkout and its
unpublished fixture work separately.

## Relevant Files

| File | Role | Key snippet |
|---|---|---|
| `static/app.js` | Backing-store selection, rank writes and accepted additions | `store.get("pinOrder.v1", [])`, `savePinOrder`, `forgetPinOrder`, `addPin` |
| `tests/pins-reorder-browser.test.ts` | Existing real-UI ordering checks | `waitOrder`, `mouseDrop`, CHECK-11 shared/device integration |
| `tests/transport-requests-browser.test.ts` | Real custom-transport UI fixture and retention checks | `MeshUI.start`, `PREFERENCE_KEYS`, pin identities |
| `tests/projects-workspace.test.ts` | Authoritative bounded-wait implementation | `clickAndWait`, retained deferred promise |
| `briefs/reorder-pins-ci-review-resolved.json` | Incorrect historical resolution text | `page.waitForEvent('requestfailed')` claim |
| `briefs/reorder-pins-ci-followup.md` | Same historical claim | bounded Projects wait paragraph |
| `changelog.d/` | User-visible fix fragment | `kind: fixed` |

## Architecture Notes

Base: `88496e2210be14024a913700a06bce1b08c078f9`. The custom transport already
persists explicit pinned-conversation identities through PREFERENCE_KEYS. The original
ordering specification FR-002 requires committed order to survive reload. Add pinOrder.v1
to the same preference allow-list so reads use the existing persistent rank writes.
Keep direct writes and explicit storage-error reporting. Listing labels, paths and other
non-preference state remain in page memory. Shared re-pin rank cleanup stays conditional on accepted
membership; rejected additions preserve rank. Rendering follows successful cleanup.
Review threads: `PRRT_kwDOVxeetM7CpRim`, `PRRT_kwDOVxeetM7CpRir`,
`PRRT_kwDOVxeetM7CpRiu`. Mesh coordination notice sent to `mesh-mobile-530`
before panel edits (sequence 145); sequence 146 records the corrected persistent preference choice.
These are deposit receipts, not an acknowledgement. Gesture code and CSS are outside this follow-up.
The trust-keyword heuristic does not indicate a new boundary; existing retention
policy is preserved. Human checkpoints are delegated by the explicit autonomy
instruction; technical checks remain required.

Claims projection validated: 66 claims; model digest
`b610449308d9c72914a3ba816a93769e3720b329a83c29c9b5b335f8665c5148`;
freshness digest
`84c87a3c2b10d73c0987af7688cd85a3c0dcfc607fab463670ec6bd50da7eec9`.
The task context manifest records the original ordering specification.

## Quality Gates

```sh
scripts/test-local.sh --preflight-only
LANG=C.UTF-8 LANGUAGE=en scripts/test-local.sh
npm run check:sessions-progress
npm run lint:js
node --experimental-strip-types --test tests/pins-reorder.test.ts tests/pins-reorder-browser.test.ts tests/transport-requests-browser.test.ts
node --experimental-strip-types tools/changelog/changelog.ts check
node --experimental-strip-types tools/leak-guard/cli.ts worktree
```

Use the pinned Node-compatible type-stripping runtime, the browser paired with
Playwright, and a dedicated native build switch. Record original failures,
explicit skips and independent review/QA; do not infer success from stale logs.

## Open Questions

None. Existing behavior and the three concrete review findings bound the fix.

## Baseline repair amendment

The complete baseline failed before product edits in lifecycle_replay_itf: the fixture's
fake Claude was absent from the login-shell PATH, leaving the snapshot's agent null.
The isolated original replay failed identically. A diagnostic using the existing
setFixturePath helper passed all 22 model steps. Add only the corresponding helper call
and import in tests/lifecycle-replay-lib.ts; no production lifecycle code changes.
This bounded prerequisite is covered by the existing model replay and complete suite.
The owner's autonomy instruction authorizes this routine fixture repair; broader fixture
repairs remain outside scope. Evidence: baseline-full.log, baseline-lifecycle-isolated.log,
lifecycle-diagnostic.log and lifecycle-path-diagnostic.log in the local test artifact directory.

The full baseline also exposed an over-specific real-Copilot assertion: CLI 1.0.86
announces mouse tracking `drag`, while the test requires `any`. The isolated original
failed the same mode assertion. A scratch diagnostic accepting either reporting mode
preserved and passed the actual desktop wheel, phone swipe and bracketed-input checks
(3/3, zero skips). Add only this supported-mode assertion and its introductory comment
in tests/copilot-terminal-browser.test.ts; keep the exact `any` witness assertion.
This is the second bounded baseline prerequisite; no terminal product behavior changes.

Document browser-retained ordering across transports and re-pin placement in the Pins paragraph
of docs/features.md, alongside the current ordering instructions. No new UI text is introduced.

A third bounded fixture prerequisite is tests/scoped-session-client.test.ts. Its late-reply
mock writes after the client aborts, racing the server-side close notification and emitting
an unhandled EPIPE. The original focused probe reproduced this immediately. Handle only
EPIPE/ECONNRESET on that deliberately late server socket; retain the client-aborted and
server-closed assertions. The scratch correction passed 30 focused runs. No scoped-client
implementation, authentication or transport contract changes.

## Startup fixture amendment

The full baseline stranded a FIFO writer after its startup probe exited with address-in-use. The isolated diagnostic reproduced this exit; a graceful fixture stop plus bounded nonblocking FIFO feed passed both scenarios (38.5 s). Use graceful stops only in startup setup; preserve the explicit SIGTERM-during-execution and SIGTERM-during-start assertions. Bound and cancel FIFO reader waits so an early child exit fails instead of blocking a Node worker indefinitely. No production lifecycle or authentication code changes. File: tests/web-front-production-ordering.test.ts.

## Retention correction — supersedes the earlier memory-only proposal

Before closing implementation, source/spec reconciliation disproved the assumption that custom
pin ordering should be memory-only. Original specs/reorder-pins.md FR-002 requires reload
persistence; PREFERENCE_KEYS already explicitly permits pinnedSessions identities, and the
original rank writer already persists those identities. Treating the missing read allow-list
entry as an intentional retention policy was incorrect. The earlier planning voices and overlay
tests used that incorrect assumption; their results remain historical, not final acceptance.

The corrected implementation adds pinOrder.v1 to the existing preference allow-list and preserves
the original direct writes, explicit write-failure handling and storage prefix. No listing labels
or paths are persisted. Desktop/phone regression checks now require reload persistence, cleanup
persistence and unchanged initial order with visible feedback after a rejected write. These checks
failed against the memory-only candidate before the correction. The original source also failed
the real drop/rerender assertions in the earlier proven-red tests.

The ongoing complete run was explicitly stopped in its own PID namespace to correct this contract
error before review. No test had failed by that point; the interrupted run is incomplete and is
not a passing final gate. Re-run the complete final suite on the corrected source. This restores
the original user contract rather than changing the requested behavior.

## QA fixture correction — successor listener

The first QA pass failed only the two store-lock takeover tests. Both replacement fronts exited
with Address already in use after SIGKILL, before the intended takeover assertion. An unchanged
isolated repetition reproduced the failure on attempt 4. A scratch correction passed 30 invocations
(60 cases). Add tests/session-request-store-owner.test.ts to the bounded fixture scope: after killing
the holder, choose a fresh listener port for the successor while retaining the same configuration,
SQLite store, SIGKILL, refused-start exit 75, untouched executing row and restart-barrier checks.
The competing server still attempts the same store and port while the first holder is alive.
No production locking, authentication or lifecycle code changes. Re-run the focused fixture, all
declared implementation gates, independent review and QA. This is a gate failure, not an ignored flake.
