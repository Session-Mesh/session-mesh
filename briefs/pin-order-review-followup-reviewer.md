# reviewer — pin-order-review-followup

**Status: VALIDATED**
**Mode:** fast

Independently review the three slices against the intake and original ordering specification. Prioritize backing-store symmetry, browser-reload persistence, local write failures, accepted-only cleanup and immediately correct DOM. Verify historical descriptions against the actual helper. Execute applicable checks; do not infer fresh success from old records. Use the Roster review protocol and report concrete findings.

Scope and files: see pin-order-review-followup-intake.md and pin-order-review-followup-plan.md.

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

QA loop-back: also validate tests/session-request-store-owner.test.ts. The successor uses a fresh
listener port after SIGKILL while retaining the same configuration and SQLite store. Confirm that
the competing process still refuses with exit 75, leaves the executing row unchanged, and the
successor applies the restart barrier. The original bind failure and 30-run scratch proof are
retained in the QA round-1 artifacts. No production lock or startup behavior changes.
