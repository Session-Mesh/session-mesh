(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module Mail = Mesh_agent_mail
module Pyjson = Mesh_project_reads.Pyjson

type json = Yojson.Safe.t

type backends = {
  host : json -> Host_request.outcome;
  mail : Mail.t;
  blocking : 'a. (unit -> 'a) -> 'a;
}

(* AGENT_MAIL_PRESETS *)
let mail_presets =
  Client_registry.declarations Mesh_clients.registry
  |> List.map (fun (module Client : Client_intf.CLIENT) -> Client.name)

(* agentmcp.OPENCODE_UNSUPPORTED_NOTICE, OPENCODE_UNREADABLE_NOTICE *)
let notices = [ "opencode-unsupported"; "opencode-unreadable" ]
let get = Pyjson.get

let positive_int (v : json) =
  match v with
  | `Int i -> i > 0
  | `Intlit s -> s <> "" && s.[0] <> '-' && s <> "0"
  | _ -> false

let non_negative_int (v : json) =
  match v with
  | `Int i -> i >= 0
  | `Intlit s -> s <> "" && s.[0] <> '-'
  | _ -> false

(* _valid_ptyhost_list_item *)
let valid_item (item : json) =
  match item with
  | `Assoc _ -> (
      let field k = get item k in
      (match field "name" with Some (`String s) -> s <> "" | _ -> false)
      && (match field "pid" with Some v -> positive_int v | None -> false)
      && (match field "cwd" with Some (`String _) -> true | _ -> false)
      && (match field "created" with
        | Some v -> Py_request.finite_number v
        | None -> false)
      && (match field "activity" with
        | Some v -> Py_request.finite_number v
        | None -> false)
      && (match field "attached" with
        | Some v -> non_negative_int v
        | None -> false)
      && match field "meta" with Some (`Assoc _) -> true | _ -> false)
  | _ -> false

let mail_live (listed : json) =
  match listed with
  | `List items when List.for_all valid_item items ->
      Ok
        (List.filter_map
           (fun item ->
             let meta = Option.get (get item "meta") in
             let agent =
               match get meta "known_agent" with
               | Some v when Pyjson.truthy v -> Some v
               | Some _ | None -> get meta "agent"
             in
             let in_presets =
               match agent with
               | Some (`String a) -> List.mem a mail_presets
               | Some (`List _ | `Assoc _) ->
                   (* [] in frozenset(...): TypeError *)
                   invalid_arg "unhashable agent"
               | Some _ | None -> false
             in
             let notice =
               match get meta "notice" with
               | Some (`String n) -> List.mem n notices
               | Some _ | None -> false
             in
             if in_presets && not notice then
               Some
                 (`Assoc
                    [
                      ("id", Option.get (get item "name"));
                      ("created", Option.get (get item "created"));
                      ("agent", Option.get agent);
                    ])
             else None)
           items)
  | _ -> Error ()

let internal (ctx : Route_handler.context) =
  Json_api.error ~request:ctx.request Json_api.Internal_server_error

(* _agent_mail_failure *)
let failure (ctx : Route_handler.context) (e : Mail.error) =
  match e with
  | Mail.Not_live | Mail.Not_found ->
      Json_api.text 404 "Agent message or session unavailable"
  | Mail.Full -> Json_api.text 409 "Agent inbox full"
  | Mail.Storage message -> Json_api.text 503 message
  | Mail.Invalid_request message -> Json_api.text 400 message
  | Mail.Consent_pending _ | Mail.Not_claimed -> internal ctx

type listing = { items : json list; listed_at : float }

let live_of listing =
  Mail.Live.of_json_list ~listed_at:listing.listed_at listing.items

(* server.host({"op": "list"}) then _agent_mail_live; the time is taken before
   the request, so that no incarnation the reply misses is older than it *)
let live_listing backends ctx =
  let listed_at = Wall_clock.now () in
  match backends.host (`Assoc [ ("op", `String "list") ]) with
  | Host_request.Refused text -> Error (Json_api.text 400 text)
  | Host_request.Refused_not_text -> Error (internal ctx)
  | Host_request.Unreachable ->
      Error (Json_api.text 503 Host_request.unreachable_text)
  | Host_request.Reply listed -> (
      match mail_live listed with
      | Ok items -> Ok { items; listed_at }
      | Error () -> Error (Json_api.text 503 "Invalid session list")
      | exception Invalid_argument _ -> Error (internal ctx))

let identity_json v = Mesh_mail_ids.Identity.of_json v

let respond = Json_api.respond
let bad_request = Py_request.bare_status 400

(* _agent_mail_context: the live listing, and the caller's incarnation in it *)
let context backends agent (ctx : Route_handler.context) =
  match live_listing backends ctx with
  | Error reply -> Error reply
  | Ok live -> (
      let session = Auth.agent_session agent in
      let name =
        Session_token.Session_name.to_string
          (Session_token.live_session session)
      and created = Session_token.live_created session in
      let source =
        List.find_opt
          (fun identity ->
            get identity "id" = Some (`String name)
            &&
            match get identity "created" with
            | Some c -> Py_request.number_equal c created
            | None -> false)
          live.items
      in
      match source with
      | None -> Error (Json_api.text 403 "Only agent sessions can use messaging")
      | Some source -> Ok (source, live))

let peers backends agent (ctx : Route_handler.context) =
  if not (Py_request.query_empty (Py_request.query ctx.request)) then
    respond bad_request
  else
    respond
    @@
    match context backends agent ctx with
    | Error reply -> reply
    | Ok (source, live) -> (
        let result =
          match identity_json source with
          | None -> Error Mail.Not_live
          | Some source ->
              backends.blocking (fun () ->
                  Mail.Agent.peers backends.mail ~source
                    ~live:(live_of live))
        in
        match result with
        | Ok peers ->
            Py_request.no_store_json
              (`Assoc
                 [
                   ( "peers",
                     `List (List.map Mesh_mail_ids.Identity.to_json peers) );
                 ])
        | Error e -> failure ctx e)

let consent backends _owner (ctx : Route_handler.context) =
  if not (Py_request.query_empty (Py_request.query ctx.request)) then
    respond bad_request
  else
    respond
    @@
    match
      backends.blocking (fun () -> Mail.Owner.consent_projection backends.mail)
    with
    | Ok projection ->
        Py_request.no_store_json (Mail.Json.projection projection)
    | Error (Mail.Storage _ as error) -> failure ctx error
    | Error
        (Mail.Invalid_request _ | Mail.Not_live | Mail.Not_found | Mail.Full
        | Mail.Consent_pending _ | Mail.Not_claimed) ->
        internal ctx

let name_ok name =
  let n = String.length name in
  n >= 1 && n <= 48
  && String.for_all
       (function
         | 'A' .. 'Z' | 'a' .. 'z' | '0' .. '9' | '_' | '-' -> true | _ -> false)
       name

let messages backends _owner (ctx : Route_handler.context) =
  let query = Py_request.query ctx.request in
  let keys = Py_request.query_keys query in
  respond
  @@
  if List.sort compare keys <> [ "created"; "session" ] then bad_request
  else
    let name = Option.get (Py_request.query_get query "session") in
    match
      Py_request.py_float (Option.get (Py_request.query_get query "created"))
    with
    | None -> bad_request
    | Some created when not (name_ok name && Float.is_finite created) ->
        bad_request
    | Some created -> (
        match live_listing backends ctx with
        | Error reply -> reply
        | Ok live -> (
            let identity =
              List.find_opt
                (fun item ->
                  get item "id" = Some (`String name)
                  &&
                  match get item "created" with
                  | Some c -> Py_request.number_equal c created
                  | None -> false)
                live.items
            in
            match identity with
            | None -> Json_api.text 404 "Agent session unavailable"
            | Some identity -> (
                let result =
                  match identity_json identity with
                  | None -> Error Mail.Not_live
                  | Some identity ->
                      backends.blocking (fun () ->
                          Mail.Owner.mailbox backends.mail ~identity
                            ~live:(live_of live))
                in
                match result with
                | Ok mailbox ->
                    Py_request.no_store_json (Mail.Json.mailbox mailbox)
                | Error e -> failure ctx e)))

let routes backends =
  Route_handler.
    [
      Native (Route_registry.get_api_agent_mail_self_peers, peers backends);
      Native (Route_registry.get_api_agent_mail_consent, consent backends);
      Native (Route_registry.get_api_agent_mail_messages, messages backends);
    ]
