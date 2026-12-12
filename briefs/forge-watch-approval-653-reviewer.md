# Reviewer brief — forge-watch-approval-653

**Status: VALIDATED**

Implemented: forge watch requests approved from the page (#653) per `specs/forge-watch-approval-653.md`.

Audit first: `ocaml/web/forge_watch_runtime.ml` (every authorization path now reads the grants
table: register, poll, inbox, wake reservation, Session Info, connector read),
`ocaml/forge_watch/mesh_watch_store.ml` (v3 migration, compare-and-set decisions, caps,
`register` grant check in transaction, revoke atomicity), `ocaml/web/forge_watch_route.ml` and the
new owner routes (auth class `Owner_browser`, exact bodies, 404 cases), `front_main.ml`
(old variable never opened), `forge_watch_provider.ml` (canonical binding, host validation before
any file path), `mesh_board_mcp.ml` (pending/refused texts), `static/agent-mail-consent.ts`
(generic refactor keeps mail behaviour), Session Info row type change.

Risks to verify: revoked grant cannot poll, deliver, wake or show notices; no forge read before
approval; host string cannot escape `tokens/`; refusal reported once then cleared; revocation
terminal even under auto-approve; purge only after a successful PTY host list; auto-approve parser
fails closed on invalid items; i18n keys in both languages; docs no longer describe the file.
