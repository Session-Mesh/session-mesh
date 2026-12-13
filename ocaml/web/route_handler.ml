(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type context = {
  connection : Ws_http.Connection.t;
  request : Http.Request.t;
  body : Ws_http.Body.t;
}

type 'proof handler = 'proof -> context -> Ws_http.response_action
type native = Native : 'proof Route.t * 'proof handler -> native

let id (Native (route, _)) = Route.id route

let variable route name proof =
  match Route.variable route name (Request_view.target (Auth.view proof)) with
  | Some value -> value
  | None -> invalid_arg ("Route_handler.variable: " ^ Route.id route ^ " has no " ^ name)

type t = context -> Ws_http.response_action

let binding (Native (route, handler)) wrap =
  Dispatch.Bind (route, fun proof -> wrap (fun context -> handler proof context))

(* An exception the handler did not catch: aiohttp's 500 (handle_error),
   never a connection dropped without a response. *)
let run t context =
  match t context with
  | response -> response
  | exception (Eio.Cancel.Cancelled _ as cancelled) -> raise cancelled
  | exception exn ->
      prerr_endline ("mesh-web: native route: " ^ Printexc.to_string exn);
      Json_api.respond
        (Json_api.error ~request:context.request Json_api.Internal_server_error)
