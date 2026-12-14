# implementer — pin-order-review-followup

**Status: VALIDATED**
**Mode:** fast

Implement the three sequential slices in the validated plan. First establish baseline gates, then prove behavior regressions red before fixes. Preserve explicit local failure feedback, browser-reload persistence and accepted-only cleanup. Record focused and full checks with durations, then commit a clean round before review.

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

