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
- changelog.d/reorder-pinned-sessions.md (rename to PR number after creation)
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
