# Implementer brief — forge-watch-approval-653

**Status: VALIDATED**

Goal: implement Session-Mesh/session-mesh#653 as specified in `specs/forge-watch-approval-653.md`
(authoritative: FR-001…FR-028, AC-1…AC-15), following `briefs/forge-watch-approval-653-plan.md`
steps 0–8 in order. Worktree: `this worktree`, branch
`forge-watch-approval-653`.

Scope boundary: no new approval framework (session actions untouched); no credential editing in
the page; no agent wake on decision; no per-repository auto-approve patterns; no migration of the
old file's entries.

Rules (AGENTS.md): no Python; OCaml under `ocaml/` (dune), TS tests `tests/**/*.test.ts`; interface
text via `static/i18n/en.json` + `fr.json`; edit `.ts` sources and rebuild generated `static/*.js`
(`npm run build:pane-actions`); tests with every behaviour change; changelog fragment, never
`CHANGELOG.md`. French text must not call the user "propriétaire".

Key files: `ocaml/web/front_main.ml:620-642`, `ocaml/web/forge_watch_runtime.ml`,
`ocaml/web/forge_watch_route.ml`, `ocaml/web/forge_watch_provider.ml`,
`ocaml/forge_watch/mesh_watch_store.ml(i)`, `ocaml/forge_watch/mesh_watch_dispatch.ml`,
`ocaml/lib/mesh_board_mcp.ml` (watch group ~2085-2125, pending rewrite ~1488-1544),
`ocaml/server_auth/route_registry.ml`, `ocaml/web/mail_routes.ml:305-364` (model for owner routes),
`ocaml/web/front_listing_wiring.ml:152-170` (model provider), `ocaml/front_listing/listing_producer.ml`,
`ocaml/front_state/front_state.ml`, `ocaml/session_state/sessions_state.ml`,
`ocaml/connector_host/connector_session_info.ml`, `static/agent-mail-consent.ts`, `static/pane-actions.ts`,
`static/app.js` (3214-3276 Session Info, 6902-6933 consent wiring, 7525-7529 listing hook),
`static/index.html:310-324`, docs listed in plan step 7.

Quality gates:
```sh
scripts/test-local.sh --preflight-only
(cd ocaml && dune build @web/test/runtest @forge_watch/runtest @server_auth/test/runtest)
npm run check:pane-actions
scripts/test-local.sh test-node tests/<file>.test.ts
LANG=C.UTF-8 LANGUAGE=en scripts/test-local.sh
node --experimental-strip-types tools/leak-guard/cli.ts worktree
node --experimental-strip-types tools/changelog/changelog.ts check
```

Risks to handle: missed consumer of the old authorization; decision/revoke/baseline races
(`Store.register` re-checks the grant in its transaction); mail consent regression from the
generic gate refactor (separate commit); shared Session Info row type (optional fields).
