# Shared contract — forge-watch-approval-653

Binding for the backend, front-end and docs work. Spec: `specs/forge-watch-approval-653.md`.

## Sessions listing (`GET /api/sessions`, next to `agentMailConsent`)

- `forgeWatchRequests`: array (empty when none or feature off) of
  ```json
  {"id": "<32 lowercase hex>", "state": "pending",
   "recipient": {"id": "review", "created": 123.5, "agent": "codex"},
   "request": "https://github.com/example/project/pull/42",
   "host": "github.com", "repository": "example/project", "number": 42,
   "created": 1797070000.5}
  ```
  (`repository` for GitLab is the project path, e.g. `group/sub/project`.)
- `forgeWatch`: `{"enabled": bool, "autoApprove": bool}` (always present; `enabled:false,
  autoApprove:false` when the feature is off).

## Owner routes (`Auth.Owner_browser`, same-origin gate as every non-GET)

- `POST /api/forge-watch/requests/{id}/decision`, body exactly `{"decision":"yes"}` or
  `{"decision":"no"}` → `200 {"ok":true}`; `404 {"error":"not_found"}` when the id is unknown,
  not pending, or its incarnation is not live; `400 {"error":"invalid_fields"}` otherwise.
- `POST /api/forge-watch/grants/{id}/revoke`, body exactly `{}` → `200 {"ok":true}`; `404` when
  unknown or not granted; `400` otherwise. The watch is stopped, not ended: it can be resumed.
- `POST /api/forge-watch/grants/{id}/resume`, body exactly `{}` → `200 {"ok":true}`; `404` when
  unknown, not stopped, its stopped watch is no longer kept, or its incarnation is not live; `409
  {"error":"limit"}` at the grant caps; `400` otherwise. A fresh baseline follows in the background.
- Every answer is `Cache-Control: no-store`.

## Session Info rows (`GET /api/session-info`)

Row JSON: `{"label", "url", "tooltip"?}` plus, for forge watch rows only, `"revoke": "<grant id>"`
and `"automatic": true` (key present only when true), or `"resume": "<grant id>"` for a stopped
watch. Other connectors never set them.

## Agent route (`POST /api/forge-watch/@self`, unchanged path)

- `{"op":"status"}` → `200 {"available": true}` whenever the feature is on.
- `{"op":"register","request":"<url>"}` →
  - `200 {"ok":true,"watch_id":"…"}` granted (manual or automatic);
  - `202 {"pending":{"id":"<request id>"}}` waiting for the owner (also for a stopped watch, even
    with auto-approve);
  - `403 {"error":"refused"}` refused (reported once);
  - `409 {"error":"forge_unconfigured"}` no `tokens/<host>` file;
  - `400 {"error":"invalid_request"}` no canonical form;
  - `409 {"error":"limit"}` pending caps (8 per incarnation, 64 total) or store limit;
  - existing `502 forge_unavailable`, `503` storage, `403 denied`.
- `inbox`, `ack` unchanged.

## Operator settings

- Credentials: `<MESH_CONF_DIR>/forge-watch/tokens/<host>` (private regular file, one token line).
- Enablement: `tokens/` exists at start, is a directory owned by the user, not group/world-writable.
- `MESH_FORGE_WATCH_AUTO_APPROVE`: unset/empty off; `*` all hosts; else comma-separated hosts.
- `MESH_FORGE_WATCH_CONFIG`: ignored (one log line), never opened.

## Interface text (front end, `static/i18n/en.json` + `fr.json`)

Dialog: title, description naming session, `repository#number`, host, and that the agent will
receive the request's comments and status events; buttons Refuse / Approve / Later; notices for
withdrawn / answered elsewhere. Mailbox panel line when auto-approve is on. Session Info: "Stop
watching" button with confirmation, "approved automatically" note, error line on failure.
French: never call the user "propriétaire".
