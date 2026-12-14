# QA Brief — pin-order-review-followup

**Date:** 2026-12-14T23:17:33.594Z
**Status:** NO-GO ❌
**Round:** 1 (qualifying 1/5)

## Round state

Cycle 1, round 1. Cause: gate-failure. Two assertions failed in the complete Node suite. The independent gates continued.

## Quality Gates

Commands are exactly those in the QA scope, in declared order.

| Gate | Exit | Duration |
|---|---:|---:|
| preflight | 0 | 0.026 s |
| full | 1 | 1329.242 s |
| progress | 0 | 0.737 s |
| lint | 0 | 0.601 s |
| focused | 0 | 74.973 s |
| changelog | 0 | 0.045 s |
| leak | 0 | 28.215 s |

Full Node inventory: 9,379 tests; 9,315 pass, 2 fail, 62 explicit skips, no cancellation. Build and frontend gates passed. The full script exits after the Node failure, so its subsequent dedicated refresh and native Projects invocations did not run in this attempt. The focused pin suite, progress check, lint, changelog and public leak check passed independently.

## NO-GO issues

Both failures are in tests/session-request-store-owner.test.ts when starting the replacement front after SIGKILL. Raw failure output:

```text
AssertionError [ERR_ASSERTION]: the next front could not take the store:
Fatal error: exception Eio.Io Unix_error (Address already in use, "bind", "")

AssertionError [ERR_ASSERTION]: front_all_web did not listen once mesh-web was gone:
Fatal error: exception Eio.Io Unix_error (Address already in use, "bind", "")
```

Full raw logs and per-gate results are preserved under the local qa-round-1 artifact directory. An unchanged original probe reproduced the bind failure on repetition 4. A scratch-only correction preserving the database, SIGKILL, refusal status, untouched executing row and restart-barrier assertions but choosing a new successor port passed 30 invocations (60 cases). No repository source was edited during QA. This is a fixture gate failure, not silently reclassified as an environment-only result.

## Conditional checks

Task-specific spec absent; original ordering tests ran. Code-intel: skipped, no code-intel block. TUI matrix: not applicable, no production TUI change. Cross-runtime QA: skipped (review breaker, unchanged runtime version), following the actual availability result.

## Verdict

NO-GO — return to implementation for the bounded successor-port fixture correction, then repeat required validation. No product ordering defect was reported.
