(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module Mail = Mesh_agent_mail
module Pyjson = Mesh_project_reads.Pyjson
open Mesh_mail_ids

type json = Yojson.Safe.t

type backends = {
  wake : Mail_wake.t;
  host : json -> Host_request.outcome;
  flow_record : string -> unit;
}

let respond = Json_api.respond
let bare = Py_request.bare_status
let no_store = Py_request.no_store_json
let internal (ctx : Route_handler.context) =
  Json_api.error ~request:ctx.request Json_api.Internal_server_error

let g4 b =
  {
    G4_routes.host = b.host;
    mail = Mail_wake.mail b.wake;
    blocking = (fun f -> Mail_wake.blocking b.wake f);
  }

(* BODY_MAX: the server's client_max_size *)
let body_max = 1 lsl 20

(* json_object: request.json() under client_max_size, then a dict *)
let json_object (ctx : Route_handler.context) k =
  match Json_api.read_body ~cap:body_max ctx.body with
  | Error `Unreadable -> Json_api.unreadable
  | Ok body when Json_api.over ~cap:body_max body ->
      respond
        (Json_api.error ~request:ctx.request
           (Json_api.Entity_too_large { max_size = body_max }))
  | Ok body -> (
      match Json_api.decode_object ~max_bytes:body_max body.bytes with
      | Error `Invalid -> respond (Json_api.text 400 "JSON object expected")
      | Ok fields -> k fields)

(* _agent_mail_body: exactly these keys *)
let fields_are fields expected =
  List.sort_uniq compare (List.map fst fields) = List.sort compare expected

let invalid_fields = Json_api.text 400 "Invalid agent message fields"
let field fields key = Option.value ~default:`Null (List.assoc_opt key fields)

(* A value Python checks with isinstance(str): any other value gets the same
   refusal as an invalid text. *)
let text_or_invalid = function `String s -> s | _ -> ""

(* `value not in <frozenset>`: TypeError (a 500) for a list or a dict *)
let unhashable = function `List _ | `Assoc _ -> true | _ -> false

let with_context b agent ctx k =
  match G4_routes.context (g4 b) agent ctx with
  | Error reply -> reply
  | Ok (source, live) -> (
      match G4_routes.identity_json source with
      | None -> internal ctx
      | Some identity -> k source identity live)

let failure = G4_routes.failure
let live_of = G4_routes.live_of

(* ---------------------------------------------------------------- agents *)

let inbox b agent (ctx : Route_handler.context) =
  if not (Py_request.query_empty (Py_request.query ctx.request)) then
    respond (bare 400)
  else
    respond
    @@ with_context b agent ctx
    @@ fun _ source live ->
    match
      Mail_wake.blocking b.wake (fun () ->
          Mail.Agent.inbox (Mail_wake.mail b.wake) ~target:source
            ~live:(live_of live))
    with
    | Error e -> failure ctx e
    | Ok messages ->
        Mail_wake.note_inbox_read b.wake
          ~name:(Name.to_string source.name)
          ~created:(Stamp.to_float source.created);
        Mail_wake.trigger b.wake;
        no_store (`Assoc [ ("messages", `List (List.map Mail.Json.inbox_entry messages)) ])

let read b agent (ctx : Route_handler.context) =
  json_object ctx @@ fun fields ->
  respond
  @@
  if not (fields_are fields [ "message_id" ]) then invalid_fields
  else
    with_context b agent ctx @@ fun _ source live ->
    match
      Mail_wake.blocking b.wake (fun () ->
          Mail.Agent.read (Mail_wake.mail b.wake) ~target:source
            ~message_id:(text_or_invalid (field fields "message_id"))
            ~live:(live_of live) ())
    with
    | Ok message -> no_store (`Assoc [ ("message", Mail.Json.message_view message) ])
    | Error (Mail.Consent_pending request) ->
        Json_api.json_response ~cache_control:"no-store" 202
          (Pyjson.dumps_default
             (`Assoc [ ("pending", Mail.Json.consent_request request) ]))
    | Error
        ((Mail.Invalid_request _ | Mail.Not_live | Mail.Not_found | Mail.Full
         | Mail.Storage _ | Mail.Not_claimed) as e) ->
        failure ctx e

let flow_event b (source : json) (receipt : Mail.receipt) =
  b.flow_record
    (Pyjson.dumps_default
       (`Assoc
          [
            ("id", `String (Hex32.to_string receipt.id));
            ("kind", `String "message");
            ("time", Stamp.to_json receipt.created);
            ("source", source);
            ("target", Identity.to_json receipt.target);
          ]))

(* The kind is checked after the live and self checks: an unhashable kind
   reaches Python's frozenset test there, its TypeError a 500. *)
let receipt_reply b ctx ~kind source result =
  match result with
  | Error (Mail.Invalid_request "Invalid agent message type") when unhashable kind ->
      internal ctx
  | Error ((Mail.Invalid_request _ | Mail.Not_live | Mail.Not_found | Mail.Full
           | Mail.Storage _ | Mail.Consent_pending _ | Mail.Not_claimed) as e) -> failure ctx e
  | Ok receipt ->
      Mail_wake.trigger b.wake;
      flow_event b source receipt;
      no_store (`Assoc [ ("receipt", Mail.Json.receipt receipt) ])

let name_ok name =
  let n = String.length name in
  n >= 1 && n <= 48
  && String.for_all
       (function
         | 'A' .. 'Z' | 'a' .. 'z' | '0' .. '9' | '_' | '-' -> true | _ -> false)
       name

let same_number (a : json) (b : json) =
  match a with
  | `Int i -> Py_request.number_equal b (float_of_int i)
  | `Float f -> Py_request.number_equal b f
  | _ -> false

let send b agent (ctx : Route_handler.context) =
  json_object ctx @@ fun fields ->
  respond
  @@
  if not (fields_are fields [ "target"; "target_created"; "kind"; "text" ]) then
    invalid_fields
  else
    let target_name = field fields "target"
    and target_created = field fields "target_created" in
    let valid =
      (match target_name with `String s -> name_ok s | _ -> false)
      && Py_request.finite_number target_created
    in
    if not valid then Json_api.text 400 "Invalid agent recipient"
    else
      with_context b agent ctx @@ fun source_json source live ->
      let target =
        List.find_opt
          (fun identity ->
            Pyjson.get identity "id" = Some target_name
            &&
            match Pyjson.get identity "created" with
            | Some c -> same_number c target_created
            | None -> false)
          live.G4_routes.items
      in
      match Option.bind target G4_routes.identity_json with
      | None -> Json_api.text 404 "Recipient agent session unavailable"
      | Some target ->
          let kind = field fields "kind" in
          receipt_reply b ctx ~kind source_json
            (Mail_wake.blocking b.wake (fun () ->
                 Mail.Agent.send (Mail_wake.mail b.wake) ~source ~target
                   ~kind:(text_or_invalid kind)
                   ~text:(text_or_invalid (field fields "text"))
                   ~live:(live_of live) ()))

let reply b agent (ctx : Route_handler.context) =
  json_object ctx @@ fun fields ->
  respond
  @@
  if not (fields_are fields [ "message_id"; "kind"; "text" ]) then invalid_fields
  else
    with_context b agent ctx @@ fun source_json source live ->
    let kind = field fields "kind" in
    receipt_reply b ctx ~kind source_json
      (Mail_wake.blocking b.wake (fun () ->
           Mail.Agent.reply (Mail_wake.mail b.wake) ~target:source
             ~reply_to:(text_or_invalid (field fields "message_id"))
             ~kind:(text_or_invalid kind)
             ~text:(text_or_invalid (field fields "text"))
             ~live:(live_of live) ()))

let ack b agent (ctx : Route_handler.context) =
  json_object ctx @@ fun fields ->
  respond
  @@
  if not (fields_are fields [ "message_ids" ]) then invalid_fields
  else
    with_context b agent ctx @@ fun _ source live ->
    let ids =
      match field fields "message_ids" with
      | `List values ->
          let strings = List.filter_map (function `String s -> Some s | _ -> None) values in
          (* not a list of text: the same refusal as an empty list *)
          if List.length strings = List.length values then strings else []
      | _ -> []
    in
    match
      Mail_wake.mutate b.wake (fun () ->
          Mail.Agent.acknowledge (Mail_wake.mail b.wake) ~target:source ~ids
            ~live:(live_of live))
    with
    | Ok acknowledged ->
        no_store
          (`Assoc
             [ ("acknowledged", `List (List.map (fun s -> `String s) acknowledged)) ])
    | Error e -> failure ctx e

(* ---------------------------------------------------------------- Pi *)

let pi_only b agent ctx k =
  match G4_routes.context (g4 b) agent ctx with
  | Error reply -> respond reply
  | Ok (source, _) -> (
      match (Pyjson.get source "agent", G4_routes.identity_json source) with
      | Some (`String "pi"), Some identity -> k identity
      | _, Some _ -> respond (bare 403)
      | _, None -> respond (internal ctx))

let pi_wakes b agent (ctx : Route_handler.context) =
  pi_only b agent ctx @@ fun identity ->
  match
    Mail_wake.pi_stream b.wake identity
      ~keep_alive:(Http.Request.is_keep_alive ctx.request)
  with
  | Ok action -> action
  | Error Mail_wake.Closing -> respond (bare 503)
  | Error Mail_wake.Already_connected ->
      respond (Json_api.text 409 "Pi wake stream already connected")

let pi_wake_ack b agent (ctx : Route_handler.context) =
  pi_only b agent ctx @@ fun identity ->
  json_object ctx @@ fun fields ->
  respond
  @@
  match (fields, field fields "notification_id") with
  | [ ("notification_id", _) ], `String id -> (
      match Hex32.of_string id with
      | None -> bare 400
      | Some id ->
          if Mail_wake.pi_acknowledge b.wake identity id then
            Json_api.json_response 200 {|{"ok": true}|}
          else bare 409)
  | _ -> bare 400

(* ---------------------------------------------------------------- owner *)

let overview b _owner (ctx : Route_handler.context) =
  if not (Py_request.query_empty (Py_request.query ctx.request)) then
    respond (bare 400)
  else
    respond
    @@
    match G4_routes.live_listing (g4 b) ctx with
    | Error reply -> reply
    | Ok live -> (
        match
          Mail_wake.blocking b.wake (fun () ->
              Mail.Owner.overview (Mail_wake.mail b.wake) ~live:(live_of live))
        with
        | Error _ -> internal ctx
        | Ok rows ->
            let unconfirmed = Mail_wake.unconfirmed b.wake in
            let row (r : Mail.Owner.overview) =
              let key =
                ( Name.to_string r.identity.name,
                  Stamp.to_float r.identity.created )
              in
              match Mail.Json.overview r with
              | `Assoc l ->
                  `Assoc (l @ [ ("wake_unconfirmed", `Bool (List.mem key unconfirmed)) ])
              | other -> other
            in
            no_store (`Assoc [ ("sessions", `List (List.map row rows)) ]))

(* {request_id} of /api/agent-mail/consent/{request_id}/decision, decoded *)
let request_id (ctx : Route_handler.context) =
  let path = Uri.path (Uri.of_string (Http.Request.resource ctx.request)) in
  let prefix = "/api/agent-mail/consent/" and suffix = "/decision" in
  let p = String.length prefix and s = String.length suffix and n = String.length path in
  if n > p + s then Uri.pct_decode (String.sub path p (n - p - s)) else ""

let decision b _owner (ctx : Route_handler.context) =
  json_object ctx @@ fun fields ->
  respond
  @@
  if not (fields_are fields [ "decision" ]) then invalid_fields
  else
    let decision = field fields "decision" in
    match
      Mail_wake.mutate b.wake (fun () ->
          Mail.Owner.decide (Mail_wake.mail b.wake) ~request_id:(request_id ctx)
            ~decision:(text_or_invalid decision) ())
    with
    | Error (Mail.Invalid_request "Invalid authorization decision")
      when unhashable decision ->
        internal ctx
    | Error ((Mail.Invalid_request _ | Mail.Not_live | Mail.Not_found | Mail.Full
           | Mail.Storage _ | Mail.Consent_pending _ | Mail.Not_claimed) as e) -> failure ctx e
    | Ok decided ->
        (match decided.decision with
        | Mail.Owner.No -> ()
        | Mail.Owner.Yes | Mail.Owner.Always_trust -> Mail_wake.trigger b.wake);
        no_store (`Assoc [ ("consent", Mail.Json.decided decided) ])

let revoke b _owner (ctx : Route_handler.context) =
  json_object ctx @@ fun fields ->
  respond
  @@
  if not (fields_are fields [ "policy_id" ]) then invalid_fields
  else
    match
      Mail_wake.mutate b.wake (fun () ->
          Mail.Owner.revoke (Mail_wake.mail b.wake)
            ~policy_id:(text_or_invalid (field fields "policy_id")))
    with
    | Error e -> failure ctx e
    | Ok policy ->
        Mail_wake.trigger b.wake;
        no_store (`Assoc [ ("revoked", Mail.Json.policy policy) ])

let routes b =
  Route_handler.
    [
      Native (Route_registry.get_api_agent_mail_self_pi_wakes, pi_wakes b);
      Native (Route_registry.post_api_agent_mail_self_pi_wake_ack, pi_wake_ack b);
      Native (Route_registry.get_api_agent_mail_self_inbox, inbox b);
      Native (Route_registry.post_api_agent_mail_self_read, read b);
      Native (Route_registry.post_api_agent_mail_self_send, send b);
      Native (Route_registry.post_api_agent_mail_self_reply, reply b);
      Native (Route_registry.post_api_agent_mail_self_ack, ack b);
      Native (Route_registry.get_api_agent_mail_overview, overview b);
      Native
        ( Route_registry.post_api_agent_mail_consent_request_id_decision,
          decision b );
      Native (Route_registry.post_api_agent_mail_consent_revoke, revoke b);
    ]
