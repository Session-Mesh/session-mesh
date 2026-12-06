# Implementer — reorder-pins

**Status: VALIDATED**

Read specs/reorder-pins.md and briefs/reorder-pins-plan.md fully. Implement #555 with the user's
full-list filtered insertion rule. Existing direct browser checks CHECK-1..7 fail on the absent
grip. New TypeScript only; app.js is existing handwritten glue. Never change authentication,
routes, the PTY host, shared/device membership, or ordinary session/folder ordering.

## Files

- static/pins-reorder.ts (new ordering/controller module)
- static/sessions-progress.ts and its generated static/sessions-progress.js
- static/app.js (pin order persistence, rendering, focus and gesture exclusions)
- static/style.css (.pin-row and grip/preview styles)
- static/index.html (localized accessibility status/instruction region if needed)
- static/i18n/en.json and static/i18n/fr.json
- tests/pins-reorder.test.ts (new portable pure tests)
- tests/pins-reorder-browser.test.ts (existing red acceptance tests, extend supplemental cases)
- tests/macos-ci-tests.txt
- docs/features.md
- changelog.d/588-reorder-pinned-sessions.md
- package.json only if a narrow check registration is necessary
- briefs/, specs/reorder-pins.md, skills-meta/friction.jsonl

## Steps and quality gates

Follow the four vertical slices in the plan. Reuse sessions-progress build export. Callbacks
between controller and app must keep committed/preview order distinct and preserve latest pin
metadata. Explicit pin mutations must not resurrect stale order on re-pin. Complete every AC.

Run npm run build:sessions-progress, npm run check:sessions-progress, npm run lint:js;
focused node --experimental-strip-types --test tests/pins-reorder.test.ts and browser checks;
scripts/test-local.sh --preflight-only; LANG=C.UTF-8 LANGUAGE=en scripts/test-local.sh;
node --experimental-strip-types tools/changelog/changelog.ts check;
node --experimental-strip-types tools/leak-guard/cli.ts worktree.

Use the bundled TypeScript-capable Node and dedicated MESH_OPAM_SWITCH=session-mesh. Browser
test dependencies are supplied by the runner. Report setup failures separately from assertions.

## Model routing

Inherited configured model, unknown actual identity/tier/cost; native collaboration. Independent
review follows. No model escalation planned; diagnose environment/test defects before changes.
Bounds: existing Roster recovery and five-round limits. Duration 25/50/100 minutes for core,
20/45/100 for complete acceptance/integration, conditional on working test prerequisites.

## CI completion scope

The user explicitly requested green CI, all review comments addressed and merge of PR #588.
The macOS job fails before frontend checks: the unchanged long-path fixture in
`ocaml/launch_effects/test/test_default_root_listable.ml` assumes a 4096-byte path limit.
Extend the implementation scope to this test only: discover the actual filesystem limit,
retain the genuine over-limit transcript inspection check and verify the Linux case locally.
Do not change production launch logic or weaken the assertion. Actual macOS execution remains
the CI job's responsibility. The prerequisite #573 integration order remains coordinated by mail.

Also fix the demonstrated lost-acknowledgement race in `tests/projects-workspace.test.ts`:
both exact main and the feature show the uncertain-state button before the native create
response returns. Wait for the deliberately intercepted response to finish before checking
the committed record. Preserve the native write and all assertions; no production Projects
behavior changes. Investigate the observation timeout with evidence before altering its setup.
