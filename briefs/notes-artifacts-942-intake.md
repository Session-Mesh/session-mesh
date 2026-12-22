# Intake Brief — notes-artifacts-942

**Date:** 2026-12-22
**Status: VALIDATED**
**Type:** feature
**Trust boundary:** yes

## Goal

Implement #942. A confirmed `notes_create_note` operation records an owner-facing Note link in the session's Artifacts catalogue. A later confirmed `notes_mint_share` for that same Note in the same session associates the share with that entry. The panel displays both links together. Recording failures and uncertain operations remain explicit in the connector response.

## Scope Boundary

Out of scope:
- Connector diagnostics page (#937), new connector tools, automatically minting shares, and changes to Notes itself.
- Changes to grants, authentication, session attribution, project attachment, or restore policy.
- Retroactive inference of Note identity for legacy share references lacking a target path.

## Relevant Files

| File | Role | Key snippet |
|---|---|---|
| `ocaml/lib/mesh_notes_connector.ml` | Validates upstream results and builds observations | `write_outcome`, `observation` |
| `ocaml/lib/mesh_artifacts_worker.ml` | Admits mutations and commits confirmed observations | `prepare`, `record` |
| `ocaml/lib/mesh_session_artifacts.ml` | Bounded durable catalogue, revocation fences | `reference`, `observe`, `revoke`, `catalogue` |
| `ocaml/web/session_artifact_routes.ml` | Authenticated relay, liveness rechecks and partial outcomes | `handle_list`, `handle_notes` |
| `static/session-artifacts.ts` | Validates references and renders external links | `parseSessionReferences`, `createSessionArtifactsPanel` |
| `static/i18n/en.json`, `static/i18n/fr.json` | Artefact labels and empty state | `artifacts.open`, `artifacts.empty` |
| `ocaml/test/session_artifacts_test.ml` | Native observation, persistence, lifecycle and grant tests | `connector`, `outcomes` |
| `tests/artifacts-actual-qa.test.ts` | Real server/browser flow with synthetic Notes peer | create/mint/revoke, restart/restore and failures |
| `tests/session-artifacts-browser.test.ts` | Panel rendering and link policy | external links, staleness and long lists |
| `docs/session-artifacts.md`, `SECURITY.md` | Operator contract for private catalogue and Notes | Sharing and outcomes; session token route permissions |

## Architecture Notes

- #138 establishes trusted server-side provenance and incarnation-scoped storage. #937 requests diagnostics and describes the existing create-only gap. #942 addresses the gap without implementing diagnostics.
- Notes' create result is a domain `status: ok` with no URL or ID. The Notes service's authenticated Note view is `/notes/<path>` under the service's public prefix. Derive the link from the configured Notes endpoint and validated path, percent-encoding each path segment. Never accept a destination from agent arguments. Validate or refuse unresolvable endpoint/Note route shapes and retain the confirmed upstream outcome.
- Correlate by the exact canonical mirror-relative path and configured Notes origin/prefix within the authenticated incarnation. Retain the share's independent upstream ID and generation for revocation, with a durable Note association. Present one Note entry with its linked shares so repeated mints can remain independently revocable. Mint-only references retain their existing pending-target semantics. Folder shares remain independent.
- Existing catalogue records remain readable. Preserve private storage, bounded writes, atomic persistence, exact restore transfer, account-wide revocation and delayed-observation fencing. Revoking a share removes that capability without removing the Note link. Creation and mint recording must handle reordered results and avoid duplicate rows.
- No capability URL, Note URL or raw upstream result goes into generic responses, logs or diagnostic data. Both external links use the existing owner-authenticated/no-store catalogue and browser no-referrer policy. The Note service still authenticates the Note view.
- Treat upstream refusal, transport uncertainty, successful upstream operation with failed catalogue publication, and uncertain publication distinctly. Never replay a mutation automatically. Catalogue preparation uses the existing admission-generation mechanism for creation as well as mint/revoke. Replace remains outside the new recording behavior.
- No managed claims reconciler or project KB is present. Preflight passed. The request's keyword heuristic returned `NO_TRUST_BOUNDARY_HIT`. Code inspection supports a conservative `yes` because sensitive link metadata and its validation change; existing authority and route admission are preserved.

## Quality Gates

```bash
scripts/test-local.sh --preflight-only
LANG=C.UTF-8 LANGUAGE=en scripts/test-local.sh
node --experimental-strip-types tools/changelog/changelog.ts check
node --experimental-strip-types tools/leak-guard/cli.ts worktree
```

Cover confirmed create-only, same-entry mint with both links, multiple mints/revocation, pending targets, encoded paths, legacy data, session separation, restore/restart, malformed and failed upstream results, and catalogue failure or uncertainty. Verify English/French rendering and external-link protections. Add the #942 changelog fragment and open a PR against `main` with the appropriate semver label after validation.

## Open Questions

- [x] Human validated task type `feature`, trust boundary `yes`, and the brief.
