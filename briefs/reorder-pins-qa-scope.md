# QA — reorder-pins

**Status: VALIDATED**

Validate all ACs of specs/reorder-pins.md, including the supplemental cases, using real mouse,
keyboard and Chromium touch. Test browser reload, filtering, storage failure, concurrent tab,
metadata updates, new/unpin lifecycle and mobile gesture coexistence. No TUI scope.

Required commands: scripts/test-local.sh --preflight-only;
LANG=C.UTF-8 LANGUAGE=en scripts/test-local.sh;
node --experimental-strip-types tools/leak-guard/cli.ts worktree.
Focused checks: npm run check:sessions-progress; npm run lint:js;
node --experimental-strip-types --test tests/pins-reorder.test.ts tests/pins-reorder-browser.test.ts;
direct CHECK-N commands from the spec; changelog checker. Use configured test prerequisites.
Never count skips, fixture failures or missing tools as passing product checks. Preserve raw logs.

## Model routing

Independent fresh agent, inherited model/unknown cost; execute direct deterministic checks.
No model override. Existing QA caps/recovery remain; user delegated human confirmation only.
Expected 15/30/90 minutes for acceptance verification, excluding the full suite's uncertain runtime.
