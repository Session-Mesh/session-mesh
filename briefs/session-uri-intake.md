# Intake Brief — session-uri

**Date:** 2026-12-22
**Status:** VALIDATED
**Type:** feature

## Goal

Implement issue #591: make explicit `mesh://<session-id>` references in terminal output clickable and automatically link a bare identifier only when it exactly matches one active Mesh session. Resolution must bind to the active incarnation (session name and creation time), so a restarted session that reuses a name cannot receive a stale navigation. Inactive, unknown, and ambiguous bare identifiers remain plain text; unknown explicit URIs provide clear feedback.

Update the agent guide supplied by Mesh and its embedded copy so agents know the URI form. Add tests for matching, active/unknown/ambiguous cases, incarnation changes, and click behavior as supported by the existing terminal test harness.

## Scope Boundary

- Only issue #591 and behavior/guidance needed to support its terminal links.
- Do not change session identity protocols, other navigation surfaces, project membership, or unrelated terminal references.
- Do not edit Roster state or add Roster workflow functionality.

## Relevant Files

| File | Role | Key snippet |
|---|---|---|
| `static/terminal-links.ts` | Terminal text candidate parsing and cell-position mapping | `referencesOnRow(buf, y, known)` |
| `static/app.js` | Terminal link aggregation, click handling, current-session navigation | `terminalLinksOnRow`, `followLink`, `find(id)` |
| `tests/terminal-references.test.ts` | Pure terminal matcher tests | synthetic buffer and `referencesOnRow` tests |
| `tests/terminal-references-browser.test.ts` | Browser integration for terminal hover/click behavior | `terminalLinksOnRow` and `followLink` behavior in the live pane |
| `docs/agent-guide.md` | Agent-facing link guidance | “Paths and links they can click” |
| `ocaml/lib/agent-guide.md` | Embedded guide served to agents | byte-for-byte copy of `docs/agent-guide.md` |

## Architecture Notes

The active session list is held in the app’s current `data.mesh` inventory, and `find(id)` resolves a listed session by its current identifier. Terminal links are computed from the visible xterm buffer. Session navigation should carry the resolved name and `created` timestamp from the active inventory and verify that same incarnation is still current at click time. Explicit URIs should be recognized even when unresolved so the click can explain that the session is unknown or no longer active. Bare names should be linked only for one exact active match; ambiguous matches are plain text.

## Quality Gates

```bash
# Build and focused matcher checks
npm run check:terminal-links

# Browser integration (the repository suite configures the native PTY host and local dependencies)
LANG=C.UTF-8 LANGUAGE=en scripts/test-local.sh

# Full local preflight and public leak check
scripts/test-local.sh --preflight-only
node --experimental-strip-types tools/leak-guard/cli.ts worktree
```

## Open Questions

_(empty; issue #591 defines the required behavior and AGENTS.md documents the gates)_
