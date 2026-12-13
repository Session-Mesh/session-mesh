# Plan — forge-watch-approval-653

**Date:** 2026-12-12
**Status: VALIDATED** (self-validated under the owner's autonomy instruction, tracker T-a69e)

Spec: `specs/forge-watch-approval-653.md` (FR-001…FR-028, AC-1…AC-15). One pull request, one
commit per slice where practical; the bottom slices are usable by an agent through curl before
the page exists.

## Sequential steps

0. **Binding and host credential (pure)** — `Forge_watch_provider`: canonical binding (lowercase
   host, DNS-name validation, no IP literal, no trailing dot, no port/query/fragment/userinfo,
   trailing `/` removed) and `tokens/<host>` path derivation; token read with the existing
   `private_read` rules. Unit tests for AC-11 and EC-21. Done when `dune build @web/test/runtest`
   passes with the new cases.
1. **Store v3: grants** — `Mesh_watch_store`: `user_version` 2 → 3 adds a `grants` table
   (id, recipient JSON, recipient_key, binding, state pending|granted|refused|revoked, auto,
   created, decided; unique (recipient_key, binding)); migration deletes `watch_titles` rows;
   `watch_titles.grant_key` now holds the grant id. API: request/lookup/decide (compare-and-set
   from pending)/grant_auto/revoke_grant (with `revoke` of the watch in the same transaction)/
   take_refusal/pending list/purge_absent (given the live recipient keys)/caps 8 per recipient
   and 64 total. `Store.register` checks inside its transaction that the grant is `granted`
   (closes the decision/revoke/baseline race). Tests in `test_watch_store.ml`, incl. a realistic
   v2 store migration (AC-12).
2. **Runtime and agent route without the file** — `front_main.ml`: no `MESH_FORGE_WATCH_CONFIG`
   read (one "ignored" log line when set); enable when `tokens/` passes the directory checks (log
   line either way). `forge_watch_runtime.ml`: remove `load/current/entries/token_file/allow_notices`;
   `authorize` = granted row + live; `read` uses the host credential; connector host
   `grant_read`/`revoke` per grant at runtime (boot: one per granted row); `available` = enabled;
   notice consent = granted; boot reconciliation revokes watches without a granted row; poll loop
   purges absent incarnations only after a successful PTY host list (FR-015). `forge_watch_route.ml`:
   `register` answers `pending` (202, `{pending:{id}}`), `refused` (403 code `refused`),
   `forge_unconfigured`, `invalid_request`, `limit` (409), or `{ok, watch_id}`; auto-approve
   parser (`MESH_FORGE_WATCH_AUTO_APPROVE`) applied in register. Rewrite `forge_watch_route_test.ml`
   fixtures (token directory instead of the file); real-MCP lifecycle tests drive approval
   through the owner route. AC-1/2/5/6/7/8/9/10.
3. **Owner routes and listing** — route registry: `POST /api/forge-watch/requests/{id}/decision`
   and `POST /api/forge-watch/grants/{id}/revoke`, `Owner_browser`; handlers with exact bodies
   (400) and 404 for non-pending/non-granted/dead; after `yes`, a fiber runs the register path
   (baseline) for the request's recipient. Listing: provider `forge_watch_requests` (systhread,
   keeps last value on failure) through `listing_producer` / `front_state` / `sessions_state` as
   `forgeWatchRequests` and `forgeWatch: {autoApprove}`; golden fixture, sessions-state vector,
   `docs/sessions-api.md`. Server-auth inventory tests (AC-4).
4. **MCP surface** — `mesh_board_mcp.ml`: tool and group descriptions for the approval flow;
   `register` 202 → structured pending result ("approval pending in Mesh, call watch.register
   again later, do not ask in chat"); `refused` and `forge_unconfigured` as structured errors.
   Covered by the real-MCP lifecycle tests (AC-15).
5. **Page: request dialog** — make the gate/prompt of `static/agent-mail-consent.ts` generic over
   the request validator and answer set (separate commit, mail tests unchanged and green); add
   `static/forge-watch-request.ts` (validator, describe), dialog `#dlg-forge-watch-request`
   (refuse / approve / later), wiring in `app.js` (consider on each listing; skip requests whose
   session is not listed; decide POST; 404 → answered elsewhere), Mailbox panel line when
   auto-approve is on; i18n en+fr; rebuild `static/pane-actions.js`. TS unit tests + browser test
   (AC-14).
6. **Session Info revoke** — `Connector_session_info.row` gains optional `revoke : string option`
   and `automatic : bool` (default none/false; other connectors unchanged); forge rows fill them;
   `app.js` renders a confirmed "Stop watching" button and an "approved automatically" note; error
   line on failure. Tests: `tests/session-info-browser.test.ts`, `tests/web-front-session-info.test.ts`
   (AC-13).
7. **Docs and changelog** — `docs/configuration.md` (new section, tokens/<host>, auto-approve,
   removed variable), `SECURITY.md` (threat model: page approval vs same-uid, token scope),
   `docs/features.md`, both agent guides (identical), `ocaml/README.md`, `changelog.d/653-forge-watch-approval.md`
   (`semver: minor`). Leak guard and changelog check.
8. **Full gate** — `LANG=C.UTF-8 LANGUAGE=en scripts/test-local.sh`; add portable new tests to
   `tests/macos-ci-tests.txt` when applicable.

## Dependencies

0 → 1 → 2 → 3 → (4, 5, 6) → 7 → 8. Step 2 must land with 1 because `authorize` switches source;
the old file code is deleted in 2, not before. 5 and 6 need the listing and routes of 3.

## Identified risks

| Risk | Probability | Impact | Mitigation |
|---|---|---|---|
| A consumer of the old `current ()` authorization is missed (wake, inbox, Session Info, connector) | Medium | Revoked grant keeps polling | Grep every use of `current`/`entries`/`notice_consent`; tests for revoke stopping inbox and wakes |
| Decision/revoke/baseline/retry races | Medium | Watch stored for a revoked grant, duplicate watch | `Store.register` checks the grant in its own transaction; register idempotent on (recipient, binding) |
| Generic gate refactor breaks mail consent | Low | Security UX regression | Separate commit; existing mail gate/prompt/browser tests run unchanged |
| Shared Session Info row type change | Low | Other connectors' rows change | Optional fields with defaults; JSON omits them when absent |
| Real-MCP lifecycle tests rewrite is long | High | Time | Reuse the existing harness; replace file writes with token dir + owner route calls |
| Migration revokes existing watches | Certain | Users re-request | Changelog fragment says so |
| Self-validated trust-boundary decisions | Certain | Review rework | PR description lists the decisions for Mathias |

## Decisions made

| Point | Decision | Reason |
|---|---|---|
| Refusal semantics | Reported once then cleared; a stop is not final (owner direction after review, superseding "revocation terminal for the incarnation"): the owner can resume it, and a new request for it waits for the owner, never auto-approved | Both plan voices: terminal refusal traps a misclick; mail "no" lets the agent ask again; a stop must hold under auto-approve, and a stop may be temporary or a mistake |
| Decided-rows cap | None (pending caps 8/64 only) | Skeptic: a long-lived session would lock itself out; decided rows each cost an owner decision |
| Purge of absent incarnations | Only after a successful PTY host list | Skeptic: a failed list or a restart must not delete live rows |
| One PR vs stack | One PR, commits per slice | Single issue; the slices are not independently useful to users |
| Pending HTTP status | 202 with `{pending:{id}}` | Mirrors the mail pending answer |
| Session Info revoke | Optional fields on the shared row type | Smallest change; other connectors unaffected |

## Assumptions

- Route, listing provider and poll loop run in the one mesh-web process with one store handle
  (to confirm at step 2; if not, the store's flock/transaction already serializes).
- `Mesh_connector_host.grant_read`/`revoke` can be called after activation (interface exposes
  both; confirm at step 2).
- Sessions keep their `created` stamp across a mesh-web restart (PTY host is a separate process).
