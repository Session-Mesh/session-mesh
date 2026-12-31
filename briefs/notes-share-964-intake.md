# Intake Brief — notes-share-964

**Date:** 2026-12-24
**Status: VALIDATED**
**Type:** fix
**Trust boundary:** no

## Goal

Fix #964. A share minted with `notes_mint_share` and confirmed as recorded must appear in the
Artifacts panel of the exact session that minted it, including when that panel is already open.

Reproduced on the real server with a synthetic Notes peer: Note created, panel opened, share minted
(`status: success`, `catalogue: recorded`), and the open panel still showed only the Note 30 s later.
The panel reads the catalogue when it is opened. The inventory poll (every 4 s) then calls
`revalidate()`, which reads again only if the session had been marked stale. Closing and reopening
the panel shows the share, so the recording and the association are correct.

## Scope Boundary

What is explicitly OUT of scope:
- The connector diagnostics page (#937), and any change to Notes, grants, routes or authentication.
- Shares minted through a Notes MCP server configured in the assistant itself. They never pass
  through Mesh, so Mesh cannot record them.
- Inferring a Note link for a share whose Note was not created through the connector.

## Relevant Files

| File | Role | Key snippet |
|---|---|---|
| `static/session-artifacts.ts` | Panel reading and rendering | `revalidate: () => { if (validate() && stale) void reload(); }` |
| `static/app.js` | Hands control messages to the open panels | `pane.artifactsPanel?.notified();` |
| `ocaml/web/artifact_changes.ml` | Bounded change notices | `artifactChanges` |
| `static/pane-actions.js` | Bundle built from the TypeScript source | generated |
| `ocaml/web/session_artifact_routes.ml` | Upstream and catalogue outcomes | `handle_notes`, `handle_list` |
| `ocaml/lib/mesh_board_mcp.ml` | Outcome returned to the agent | `is_error = not success` |
| `tests/artifacts-actual-qa.test.ts` | Real server and browser flow | `checkLinks`, `dropRecord` |
| `tests/session-artifacts-browser.test.ts` | Panel component tests | `revalidate` |

## Architecture Notes

Stages checked:
- Upstream result: Notes normalises paths lexically and Mesh already refuses non-canonical paths, so
  the returned `scope_path` matches. Malformed results are `uncertain`.
- Recording and association: keyed by exact name and creation time; native tests cover isolation.
- API: owner-only, `no-store`, checks the live session before and after the read. Unchanged.
- Panel: the defect.

Fix (revised 2026-12-31: notify the panel, do not poll): when the server records or revokes a
reference, it announces the change on the owner control socket of #949, on which this change is
based. The notice names the exact incarnation, or every session for a revocation, with a revision
and no reference or link. The panel then reads its existing owner-only route once. A change missed
while the socket is down is found on reconnection. The read must not blank the list, move focus or
redraw when nothing changed. A failed read clears the links until a later read succeeds.

Uncertain outcome: today the reply is `status: success`, `catalogue: uncertain` and a warning not to
replay, and the MCP result is not an error. `specs/session-artifacts.md` chose this because Notes did
mint the share. The brief keeps that contract.

## Quality Gates

```bash
# Build
npm run build:pane-actions
# Tests
scripts/test-local.sh --preflight-only
LANG=C.UTF-8 LANGUAGE=en scripts/test-local.sh
# Lint/Format
npm run check:pane-actions
node --experimental-strip-types tools/changelog/changelog.ts check
node --experimental-strip-types tools/leak-guard/cli.ts worktree
```

Coverage: share appears in an already open panel; another incarnation never shows it; recorded,
not-recorded and uncertain outcomes; background refresh keeps focus and recovers from a failure.
Synthetic IDs and URLs only.

## Open Questions

- [x] Human validated the type `fix`, trust boundary `no`, and keeping the uncertain-outcome contract.
