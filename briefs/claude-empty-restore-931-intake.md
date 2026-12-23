# Intake Brief — claude-empty-restore-931

**Date:** 2026-12-23
**Status: VALIDATED**
**Type:** fix
**Trust boundary:** yes

The operator specified the acceptance criteria in #931 and authorized implementation. The account binding and recovery authorization are part of the trust boundary.

## Goal

Restore a lost Claude session with an unavailable transcript using first-interaction evidence tied to its exact incarnation. Offer an explicit empty resume only when the evidence establishes that the session did not receive a first interaction. Otherwise explain the missing history and offer explicit recovery actions. Preserve the Mesh session identity, working directory, and exact account context, without selecting another profile.

## Scope Boundary

- Claude restore under #931 only.
- No account switching, transcript search across profiles, or changes to other agents' recovery semantics.
- Keep legacy or incomplete evidence unknown.

## Relevant Files

| File | Role | Key snippet |
|---|---|---|
| `ocaml/lib/mesh_ptyhost.ml` | PTY incarnation and input admission | `Mesh_pty_input.enqueue` |
| `ocaml/lib/mesh_pty_input.ml` | PTY input queue | `Data`, `Control`, `Submit_enter` |
| `ocaml/lifecycle/respawn_snapshot.ml` | Persisted restore offer | `entry`, `resolved_identity` |
| `ocaml/launch_effects/restore_launch.ml` | Verify exact profile and conversation | `verified_restore_context` |
| `ocaml/g7b/restore/g7b_restore.ml` | Ordinary and guarded restore | `create_restored`, `precheck_exact`, `create_exact` |
| `ocaml/web/lifecycle/restore_owner.ml` | Restore effect wiring | `verified_restore_context` |
| `static/i18n/{en,fr}.json` | Recovery interface text | existing bound restore refusal |

## Architecture Notes

The evidence must be authoritative for the exact incarnation and survive the failure of the PTY host. Record uncertainty before delivering any input that could constitute an interaction; a crash between recording and writing input cannot establish non-interaction. A transcript, prompt receipt, or other authoritative interaction can establish positive evidence. Incomplete evidence must remain unknown. Recognize initial prompts and all input paths. An older listing cannot turn an uncertain or interacted incarnation into an empty one.

The recovery action must revalidate the exact account context and offer identity on the server. Missing history alone cannot authorize an empty resume. Related issue #723 establishes the durability and account scoping of the identity claim, and #164 establishes exact account context and revision binding.

## Quality Gates

```sh
scripts/test-local.sh --preflight-only
LANG=C.UTF-8 LANGUAGE=en scripts/test-local.sh
node --experimental-strip-types tools/leak-guard/cli.ts worktree
```

Regression coverage: known empty, positive interaction, unknown or incomplete evidence, interrupted writes, stale incarnation, account revision mismatch, history in another profile, exact identity and working directory preservation, and explicit recovery choices.

## Open Questions

_(empty)_
