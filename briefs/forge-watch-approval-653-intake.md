# Intake Brief — forge-watch-approval-653

**Date:** 2026-12-12
**Status: VALIDATED**
**Type:** feature
**Trust boundary:** yes

_Validation: self-validated under the owner's standing instruction of 2026-12-12 ("work in full
autonomy until Mathias merges"; recorded on tracker task T-a69e). Type and trust boundary
confirmed: the change moves an operator authorization decision from a file to the page and
changes how forge credentials are looked up._

## Goal

Session-Mesh/session-mesh#653. An agent must be able to watch the pull or merge request it just
opened without manual setup and without any restart. `watch.register` becomes available to every
agent session as soon as forge watch is enabled. A request that is not yet granted becomes a
**pending watch request**, which the owner approves or refuses **in the page**, through the same
pattern as agent-mail consent: listing projection, modal gate, owner-only decision route, and a
"pending" answer to the agent until the decision. An approved watch starts at once. An optional
**auto-approve** operator setting grants every request immediately; it is shown in the page, and
each automatic grant is recorded, listed in Session Info and revocable.

Owner decisions: the hand-written JSON permission file `MESH_FORGE_WATCH_CONFIG` disappears.
Grants are stored and managed by mesh-web. Forge credentials stay operator-side, per forge host,
and are never supplied to or shown to an agent. Owner direction (2026-12-12): keep it simple and
reuse the existing approval mechanisms rather than build a new one.

## Scope Boundary

Out of scope:
- A new approval framework: the session-action machinery (claims, fences, execution recovery) is
  not reused or changed; the agent-mail consent pattern is the model.
- Editing forge credentials from the page or storing them in mesh-web state. They remain private
  files written by the operator.
- Waking the agent when its request is decided: the agent learns the outcome by calling
  `watch.register` again (polling), as `mail.read` does for a pending message.
- Changes to the poll loop, the notice and event model, the wake delivery of notices, and the
  forge clients (`Mesh_forge_reads`, `Mesh_watch_dispatch.poll`) beyond swapping the authorization
  source.
- Per-repository scoping of auto-approve beyond a host list (see Architecture Notes).
- Migrating entries of an existing `MESH_FORGE_WATCH_CONFIG` file (it is ignored with a log line;
  agents request again).

## Relevant Files

| File | Role | Key snippet |
|---|---|---|
| `ocaml/web/front_main.ml:620-642` | Feature switch today, reads `MESH_FORGE_WATCH_CONFIG` once | `match Sys.getenv_opt "MESH_FORGE_WATCH_CONFIG" with None \| Some "" -> ([], …) \| Some path -> … Forge_watch_runtime.start … path` |
| `ocaml/web/forge_watch_runtime.ml` | Grant file loading (`load` 101-124, `current` 444-448), `authorize` 317-320, token read 136-144, connector policy 146-313, boot reconciliation 481-503, `available` 563-569, Session Info 571-619, poll daemon 623-634 | `authorize`: entry in `current ()` for (recipient, request) and `live recipient` |
| `ocaml/web/forge_watch_route.ml` | Agent route `POST /api/forge-watch/@self`, ops status/register/inbox/ack, error map 25-35 | `[("op","register"); ("request", binding)] -> … ok [("watch_id", …)]` |
| `ocaml/forge_watch/mesh_watch_store.ml(i)` | Private SQLite store `<conf>/forge-watch/watch.sqlite3`, tables watches/events/notices/watch_titles, `user_version` 2, `transaction` (mutex + BEGIN IMMEDIATE) | `CREATE TABLE watches (id, active, recipient, recipient_key, binding, notice_consent)` |
| `ocaml/forge_watch/mesh_watch_dispatch.ml` | `register` (authorize → find → read baseline → authorize → store), `poll` re-authorizes | `hooks = {blocking; authorize; read; deliver; receipt}` |
| `ocaml/web/forge_watch_provider.ml:4-30` | URL validation (https GitHub PR / GitLab MR, no port, query, fragment) | `target`, `make` |
| `ocaml/lib/mesh_board_mcp.ml` | MCP `watch` group 2085-2125, discovery via `has_forge_watch` 323-334, pending-mail rewrite 1488-1544 | `config.discover_watch && Client.has_forge_watch client` |
| `ocaml/agent_mail/mesh_agent_mail.ml` | Consent model to mirror: request record 15-37, `consent_projection` 1350-1359, `Owner.decide` 1419-1503 | `state: Pending \| Granted`, cap 256 |
| `ocaml/web/mail_routes.ml:110-113, 305-364` | 202 pending answer; owner decision and revoke routes | `POST /api/agent-mail/consent/{id}/decision` body `{"decision"}` |
| `ocaml/web/front_listing_wiring.ml:152-170` | Listing provider pattern for `agentMailConsent` | provider runs in a systhread, keeps the last value on failure |
| `ocaml/front_listing/listing_producer.ml`, `ocaml/front_state/front_state.ml`, `ocaml/session_state/sessions_state.ml` | Carry a provider value into the `/api/sessions` answer | `"agentMailConsent"` key |
| `ocaml/server_auth/route_registry.ml:191-247` | Route registry with auth classes (`Session_token_only`, `Owner_browser`) | `post_api_forge_watch_self` |
| `ocaml/connector_host/connector_session_info.ml:4-7` | Session Info row type | `type row = { label; url; tooltip : string option }` |
| `static/agent-mail-consent.ts` | Gate + single dialog prompt; only `validRequest` and the answer set are mail-specific | `createAgentMailConsentGate`, `createAgentMailConsentPrompt` |
| `static/app.js:3214-3276, 6902-6933, 7525-7529` | Session Info render, consent dialog wiring, listing hook | `agentMailConsentGate.consider(next.agentMailConsent)` |
| `static/index.html:444-448` | Dialogs markup | `#dlg-agent-mail-consent`, `#dlg-mailbox` |
| `static/i18n/en.json`, `static/i18n/fr.json` | Interface text | both must get every new key |
| `docs/configuration.md:66-122`, `SECURITY.md:869-912`, `docs/agent-guide.md`, `ocaml/lib/agent-guide.md`, `docs/features.md` | Docs and threat model of the pilot | "Start or restart the web server to load new grants" |
| Tests: `ocaml/forge_watch/test_watch_store.ml`, `ocaml/web/test/forge_watch_route_test.ml`, `tests/session-info-browser.test.ts`, `tests/web-front-session-info.test.ts`, agent-mail consent tests | Existing coverage to extend | |

## Architecture Notes

- **Enablement.** Forge watch is enabled when the native binary has the forge clients and the
  directory `<MESH_CONF_DIR>/forge-watch/tokens/` exists at mesh-web start. The route and the
  runtime then start; the MCP `watch` group is advertised to every session whose MCP server starts
  afterwards (discovery stays at MCP start; `status` reports `available:true` whenever the feature
  is on, independent of any grant). `MESH_FORGE_WATCH_CONFIG` is no longer read; if it is set,
  mesh-web logs one line saying it is ignored.
- **Credentials per host.** One private file per forge host: `<conf>/forge-watch/tokens/<host>`
  (lowercase hostname, same private-file rules as today: owner uid, no group/other bits, size
  cap). Read on each forge read, so adding or rotating a host credential needs no restart. A
  `watch.register` for a host without a credential file is refused at once (no pending request).
- **Grants store.** A new table in the existing watch store (schema bump to `user_version` 3):
  one row per (recipient incarnation, request binding) with state `pending | granted | refused`,
  `auto` flag, timestamps; caps on pending rows per recipient and in total. Authorization reads
  this table instead of the file; liveness of the incarnation is still required.
- **Agent flow.** `register` on an unknown pair creates a pending request and answers `pending`
  (the MCP layer turns it into a sanitized "Owner approval is pending in Mesh…" result, like
  `mail.read`); repeated calls return the same pending request; a refused pair answers `refused`;
  a granted pair registers or returns the watch as today.
- **Owner flow.** Pending requests are projected into the sessions listing (new key next to
  `agentMailConsent`); the page shows them through the existing gate and prompt code (made
  generic over the request shape and answers) in a dedicated dialog: session, repository and
  number, forge host; answers refuse / approve / later. Decision route: owner-browser only, body
  `{"decision":"yes"|"no"}`. On approval mesh-web takes the baseline and registers the watch at
  once, so the first poll follows without any restart. Revocation: an owner-browser route, offered
  as a control on each watched-request row of Session Info.
- **Auto-approve.** `MESH_FORGE_WATCH_AUTO_APPROVE`: unset/empty = off; `*` = every host with a
  credential; otherwise a comma-separated list of hosts. Read at mesh-web start (operator setting).
  Automatic grants are recorded with `auto` set. The listing carries whether auto-approve is on so
  the page can show it.
- **Notices.** An approved grant allows notices (the old `allow_notices` operator flag goes away
  with the file); revoking the grant stops polls, notices and wakes.
- **Existing watches.** On upgrade, subscriptions without a grant row are revoked by the existing
  boot reconciliation; agents request them again. The changelog fragment says so.

## Quality Gates

```bash
# Prerequisites
scripts/test-local.sh --preflight-only

# Build + full local suite (OCaml build and tests, frontend checks, Node and browser tests)
LANG=C.UTF-8 LANGUAGE=en scripts/test-local.sh

# Targeted runs while iterating
scripts/test-local.sh test-node tests/<file>.test.ts
npm run check:pane-actions

# Leak check (as CI)
node --experimental-strip-types tools/leak-guard/cli.ts worktree

# Changelog fragment
node --experimental-strip-types tools/changelog/changelog.ts check
```

## Open Questions

_(empty — resolved above under the owner's autonomy instruction; each choice is restated in the
spec so the review can challenge it)_
