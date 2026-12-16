(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type unauthenticated = |
type owner = |
type browser_owner = |
type agent = |

type owner_evidence =
  | Browser_session of { authorization_header : bool }
  | Machine_bearer

type _ request =
  | Unauthenticated : Request_view.t -> unauthenticated request
  | Owner : Request_view.t * owner_evidence -> owner request
  | Browser_owner : Request_view.t -> browser_owner request
  | Agent : Request_view.t * Session_token.live -> agent request

module type OWNER_AUTHORITY = sig
  type t

  val prove : t -> Request_view.t -> owner_evidence option

  type sign_in_proof

  val sign_in :
    t ->
    scheme:Request_view.scheme ->
    sign_in_proof ->
    (string list, [ `Refused ]) result

  val sign_out_cookies : string list

  val revoke_browser_sessions :
    t -> (unit, [ `Revocation_failed of string ]) result
end

let view : type p. p request -> Request_view.t = function
  | Unauthenticated v | Owner (v, _) | Browser_owner v | Agent (v, _) -> v

let owner_evidence (Owner (_, evidence)) = evidence
let agent_session (Agent (_, live)) = live
let forget r = Unauthenticated (view r)

type admitted =
  | Open of unauthenticated request
  | Owner_request of owner request
  | Agent_request of agent request

type config = { session_key : Master_token.t; proxy_trust : Origin.proxy_trust }

let public_paths =
  [
    "/login";
    "/favicon.svg";
    "/manifest.webmanifest";
    "/sw.js";
    "/static/login.js";
    "/static/login.css";
    "/static/icons/icon-192.png";
    "/static/icons/icon-512.png";
    "/static/icons/maskable-512.png";
  ]

let get p = (Http_method.Get, p)
let put p = (Http_method.Put, p)
let post p = (Http_method.Post, p)

let session_token_only_routes =
  [
    get "/api/board/@self";
    put "/api/board/@self";
    get "/api/board/@self/revisions";
    get "/api/board/@self/revision";
    get "/api/board/@self/revision/diff";
    get "/api/board/@self/latest-change";
    post "/api/board/@self/open";
    post "/api/board/@self/refresh";
    post "/api/board/@self/revision/restore";
    post "/api/event";
    get "/api/demo-scene/@self";
    put "/api/demo-scene/@self";
    get "/api/demo-scene/@self/revisions";
    post "/api/demo-scene/@self/open";
    post "/api/demo-scene/@self/open-named";
    get "/api/demo-scene/@self/catalog";
    post "/api/demo-scene/@self/catalog";
    get "/api/demo-scene/@self/selected";
    put "/api/demo-scene/@self/selected";
    get "/api/demo-scene/@self/selected/revisions";
    post "/api/demo-scene/@self/selected/restore";
    get "/api/agent-mail/@self/peers";
    get "/api/agent-mail/@self/inbox";
    post "/api/agent-mail/@self/read";
    post "/api/agent-mail/@self/send";
    post "/api/agent-mail/@self/reply";
    post "/api/agent-mail/@self/ack";
    post "/api/forge-watch/@self";
    post "/api/session-artifacts/@self/notes";
    post "/api/session-actions/@self/request";
    get "/api/session-actions/@self/request";
    get "/api/session-actions/@self/accounts";
    get "/api/agent-mail/@self/pi-wakes";
    post "/api/agent-mail/@self/pi-wake-ack";
  ]

let session_token_routes =
  post "/api/open" :: post "/api/stat" :: session_token_only_routes

let mem_route routes meth path =
  let meth = Http_method.as_route_method meth in
  List.exists
    (fun (m, p) -> Http_method.equal m meth && String.equal p path)
    routes

let starts_with ~prefix s = String.starts_with ~prefix s
let session_scheme = "MeshSession "

let after ~prefix s =
  if starts_with ~prefix s then
    Some
      (String.sub s (String.length prefix)
         (String.length s - String.length prefix))
  else None

module Admit (O : OWNER_AUTHORITY) = struct
  let unauthenticated path =
    if starts_with ~prefix:"/api" path || starts_with ~prefix:"/ws" path then
      Refusal.Unauthorized
    else Refusal.Redirect_to_login

  let origin_gate config request admitted =
    match Request_view.meth request with
    | Http_method.Get -> Ok admitted
    | Http_method.Head | Http_method.Post | Http_method.Put | Http_method.Delete
    | Http_method.Patch | Http_method.Options | Http_method.Extension _ ->
        if Origin.same_origin config.proxy_trust request then Ok admitted
        else Error Refusal.Forbidden

  let as_agent config ~list_sessions request token =
    let meth = Request_view.meth request and path = Request_view.path request in
    match Session_token.signed config.session_key token with
    | None -> Error Refusal.Unauthorized
    | Some _ when not (mem_route session_token_routes meth path) ->
        Error Refusal.Unauthorized
    | Some claim -> (
        match list_sessions () with
        | Error `Unavailable -> Error Refusal.Service_unavailable
        | Error (`Refused text) -> Error (Refusal.Host_refused text)
        | Error `Failed -> Error Refusal.Internal_error
        | Ok sessions -> (
            match Session_token.live claim sessions with
            | None -> Error Refusal.Unauthorized
            | Some live -> Ok (Agent_request (Agent (request, live)))))

  let decide config authority ~list_sessions request =
    let path = Request_view.path request and meth = Request_view.meth request in
    if
      List.mem path public_paths
      || starts_with ~prefix:"/view/" path
      || starts_with ~prefix:"/viewlib/" path
    then Ok (Open (Unauthenticated request))
    else
      let authorization = Request_view.header request "authorization" in
      let session_token =
        match authorization with
        | Request_view.One value -> after ~prefix:session_scheme value
        | Request_view.Absent | Request_view.Many -> None
      in
      let admitted =
        match (authorization, session_token) with
        | _, Some token -> as_agent config ~list_sessions request token
        | (Request_view.Absent | Request_view.One _ | Request_view.Many), None
          -> (
            if mem_route session_token_only_routes meth path then
              Error Refusal.Unauthorized
            else
              match authorization with
              | Request_view.Many -> Error (unauthenticated path)
              | Request_view.Absent | Request_view.One _ -> (
                  match O.prove authority request with
                  | Some evidence ->
                      Ok (Owner_request (Owner (request, evidence)))
                  | None -> Error (unauthenticated path)))
      in
      Result.bind admitted (origin_gate config request)
end

type 'a auth_class =
  | Public : unauthenticated request auth_class
  | Signed_link : unauthenticated request auth_class
  | Session_token_only : agent request auth_class
  | Owner_or_session_token :
      [ `Owner of owner request | `Agent of agent request ] auth_class
  | Owner : owner request auth_class
  | Owner_browser : browser_owner request auth_class

type packed_class = Class : 'a auth_class -> packed_class

let class_name : type a. a auth_class -> string = function
  | Public -> "public"
  | Signed_link -> "signed_link"
  | Session_token_only -> "session_token_only"
  | Owner_or_session_token -> "owner_or_session_token"
  | Owner -> "owner"
  | Owner_browser -> "owner_browser"

let same_class : type a b. a auth_class -> b auth_class -> (a, b) Type.eq option
    =
 fun a b ->
  match (a, b) with
  | Public, Public -> Some Type.Equal
  | Signed_link, Signed_link -> Some Type.Equal
  | Session_token_only, Session_token_only -> Some Type.Equal
  | Owner_or_session_token, Owner_or_session_token -> Some Type.Equal
  | Owner, Owner -> Some Type.Equal
  | Owner_browser, Owner_browser -> Some Type.Equal
  | Public, (Signed_link | Session_token_only | Owner_or_session_token | Owner | Owner_browser) -> None
  | Signed_link, (Public | Session_token_only | Owner_or_session_token | Owner | Owner_browser) -> None
  | Session_token_only, (Public | Signed_link | Owner_or_session_token | Owner | Owner_browser) -> None
  | Owner_or_session_token, (Public | Signed_link | Session_token_only | Owner | Owner_browser) -> None
  | Owner, (Public | Signed_link | Session_token_only | Owner_or_session_token | Owner_browser) -> None
  | Owner_browser, (Public | Signed_link | Session_token_only | Owner_or_session_token | Owner) -> None

let open_view = function
  | Open r -> r
  | Owner_request r -> forget r
  | Agent_request r -> forget r

let guard : type a. a auth_class -> admitted -> (a, Refusal.t) result =
 fun cls admitted ->
  match (cls, admitted) with
  | Public, admitted -> Ok (open_view admitted)
  | Signed_link, admitted -> Ok (open_view admitted)
  | Session_token_only, Agent_request r -> Ok r
  | Session_token_only, (Open _ | Owner_request _) -> Error Refusal.Unauthorized
  | Owner_or_session_token, Owner_request r -> Ok (`Owner r)
  | Owner_or_session_token, Agent_request r -> Ok (`Agent r)
  | Owner_or_session_token, Open _ -> Error Refusal.Unauthorized
  | Owner, Owner_request r -> Ok r
  | Owner, (Open _ | Agent_request _) -> Error Refusal.Unauthorized
  | ( Owner_browser,
      Owner_request
        (Owner (v, Browser_session { authorization_header = false })) ) ->
      if Request_view.has_header v "authorization" then
        Error Refusal.Unauthorized
      else Ok (Browser_owner v)
  | ( Owner_browser,
      Owner_request
        (Owner
           ( _,
             (Browser_session { authorization_header = true } | Machine_bearer)
           )) ) ->
      Error Refusal.Unauthorized
  | Owner_browser, (Open _ | Agent_request _) -> Error Refusal.Unauthorized
