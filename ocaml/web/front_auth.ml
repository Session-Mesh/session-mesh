(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module Admit = Auth.Admit (Legacy_owner)

type t = {
  static : Static_policy.root;
  config : Auth.config;
  owner : Legacy_owner.t;
  generation : Legacy_owner.Generation_cache.t;
  table : action Dispatch.table;
  list_sessions :
    unit -> (Session_token.Listed_session.t list, [ `Unavailable ]) result;
}

and action =
  | Forward
  | Forward_then_revoke_sockets
  | Terminal of Auth.owner Auth.request
  | Static of string
  | Native of Route_handler.t

type pass = {
  peer : Front_peer.t;
  action : action;
  owner : Auth.owner Auth.request option;
}

let peer p = p.peer
let owner p = p.owner

let promote (_ : Auth.owner Auth.request) connection =
  Ws_http.Connection.promote connection

let action p = p.action
let proxy_trust t = t.config.proxy_trust

type generation_mark = Mesh_generation.t option

let generation_mark t =
  Result.to_option (Legacy_owner.Generation_cache.current t.generation)

let same_generation (a : generation_mark) b = a = b

module Owner_admission = struct
  type nonrec credential = { auth : t; request : Auth.owner Auth.request }
  type proof = unit

  let recheck { auth; request } =
    match Legacy_owner.prove auth.owner (Auth.view request) with
    | Some _ -> Ok ()
    | None -> Error `Revoked
end

(* ptyhost.REQUEST_TIMEOUT *)
let list_timeout = 5.

(* One entry of the list reply, as sessionauth reads it: a non-object, or a
   name that is not a string, matches no token. *)
let listed = function
  | `Assoc fields -> (
      match List.assoc_opt "name" fields with
      | Some (`String name) ->
          let nonce =
            match List.assoc_opt "meta" fields with
            | Some (`Assoc meta) -> (
                match List.assoc_opt "nonce" meta with
                | Some (`String n) -> Some n
                | Some _ | None -> None)
            | Some _ | None -> None
          in
          let created =
            match List.assoc_opt "created" fields with
            | Some (`Int n) -> Some (float_of_int n)
            | Some (`Float f) -> Some f
            | Some _ | None -> None
          in
          Some (Session_token.Listed_session.make ~name ~nonce ~created)
      | Some _ | None -> None)
  | _ -> None

let list_sessions (module Pty : Term_session.PTY) ~clock () =
  let ask () =
    Eio.Switch.run @@ fun sw ->
    match Pty.connect ~sw with
    | Error `Host_unreachable -> Error `Unavailable
    | Ok conn -> (
        Fun.protect ~finally:(fun () -> Pty.close conn) @@ fun () ->
        match
          Pty.send conn
            { Mesh_wire.kind = 'C'; payload = Term_attach.listing_request }
        with
        | Error `Closed -> Error `Unavailable
        | Ok () -> (
            match Pty.recv conn with
            | Ok { kind = 'C'; payload } -> (
                match Term_json.decode payload with
                | Ok (`List entries) -> Ok (List.filter_map listed entries)
                | Ok _ | Error `Invalid -> Error `Unavailable)
            | Ok _ | Error `Closed -> Error `Unavailable))
  in
  match Eio.Time.with_timeout clock list_timeout (fun () -> ask ()) with
  | Ok sessions -> Ok sessions
  | Error (`Timeout | `Unavailable) -> Error `Unavailable

let read_token path =
  match In_channel.with_open_bin path In_channel.input_all with
  | exception Sys_error e -> Error (Printf.sprintf "cannot read %s: %s" path e)
  | text -> (
      match Master_token.of_file_text text with
      | Ok token -> Ok token
      | Error `Not_utf8 -> Error (path ^ ": the token is not UTF-8")
      | Error `Empty -> Error (path ^ ": the token is empty")
      | Error (`Too_short n) ->
          Error
            (Printf.sprintf "%s: the token is too short (%d characters)" path n)
      )

type disposition =
  | Forwarded
  | Forwarded_then_revoke_sockets
  | Terminal_socket
  | Static_file
  | Native_route

(* Every registry route, bound once: the front's own routes, the native
   ones, and the proxy for the rest. *)
let bindings ~native =
  let static_path r = Static (Request_view.path (Auth.view r)) in
  let public_static =
    Route_registry.
      [
        get_static_login_js;
        get_static_login_css;
        get_static_icons_icon_192_png;
        get_static_icons_icon_512_png;
        get_static_icons_maskable_512_png;
      ]
  in
  let own =
    [
      ( Dispatch.Bind (Route_registry.get_ws_name, fun r -> Terminal r),
        Terminal_socket );
      ( Dispatch.Bind
          ( Route_registry.post_api_logout_all,
            fun _ -> Forward_then_revoke_sockets ),
        Forwarded_then_revoke_sockets );
      (Dispatch.Bind (Route_registry.static_static, static_path), Static_file);
    ]
    @ List.map
        (fun route -> (Dispatch.Bind (route, static_path), Static_file))
        public_static
    @ List.map
        (fun route ->
          (Route_handler.binding route (fun h -> Native h), Native_route))
        native
  in
  let own_ids =
    List.map (fun (Dispatch.Bind (route, _), _) -> Route.id route) own
  in
  own
  @ List.filter_map
      (fun (Route.Route route) ->
        if List.mem (Route.id route) own_ids then None
        else Some (Dispatch.Bind (route, fun _ -> Forward), Forwarded))
      Route_registry.all

let dispositions ~native =
  let pairs = bindings ~native in
  match Dispatch.table (List.map fst pairs) with
  | Error _ -> Error "the route table does not bind every route"
  | Ok (_ : action Dispatch.table) ->
      Ok
        (List.map
           (fun (Dispatch.Bind (route, _), disposition) ->
             (Route.id route, disposition))
           pairs)

let create ~net ~clock ~static ~native (env : Front_env.t) =
  let ( let* ) = Result.bind in
  let* token = read_token (Filename.concat env.conf_dir "token") in
  let generation =
    Legacy_owner.Generation_cache.create
      ~warn:(fun m -> prerr_endline ("mesh-web: " ^ m))
      (Filename.concat env.conf_dir Mesh_generation.file_name)
  in
  let* table =
    Dispatch.table (List.map fst (bindings ~native))
    |> Result.map_error (fun _ -> "the route table does not bind every route")
  in
  Ok
    {
      static;
      config =
        {
          Auth.session_key = token;
          proxy_trust =
            (if env.trust_proxy then Origin.Trust_forwarded_host
             else Origin.Keep_host_proxies_only);
        };
      owner = Legacy_owner.create token generation;
      generation;
      table;
      list_sessions =
        list_sessions (Term_session.unix_pty ~net env.pty_socket) ~clock;
    }

type refused = { refusal : Refusal.t; csp : string option }

let refused_with r = r.refusal
let bad_request = { refusal = Refusal.Bad_request; csp = None }

let view t ~peer (request : Http.Request.t) =
  let ( let* ) = Result.bind in
  let* meth =
    Http_method.of_string (Http.Method.to_string (Http.Request.meth request))
    |> Result.map_error (fun `Bad_method -> bad_request)
  in
  let* target =
    Request_target.parse (Http.Request.resource request)
    |> Result.map_error (fun `Bad_target -> bad_request)
  in
  let csp = Static_policy.for_path t.static (Request_target.path target) in
  let refuse r = { refusal = r; csp } in
  (* the values as aiohttp hands them to server.py (Ws_http: leading blanks
     removed, trailing ones kept): a credential or an origin with a trailing
     blank is compared with it, as authed() and same_origin() do *)
  let headers = Http.Header.to_list (Http.Request.headers request) in
  let* view =
    Request_view.make ~meth ~target ~headers ~peer:(Front_peer.to_view peer)
      ~scheme:Request_view.Http
    |> Result.map_error (function `Missing_host | `Duplicate_host ->
        refuse Refusal.Bad_request)
  in
  Ok (view, refuse)

let admit t ~peer request =
  let ( let* ) = Result.bind in
  let* view, refuse = view t ~peer request in
  let* admitted =
    Admit.decide t.config t.owner ~list_sessions:t.list_sessions view
    |> Result.map_error refuse
  in
  let* action = Dispatch.dispatch t.table admitted |> Result.map_error refuse in
  let owner =
    match admitted with
    | Auth.Owner_request o -> Some o
    | Auth.Open _ | Auth.Agent_request _ -> None
  in
  Ok { peer; action; owner }

let host_unreachable =
  "ptyhost is not responding (systemctl --user start session-mesh-pty)"

let refusal { refusal = r; csp } : Ws_http.response_action =
  let response = Refusal.to_response r in
  let body =
    match r with
    | Refusal.Service_unavailable -> host_unreachable
    | Refusal.Bad_request | Refusal.Unauthorized | Refusal.Redirect_to_login
    | Refusal.Forbidden | Refusal.Not_found | Refusal.Method_not_allowed _ ->
        response.body
  in
  let headers =
    match csp with
    | None -> response.headers
    | Some policy -> response.headers @ [ ("Content-Security-Policy", policy) ]
  in
  Ws_http.respond
    ~headers:(Http.Header.of_list headers)
    ~status:(Http.Status.of_int response.status)
    body
