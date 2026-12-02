(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

let respond ~request (outcome : G7b_body.reply G7b_error.r) =
  match outcome with
  | Ok { G7b_body.status; body; no_store } ->
      Json_api.respond
        (Json_api.json_response
           ?cache_control:(if no_store then Some "no-store" else None)
           status (Py_json.dumps body))
  | Error (G7b_error.Http h) -> (
      let code = G7b_error.code h.status and text = G7b_error.text_of h in
      match h.cls with
      | G7b_error.Json_refusal ->
          (* HTTPBadRequest(text=json.dumps(...), content_type="application/json") *)
          Json_api.respond (Json_api.json_response code text)
      | G7b_error.Plain | G7b_error.Host_not_reached | G7b_error.Host_bad_reply
      | G7b_error.Creation_uncertain | G7b_error.Gemini_settings_refused ->
          Json_api.respond (Json_api.text code text))
  | Error
      ( G7b_error.Cancelled | G7b_error.Crash _ | G7b_error.Os_error _
      | G7b_error.Whole_session_only _ | G7b_error.Accounts_unavailable _
      | G7b_error.Switch_undone _ | G7b_error.Recovery_failed _
      | G7b_error.Target_start_unconfirmed _
      | G7b_error.Fence_recovery_required _
      | G7b_error.Account_context_changed ) as e ->
      (match e with
      | Error failure ->
          prerr_endline ("mesh-web: lifecycle handler failed: " ^ G7b_error.message failure)
      | Ok _ -> ());
      Json_api.respond (Json_api.error ~request Json_api.Internal_server_error)

(* the body as aiohttp reads it: at most BODY_MAX, one more byte says it is over *)
let with_body (ctx : Route_handler.context) f =
  match Json_api.read_body ~cap:G7b_body.body_max ctx.body with
  | Error `Unreadable -> Json_api.unreadable
  | Ok body -> respond ~request:ctx.request (f body.Json_api.bytes)

let organize lifecycle (_ : Auth.owner Auth.request) (ctx : Route_handler.context) =
  with_body ctx (fun body -> Front_lifecycle.organize lifecycle ~body)

let rebind_offers lifecycle (owner : Auth.browser_owner Auth.request) (ctx : Route_handler.context) =
  respond ~request:ctx.request (Front_lifecycle.restore_rebind_offers lifecycle owner)

let routes lifecycle =
  Route_handler.
    [
      Native (Route_registry.post_api_organize, organize lifecycle);
      Native (Route_registry.get_api_restore_rebind, rebind_offers lifecycle);
    ]

let extra_native ~sw:_ ~env ~config =
  let net = Eio.Stdenv.net env and clock = Eio.Stdenv.clock env in
  routes
    (Front_lifecycle.create ~clock
       ~pty:(Pty_client.unix ~net config.Front_env.pty_socket)
       ~conf_dir:(Lifecycle_stores.conf_dir config.Front_env.conf_dir))

(* request.match_info["name"]: the decoded path after the route's literal *)
let path_tail ~prefix proof =
  let path = Request_view.path (Auth.view proof) in
  let p = String.length prefix in
  String.sub path p (String.length path - p)

let kill lifecycle listing (owner : Auth.owner Auth.request) (ctx : Route_handler.context) =
  let name = path_tail ~prefix:"/api/kill/" owner in
  with_body ctx (fun body -> Lifecycle_ends.kill lifecycle listing ~name ~body)

let discard lifecycle listing (_ : Auth.owner Auth.request) (ctx : Route_handler.context) =
  with_body ctx (fun body -> Lifecycle_ends.discard lifecycle listing ~body)

let listing_routes lifecycle listing =
  Route_handler.
    [
      Native (Route_registry.post_api_kill_name, kill lifecycle listing);
      Native (Route_registry.post_api_restore_discard, discard lifecycle listing);
    ]

let on_listing ~hub ~describe ~sw:_ ~env ~config =
  let net = Eio.Stdenv.net env and clock = Eio.Stdenv.clock env in
  listing_routes
    (Front_lifecycle.create ~clock
       ~pty:(Pty_client.unix ~net config.Front_env.pty_socket)
       ~conf_dir:(Lifecycle_stores.conf_dir config.Front_env.conf_dir))
    { Lifecycle_ends.hub; describe }
