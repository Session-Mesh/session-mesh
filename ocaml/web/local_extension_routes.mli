(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The operator's side of the local session extension
    (docs/local-extension.md), four native routes of [mesh-web] that
    [server.py] never had ({!Route_registry.native_only}). Each is
    [owner_browser]: the login cookie, never the master token nor a session
    token. A POST also needs a same-origin request ([Origin], and
    [Sec-Fetch-Site] when the browser sends it) with a JSON body.

    - [GET /api/local-clients]: [{enabled: false}], or {!Lx_server.state_json};
    - [POST /api/local-clients/pairing] [{code, approve}]: answer a waiting
      pairing request;
    - [POST /api/local-clients/grant] [{client_id, session: {name, created},
      rights}]: set a client's rights on a live incarnation ([[]] removes them).
      Optional [expected_rights] rejects stale updates with 409;
    - [POST /api/local-clients/unpair] [{client_id}].

    Without the extension, each POST answers 404. *)

val routes :
  proxy_trust:Origin.proxy_trust ->
  (unit -> Lx_server.t option) ->
  Route_handler.native list
