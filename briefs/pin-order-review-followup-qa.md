# QA Brief — pin-order-review-followup

**Date:** 2026-12-15T00:12:18.845Z
**Status:** GO ✅
**Round:** 2 (qualifying 0/5)

## Round state

Cycle 1, round 2. The earlier qualifying NO-GO is retained in rounds_audit; this GO resets qa_no_go_round to zero. No failing cause. Convergence gate passed with no warnings or violations.

## Quality Gates

| Gate | Command | Result | Duration |
|---|---|---|---|
| preflight | `scripts/test-local.sh --preflight-only` | PASS, exit 0 | 0.025 s |
| full | `LANG=C.UTF-8 LANGUAGE=en scripts/test-local.sh` | PASS, exit 0 | 1395.100 s |
| progress | `npm run check:sessions-progress` | PASS, exit 0 | 0.767 s |
| lint | `npm run lint:js` | PASS, exit 0 | 0.618 s |
| focused | `node --experimental-strip-types --test tests/pins-reorder.test.ts tests/pins-reorder-browser.test.ts tests/transport-requests-browser.test.ts` | PASS, exit 0 | 74.872 s |
| changelog | `node --experimental-strip-types tools/changelog/changelog.ts check` | PASS, exit 0 | 0.045 s |
| leak | `node --experimental-strip-types tools/leak-guard/cli.ts worktree` | PASS, exit 0 | 29.053 s |

Raw logs: qa-preflight.log, qa-full.log, qa-progress.log, qa-lint.log, qa-focused.log, qa-changelog.log and qa-leak.log in the local test artifact directory. Commands use the qualified Node, Chromium and isolated native switch. Full and focused tests use the documented private process namespace so unrelated live sessions do not affect fixture account-switch safety. English locale, umask 022, supported Pi and concurrency 8; production security checks unchanged.

## Tests: detail

Raw complete-suite summaries:

```text
ℹ tests 148
ℹ suites 0
ℹ pass 148
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ duration_ms 55024.93483
ℹ tests 5
ℹ suites 1
ℹ pass 5
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ duration_ms 51.273577
ℹ tests 7
ℹ suites 1
ℹ pass 7
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ duration_ms 46.201397
ℹ tests 50
ℹ suites 10
ℹ pass 50
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ duration_ms 72.877502
ℹ tests 37
ℹ suites 5
ℹ pass 37
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ duration_ms 68.22083
ℹ tests 79
ℹ suites 11
ℹ pass 79
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ duration_ms 14985.745145
ℹ tests 117
ℹ suites 1
ℹ pass 117
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ duration_ms 6020.834988
ℹ tests 259
ℹ suites 4
ℹ pass 250
ℹ fail 0
ℹ cancelled 0
ℹ skipped 9
ℹ duration_ms 111321.777618
ℹ tests 49
ℹ suites 3
ℹ pass 49
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ duration_ms 1794.80666
ℹ tests 173
ℹ suites 36
ℹ pass 173
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ duration_ms 932.518564
ℹ tests 147
ℹ suites 16
ℹ pass 147
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ duration_ms 393.465529
ℹ tests 16
ℹ suites 0
ℹ pass 16
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ duration_ms 2347.917238
ℹ tests 40
ℹ suites 0
ℹ pass 40
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ duration_ms 59.402609
ℹ tests 16
ℹ suites 0
ℹ pass 16
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ duration_ms 2274.224454
ℹ tests 73
ℹ suites 4
ℹ pass 73
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ duration_ms 62.678649
ℹ tests 1
ℹ suites 0
ℹ pass 1
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ duration_ms 2562.023693
ℹ tests 9379
ℹ suites 671
ℹ pass 9317
ℹ fail 0
ℹ cancelled 0
ℹ skipped 62
ℹ duration_ms 1072259.449569
ℹ tests 4
ℹ suites 1
ℹ pass 4
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ duration_ms 37041.031294
ℹ tests 5
ℹ suites 0
ℹ pass 5
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ duration_ms 28653.511552
test-local: PASS
```

Explicit behavior checks pass: custom-transport desktop and phone drop, redraw, persistent identity-only ranks, reload, unpin/re-pin rank cleanup, rejected write and retained initial order; accepted shared re-pin immediate DOM; rejected shared addition retains rank; accepted membership survives rank-cleanup storage failure. Existing filtering, cancellation, keyboard and native touch tests remain passing. The custom phone regression uses mouse dragging at a phone viewport; native CHECK-2 provides actual touch coverage. Four added browser cases (two custom layouts and CHECK-12/13), no regression detected. The full suite also passes both corrected store-lock takeover cases: the same SQLite/configuration, SIGKILL, exit-75 refusal, untouched executing row and restart barrier remain checked. Immediate same-port crash restart behavior is outside these fixture assertions and is not certified. The focused pin suite passes 57 cases with zero skips; the progress check passes 50 cases.

## Conditional checks

Task-specific spec: absent; original reorder-pins specification is the contract and its pin checks ran in the complete and focused suites. Code-intel gate: skipped (resolver returned no code-intel block). TUI matrix: not applicable, no production TUI change; real Copilot fixture remains exercised by the full suite.

## Cross-runtime QA

Cross-runtime QA: skipped (review breaker, unchanged runtime version). The availability helper returned skipped-degraded after review cycle 2 returned non-conforming output when its runtime refused shell commands. No output from that failed review is used as evidence.

## Verdict

GO — ready for roster-ship. The user explicitly delegated autonomous continuation; technical gates are complete.
