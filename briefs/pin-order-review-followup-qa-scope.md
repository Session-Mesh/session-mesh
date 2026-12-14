# qa-scope — pin-order-review-followup

**Status: VALIDATED**
**Mode:** fast

Independently exercise custom transport reorder/rerender/reload and unpin/re-pin, accepted shared re-pin DOM and rejected addition. Preserve existing pointer, touch, keyboard, filtering, cancellation, local persistence, storage failure and scope checks. Run the required complete local suite and public leak check with the matching Chromium and isolated switch. Record actual skips/failures and current source identity.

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
